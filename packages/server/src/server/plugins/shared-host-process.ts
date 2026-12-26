import { AsyncLocalStorage } from "node:async_hooks";
import { access, realpath } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { types } from "node:util";
import { CompartmentExitError, PluginCompartment } from "./compartment.js";
import { createPluginWorker, type PluginWorkerChannel } from "./plugin-process.js";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";
import { SharedHostFrameChannel } from "./shared-host-channel.js";
import {
  isSharedHostRequest,
  type SharedHostMessage,
  type SharedHostRequest,
} from "./shared-host-protocol.js";

interface ActiveSlot {
  readonly slotId: string;
  readonly pluginId: string;
  readonly compartment: PluginCompartment;
  readonly handlers: Set<(message: PluginProcessRequest) => void>;
  worker: ReturnType<typeof createPluginWorker> | null;
  closed: boolean;
}

function describeError(error: unknown): string {
  return error instanceof Error || types.isNativeError(error) ? error.message : String(error);
}

function computeHostAbiVersion(): string {
  const modules = process.versions.modules ?? "";
  const v8 = process.versions.v8 ?? "";
  const electron = process.versions.electron ?? "";
  return `abi:modules=${modules}:v8=${v8}:electron=${electron}:arch=${process.arch}`;
}

function hasProxyEnvironment(env: NodeJS.ProcessEnv): boolean {
  for (const key of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"] as const) {
    const value = env[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

async function initializeProxyIfConfigured(): Promise<void> {
  if (!hasProxyEnvironment(process.env)) return;
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const bundledProxyPath = path.join(selfDir, "proxy-runtime.mjs");
  const hasBundledProxy = await access(bundledProxyPath).then(
    () => true,
    () => false,
  );
  const targetUrl = hasBundledProxy
    ? pathToFileURL(bundledProxyPath).href
    : new URL("../network/index.js", import.meta.url).href;
  const module = (await import(targetUrl)) as { initializeEnvironmentProxy?: () => void };
  module.initializeEnvironmentProxy?.();
}

export function startSharedPluginHostProcess(): void {
  void initializeProxyIfConfigured().catch(() => undefined);

  const slots = new Map<string, ActiveSlot>();
  const activeSlotStorage = new AsyncLocalStorage<string>();
  let closedByShutdown = false;

  const frameOut = new net.Socket({ fd: 3, readable: false, writable: true });
  const hostChannel = new SharedHostFrameChannel({
    readable: process.stdin,
    writable: frameOut,
    onMessage: (raw) => {
      if (!isSharedHostRequest(raw)) return;
      if (raw.type === "compartment.open") {
        openCompartment(raw);
        return;
      }
      if (raw.type === "compartment.message") {
        deliverMessage(raw);
        return;
      }
      if (raw.type === "compartment.terminate") {
        terminateCompartment(raw.slotId);
        return;
      }
      if (raw.type === "host.shutdown") {
        void shutdownHost();
      }
    },
    onClose: () => {
      // Exit if the daemon dies without sending host.shutdown so no orphan host process lingers.
      if (!closedByShutdown) process.exit(0);
    },
    onError: (error) => {
      if (closedByShutdown) return;
      closedByShutdown = true;
      process.stderr.write(`Shared plugin host channel error: ${describeError(error)}\n`);
      for (const slot of [...slots.values()]) {
        slot.closed = true;
        slots.delete(slot.slotId);
        slot.handlers.clear();
        slot.compartment.dispose();
      }
      hostChannel.close();
      process.stdin.pause();
      process.stdin.destroy();
      frameOut.destroy();
      process.exit(1);
    },
  });

  const sendHost: (
    message: SharedHostMessage,
    callback?: (error: Error | null) => void,
  ) => boolean = hostChannel.send.bind(hostChannel);

  function closeSlot(slot: ActiveSlot, code: number | null, signal: NodeJS.Signals | null): void {
    if (slot.closed) return;
    slot.closed = true;
    slots.delete(slot.slotId);
    slot.handlers.clear();
    slot.compartment.dispose();
    sendHost({
      type: "compartment.closed",
      slotId: slot.slotId,
      code,
      signal,
    });
  }

  function openCompartment(
    message: Extract<SharedHostRequest, { type: "compartment.open" }>,
  ): void {
    const req = message.request as Record<string, unknown>;
    const validInit =
      req !== null &&
      typeof req === "object" &&
      req.type === "initialize" &&
      typeof req.pluginId === "string" &&
      req.pluginId.length > 0 &&
      typeof req.bundle === "string" &&
      typeof req.appVersion === "string" &&
      typeof req.pluginDirectory === "string" &&
      (req.settingsDirectory === undefined || typeof req.settingsDirectory === "string");
    if (!validInit) {
      sendHost({
        type: "compartment.message",
        slotId: message.slotId,
        payload: { type: "fatal", error: "Invalid initialize request" },
      });
      sendHost({
        type: "compartment.closed",
        slotId: message.slotId,
        code: 1,
        signal: null,
      });
      return;
    }

    const init = message.request;
    const handlers = new Set<(request: PluginProcessRequest) => void>();
    let activeSlot!: ActiveSlot;

    const compartment = new PluginCompartment({
      pluginId: message.pluginId,
      pluginDirectory: init.pluginDirectory,
      runInScope: (fn) => activeSlotStorage.run(message.slotId, fn),
      onLog: (stream, chunk) => {
        if (activeSlot?.closed) return;
        sendHost({
          type: "compartment.log",
          slotId: message.slotId,
          stream,
          chunk,
        });
      },
      onExit: (exitCode) => {
        closeSlot(activeSlot, exitCode, null);
      },
      onRawSend: (rawMessage) => {
        if (activeSlot?.closed) return;
        sendHost({
          type: "compartment.message",
          slotId: message.slotId,
          payload: rawMessage as PluginProcessMessage,
        });
      },
      onUncaughtError: (error) => {
        if (activeSlot?.closed) return;
        const text =
          error instanceof Error || types.isNativeError(error)
            ? (error.stack ?? error.message)
            : String(error);
        sendHost({
          type: "compartment.log",
          slotId: message.slotId,
          stream: "stderr",
          chunk: `${text}\n`,
        });
      },
    });

    activeSlot = {
      slotId: message.slotId,
      pluginId: message.pluginId,
      compartment,
      handlers,
      worker: null,
      closed: false,
    };
    slots.set(message.slotId, activeSlot);

    const channel: PluginWorkerChannel = {
      send(payload, callback) {
        if (activeSlot.closed) {
          callback?.(new Error("Plugin compartment is closed"));
          return;
        }
        sendHost({ type: "compartment.message", slotId: message.slotId, payload }, callback);
      },
      onMessage(handler) {
        handlers.add(handler);
        return () => {
          handlers.delete(handler);
        };
      },
      disconnect() {
        closeSlot(activeSlot, 0, null);
      },
    };

    try {
      const contribute = compartment.evaluate(init.bundle, message.serverBytecode);
      activeSlot.worker = createPluginWorker({
        channel,
        contribute: (context) => activeSlotStorage.run(message.slotId, () => contribute(context)),
        onErrorLog: (text, error) => {
          compartment.console.error(text, error);
        },
      });
    } catch (error) {
      if (error instanceof CompartmentExitError) {
        closeSlot(activeSlot, error.exitCode, null);
        return;
      }
      sendHost({
        type: "compartment.message",
        slotId: message.slotId,
        payload: { type: "fatal", error: describeError(error) },
      });
      closeSlot(activeSlot, 1, null);
      return;
    }

    activeSlotStorage.run(message.slotId, () => {
      activeSlot.compartment.emitProcessMessage(init);
      for (const handler of handlers) {
        handler(init);
      }
    });
  }

  function deliverMessage(
    message: Extract<SharedHostRequest, { type: "compartment.message" }>,
  ): void {
    const slot = slots.get(message.slotId);
    if (!slot || slot.closed) return;
    activeSlotStorage.run(slot.slotId, () => {
      slot.compartment.emitProcessMessage(message.payload);
      for (const handler of slot.handlers) {
        handler(message.payload);
      }
    });
  }

  function terminateCompartment(slotId: string): void {
    const slot = slots.get(slotId);
    if (!slot || slot.closed) {
      sendHost({
        type: "compartment.closed",
        slotId,
        code: null,
        signal: "SIGTERM",
      });
      return;
    }
    closeSlot(slot, null, "SIGTERM");
    void slot.worker?.shutdown().catch(() => undefined);
  }

  async function shutdownHost(): Promise<void> {
    if (closedByShutdown) return;
    closedByShutdown = true;
    const active = [...slots.values()];
    await Promise.allSettled(
      active.map(async (slot) => {
        if (slot.worker) {
          await slot.worker.shutdown().catch(() => undefined);
        }
        closeSlot(slot, 0, null);
      }),
    );
    hostChannel.close();
    process.stdin.pause();
    process.stdin.destroy();
    const finished = new Promise<void>((resolve) => {
      if (frameOut.writableFinished || frameOut.destroyed) {
        resolve();
        return;
      }
      frameOut.once("finish", resolve);
      frameOut.once("close", resolve);
    });
    await Promise.race([finished, new Promise<void>((resolve) => setTimeout(resolve, 250))]);
    process.exit(0);
  }

  process.on("uncaughtException", (error) => {
    if (error instanceof CompartmentExitError) return;
    const slotId = activeSlotStorage.getStore();
    if (slotId) {
      const slot = slots.get(slotId);
      if (slot && !slot.closed) {
        const text =
          error instanceof Error || types.isNativeError(error)
            ? (error.stack ?? error.message)
            : String(error);
        sendHost({
          type: "compartment.log",
          slotId,
          stream: "stderr",
          chunk: `${text}\n`,
        });
        closeSlot(slot, 1, null);
        return;
      }
    }
    process.stderr.write(`${describeError(error)}\n`);
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    if (reason instanceof CompartmentExitError) return;
    const slotId = activeSlotStorage.getStore();
    if (slotId) {
      const slot = slots.get(slotId);
      if (slot && !slot.closed) {
        sendHost({
          type: "compartment.log",
          slotId,
          stream: "stderr",
          chunk: `Unhandled rejection: ${describeError(reason)}\n`,
        });
        return;
      }
    }
    process.stderr.write(`Unhandled rejection in shared plugin host: ${describeError(reason)}\n`);
  });

  const isElectron =
    typeof process.versions.electron === "string" && process.versions.electron.length > 0;
  sendHost({
    type: "host.ready",
    pid: process.pid,
    runtimeKind: isElectron ? "electron" : "node",
    nodeVersion: process.versions.node,
    runtimeAbiVersion: computeHostAbiVersion(),
  });
}

function maybeStartAsMainModule(): void {
  const currentEntry = process.argv[1];
  if (!currentEntry) return;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(currentEntry) === selfPath) {
    startSharedPluginHostProcess();
    return;
  }
  void Promise.all([realpath(currentEntry), realpath(selfPath)])
    .then(([resolvedEntry, resolvedSelf]) => {
      if (resolvedEntry === resolvedSelf) {
        startSharedPluginHostProcess();
      }
      return undefined;
    })
    .catch(() => undefined);
}

maybeStartAsMainModule();
