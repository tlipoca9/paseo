import { Console } from "node:console";
import * as nodeConsole from "node:console";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";
import { Writable } from "node:stream";
import * as nodeTimers from "node:timers";
import { types } from "node:util";
import vm from "node:vm";
import * as pluginSharedRuntime from "@getpaseo/plugin";
import * as pluginServerRuntime from "@getpaseo/plugin/server";
import type { PluginServerContribution } from "@getpaseo/plugin/server";
import * as zod from "zod";
import { loadAcpRuntime, loadProviderRuntime, loadUsageRuntime } from "./host-runtime-loaders.js";
import { isPluginClientOnlySdkSpecifier } from "./plugin-sdk-specifiers.js";

export const COMPARTMENT_SCRIPT_FILENAME = "paseo-plugin-server.cjs";

const hostRequire = createRequire(import.meta.url);
let crossRealmInstanceChecksInstalled = false;

function installCrossRealmInstanceCheck(
  ctor: abstract new (...args: never[]) => unknown,
  predicate: (value: unknown) => boolean,
): void {
  const defaultHasInstance = Function.prototype[Symbol.hasInstance];
  Object.defineProperty(ctor, Symbol.hasInstance, {
    configurable: true,
    value(this: unknown, value: unknown): boolean {
      if (this === ctor) {
        return predicate(value) || defaultHasInstance.call(this, value);
      }
      return defaultHasInstance.call(this, value);
    },
  });
}

/**
 * Host modules injected into compartments (notably Zod v4's `parseAsync` and `z.date`/`z.map`/
 * `z.set`) use `instanceof` against host built-ins, while `async` functions and literals inside a
 * `vm.Context` construct values from that compartment's own intrinsics. Bridging `Symbol.hasInstance`
 * on the host constructors preserves per-compartment prototype isolation while letting cross-realm
 * native built-ins pass host `instanceof` checks.
 */
function ensureCrossRealmHostInstanceChecks(): void {
  if (crossRealmInstanceChecksInstalled) return;
  crossRealmInstanceChecksInstalled = true;
  installCrossRealmInstanceCheck(Promise, types.isPromise);
  installCrossRealmInstanceCheck(Date, types.isDate);
  installCrossRealmInstanceCheck(Map, types.isMap);
  installCrossRealmInstanceCheck(Set, types.isSet);
  installCrossRealmInstanceCheck(RegExp, types.isRegExp);
  installCrossRealmInstanceCheck(Error, types.isNativeError);
}

export type CompartmentLogStream = "stdout" | "stderr";

export interface PluginCompartmentOptions {
  pluginId: string;
  pluginDirectory: string;
  onLog: (stream: CompartmentLogStream, chunk: Uint8Array | string) => void;
  onExit?: (code: number) => void;
  onRawSend?: (message: unknown) => void;
  onUncaughtError?: (error: unknown) => void;
  runInScope?: <T>(fn: () => T) => T;
}

export class CompartmentExitError extends Error {
  readonly exitCode: number;

  constructor(exitCode: number) {
    super(`Plugin compartment exited with code ${exitCode}`);
    this.name = "CompartmentExitError";
    this.exitCode = exitCode;
  }
}

interface TrackedProcessListener {
  event: string | symbol;
  original: (...args: unknown[]) => void;
  wrapped: (...args: unknown[]) => void;
}

function createLogWritable(
  stream: CompartmentLogStream,
  onLog: (stream: CompartmentLogStream, chunk: Uint8Array | string) => void,
): Writable {
  return new Writable({
    decodeStrings: false,
    write(chunk: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      if (typeof chunk === "string") {
        onLog(stream, chunk);
      } else if (chunk instanceof Uint8Array) {
        onLog(stream, chunk);
      } else {
        onLog(stream, Buffer.from(String(chunk), encoding));
      }
      callback();
    },
  });
}

function describeCompartmentError(error: unknown): string {
  if (error instanceof Error || types.isNativeError(error)) {
    return error.stack ?? error.message;
  }
  return String(error);
}

function isModuleNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "MODULE_NOT_FOUND" || error.code === "ERR_MODULE_NOT_FOUND";
}

export class PluginCompartment {
  readonly pluginId: string;
  readonly console: Console;
  readonly stdout: Writable;
  readonly stderr: Writable;
  lastBytecodeRejected = false;

