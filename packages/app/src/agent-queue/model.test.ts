import { afterEach, expect, test } from "vitest";
import {
  queuedItem,
  queueOf,
  startAgentQueueDaemon,
  type AgentQueueDaemon,
} from "@/test/agent-queue-daemon";
import { createAgentQueueModel } from "./model";

const daemons: AgentQueueDaemon[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

/** An observed queue model over a daemon that already holds the given rows. */
async function observeQueue(
  queue = queueOf("a", "b"),
  options?: Parameters<typeof startAgentQueueDaemon>[0],
) {
  const daemon = await startAgentQueueDaemon(options);
  daemons.push(daemon);
  await daemon.publish("agent", queue);
  const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
  model.subscribe(() => {});
  await daemon.settle();
  const rowIds = () => model.getSnapshot().items.map((entry) => entry.id);
  return { daemon, model, rowIds };
}

test("shows the queue the host holds and follows its changes", async () => {
  const held = { held: true, items: [queuedItem("a", { held: true })] };
  const { daemon, model, rowIds } = await observeQueue(held);
  expect(model.getSnapshot()).toEqual({
    status: "ready",
    ...held,
    busy: new Set(),
    canReorder: true,
  });
  expect(model.getSnapshot()).toBe(model.getSnapshot());

  await daemon.publish("agent", queueOf("b"));
  await daemon.settle();

  expect(rowIds()).toEqual(["b"]);
  expect(model.getSnapshot().held).toBe(false);
});

test("releases the host subscription while inactive and catches up on its changes", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  model.setActive(false);
  await daemon.settle();
  expect(daemon.liveSubscriptions()).toEqual([]);
  expect(model.getSnapshot().status).toBe("stale");
  expect(rowIds()).toEqual(["a", "b"]);

  await daemon.publish("agent", queueOf("b", "c"));
  model.setActive(true);
  await daemon.settle();
  expect(daemon.syncAnswers()).toEqual(["snapshot", "changes"]);
  expect(model.getSnapshot().status).toBe("ready");
  expect(rowIds()).toEqual(["b", "c"]);
});

test("offers a retry when the queue cannot be read", async () => {
  const daemon = await startAgentQueueDaemon();
  daemons.push(daemon);
  await daemon.publish("agent", queueOf("a"));
  daemon.failNextSync("queue unavailable");
  const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
  model.subscribe(() => {});
  await daemon.settle();
  expect(model.getSnapshot().status).toBe("error");

  model.retry();
  expect(model.getSnapshot().status).toBe("retrying");
  await daemon.settle();

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [queuedItem("a")] });
});

test("marks a row busy while it is withdrawn, then hides it ahead of the host update", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  const first = model.withdraw("a");
  const second = model.withdraw("a");
  expect(model.getSnapshot().busy).toEqual(new Set(["a"]));

  expect(await first).toEqual({ withdrawn: true, item: queuedItem("a") });
  expect(await second).toBeNull();
  expect(daemon.commands()).toHaveLength(1);
  expect(model.getSnapshot().busy).toEqual(new Set());
  expect(rowIds()).toEqual(["b"]);
  expect(await model.withdraw("a")).toBeNull();

  // A later change to the row is the host's truth again.
  await daemon.publish("agent", {
    held: false,
    items: [queuedItem("a", { text: "edited" }), queuedItem("b", { seq: 2 })],
  });
  await daemon.settle();
  expect(rowIds()).toEqual(["a", "b"]);
});

test("hides a withdrawn row even when an older update overtakes the answer", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  daemon.holdCommands();
  const result = model.withdraw("a");
  await daemon.publish("agent", queueOf("a", "b", "c"));
  daemon.releaseCommands();
  await result;
  await daemon.settle();

  expect(rowIds()).toEqual(["b", "c"]);
});

test("optimistic cancel hides the row immediately and restores it if the host refuses", async () => {
  const { daemon, model, rowIds } = await observeQueue();

  daemon.holdCommands();
  const pending = model.withdraw("a", { optimistic: true });
  expect(rowIds()).toEqual(["b"]);

  daemon.refuseWithdrawals("already_dispatching");
  daemon.releaseCommands();
  expect(await pending).toEqual({ withdrawn: false, reason: "already_dispatching" });
  expect(rowIds()).toEqual(["a", "b"]);
});

test("optimistic promote marks the row dispatching, clears held, and rolls back if refused", async () => {
  const { daemon, model } = await observeQueue({
    held: true,
    items: [queuedItem("a", { held: true }), queuedItem("b", { seq: 2, held: true })],
  });

  daemon.holdCommands();
  const pending = model.promote("b", "interrupt");
  expect(model.getSnapshot().held).toBe(false);
  expect(model.getSnapshot().items.find((item) => item.id === "b")?.state).toBe("dispatching");

  daemon.refusePromotions("already_dispatching");
  daemon.releaseCommands();
  expect(await pending).toEqual({ promoted: false, reason: "already_dispatching" });
  expect(model.getSnapshot().held).toBe(true);
  expect(model.getSnapshot().items.find((item) => item.id === "b")?.state).toBe("queued");
});

test("keeps the row when the host already started sending it", async () => {
  const { daemon, model, rowIds } = await observeQueue();
  daemon.refuseWithdrawals("already_dispatching");

  expect(await model.withdraw("a")).toEqual({ withdrawn: false, reason: "already_dispatching" });

  expect(rowIds()).toEqual(["a", "b"]);
  expect(model.getSnapshot().busy).toEqual(new Set());
});

