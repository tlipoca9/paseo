import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { presentQueue } from "./view";

function item(id: string, patch: Partial<PaseoAgentQueueItem> = {}): PaseoAgentQueueItem {
  return {
    id,
    seq: 1,
    enqueuedAt: "2026-11-30T00:00:00.000Z",
    text: `message ${id}`,
    sender: { kind: "user" },
    held: false,
    state: "queued",
    ...patch,
  };
}

function present(
  items: PaseoAgentQueueItem[],
  options: {
    held?: boolean;
    busy?: string[];
    titles?: Record<string, string>;
    canReorder?: boolean;
  } = {},
) {
  return presentQueue(
    {
      status: "ready",
      held: options.held ?? false,
      items,
      busy: new Set(options.busy),
      canReorder: options.canReorder ?? true,
    },
    {
      t: i18n.t,
      agentTitle: (agentId) => options.titles?.[agentId] ?? null,
      providerLabel: (provider) => provider.toUpperCase(),
    },
  );
}

describe("presentQueue", () => {
  it("lists a user message with its attachments and lets it be edited", () => {
    const queue = present([
      item("a", {
        text: "line one\nline two",
        attachments: [
          {
            type: "uploaded_file",
            id: "upload-1",
            fileName: "photo.png",
            mimeType: "image/png",
            size: 1,
            path: "/tmp/photo.png",
            role: "image",
          },
        ],
      }),
    ]);

    expect(queue.rows).toEqual([
      {
        id: "a",
        state: "queued",
        icon: null,
        label: null,
        preview: "line one\nline two",
        attachmentLabel: "1 attachment",
        switchLabel: null,
        canEdit: true,
        canReorder: false,
        disabled: false,
      },
    ]);
    expect(queue.showDragHandles).toBe(false);
  });

  it("says which provider a queued message switches the chat to", () => {
    const [row] = present([item("a", { providerSwitch: { provider: "codex" } })]).rows;

    expect(row).toMatchObject({ switchLabel: "Switches to CODEX" });
  });

  it("names the agent that sent a message and does not offer Edit", () => {
    const sender = { kind: "agent_message" as const, agentId: "child", title: "Old title" };
    const [row] = present([item("a", { sender })], { titles: { child: "Reviewer" } }).rows;

    expect(row).toMatchObject({ icon: "agent", label: "Sent by Reviewer", canEdit: false });
  });

  it("falls back to the title the host recorded, then to the agent id", () => {
    const rows = present([
      item("a", { sender: { kind: "agent_message", agentId: "one", title: "Recorded" } }),
      item("b", { sender: { kind: "agent_message", agentId: "two" } }),
    ]).rows;

    expect(rows.map((row) => row.label)).toEqual(["Sent by Recorded", "Sent by two"]);
  });

  it("labels each agent notification with what happened", () => {
    const events = ["finished", "errored", "permission-required", "closed"] as const;
    const rows = present(
      events.map((event) =>
        item(event, {
          text: "Agent child (Builder) finished.\n\n<agent-response>\nDone\n</agent-response>",
          sender: { kind: "agent_notification", agentId: "child", title: "Builder", event },
        }),
      ),
    ).rows;

    expect(rows.map((row) => row.label)).toEqual([
      "Builder finished",
      "Builder errored",
      "Builder needs permission",
      "Builder closed",
    ]);
    expect(rows[0]).toMatchObject({
      icon: "agent",
      canEdit: false,
      preview: "Agent child (Builder) finished. <agent-response> Done </agent-response>",
    });
  });

  it("shows a change request update with its URL, named for the forge", () => {
    const rows = present([
      item("pr", {
        sender: { kind: "change_request_update", url: "https://github.com/acme/app/pull/4" },
      }),
      item("mr", {
        sender: {
          kind: "change_request_update",
          url: "https://gitlab.com/acme/app/-/merge_requests/4",
        },
      }),
    ]).rows;

    expect(rows).toMatchObject([
      {
        icon: "change_request",
        label: "PR update",
        preview: "https://github.com/acme/app/pull/4",
        canEdit: false,
      },
      { icon: "change_request", label: "MR update" },
    ]);
  });

  it("renders external notifications with label, source fallback, or default label and disables Edit", () => {
    const rows = present([
      item("n1", {
        text: "  Remote job\ncompleted  ",
        sender: { kind: "notification", label: "any62 · race test", source: "paseo-remote-exec" },
      }),
      item("n2", {
        text: "Done",
        sender: { kind: "notification", source: "paseo-bg-shell" },
      }),
      item("n3", {
        text: "Plain notice",
        sender: { kind: "notification" },
      }),
    ]).rows;

    expect(rows).toMatchObject([
      {
        icon: "notification",
        label: "any62 · race test",
        preview: "Remote job completed",
        canEdit: false,
      },
      {
        icon: "notification",
        label: "paseo-bg-shell",
        preview: "Done",
        canEdit: false,
      },
      {
        icon: "notification",
        label: "Notification",
        preview: "Plain notice",
        canEdit: false,
      },
    ]);
  });

  it("disables a row that is dispatching or already running a command", () => {
    const rows = present([item("a", { state: "dispatching" }), item("b"), item("c")], {
      busy: ["b"],
    }).rows;

    expect(rows.map((row) => row.disabled)).toEqual([true, true, false]);
  });

  it("says the queue is paused without naming a cause", () => {
    expect(present([item("a", { held: true })], { held: true }).notice).toBe(
      "Queue paused until you send a message",
    );
    expect(present([item("a")]).notice).toBeNull();
    expect(present([], { held: true }).notice).toBeNull();
  });

  it("shows drag handles only for contiguous queued segments with at least two movable rows", () => {
    // Single row -> no handles.
    expect(present([item("a")]).showDragHandles).toBe(false);

    // Host lacks reorder capability -> no handles.
    const unsupported = present([item("a"), item("b", { seq: 2 })], { canReorder: false });
    expect(unsupported.showDragHandles).toBe(false);
    expect(unsupported.rows.map((row) => row.canReorder)).toEqual([false, false]);

    // Leading dispatching + 1 queued -> only 1 movable row, no handles.
    const oneBehindDispatching = present([
      item("d", { seq: 1, state: "dispatching" }),
      item("a", { seq: 2 }),
    ]);
    expect(oneBehindDispatching.showDragHandles).toBe(false);

    // Interleaved mid-queue dispatching splits [a] and [b, c]: only [b, c] are movable.
    const segmented = present([
      item("a", { seq: 1 }),
      item("d", { seq: 2, state: "dispatching" }),
      item("b", { seq: 3 }),
      item("c", { seq: 4 }),
    ]);
    expect(segmented.showDragHandles).toBe(true);
    expect(segmented.rows.map((row) => [row.id, row.state, row.canReorder])).toEqual([
      ["a", "queued", false],
      ["d", "dispatching", false],
      ["b", "queued", true],
      ["c", "queued", true],
    ]);

    // Busy queued row at the tail stays non-movable without blocking earlier movable siblings.
    const withBusyTail = present(
      [item("a", { seq: 1 }), item("b", { seq: 2 }), item("c", { seq: 3 })],
      { busy: ["c"] },
    );
    expect(withBusyTail.showDragHandles).toBe(true);
    expect(withBusyTail.rows.map((row) => [row.id, row.canReorder, row.disabled])).toEqual([
      ["a", true, false],
      ["b", true, false],
      ["c", false, true],
    ]);
  });
});
