import { i18n } from "@/i18n/i18next";
import { fr } from "@/i18n/resources/fr";
import { describe, expect, it } from "vitest";
import {
  normalizeWorkspaceDescriptor,
  type Agent,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { normalizeAgentSnapshot, projectAgentSnapshot } from "@/utils/agent-snapshots";
import {
  createPluginAgentSnapshot,
  createPluginWorkspaceSnapshot,
  createPluginProjectSnapshot,
} from "./snapshots";

import { workspace, agent } from "./fixtures";
describe("plugin context snapshots", () => {
  it("commits a deeply immutable normalized workspace snapshot synchronously", () => {
    const snapshot = createPluginWorkspaceSnapshot(workspace, "host-1");
    expect(createPluginWorkspaceSnapshot(workspace, "host-1")).toBe(snapshot);

    expect(snapshot).toMatchObject({
      id: "workspace-1",
      projectId: "project-1",
      projectDisplayName: "Paseo",
      projectRootPath: "/repo/paseo",
      directory: "/repo/paseo/review",
      projectKind: "git",
      kind: "worktree",
      name: "Review",
      title: "Plugin review",
      status: "running",
      statusEnteredAt: "2026-08-16T10:00:00.000Z",
      archivingAt: null,
      diffStat: { additions: 12, deletions: 3 },
      metadata: {},
    });
    expect(Object.isFrozen(snapshot.metadata)).toBe(true);
    expect(Reflect.set(snapshot.metadata, "body", "hostile")).toBe(false);
    expect(snapshot.diffStat).not.toBe(workspace.diffStat);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.diffStat)).toBe(true);
    expect(Reflect.set(snapshot, "name", "Hostile rename")).toBe(false);
    expect(Reflect.set(snapshot.diffStat!, "additions", 999)).toBe(false);
    expect(snapshot.name).toBe("Review");
    expect(snapshot.diffStat).toEqual({ additions: 12, deletions: 3 });
    expect(workspace.name).toBe("Review");
    expect(workspace.diffStat).toEqual({ additions: 12, deletions: 3 });
  });

  it("commits a deeply immutable matching agent snapshot without exposing store records", () => {
    const snapshot = createPluginAgentSnapshot(agent, workspace.id);
    expect(createPluginAgentSnapshot(agent, workspace.id)).toBe(snapshot);

    expect(snapshot).toMatchObject({
      id: "agent-1",
      workspaceId: "workspace-1",
      provider: "codex",
      status: "running",
      createdAt: "2026-08-16T10:01:00.000Z",
      updatedAt: "2026-08-16T10:02:00.000Z",
      lastActivityAt: "2026-08-16T10:03:00.000Z",
      title: "Implement plugin panels",
      cwd: "/repo/paseo/review",
      model: "gpt-5.6",
      currentModeId: "code",
      thinkingOptionId: "high",
      requiresAttention: true,
      attentionReason: "permission",
      parentAgentId: null,
      labels: { phase: "implementation" },
      metadata: { "linear.issue": { id: "ENG-1" } },
    });
    expect(snapshot.labels).not.toBe(agent.labels);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.labels)).toBe(true);
    expect(Reflect.set(snapshot, "title", "Hostile rename")).toBe(false);
    expect(Reflect.set(snapshot.labels, "phase", "hostile")).toBe(false);
    const issue = snapshot.metadata["linear.issue"] as { id: string };
    expect(Reflect.set(issue, "id", "hostile")).toBe(false);
    expect(agent.metadata?.["linear.issue"]).toEqual({ id: "ENG-1" });
    expect(snapshot.title).toBe("Implement plugin panels");
    expect(snapshot.labels).toEqual({ phase: "implementation" });
    expect(agent.title).toBe("Implement plugin panels");
    expect(agent.labels).toEqual({ phase: "implementation" });
  });
});