  private readonly pluginDirectory: string;
  private readonly onExit?: (code: number) => void;
  private readonly onRawSend?: (message: unknown) => void;
  private readonly onUncaughtError?: (error: unknown) => void;
  private readonly runInScope: <T>(fn: () => T) => T;
  private readonly timeouts = new Set<ReturnType<typeof setTimeout>>();
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();
  private readonly immediates = new Set<ReturnType<typeof setImmediate>>();
  private readonly processListeners: TrackedProcessListener[] = [];
  private readonly messageListeners = new Set<{
    original: (...args: unknown[]) => void;
    wrapped: (...args: unknown[]) => void;
    once: boolean;
  }>();
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly compartmentProcess: NodeJS.Process;
  private readonly compartmentTimers: Record<string, unknown>;
  private readonly compartmentConsoleModule: Record<string, unknown>;
  private readonly context: vm.Context;
  private readonly pluginRequire: NodeJS.Require;
  private disposed = false;

  constructor(options: PluginCompartmentOptions) {
    ensureCrossRealmHostInstanceChecks();
    this.pluginId = options.pluginId;
    this.pluginDirectory = options.pluginDirectory;
    this.onExit = options.onExit;
    this.onRawSend = options.onRawSend;
    this.onUncaughtError = options.onUncaughtError;
    this.runInScope = options.runInScope ?? ((fn) => fn());
    this.stdout = createLogWritable("stdout", options.onLog);
    this.stderr = createLogWritable("stderr", options.onLog);
    this.console = new Console({
      stdout: this.stdout,
      stderr: this.stderr,
      colorMode: false,
    });
    this.processEnv = { ...process.env };
    this.pluginRequire = createRequire(path.join(this.pluginDirectory, "package.json"));
    this.compartmentProcess = this.createProcessProxy();
    this.compartmentTimers = this.createTimersModule();
    this.compartmentConsoleModule = {
      ...nodeConsole,
      log: this.console.log.bind(this.console),
      info: this.console.info.bind(this.console),
      warn: this.console.warn.bind(this.console),
      error: this.console.error.bind(this.console),
      debug: this.console.debug.bind(this.console),
      dir: this.console.dir.bind(this.console),
      table: this.console.table.bind(this.console),
      trace: this.console.trace.bind(this.console),
      time: this.console.time.bind(this.console),
      timeEnd: this.console.timeEnd.bind(this.console),
      timeLog: this.console.timeLog.bind(this.console),
      assert: this.console.assert.bind(this.console),
      clear: this.console.clear.bind(this.console),
      count: this.console.count.bind(this.console),
      countReset: this.console.countReset.bind(this.console),
      group: this.console.group.bind(this.console),
      groupCollapsed: this.console.groupCollapsed.bind(this.console),
      groupEnd: this.console.groupEnd.bind(this.console),
      Console: nodeConsole.Console,
    };
    this.context = this.createSandboxContext();
  }

