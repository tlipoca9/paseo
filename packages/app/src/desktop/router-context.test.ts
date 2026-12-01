import { describe, expect, it } from "vitest";
import { createDesktopRouterContext } from "./router-context";

describe("createDesktopRouterContext", () => {
  it("normalizes ../app/ glob keys and filters out tests, native-only, and non-route files", () => {
    const context = createDesktopRouterContext({
      eagerModules: {
        "../app/_layout.tsx": { default: "RootLayout" },
      },
      lazyLoaders: {
        "../app/index.tsx": async () => ({ default: "Home" }),
        "../app/settings/index.tsx": async () => ({ default: "Settings" }),
        "../app/settings/index.test.tsx": async () => ({ default: "Test" }),
        "../app/foo.native.tsx": async () => ({ default: "Native" }),
        "../app/bar.ios.tsx": async () => ({ default: "Ios" }),
        "../app/baz.android.tsx": async () => ({ default: "Android" }),
        "../app/+html.tsx": async () => ({ default: "Html" }),
        "../app/+native-intent.tsx": async () => ({ default: "NativeIntent" }),
        "../app/api+api.ts": async () => ({ default: "Api" }),
      },
    });

    expect(context.keys()).toEqual(["./_layout.tsx", "./index.tsx", "./settings/index.tsx"]);
    expect(context("./_layout.tsx")).toEqual({ default: "RootLayout" });
  });

  it("deduplicates concurrent lazy loads and caches resolved route modules synchronously", async () => {
    let calls = 0;
    let resolveRoute: ((mod: Record<string, unknown>) => void) | undefined;
    const context = createDesktopRouterContext({
      eagerModules: {},
      lazyLoaders: {
        "../app/settings/index.tsx": () => {
          calls += 1;
          return new Promise((resolve) => {
            resolveRoute = resolve;
          });
        },
      },
    });

    const first = context("./settings/index.tsx");
    const second = context("./settings/index.tsx");
    expect(first).toBe(second);
    expect(calls).toBe(1);

    const resolvedModule = { default: "SettingsScreen" };
    resolveRoute?.(resolvedModule);
    await expect(first).resolves.toBe(resolvedModule);

    expect(context("./settings/index.tsx")).toBe(resolvedModule);
    expect(calls).toBe(1);
  });

  it("clears failed inflight loads so subsequent navigation can retry", async () => {
    let attempts = 0;
    const context = createDesktopRouterContext({
      eagerModules: {},
      lazyLoaders: {
        "../app/retry.tsx": async () => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error("chunk load failed");
          }
          return { default: "Recovered" };
        },
      },
    });

    await expect(context("./retry.tsx")).rejects.toThrow("chunk load failed");
    await expect(context("./retry.tsx")).resolves.toEqual({ default: "Recovered" });
    expect(attempts).toBe(2);
  });

  it("throws on unknown route keys", () => {
    const context = createDesktopRouterContext({
      eagerModules: {},
      lazyLoaders: {},
    });

    expect(() => context("./missing.tsx")).toThrow("Unknown desktop route module: ./missing.tsx");
  });
});
