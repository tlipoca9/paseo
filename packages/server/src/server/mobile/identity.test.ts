import { describe, expect, test } from "vitest";
import { inferMobileClient } from "./identity.js";

describe("inferMobileClient", () => {
  test("classifies explicit mobile clientType and appKind on frame 1", () => {
    expect(inferMobileClient({ clientType: "mobile" })).toBe(true);
    expect(
      inferMobileClient({
        clientType: "mobile",
        transport: "direct",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15",
      }),
    ).toBe(true);
    expect(
      inferMobileClient({
        clientType: "browser",
        clientInfo: { appKind: "mobile" },
        transport: "direct",
      }),
    ).toBe(true);
  });

  test("never classifies desktop browser_host or paseo://app origin as mobile", () => {
    expect(
      inferMobileClient({
        clientType: "mobile",
        capabilities: { browser_host: { available: true } },
      }),
    ).toBe(false);
    expect(
      inferMobileClient({
        clientType: "mobile",
        origin: "paseo://app",
      }),
    ).toBe(false);
  });

  test("never misclassifies explicit cli, mcp, hub, desktop, or web clients over relay", () => {
    for (const clientType of ["cli", "mcp", "hub"] as const) {
      expect(
        inferMobileClient({
          clientType,
          transport: "relay",
        }),
      ).toBe(false);
    }

    for (const appKind of ["desktop", "web", "hub"] as const) {
      expect(
        inferMobileClient({
          clientType: "browser",
          clientInfo: { appKind },
          transport: "relay",
        }),
      ).toBe(false);
    }
  });

  test("falls back to user-agent classification when clientType is browser without appKind", () => {
    expect(
      inferMobileClient({
        clientType: "browser",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X) Electron/34.0.0",
        transport: "relay",
      }),
    ).toBe(false);

    for (const ua of [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)",
      "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
      "Paseo/1.0 CFNetwork/1498.700.2 Darwin/23.6.0",
      "okhttp/4.12.0",
    ]) {
      expect(
        inferMobileClient({
          clientType: "browser",
          userAgent: ua,
          transport: "direct",
        }),
      ).toBe(true);
    }
  });

  test("uses non-browser relay heuristic only when explicit type/appKind and desktop UA are absent", () => {
    expect(
      inferMobileClient({
        clientType: "browser",
        transport: "relay",
      }),
    ).toBe(true);

    expect(
      inferMobileClient({
        transport: "relay",
        userAgent: "PaseoNative/0.20",
      }),
    ).toBe(true);

    for (const desktopUa of [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/133.0",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      "Mozilla/5.0 Safari/605.1.15",
    ]) {
      expect(
        inferMobileClient({
          clientType: "browser",
          transport: "relay",
          userAgent: desktopUa,
        }),
      ).toBe(false);
    }

    expect(
      inferMobileClient({
        clientType: "browser",
        transport: "direct",
        userAgent: "vitest",
      }),
    ).toBe(false);
  });
});
