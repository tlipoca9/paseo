import type { OpenLocalTransportSessionInput } from "./desktop-daemon";
import type {
  LocalDaemonTransportEvent,
  LocalDaemonTransportRpc,
} from "./local-daemon-transport-rpc";

export interface RecordedSend {
  sessionId: string;
  text?: string;
  binary?: Uint8Array;
}

export interface FakeLocalDaemonTransportRpc extends LocalDaemonTransportRpc {
  readonly openCalls: OpenLocalTransportSessionInput[];
  readonly recordedSends: RecordedSend[];
  readonly closedSessions: string[];
  readonly creditedBytes: Array<{ sessionId: string; bytes: number }>;
  resolveRegistration(): void;
  rejectOpen(error: Error): void;
  resolveListen(cleanup: () => void): void;
  rejectListen(error: Error): void;
  emitEvent(event: LocalDaemonTransportEvent): void;
}

export function createFakeLocalDaemonTransportRpc(): FakeLocalDaemonTransportRpc {
  const openCalls: OpenLocalTransportSessionInput[] = [];
  const recordedSends: RecordedSend[] = [];
  const closedSessions: string[] = [];
  const creditedBytes: Array<{ sessionId: string; bytes: number }> = [];
  let eventHandler: ((event: LocalDaemonTransportEvent) => void) | null = null;
  let resolveRegistrationPromise: (() => void) | null = null;
  let rejectRegistrationPromise: ((error: Error) => void) | null = null;
  let resolveListenPromise: ((cleanup: () => void) => void) | null = null;
  let rejectListenPromise: ((error: Error) => void) | null = null;

  return {
    openCalls,
    recordedSends,
    closedSessions,
    creditedBytes,
    openSession(input) {
      openCalls.push(input);
      return new Promise<void>((resolve, reject) => {
        resolveRegistrationPromise = resolve;
        rejectRegistrationPromise = reject;
      });
    },
    listenToEvents(handler) {
      eventHandler = handler;
      return new Promise<() => void>((resolve, reject) => {
        resolveListenPromise = resolve;
        rejectListenPromise = reject;
      });
    },
    async sendMessage(input) {
      let binary: Uint8Array | undefined;
      if (input.binary instanceof Uint8Array || input.binary instanceof ArrayBuffer) {
        binary = new Uint8Array(input.binary);
      }
      recordedSends.push({
        sessionId: input.sessionId,
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(binary !== undefined ? { binary } : {}),
      });
    },
    async closeSession(sessionId) {
      closedSessions.push(sessionId);
    },
    acknowledgeBytes(sessionId, bytes) {
      creditedBytes.push({ sessionId, bytes });
    },
    resolveRegistration() {
      if (!resolveRegistrationPromise) {
        throw new Error("openSession was not called");
      }
      resolveRegistrationPromise();
    },
    rejectOpen(error) {
      if (!rejectRegistrationPromise) {
        throw new Error("openSession was not called");
      }
      rejectRegistrationPromise(error);
    },
    resolveListen(cleanup) {
      if (!resolveListenPromise) {
        throw new Error("listenToEvents was not called");
      }
      resolveListenPromise(cleanup);
    },
    rejectListen(error) {
      if (!rejectListenPromise) {
        throw new Error("listenToEvents was not called");
      }
      rejectListenPromise(error);
    },
    emitEvent(event) {
      eventHandler?.(event);
    },
  };
}
