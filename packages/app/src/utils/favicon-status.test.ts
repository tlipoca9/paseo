import { describe, expect, it } from "vitest";
import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";
import { createFaviconStatusSelector, deriveFaviconStatus } from "./favicon-status";

function agent(input: Partial<Agent> & { id: string }): Agent {
  return {
    status: "idle",
    background: false,
    archivedAt: null,
    requiresAttention: false,
    pendingPermissions: [],
    ...input,
  } as Agent;
}

function stateWith(...agents: Agent[]) {
  return stateWithWorkspaces([], ...agents);
}

function stateWithWorkspaces(
  workspaces: Array<Pick<WorkspaceDescriptor, "id" | "background">>,
  ...agents: Agent[]
) {
  return {
    sessions: {
      srv: {
        agents: new Map(agents.map((entry) => [entry.id, entry])),
        workspaces: new Map(workspaces.map((entry) => [entry.id, entry])),
      },
    },
  };
}

describe("deriveFaviconStatus", () => {
  it("is running when any visible agent runs", () => {
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "a", requiresAttention: true }),
          agent({ id: "b", status: "running" }),
        ),
      ),
    ).toBe("running");
  });

  it("needs attention for attention or pending permissions", () => {
    expect(deriveFaviconStatus(stateWith(agent({ id: "a", requiresAttention: true })))).toBe(
      "attention",
    );
    expect(
      deriveFaviconStatus(
        stateWith(agent({ id: "a", pendingPermissions: [{}] as Agent["pendingPermissions"] })),
      ),
    ).toBe("attention");
  });

  it("ignores background and archived agents", () => {
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "a", status: "running", background: true }),
          agent({ id: "b", requiresAttention: true, archivedAt: new Date() }),
        ),
      ),
    ).toBe("none");
  });

  it("ignores agents in background workspaces, which the sidebar hides", () => {
    const hidden = { id: "ws-hidden", background: true };
    expect(
      deriveFaviconStatus(
        stateWithWorkspaces(
          [hidden],
          agent({ id: "a", workspaceId: "ws-hidden", requiresAttention: true }),
          agent({ id: "b", workspaceId: "ws-hidden", status: "running" }),
        ),
      ),
    ).toBe("none");
    expect(
      deriveFaviconStatus(
        stateWithWorkspaces(
          [hidden, { id: "ws-shown", background: false }],
          agent({ id: "a", workspaceId: "ws-hidden", status: "running" }),
          agent({ id: "b", workspaceId: "ws-shown", requiresAttention: true }),
        ),
      ),
    ).toBe("attention");
  });

  it("counts agents in background workspaces while Show background puts them in the sidebar", () => {
    const state = stateWithWorkspaces(
      [{ id: "ws-hidden", background: true }],
      agent({ id: "a", workspaceId: "ws-hidden", requiresAttention: true }),
    );
    expect(deriveFaviconStatus(state, { showBackground: true })).toBe("attention");
    expect(createFaviconStatusSelector({ showBackground: true })(state)).toBe("attention");
  });

  it("prioritizes needs_input and failed over running", () => {
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "a", status: "running" }),
          agent({ id: "b", pendingPermissions: [{}] as Agent["pendingPermissions"] }),
        ),
      ),
    ).toBe("attention");
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "a", status: "running" }),
          agent({ id: "b", status: "error", requiresAttention: true, attentionReason: "error" }),
        ),
      ),
    ).toBe("attention");
  });

  it("prioritizes running over finished attention", () => {
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "a", requiresAttention: true, attentionReason: "finished" }),
          agent({ id: "b", status: "running" }),
        ),
      ),
    ).toBe("running");
  });

  it("treats active backgroundWork as running and passive backgroundWork as none", () => {
    expect(deriveFaviconStatus(stateWith(agent({ id: "a", backgroundWork: { count: 1 } })))).toBe(
      "running",
    );
    expect(
      deriveFaviconStatus(
        stateWith(agent({ id: "a", backgroundWork: { count: 1, runningCount: 0 } })),
      ),
    ).toBe("none");
  });

  it("derives running and attention from delegated and plugin activity", () => {
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({
            id: "a",
            activity: {
              delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
              plugins: { running: 0, needsInput: 0 },
              stoppableCount: 1,
            },
          }),
        ),
      ),
    ).toBe("running");
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({
            id: "a",
            activity: {
              delegated: { running: 0, needsInput: 0, waitingCallbacks: 1 },
              plugins: { running: 0, needsInput: 0 },
              stoppableCount: 1,
            },
          }),
        ),
      ),
    ).toBe("running");
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({
            id: "a",
            activity: {
              delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
              plugins: { running: 1, needsInput: 0 },
              stoppableCount: 1,
            },
          }),
        ),
      ),
    ).toBe("running");
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "running-peer", status: "running" }),
          agent({
            id: "a",
            activity: {
              delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
              plugins: { running: 0, needsInput: 0 },
              stoppableCount: 0,
            },
          }),
        ),
      ),
    ).toBe("attention");
    expect(
      deriveFaviconStatus(
        stateWith(
          agent({ id: "running-peer", status: "running" }),
          agent({
            id: "a",
            activity: {
              delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
              plugins: { running: 0, needsInput: 1 },
              stoppableCount: 0,
            },
          }),
        ),
      ),
    ).toBe("attention");
  });
});

describe("createFaviconStatusSelector", () => {
  it("reuses its result while the agent maps are unchanged", () => {
    const select = createFaviconStatusSelector();
    const state = stateWith(agent({ id: "a", status: "running" }));
    expect(select(state)).toBe("running");

    // Same agent map, mutated behind the store's back: the selector must not rescan.
    state.sessions.srv.agents.set("a", agent({ id: "a" }));
    expect(select({ sessions: { ...state.sessions } })).toBe("running");
  });

  it("rescans when a workspace map is replaced", () => {
    const select = createFaviconStatusSelector();
    const state = stateWithWorkspaces(
      [],
      agent({ id: "a", workspaceId: "ws-hidden", requiresAttention: true }),
    );
    expect(select(state)).toBe("attention");
    // The agent synced before its workspace; only the workspace map changes.
    const workspaces = new Map([["ws-hidden", { id: "ws-hidden", background: true }]]);
    expect(select({ sessions: { srv: { ...state.sessions.srv, workspaces } } })).toBe("none");
  });

  it("rescans when an agent map is replaced", () => {
    const select = createFaviconStatusSelector();
    expect(select(stateWith(agent({ id: "a", status: "running" })))).toBe("running");
    expect(select(stateWith(agent({ id: "a" })))).toBe("none");
  });
});