test("takes no command for a dispatching or absent row", async () => {
  const { daemon, model } = await observeQueue({
    held: false,
    items: [queuedItem("a", { state: "dispatching" })],
  });

  expect(await model.withdraw("a")).toBeNull();
  expect(await model.promote("missing", "steer")).toBeNull();
  expect(daemon.commands()).toEqual([]);
});

test("promotes a row with the chosen send behavior", async () => {
  const { daemon, model } = await observeQueue();

  expect(await model.promote("b", "interrupt")).toEqual({ promoted: true });

  expect(daemon.commands()).toMatchObject([
    {
      type: "agent.queue.promote.request",
      agentId: "agent",
      messageId: "b",
      activeTurnBehavior: "interrupt",
    },
  ]);
});

test("rejects a command and releases the row while the host is disconnected", async () => {
  const { daemon, model, rowIds } = await observeQueue();
  await daemon.disconnect();
  await daemon.settle();

  await expect(model.withdraw("a")).rejects.toThrow("Host disconnected");

  expect(daemon.commands()).toEqual([]);
  expect(model.getSnapshot()).toMatchObject({ status: "stale", busy: new Set() });
  expect(rowIds()).toEqual(["a", "b"]);
});

test("has no queue and asks nothing of a host without the feature", async () => {
  const { daemon, model } = await observeQueue(queueOf("a"), { features: {} });

  expect(model.getSnapshot()).toMatchObject({ status: "ready", items: [], canReorder: false });
  expect(daemon.requestCount()).toBe(0);
});

test("reorders optimistically and rolls back cleanly when the host refuses", async () => {
  const { daemon, model, rowIds } = await observeQueue(queueOf("a", "b", "c"));

  daemon.holdCommands();
  const pending = model.reorder(["c", "a", "b"]);
  expect(rowIds()).toEqual(["c", "a", "b"]);

  daemon.refuseReorders("already_dispatching");
  daemon.releaseCommands();
  expect(await pending).toEqual({ reordered: false, reason: "already_dispatching" });
  expect(rowIds()).toEqual(["a", "b", "c"]);

  daemon.refuseReorders(null);
  expect(await model.reorder(["c", "a", "b"])).toEqual({ reordered: true });
  await daemon.settle();
  expect(rowIds()).toEqual(["c", "a", "b"]);
});

test("serializes rapid consecutive reorders including A->B->A and continues after a first refusal", async () => {
  const { daemon, model, rowIds } = await observeQueue(queueOf("a", "b", "c"));

  // Rapid A->B->A while the first command is still in flight stays visually on the latest drop.
  daemon.holdCommands();
  const first = model.reorder(["b", "a", "c"]);
  expect(rowIds()).toEqual(["b", "a", "c"]);
  const second = model.reorder(["a", "b", "c"]);
  expect(rowIds()).toEqual(["a", "b", "c"]);

  daemon.releaseCommands();
  expect(await Promise.all([first, second])).toEqual([{ reordered: true }, { reordered: true }]);
  await daemon.settle();
  expect(rowIds()).toEqual(["a", "b", "c"]);
  expect(daemon.commands().map((command) => command.orderedIds)).toEqual([
    ["b", "a", "c"],
    ["a", "b", "c"],
  ]);

  // If the first queued reorder is refused, its overlay rolls back while the second still runs.
  daemon.holdCommands();
  daemon.refuseNextReorder("already_dispatching");
  const rejected = model.reorder(["b", "a", "c"]);
  const followUp = model.reorder(["c", "b", "a"]);
  expect(rowIds()).toEqual(["c", "b", "a"]);

  daemon.releaseCommands();
  expect(await rejected).toEqual({ reordered: false, reason: "already_dispatching" });
  expect(await followUp).toEqual({ reordered: true });
  await daemon.settle();
  expect(rowIds()).toEqual(["c", "b", "a"]);
});

test("updates canReorder reactively when host capabilities change across reconnect", async () => {
  const withoutReorder = await startAgentQueueDaemon({
    features: { agentMessageQueue: true },
  });
  daemons.push(withoutReorder);
  await withoutReorder.publish("agent", queueOf("a", "b"));

  const withReorder = await startAgentQueueDaemon({
    features: { agentMessageQueue: true, agentMessageQueueReorder: true },
  });
  daemons.push(withReorder);
  await withReorder.publish("agent", queueOf("a", "b"));

  let activeClient = withoutReorder.client;
  const hostListeners = new Set<() => void>();
  const model = createAgentQueueModel({
    serverId: "host",
    agentId: "agent",
    host: {
      getClient: () => activeClient,
      subscribe: (listener) => {
        hostListeners.add(listener);
        return () => hostListeners.delete(listener);
      },
    },
  });
  const notifications: boolean[] = [];
  model.subscribe(() => notifications.push(model.getSnapshot().canReorder));
  await withoutReorder.settle();
  expect(model.getSnapshot().canReorder).toBe(false);
  expect(await model.reorder(["b", "a"])).toBeNull();

  // Host upgrades / reconnects with agentMessageQueueReorder enabled.
  activeClient = withReorder.client;
  for (const listener of hostListeners) listener();
  await withReorder.settle();
  expect(model.getSnapshot().canReorder).toBe(true);
  expect(notifications).toContain(true);
});
