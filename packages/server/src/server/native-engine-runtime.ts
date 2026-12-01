import {
  NativeWorkspaceEngine,
  tryLoadNativeEngineAddon,
  type NativeEngineAddon,
} from "@getpaseo/native-engine";

export interface NativeEngineCapabilityOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export interface CreateNativeEngineOptions extends NativeEngineCapabilityOptions {
  defaultCoalesceWindowMs?: number;
}

export function isNativeEngineDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PASEO_DISABLE_NATIVE_ENGINE?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function tryResolveNativeEngineAddon(
  options: NativeEngineCapabilityOptions = {},
): NativeEngineAddon | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return null;
  }
  if (isNativeEngineDisabled(options.env)) {
    return null;
  }
  const loaded = tryLoadNativeEngineAddon({ platform });
  if (!loaded.ok) {
    return null;
  }
  return loaded.addon;
}

export function tryCreateNativeWorkspaceEngine(
  options: CreateNativeEngineOptions = {},
): NativeWorkspaceEngine | null {
  const addon = tryResolveNativeEngineAddon(options);
  if (!addon) {
    return null;
  }
  return new NativeWorkspaceEngine({
    addon,
    defaultCoalesceWindowMs: options.defaultCoalesceWindowMs,
  });
}