describe("sidebar entity snapshots", () => {
  it("interns cross-host references and preserves identity across unrelated reads", () => {
    const first = createPluginWorkspaceSnapshot(workspace, "host-1");
    const second = createPluginWorkspaceSnapshot(workspace, "host-2");
    expect(first.ref).not.toBe(second.ref);
    expect(first.ref.hostId).toBe("host-1");
    expect(first.project.id).toBe(workspace.projectId);
    expect(Object.isFrozen(first.labels)).toBe(true);
    expect(createPluginWorkspaceSnapshot(workspace, "host-1")).toBe(first);
    expect(createPluginAgentSnapshot(agent, workspace.id).workspace).toBe(first.ref);
  });

  it("invalidates a done workspace when its effective root-agent status changes", () => {
    const idle: WorkspaceDescriptor = { ...workspace, status: "done" };
    const before = createPluginWorkspaceSnapshot(idle, "host-1");
    const activity = new Map([
      [idle.id, { agentId: agent.id, status: "needs_input" as const, enteredAt: null }],
    ]);
    const after = createPluginWorkspaceSnapshot(idle, "host-1", {
      workspaceAgentActivity: activity,
    });
    expect(before.indicator).toBe("done");
    expect(after.status).toBe("done");
    expect(after.indicator).toBe("needs_input");
    expect(after.indicatorLabel).toBe("Needs input");
    expect(after.ref).toBe(before.ref);
    expect(
      createPluginWorkspaceSnapshot(idle, "host-1", { workspaceAgentActivity: activity }),
    ).toBe(after);
  });

  it("carries the background work count the host publishes for the agent", () => {
    // Round-trip through the wire payload, the way the app receives each agent update.
    const published = (backgroundWork: Agent["backgroundWork"]) =>
      createPluginAgentSnapshot(
        normalizeAgentSnapshot({ ...projectAgentSnapshot(agent), backgroundWork }, agent.serverId),
        workspace.id,
      ).backgroundWork;
    expect(published(undefined)).toEqual({ count: 0 });
    expect(published({ count: 2 })).toEqual({ count: 2 });
    expect(published({ count: 0 })).toEqual({ count: 0 });
    expect(Object.isFrozen(published({ count: 1 }))).toBe(true);
  });

  it("marks a background agent", () => {
    expect(createPluginAgentSnapshot(agent, workspace.id).background).toBe(false);
    expect(createPluginAgentSnapshot({ ...agent, background: true }, workspace.id).background).toBe(
      true,
    );
  });

  it("points a dispatched workspace at its parent's ref, and a root workspace at null", () => {
    const parent = createPluginWorkspaceSnapshot(workspace, "host-1");
    const child = createPluginWorkspaceSnapshot(
      { ...workspace, id: "workspace-2", parentWorkspaceId: workspace.id },
      "host-1",
    );
    expect(parent.parentWorkspace).toBeNull();
    expect(child.parentWorkspace).toBe(parent.ref);
  });

  it("carries deeply frozen workspace metadata through descriptor normalization", () => {
    const normalized = normalizeWorkspaceDescriptor({
      id: "workspace-meta",
      projectId: "project-1",
      projectDisplayName: "Paseo",
      projectRootPath: "/repo/paseo",
      workspaceDirectory: "/repo/paseo/review",
      projectKind: "git",
      workspaceKind: "worktree",
      name: "Review",
      title: "Issue review",
      status: "running",
      statusEnteredAt: null,
      activityAt: "2026-08-16T10:00:00.000Z",
      archivingAt: null,
      scripts: [],
      metadata: {
        issues: ["https://github.com/getpaseo/paseo/issues/42"],
        body: "Track progress",
      },
    });
    const snapshot = createPluginWorkspaceSnapshot(normalized, "host-1");
    expect(snapshot.metadata).toEqual({
      issues: ["https://github.com/getpaseo/paseo/issues/42"],
      body: "Track progress",
    });
    expect(Object.isFrozen(snapshot.metadata)).toBe(true);
    expect(Object.isFrozen(snapshot.metadata.issues)).toBe(true);
  });

  it("reads projects without requiring a workspace", () => {
    const project = {
      projectId: "empty",
      projectDisplayName: "Empty",
      projectCustomName: null,
      projectRootPath: "/empty",
      projectKind: "git" as const,
    };
    const snapshot = createPluginProjectSnapshot(project, "host-1");
    expect(createPluginProjectSnapshot(project, "host-1")).toBe(snapshot);
    expect(snapshot.displayName).toBe("Empty");
    expect(snapshot.ref.id).toBe("empty");
    expect(Object.isFrozen(snapshot)).toBe(true);
  });
});

it("uses the app status labels and invalidates a snapshot on language change", async () => {
  i18n.addResourceBundle("fr", "translation", fr);
  const previousLanguage = i18n.language;
  try {
    await i18n.changeLanguage("en");
    const english = createPluginWorkspaceSnapshot(workspace, "host-1");
    expect(english.indicatorLabel).toBe("Working");
    await i18n.changeLanguage("fr");
    const french = createPluginWorkspaceSnapshot(workspace, "host-1");
    expect(french).not.toBe(english);
    expect(french.ref).toBe(english.ref);
    expect(french.indicatorLabel).toBe("En cours");
    expect(createPluginWorkspaceSnapshot(workspace, "host-1")).toBe(french);
  } finally {
    await i18n.changeLanguage(previousLanguage);
  }
});

it("preserves the host-qualified parent of a remotely delegated agent", () => {
  const child = {
    ...agent,
    serverId: "host-2",
    parentAgentId: null,
    labels: { "paseo.parent-server-id": "host-1", "paseo.parent-agent-id": "parent" },
  };
  expect(createPluginAgentSnapshot(child, workspace.id).parentAgent).toMatchObject({
    hostId: "host-1",
    id: "parent",
    kind: "agent",
  });
});