  activeTimerCount(): number {
    return this.timeouts.size + this.intervals.size + this.immediates.size;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  evaluate(bundle: string, serverBytecode?: Uint8Array | null): PluginServerContribution {
    if (this.disposed) {
      throw new Error(`Plugin compartment is disposed: ${this.pluginId}`);
    }
    const scriptOptions: vm.ScriptOptions = {
      filename: COMPARTMENT_SCRIPT_FILENAME,
    };
    if (serverBytecode && serverBytecode.byteLength > 0) {
      scriptOptions.cachedData = Buffer.from(
        serverBytecode.buffer,
        serverBytecode.byteOffset,
        serverBytecode.byteLength,
      );
    }
    const script = new vm.Script(bundle, scriptOptions);
    this.lastBytecodeRejected = Boolean(script.cachedDataRejected);

    const factory: unknown = this.runInScope(() => script.runInContext(this.context));
    if (typeof factory !== "function") {
      throw new Error("Plugin server bundle is not executable");
    }
    const exports: unknown = this.runInScope(() => factory(this.runtimeRequire));
    const setup: unknown =
      exports !== null && typeof exports === "object" ? Reflect.get(exports, "default") : undefined;
    if (typeof setup !== "function") {
      throw new Error("Plugin server bundle must default export a function");
    }
    return setup as PluginServerContribution;
  }

  emitProcessMessage(message: unknown): void {
    if (this.disposed || this.messageListeners.size === 0) return;
    for (const entry of Array.from(this.messageListeners)) {
      if (entry.once) this.messageListeners.delete(entry);
      entry.wrapped(message);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const handle of this.timeouts) clearTimeout(handle);
    this.timeouts.clear();
    for (const handle of this.intervals) clearInterval(handle);
    this.intervals.clear();
    for (const handle of this.immediates) clearImmediate(handle);
    this.immediates.clear();
    for (const entry of this.processListeners) {
      process.removeListener(entry.event, entry.wrapped);
    }
    this.processListeners.length = 0;
    this.messageListeners.clear();
    this.stdout.end();
    this.stderr.end();
  }

  private readonly runtimeRequire = (name: string): unknown => {
    if (isPluginClientOnlySdkSpecifier(name)) {
      throw new Error(`${name} is available only in plugin client code`);
    }
    if (name === "@getpaseo/plugin") return pluginSharedRuntime;
    if (name === "@getpaseo/plugin/server") return pluginServerRuntime;
    if (name === "@getpaseo/plugin/server/provider") return loadProviderRuntime();
    if (name === "@getpaseo/plugin/server/acp") return loadAcpRuntime();
    if (name === "@getpaseo/plugin/server/usage") return loadUsageRuntime();
    if (name === "zod") return zod;
    if (name === "@getpaseo/plugin/client/host") {
      throw new Error(`${name} is private to the app host`);
    }
    if (name === "process" || name === "node:process") return this.compartmentProcess;
    if (name === "console" || name === "node:console") return this.compartmentConsoleModule;
    if (name === "timers" || name === "node:timers") return this.compartmentTimers;
    if (isBuiltin(name)) return hostRequire(name);
    try {
      return this.pluginRequire(name);
    } catch (error) {
      if (isModuleNotFoundError(error)) {
        return hostRequire(name);
      }
      throw error;
    }
  };

  private invokeCallback(callback: (...args: unknown[]) => unknown, args: unknown[]): void {
    if (this.disposed) return;
    try {
      this.runInScope(() => callback(...args));
    } catch (error) {
      if (error instanceof CompartmentExitError) return;
      if (this.onUncaughtError) {
        this.onUncaughtError(error);
        return;
      }
      this.console.error(describeCompartmentError(error));
    }
  }

  private readonly trackedSetTimeout = (
    callback: (...args: unknown[]) => unknown,
    delay?: number,
    ...args: unknown[]
  ): ReturnType<typeof setTimeout> => {
    const handle = setTimeout(() => {
      this.timeouts.delete(handle);
      this.invokeCallback(callback, args);
    }, delay);
    if (this.disposed) {
      clearTimeout(handle);
      return handle;
    }
    this.timeouts.add(handle);
    return handle;
  };

  private readonly trackedClearTimeout = (handle?: ReturnType<typeof setTimeout>): void => {
    if (handle === undefined) return;
    this.timeouts.delete(handle);
    clearTimeout(handle);
  };

  private readonly trackedSetInterval = (
    callback: (...args: unknown[]) => unknown,
    delay?: number,
    ...args: unknown[]
  ): ReturnType<typeof setInterval> => {
    const handle = setInterval(() => {
      this.invokeCallback(callback, args);
    }, delay);
    if (this.disposed) {
      clearInterval(handle);
      return handle;
    }
    this.intervals.add(handle);
    return handle;
  };

  private readonly trackedClearInterval = (handle?: ReturnType<typeof setInterval>): void => {
    if (handle === undefined) return;
    this.intervals.delete(handle);
    clearInterval(handle);
  };

  private readonly trackedSetImmediate = (
    callback: (...args: unknown[]) => unknown,
    ...args: unknown[]
  ): ReturnType<typeof setImmediate> => {
    const handle = setImmediate(() => {
      this.immediates.delete(handle);
      this.invokeCallback(callback, args);
    });
    if (this.disposed) {
      clearImmediate(handle);
      return handle;
    }
    this.immediates.add(handle);
    return handle;
  };

  private readonly trackedClearImmediate = (handle?: ReturnType<typeof setImmediate>): void => {
    if (handle === undefined) return;
    this.immediates.delete(handle);
    clearImmediate(handle);
  };

  private readonly trackedQueueMicrotask = (callback: () => void): void => {
    queueMicrotask(() => {
      this.invokeCallback(callback, []);
    });
  };

  private createTimersModule(): Record<string, unknown> {
    return {
      ...nodeTimers,
      setTimeout: this.trackedSetTimeout,
      clearTimeout: this.trackedClearTimeout,
      setInterval: this.trackedSetInterval,
      clearInterval: this.trackedClearInterval,
      setImmediate: this.trackedSetImmediate,
      clearImmediate: this.trackedClearImmediate,
    };
  }

  private createProcessProxy(): NodeJS.Process {
    const addTrackedListener = (
      once: boolean,
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ): NodeJS.Process => {
      if (event === "message") {
        const wrapped = (...args: unknown[]) => this.invokeCallback(listener, args);
        this.messageListeners.add({ original: listener, wrapped, once });
        return this.compartmentProcess;
      }
      const wrapped = (...args: unknown[]) => {
        if (once) {
          const index = this.processListeners.findIndex((item) => item.wrapped === wrapped);
          if (index !== -1) this.processListeners.splice(index, 1);
        }
        this.invokeCallback(listener, args);
      };
      this.processListeners.push({ event, original: listener, wrapped });
      if (once) process.once(event, wrapped);
      else process.on(event, wrapped);
      return this.compartmentProcess;
    };

    const removeTrackedListener = (
      event: string | symbol,
      listener?: (...args: unknown[]) => void,
    ): NodeJS.Process => {
      if (event === "message") {
        for (const entry of this.messageListeners) {
          if (listener === undefined || entry.original === listener) {
            this.messageListeners.delete(entry);
          }
        }
        return this.compartmentProcess;
      }
      for (let index = this.processListeners.length - 1; index >= 0; index -= 1) {
        const entry = this.processListeners[index]!;
        if (entry.event !== event) continue;
        if (listener !== undefined && entry.original !== listener) continue;
        process.removeListener(entry.event, entry.wrapped);
        this.processListeners.splice(index, 1);
      }
      return this.compartmentProcess;
    };

    const rawSend = this.onRawSend
      ? (message: unknown): boolean => {
          this.onRawSend?.(message);
          return true;
        }
      : undefined;

    return new Proxy(process, {
      get: (target, property, receiver) => {
        if (property === "stdout") return this.stdout;
        if (property === "stderr") return this.stderr;
        if (property === "env") return this.processEnv;
        if (property === "send") return rawSend;
        if (property === "exit") {
          return (code = 0): never => {
            const numericCode = typeof code === "number" ? code : 0;
            this.onExit?.(numericCode);
            throw new CompartmentExitError(numericCode);
          };
        }
        if (property === "nextTick") {
          return (callback: (...args: unknown[]) => unknown, ...args: unknown[]): void => {
            process.nextTick(() => this.invokeCallback(callback, args));
          };
        }
        if (property === "on" || property === "addListener") {
          return (event: string | symbol, listener: (...args: unknown[]) => void) =>
            addTrackedListener(false, event, listener);
        }
        if (property === "once") {
          return (event: string | symbol, listener: (...args: unknown[]) => void) =>
            addTrackedListener(true, event, listener);
        }
        if (property === "off" || property === "removeListener") {
          return (event: string | symbol, listener: (...args: unknown[]) => void) =>
            removeTrackedListener(event, listener);
        }
        if (property === "removeAllListeners") {
          return (event?: string | symbol) => {
            if (event !== undefined) return removeTrackedListener(event);
            for (const entry of this.processListeners) {
              process.removeListener(entry.event, entry.wrapped);
            }
            this.processListeners.length = 0;
            this.messageListeners.clear();
            return this.compartmentProcess;
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value === "function") {
          return (value as (...args: unknown[]) => unknown).bind(target);
        }
        return value;
      },
    });
  }

  private createSandboxContext(): vm.Context {
    // Share host binary/Web platform constructors so Uint8Array/Buffer frames pass host instanceof
    // checks with zero copies while keeping Object/Array/Promise/Function isolated per vm.Context.
    const sandbox: Record<string, unknown> = {
      console: this.console,
      process: this.compartmentProcess,
      setTimeout: this.trackedSetTimeout,
      clearTimeout: this.trackedClearTimeout,
      setInterval: this.trackedSetInterval,
      clearInterval: this.trackedClearInterval,
      setImmediate: this.trackedSetImmediate,
      clearImmediate: this.trackedClearImmediate,
      queueMicrotask: this.trackedQueueMicrotask,
      Buffer,
      Uint8Array,
      Int8Array,
      Uint8ClampedArray,
      Int16Array,
      Uint16Array,
      Int32Array,
      Uint32Array,
      Float32Array,
      Float64Array,
      BigInt64Array,
      BigUint64Array,
      ArrayBuffer,
      SharedArrayBuffer,
      DataView,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Event,
      EventTarget,
      MessageChannel,
      MessagePort,
      Blob,
      File,
      FormData,
      Headers,
      Request,
      Response,
      fetch,
      WebSocket: globalThis.WebSocket,
      ReadableStream,
      WritableStream,
      TransformStream,
      ByteLengthQueuingStrategy,
      CountQueuingStrategy,
      CompressionStream,
      DecompressionStream,
      atob,
      btoa,
      structuredClone,
      crypto: globalThis.crypto,
      performance: globalThis.performance,
      DOMException,
    };

    const context = vm.createContext(sandbox, {
      name: `paseo-plugin:${this.pluginId}`,
    });
    sandbox.global = context;
    sandbox.self = context;
    return context;
  }
}
