import { describe, expect, it, vi } from "vitest";
import { BinaryStreamMuxOpcode } from "@getpaseo/protocol/binary-frames/stream-mux";
import { PluginFrameOpcode } from "@getpaseo/protocol/binary-frames/plugin";
import {
  buildDesktopDaemonTransportUrl,
  createDesktopDaemonTransportFactory,
  createDesktopMessagePortTransportFactory,
} from "./desktop-daemon-transport";
import {
  createMessagePortLocalTransportRpc,
  type LocalTransportPortClientMessage,
  type LocalTransportPortServerMessage,
  type MessagePortLike,
} from "./local-daemon-transport-rpc";
import { createFakeLocalDaemonTransportRpc } from "./test-local-daemon-transport-rpc";

const LOCAL_URL = "paseo+desktop://socket?path=%2Ftmp%2Fpaseo.sock";

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
}

interface RecordedPortPost {
  readonly message: unknown;
  readonly transfer: readonly Transferable[] | undefined;
}

class FakeMessagePort implements MessagePortLike {
  private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();
  readonly posted: RecordedPortPost[] = [];
  started = false;
  closed = false;

  postMessage(message: unknown, transfer?: Transferable[]): void {
    this.posted.push({ message, transfer });
  }

  addEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.listeners.delete(listener);
  }

  start(): void {
    this.started = true;
  }

  close(): void {
    this.closed = true;
  }

  deliverFromMain(message: LocalTransportPortServerMessage): void {
    const event = { data: message } as MessageEvent<unknown>;
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

describe("desktop-daemon-transport", () => {
  it("uses the main-process event as readiness when it races registration", async () => {
    const rpc = createFakeLocalDaemonTransportRpc();
    const cleanup = vi.fn();
    const transportFactory = createDesktopDaemonTransportFactory(rpc);
    expect(transportFactory).not.toBeNull();

    const transport = transportFactory!({ url: LOCAL_URL });

    const onOpen = vi.fn();
    transport.onOpen(onOpen);

    rpc.resolveListen(cleanup);
    await Promise.resolve();

    const sessionId = rpc.openCalls[0]?.sessionId ?? "";
    expect(sessionId).not.toBe("");
    rpc.emitEvent({ sessionId, kind: "open" });
    expect(onOpen).toHaveBeenCalledTimes(1);

    rpc.resolveRegistration();
    await Promise.resolve();

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("does not start a session when listener setup finishes after close", async () => {
    const rpc = createFakeLocalDaemonTransportRpc();
    const cleanup = vi.fn();

    const transportFactory = createDesktopDaemonTransportFactory(rpc);
    expect(transportFactory).not.toBeNull();

    const transport = transportFactory!({ url: LOCAL_URL });

    transport.close();

    rpc.resolveListen(cleanup);
    await Promise.resolve();
    await Promise.resolve();

    expect(rpc.openCalls).toHaveLength(0);
    expect(rpc.closedSessions).toHaveLength(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("cancels a registered session while readiness is pending", async () => {
    const rpc = createFakeLocalDaemonTransportRpc();
    const transportFactory = createDesktopDaemonTransportFactory(rpc);
    expect(transportFactory).not.toBeNull();

    const transport = transportFactory!({ url: LOCAL_URL });
    rpc.resolveListen(vi.fn());
    await Promise.resolve();

    const sessionId = rpc.openCalls[0]?.sessionId ?? "";
    expect(sessionId).not.toBe("");

    transport.close();

    expect(rpc.closedSessions).toEqual([sessionId]);
  });

  it("passes Remote SSH parameters to the desktop transport bridge", async () => {
    const rpc = createFakeLocalDaemonTransportRpc();
    const transportFactory = createDesktopDaemonTransportFactory(rpc);
    expect(transportFactory).not.toBeNull();

    const url = buildDesktopDaemonTransportUrl({
      transportType: "ssh",
      host: "deploy@example.com",
      sshPort: 2222,
      daemonPort: 7777,
    });
    transportFactory!({ url });
    rpc.resolveListen(vi.fn());
    await Promise.resolve();

    expect(rpc.openCalls).toHaveLength(1);
    expect(rpc.openCalls[0]?.target).toEqual({
      transportType: "ssh",
      host: "deploy@example.com",
      sshPort: 2222,
      daemonPort: 7777,
    });
  });

  it.each([0, 65536])("rejects an out-of-range Remote SSH port (%s)", (sshPort) => {
    const transportFactory = createDesktopDaemonTransportFactory(
      createFakeLocalDaemonTransportRpc(),
    );
    expect(transportFactory).not.toBeNull();

    const url = buildDesktopDaemonTransportUrl({
      transportType: "ssh",
      host: "deploy@example.com",
      sshPort,
    });

    expect(() => transportFactory!({ url })).toThrow("Invalid SSH transport target");
  });

  it("transfers binary plugin (0x20-0x2f) and stream (0x38-0x39) ArrayBuffers over MessagePort with 0 base64 and sends credit acks", async () => {
    const port = new FakeMessagePort();
    const rpc = createMessagePortLocalTransportRpc({
      getPort: async () => port,
      creditReplenishThresholdBytes: 16,
    });
    const transportFactory = createDesktopDaemonTransportFactory(rpc);
    const transport = transportFactory!({ url: LOCAL_URL });

    const received: Array<{ data: unknown; isBinary: boolean }> = [];
    transport.onMessage((data, isBinary) => {
      received.push({ data, isBinary });
    });

    // Wait for async port acquisition + open post.
    await flushMicrotasks();

    expect(port.started).toBe(true);
    const openPost = port.posted[0]?.message as LocalTransportPortClientMessage;
    expect(openPost.kind).toBe("open");
    const sessionId = openPost.sessionId;

    // Main signals open -> transport sends raw binary plugin frame as transferable ArrayBuffer.
    port.deliverFromMain({ kind: "open", sessionId });
    const pluginBytes = new Uint8Array([PluginFrameOpcode.Input, 2, 0x70, 0x31, 0x00, 0xff, 0xab]);
    transport.send(pluginBytes);
    await flushMicrotasks();

    const sendPost = port.posted.find(
      (entry) => (entry.message as LocalTransportPortClientMessage).kind === "send",
    );
    expect(sendPost).not.toBeUndefined();
    const sendMsg = sendPost!.message as Extract<LocalTransportPortClientMessage, { kind: "send" }>;
    if (!("binary" in sendMsg)) {
      throw new Error("Expected binary send over MessagePort");
    }
    expect(sendMsg.binary).toBeInstanceOf(ArrayBuffer);
    expect(sendPost!.transfer).toEqual([sendMsg.binary]);
    expect(Array.from(new Uint8Array(sendMsg.binary))).toEqual(Array.from(pluginBytes));

    // Main delivers a 20-byte binary stream frame (0x38) -> delivered directly as Uint8Array + triggers credit ack.
    const streamPayload = new Uint8Array(20);
    streamPayload[0] = BinaryStreamMuxOpcode.AgentStream;
    streamPayload[1] = 1;
    streamPayload[19] = 0x7f;
    port.deliverFromMain({
      kind: "message",
      sessionId,
      binary: streamPayload.buffer.slice(0),
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.isBinary).toBe(true);
    expect(received[0]?.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(received[0]!.data as Uint8Array)).toEqual(Array.from(streamPayload));

    const creditPosts = port.posted
      .map((entry) => entry.message as LocalTransportPortClientMessage)
      .filter((msg) => msg.kind === "credit");
    expect(creditPosts).toEqual([{ kind: "credit", sessionId, bytes: 20 }]);

    transport.close();
    await Promise.resolve();
    expect(
      port.posted.some((entry) => {
        const msg = entry.message as LocalTransportPortClientMessage;
        return msg.kind === "close" && msg.sessionId === sessionId;
      }),
    ).toBe(true);
  });

  it("supports Worker-ready MessagePort transport factories and binary frame consumers without DOM globals", async () => {
    const port = new FakeMessagePort();
    const intercepted: Array<{ sessionId: string; opcode: number; length: number }> = [];
    const rpc = createMessagePortLocalTransportRpc({
      getPort: async () => port,
    });
    const unintercept = rpc.attachBinaryFrameConsumer!((sessionId, bytes) => {
      intercepted.push({ sessionId, opcode: bytes[0] ?? 0, length: bytes.byteLength });
      return bytes[0] === BinaryStreamMuxOpcode.AgentStream;
    });

    const factory = createDesktopDaemonTransportFactory(rpc);
    const transport = factory!({ url: LOCAL_URL });
    const mainThreadReceived: unknown[] = [];
    transport.onMessage((data) => {
      mainThreadReceived.push(data);
    });

    await flushMicrotasks();
    const firstOpen = port.posted[0]?.message as LocalTransportPortClientMessage | undefined;
    expect(firstOpen?.kind).toBe("open");
    const sessionId = firstOpen!.sessionId;
    port.deliverFromMain({ kind: "open", sessionId });

    const streamBytes = new Uint8Array([BinaryStreamMuxOpcode.AgentStream, 1, 0, 0]);
    port.deliverFromMain({ kind: "message", sessionId, binary: streamBytes.buffer.slice(0) });

    const pluginBytes = new Uint8Array([PluginFrameOpcode.Event, 1, 0x61]);
    port.deliverFromMain({ kind: "message", sessionId, binary: pluginBytes.buffer.slice(0) });

    // Stream frame was consumed by binary consumer; plugin frame continued to transport.onMessage.
    expect(intercepted).toEqual([
      { sessionId, opcode: BinaryStreamMuxOpcode.AgentStream, length: 4 },
      { sessionId, opcode: PluginFrameOpcode.Event, length: 3 },
    ]);
    expect(mainThreadReceived).toHaveLength(1);
    expect(Array.from(mainThreadReceived[0] as Uint8Array)).toEqual(Array.from(pluginBytes));

    unintercept();
    transport.close();

    // Direct Worker factory helper binds cleanly to a standalone MessagePortLike.
    const workerPort = new FakeMessagePort();
    const workerFactory = createDesktopMessagePortTransportFactory(workerPort);
    const workerTransport = workerFactory({ url: LOCAL_URL });
    await flushMicrotasks();
    expect(workerPort.started).toBe(true);
    const workerFirstPost = workerPort.posted[0]?.message as
      | LocalTransportPortClientMessage
      | undefined;
    expect(workerFirstPost?.kind).toBe("open");
    workerTransport.close();
  });
});