describe("plugin agent activity snapshot", () => {
  const idleAgent: Agent = {
    ...agent,
    status: "idle",
    requiresAttention: false,
    attentionReason: null,
    pendingPermissions: [],
    backgroundWork: undefined,
    activity: undefined,
  };

  it("populates deeply frozen zero-count defaults when agent.activity is omitted", () => {
    const snapshot = createPluginAgentSnapshot(idleAgent, workspace.id);
    expect(createPluginAgentSnapshot(idleAgent, workspace.id)).toBe(snapshot);
    expect(snapshot.activity).toEqual({
      effectiveBucket: "done",
      delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
      plugins: { running: 0, needsInput: 0 },
    });
    expect(Object.isFrozen(snapshot.activity)).toBe(true);
    expect(Object.isFrozen(snapshot.activity!.delegated)).toBe(true);
    expect(Object.isFrozen(snapshot.activity!.plugins)).toBe(true);
    expect(Reflect.set(snapshot.activity!, "effectiveBucket", "running")).toBe(false);
    expect(Reflect.set(snapshot.activity!.delegated, "running", 99)).toBe(false);
    expect(Reflect.set(snapshot.activity!.plugins, "needsInput", 99)).toBe(false);
  });

  it("maps delegated and plugin activity counts through wire normalization and isolates mutations", () => {
    const sourceActivity = {
      delegated: { running: 2, needsInput: 0, waitingCallbacks: 1 },
      plugins: { running: 1, needsInput: 0 },
      stoppableCount: 3,
    };
    const normalized = normalizeAgentSnapshot(
      { ...projectAgentSnapshot(idleAgent), activity: sourceActivity },
      idleAgent.serverId,
    );
    const snapshot = createPluginAgentSnapshot(normalized, workspace.id);

    expect(snapshot.activity).toEqual({
      effectiveBucket: "running",
      delegated: { running: 2, needsInput: 0, waitingCallbacks: 1 },
      plugins: { running: 1, needsInput: 0 },
    });
    expect(snapshot.activity!.delegated).not.toBe(normalized.activity!.delegated);
    expect(snapshot.activity!.plugins).not.toBe(normalized.activity!.plugins);
    expect(Object.isFrozen(snapshot.activity)).toBe(true);
    expect(Object.isFrozen(snapshot.activity!.delegated)).toBe(true);
    expect(Object.isFrozen(snapshot.activity!.plugins)).toBe(true);
    expect(createPluginAgentSnapshot(normalized, workspace.id).activity).toBe(snapshot.activity);
  });

  it("derives effectiveBucket consistently across permissions, errors, delegated work, plugin work, and attention", () => {
    const delegatedNeedsInput = createPluginAgentSnapshot(
      {
        ...idleAgent,
        activity: {
          delegated: { running: 1, needsInput: 1, waitingCallbacks: 1 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 1,
        },
      },
      workspace.id,
    );
    expect(delegatedNeedsInput.activity?.effectiveBucket).toBe("needs_input");

    const pluginNeedsInput = createPluginAgentSnapshot(
      {
        ...idleAgent,
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
          plugins: { running: 0, needsInput: 1 },
          stoppableCount: 1,
        },
      },
      workspace.id,
    );
    expect(pluginNeedsInput.activity?.effectiveBucket).toBe("needs_input");

    const ownPermission = createPluginAgentSnapshot(
      {
        ...idleAgent,
        pendingPermissions: [
          {
            id: "perm-1",
            provider: "codex",
            name: "bash",
            kind: "tool",
            title: "Run command",
          },
        ],
      },
      workspace.id,
    );
    expect(ownPermission.activity?.effectiveBucket).toBe("needs_input");

    const unreadError = createPluginAgentSnapshot(
      {
        ...idleAgent,
        status: "error",
        requiresAttention: true,
        attentionReason: "error",
      },
      workspace.id,
    );
    expect(unreadError.activity?.effectiveBucket).toBe("failed");

    const pluginRunning = createPluginAgentSnapshot(
      {
        ...idleAgent,
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
          plugins: { running: 1, needsInput: 0 },
          stoppableCount: 1,
        },
      },
      workspace.id,
    );
    expect(pluginRunning.activity?.effectiveBucket).toBe("running");

    const waitingCallbackOnly = createPluginAgentSnapshot(
      {
        ...idleAgent,
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 2 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 0,
        },
      },
      workspace.id,
    );
    expect(waitingCallbackOnly.activity?.effectiveBucket).toBe("running");

    const backgroundRunning = createPluginAgentSnapshot(
      {
        ...idleAgent,
        backgroundWork: { count: 1 },
      },
      workspace.id,
    );
    expect(backgroundRunning.activity?.effectiveBucket).toBe("running");

    const finishedAttention = createPluginAgentSnapshot(
      {
        ...idleAgent,
        requiresAttention: true,
        attentionReason: "finished",
      },
      workspace.id,
    );
    expect(finishedAttention.activity?.effectiveBucket).toBe("attention");
  });
});
