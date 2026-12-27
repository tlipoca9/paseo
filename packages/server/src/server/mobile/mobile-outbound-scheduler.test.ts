import { MAX_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";
import { describe, expect, test, vi } from "vitest";
import type { WSOutboundMessage } from "../messages.js";
import { MAX_PHYSICAL_SOCKET_BUFFERED_BYTES } from "../websocket/physical-socket.js";
import {
  MOBILE_BULK_MESSAGE_TYPES,
  MobileTransportController,
  classifyMobileOutboundLane,
  type MobileTransportSocket,
} from "./mobile-outbound-scheduler.js";

interface DeferredWrite {
  frame: string | Uint8Array;
  bytes: number;
  waitForDrain: boolean;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface FakeSocket extends MobileTransportSocket {
  id: string;
  readyState: number;
  bufferedAmount: number;
  maxFrameBytes: number;
}

function createFakeSocket(id: string, overrides?: Partial<FakeSocket>): FakeSocket {
  return {
    id,
    readyState: 1,
    bufferedAmount: 0,
    maxFrameBytes: 32 * 1024 * 1024,
    ...overrides,
  };
}

function sessionMsg(type: string): WSOutboundMessage {
  return {
    type: "session",
    message: { type, payload: {} },
  } as unknown as WSOutboundMessage;
}

function createHarness() {
  const writes: Array<{ ws: FakeSocket; deferred: DeferredWrite }> = [];
  const capacityChecks: Array<{ ws: FakeSocket; bytes: number; queuedAtCheck: number }> = [];
  let controller!: MobileTransportController<FakeSocket>;
  let rejectCapacity = false;
  let highWaterTriggers = 0;

  controller = new MobileTransportController<FakeSocket>({
    ensureCapacity: (ws, bytes) => {
      const queued = controller.queuedByteLength(ws);
      capacityChecks.push({ ws, bytes, queuedAtCheck: queued });
      if (rejectCapacity) return false;
      if (ws.bufferedAmount + queued + bytes > MAX_PHYSICAL_SOCKET_BUFFERED_BYTES) {
        highWaterTriggers += 1;
        ws.readyState = 3;
        controller.detach(ws, "High water mark exceeded");
        return false;
      }
      return true;
    },
    sendFrame: (ws, frame, bytes, waitForDrain) => {
      let resolve!: () => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      writes.push({
        ws,
        deferred: { frame, bytes, waitForDrain, resolve, reject },
      });
      return promise;
    },
  });

  return {
    controller,
    writes,
    capacityChecks,
    setRejectCapacity: (value: boolean) => {
      rejectCapacity = value;
    },
    getHighWaterTriggers: () => highWaterTriggers,
  };
}

describe("classifyMobileOutboundLane", () => {
  test("places only the explicit 4-type allowlist in Lane 1 and everything else in Lane 0", () => {
    expect([...MOBILE_BULK_MESSAGE_TYPES].sort()).toEqual([
      "get_providers_snapshot_response",
      "plugin.catalog.get.response",
      "usage.list_reports.response",
      "usage.list_reports.update",
    ]);

    for (const bulkType of MOBILE_BULK_MESSAGE_TYPES) {
      expect(classifyMobileOutboundLane(sessionMsg(bulkType))).toBe(1);
    }

    // Binary frames (undefined message), ws-level frames, and all other session frames default to Lane 0.
    expect(classifyMobileOutboundLane(undefined)).toBe(0);
    expect(classifyMobileOutboundLane({ type: "pong" })).toBe(0);

    for (const interactiveType of [
      "fetch_agent_timeline_response",
      "agent.timeline.set_subscription.response",
      "agent_stream",
      "agent.timeline.rewind",
      "agent.timeline.replacement",
      "fetch_agents_response",
      "fetch_workspaces_response",
      "project.list.response",
      "session.events.set_subscription.response",
      "agent_update",
      "workspace_update",
      "project.update",
      "permission_request",
      "send_agent_message_response",
      "rpc_error",
      "status",
      "providers_snapshot_update",
      "unlisted_future_message",
    ]) {
      expect(classifyMobileOutboundLane(sessionMsg(interactiveType))).toBe(0);
    }
  });
});

describe("MobileTransportController", () => {
  test("unbound non-mobile sockets take zero-overhead direct passthrough without queueing", async () => {
    const { controller, writes, capacityChecks } = createHarness();
    const desktop = createFakeSocket("desktop");

    controller.bind(desktop, false);
    expect(controller.isBound(desktop)).toBe(false);
    expect(controller.queuedByteLength(desktop)).toBe(0);

    const p1 = controller.send(
      desktop,
      "bulk-1",
      100,
      false,
      sessionMsg("plugin.catalog.get.response"),
    );
    const p2 = controller.send(desktop, "live-1", 50, true, sessionMsg("agent_stream"));

    // Both passed straight through concurrently with their original waitForDrain flags.
    expect(writes).toHaveLength(2);
    expect(writes[0]?.deferred.frame).toBe("bulk-1");
    expect(writes[0]?.deferred.waitForDrain).toBe(false);
    expect(writes[1]?.deferred.frame).toBe("live-1");
    expect(writes[1]?.deferred.waitForDrain).toBe(true);
    expect(capacityChecks).toHaveLength(0);

    writes[0]!.deferred.resolve();
    writes[1]!.deferred.resolve();
    await Promise.all([p1, p2]);
  });

  test("Lane 0 jumps ahead of queued Lane 1 while a frame is in flight, preserving strict FIFO within each lane", async () => {
    const { controller, writes } = createHarness();
    const mobile = createFakeSocket("mobile");
    controller.bind(mobile, true);
    expect(controller.isBound(mobile)).toBe(true);

    // First frame starts pumping synchronously with waitForDrain: true.
    const pBulkInFlight = controller.send(
      mobile,
      "bulk-0:providers",
      500,
      false,
      sessionMsg("get_providers_snapshot_response"),
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.deferred.frame).toBe("bulk-0:providers");
    expect(writes[0]?.deferred.waitForDrain).toBe(true);

    // Queue multiple Lane 1 frames and then multiple Lane 0 frames (including binary) while frame 0 is in flight.
    const pCatalog = controller.send(
      mobile,
      "bulk-1:catalog",
      400,
      true,
      sessionMsg("plugin.catalog.get.response"),
    );
    const pUsageUpdate = controller.send(
      mobile,
      "bulk-2:usage-update",
      300,
      true,
      sessionMsg("usage.list_reports.update"),
    );
    const pUsageResp = controller.send(
      mobile,
      "bulk-3:usage-response",
      200,
      true,
      sessionMsg("usage.list_reports.response"),
    );

    const pTimeline = controller.send(
      mobile,
      "live-1:timeline",
      120,
      true,
      sessionMsg("fetch_agent_timeline_response"),
    );
    const pStream = controller.send(mobile, "live-2:stream", 80, false, sessionMsg("agent_stream"));
    const binaryFrame = new Uint8Array([0x38, 1, 2, 3]);
    const pBinary = controller.send(mobile, binaryFrame, binaryFrame.byteLength, true);

    // Still only the active in-flight frame has been handed to sendFrame.
    expect(writes).toHaveLength(1);
    expect(controller.queuedByteLength(mobile)).toBe(400 + 300 + 200 + 120 + 80 + 4);

    // Drain each frame one at a time and record exact wire emission order.
    const emitted: Array<string | Uint8Array> = [];
    for (let step = 0; step < 7; step++) {
      expect(writes).toHaveLength(step + 1);
      const current = writes[step]!;
      expect(current.deferred.waitForDrain).toBe(true);
      emitted.push(current.deferred.frame);
      current.deferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    await Promise.all([
      pBulkInFlight,
      pCatalog,
      pUsageUpdate,
      pUsageResp,
      pTimeline,
      pStream,
      pBinary,
    ]);

    expect(emitted).toEqual([
      "bulk-0:providers",
      // All Lane 0 frames preempted queued Lane 1 in strict FIFO order:
      "live-1:timeline",
      "live-2:stream",
      binaryFrame,
      // Lane 1 drained only after Lane 0 emptied, preserving strict FIFO (.update before .response):
      "bulk-1:catalog",
      "bulk-2:usage-update",
      "bulk-3:usage-response",
    ]);
    expect(controller.queuedByteLength(mobile)).toBe(0);
  });

  test("decrements queuedByteLength BEFORE calling sendFrame so active frame bytes are never double-counted", async () => {
    const queuedObservedInsideSendFrame: number[] = [];
    const pendingResolves: Array<() => void> = [];
    const mobile = createFakeSocket("mobile-accounting");

    let controller!: MobileTransportController<FakeSocket>;
    controller = new MobileTransportController<FakeSocket>({
      ensureCapacity: (ws, bytes) => {
        return (
          ws.bufferedAmount + controller.queuedByteLength(ws) + bytes <=
          MAX_PHYSICAL_SOCKET_BUFFERED_BYTES
        );
      },
      sendFrame: (ws, _frame, bytes) => {
        const queuedNow = controller.queuedByteLength(ws);
        queuedObservedInsideSendFrame.push(queuedNow);
        // Simulate sendDirectSocketFrame's own ensureOutboundCapacity check during sendFrame:
        // must never double-count the active frame's `bytes`!
        expect(ws.bufferedAmount + queuedNow + bytes).toBeLessThanOrEqual(
          MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
        );
        return new Promise<void>((resolve) => {
          pendingResolves.push(resolve);
        });
      },
    });
    controller.bind(mobile, true);

    const thirtyMiB = 30 * 1024 * 1024;
    const p1 = controller.send(mobile, "f1", thirtyMiB, true, sessionMsg("agent_stream"));
    // Active frame 1 was decremented before sendFrame ran -> queuedByteLength is 0.
    expect(queuedObservedInsideSendFrame).toEqual([0]);
    expect(controller.queuedByteLength(mobile)).toBe(0);

    // Physical socket now holds frame 1's 30 MiB while frame 2 (30 MiB) is enqueued (30 + 30 = 60 <= 64 MiB).
    mobile.bufferedAmount = thirtyMiB;
    const p2 = controller.send(mobile, "f2", thirtyMiB, true, sessionMsg("agent_stream"));
    expect(controller.queuedByteLength(mobile)).toBe(thirtyMiB);

    // Complete frame 1 even while physical bufferedAmount is still 30 MiB:
    // frame 2's 30 MiB is decremented BEFORE sendFrame, so 30 (physical) + 0 (queued) + 30 (active) = 60 <= 64 MiB!
    pendingResolves[0]!();
    await p1;
    expect(queuedObservedInsideSendFrame).toEqual([0, 0]);
    expect(controller.queuedByteLength(mobile)).toBe(0);

    mobile.bufferedAmount = 0;
    pendingResolves[1]!();
    await p2;
  });

  test("enforces enqueue capacity at high-water mark while preserving Logical message too large", async () => {
    const { controller, writes, getHighWaterTriggers } = createHarness();
    const mobile = createFakeSocket("mobile-cap");
    controller.bind(mobile, true);

    // Oversized logical message (> 100 MiB) rejects with exact error without tripping high-water close.
    await expect(
      controller.send(
        mobile,
        "huge",
        MAX_WEBSOCKET_MESSAGE_BYTES + 1,
        true,
        sessionMsg("fetch_agent_timeline_response"),
      ),
    ).rejects.toThrow("Logical message too large");
    expect(getHighWaterTriggers()).toBe(0);
    expect(controller.isBound(mobile)).toBe(true);

    // Fill queue while first frame is in flight until high-water mark trips.
    const p1 = controller.send(mobile, "f1", 1024, true, sessionMsg("agent_stream"));
    mobile.bufferedAmount = 40 * 1024 * 1024;
    const p2 = controller.send(
      mobile,
      "f2",
      20 * 1024 * 1024,
      true,
      sessionMsg("get_providers_snapshot_response"),
    );
    expect(controller.queuedByteLength(mobile)).toBe(20 * 1024 * 1024);

    // Next 10 MiB pushes 40 + 20 + 10 = 70 MiB > 64 MiB -> closes socket and rejects both new and pending sends.
    const p3 = controller.send(mobile, "f3", 10 * 1024 * 1024, true, sessionMsg("agent_stream"));
    await expect(p3).rejects.toThrow("Source is closed");
    await expect(p1).rejects.toThrow("High water mark exceeded");
    await expect(p2).rejects.toThrow("High water mark exceeded");
    expect(getHighWaterTriggers()).toBe(1);
    expect(controller.isBound(mobile)).toBe(false);
    expect(controller.queuedByteLength(mobile)).toBe(0);

    // Resolving the abandoned underlying write must not trigger unhandled errors or resume pumping.
    writes[0]!.deferred.resolve();
    await Promise.resolve();
    expect(writes).toHaveLength(1);
  });

  test("detach clears both lanes and rejects active and queued awaited sends without unhandled rejections", async () => {
    const { controller, writes } = createHarness();
    const mobile = createFakeSocket("mobile-detach");
    controller.bind(mobile, true);

    const pActive = controller.send(mobile, "active", 100, true, sessionMsg("agent_stream"));
    const pLane0 = controller.send(mobile, "lane0", 100, true, sessionMsg("agent_stream"));
    const pLane1 = controller.send(
      mobile,
      "lane1",
      100,
      true,
      sessionMsg("plugin.catalog.get.response"),
    );

    const disconnectErr = new Error("socket closed");
    controller.detach(mobile, disconnectErr);

    expect(controller.isBound(mobile)).toBe(false);
    expect(controller.queuedByteLength(mobile)).toBe(0);

    await expect(pActive).rejects.toBe(disconnectErr);
    await expect(pLane0).rejects.toBe(disconnectErr);
    await expect(pLane1).rejects.toBe(disconnectErr);

    // Late rejection from the underlying physical write must be swallowed cleanly without unhandledRejection.
    const unhandled = vi.fn();
    process.once("unhandledRejection", unhandled);
    writes[0]!.deferred.reject(new Error("late transport error"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });

  test("binding is immutable per socket lifetime and ignores closed sockets", () => {
    const { controller } = createHarness();
    const closed = createFakeSocket("closed", { readyState: 3 });
    controller.bind(closed, true);
    expect(controller.isBound(closed)).toBe(false);

    const mobile = createFakeSocket("mobile-immutable");
    controller.bind(mobile, true);
    expect(controller.isBound(mobile)).toBe(true);
    // Repeated bind(ws, false) never unbinds an already-bound mobile socket.
    controller.bind(mobile, false);
    expect(controller.isBound(mobile)).toBe(true);
  });
});
