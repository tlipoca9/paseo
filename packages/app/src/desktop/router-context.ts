import type { ComponentProps } from "react";
import type { ExpoRoot } from "expo-router";

export type ExpoRouterContext = ComponentProps<typeof ExpoRoot>["context"];
export type LazyRouteLoader = () => Promise<Record<string, unknown>>;

const IGNORED_ROUTE_SUFFIX =
  /(?:\.(?:test|spec|native|ios|android)|\+(?:api|middleware|html|native-intent))\.[tj]sx?$/;

function normalizeGlobKey(rawKey: string): string {
  return rawKey.replace(/^\.\.\/app\//, "./");
}

function isIncludedDesktopRouteKey(normalizedKey: string): boolean {
  return normalizedKey.startsWith("./") && !IGNORED_ROUTE_SUFFIX.test(normalizedKey);
}

export function createDesktopRouterContext(input: {
  eagerModules: Readonly<Record<string, Record<string, unknown>>>;
  lazyLoaders: Readonly<Record<string, LazyRouteLoader>>;
}): ExpoRouterContext {
  const eagerByKey = new Map<string, Record<string, unknown>>();
  const lazyByKey = new Map<string, LazyRouteLoader>();
  const resolvedCache = new Map<string, Record<string, unknown>>();
  const inflightCache = new Map<string, Promise<Record<string, unknown>>>();

  for (const [rawKey, mod] of Object.entries(input.eagerModules)) {
    const normalized = normalizeGlobKey(rawKey);
    if (isIncludedDesktopRouteKey(normalized)) {
      eagerByKey.set(normalized, mod);
    }
  }

  for (const [rawKey, loader] of Object.entries(input.lazyLoaders)) {
    const normalized = normalizeGlobKey(rawKey);
    if (isIncludedDesktopRouteKey(normalized) && !eagerByKey.has(normalized)) {
      lazyByKey.set(normalized, loader);
    }
  }

  const allKeys = [...eagerByKey.keys(), ...lazyByKey.keys()].sort();

  function loadContextModule(
    key: string,
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    const eager = eagerByKey.get(key);
    if (eager) {
      return eager;
    }

    const cached = resolvedCache.get(key);
    if (cached) {
      return cached;
    }

    const pending = inflightCache.get(key);
    if (pending) {
      return pending;
    }

    const loader = lazyByKey.get(key);
    if (!loader) {
      throw new Error(`Unknown desktop route module: ${key}`);
    }

    const promise = loader().then(
      (mod) => {
        resolvedCache.set(key, mod);
        inflightCache.delete(key);
        return mod;
      },
      (error: unknown) => {
        inflightCache.delete(key);
        throw error;
      },
    );
    inflightCache.set(key, promise);
    return promise;
  }

  const context: ExpoRouterContext = Object.assign(loadContextModule, {
    id: "paseo-desktop-router-context",
    keys: () => [...allKeys],
    resolve: (key: string) => key,
  });

  return context;
}
