import { describe, expect, test } from "vitest";
import type { ProviderPaseoToolsPolicy } from "@getpaseo/protocol/provider-config";

import {
  isPaseoToolEnabled,
  resolveEffectivePaseoToolPolicy,
  resolvePaseoToolExposure,
  resolvePaseoToolPolicy,
} from "./paseo-tool-policy.js";

describe("Paseo tool policy", () => {
  test("defaults to all Paseo tools and resolves only the exact provider ID", () => {
    const customPolicy = {
      enabled: true,
      disabledTools: ["list_agents"],
    } satisfies ProviderPaseoToolsPolicy;

    expect(
      resolvePaseoToolPolicy("custom-claude", {
        claude: { paseoTools: { enabled: false } },
        "custom-claude": { paseoTools: customPolicy },
      }),
    ).toBe(customPolicy);
    expect(resolvePaseoToolPolicy("other-custom", { claude: { paseoTools: customPolicy } })).toBe(
      undefined,
    );
    expect(isPaseoToolEnabled(undefined, "list_agents")).toBe(true);
  });

  test("applies the provider gate and sparse disabled tools without filtering speak", () => {
    expect(isPaseoToolEnabled({ enabled: false }, "list_agents")).toBe(false);
    expect(isPaseoToolEnabled({ enabled: false }, "speak")).toBe(true);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "list_agents"),
    ).toBe(false);
    expect(
      isPaseoToolEnabled({ enabled: true, disabledTools: ["list_agents"] }, "create_agent"),
    ).toBe(true);
  });

  test("defaults Antigravity to compact exposure while preserving explicit overrides", () => {
    expect(resolveEffectivePaseoToolPolicy("antigravity", undefined)).toEqual({
      exposure: "compact",
    });
    expect(
      resolveEffectivePaseoToolPolicy("antigravity", { disabledTools: ["kill_agent"] }),
    ).toEqual({
      disabledTools: ["kill_agent"],
      exposure: "compact",
    });
    expect(resolveEffectivePaseoToolPolicy("antigravity", { exposure: "full" })).toEqual({
      exposure: "full",
    });
    expect(resolveEffectivePaseoToolPolicy("antigravity", { enabled: false })).toEqual({
      enabled: false,
    });
    expect(resolveEffectivePaseoToolPolicy("codex", undefined)).toBeUndefined();
    expect(resolveEffectivePaseoToolPolicy("cursor", { exposure: "compact" })).toEqual({
      exposure: "compact",
    });

    expect(resolvePaseoToolExposure(undefined)).toBe("full");
    expect(resolvePaseoToolExposure({ exposure: "compact" })).toBe("compact");
    expect(resolvePaseoToolExposure({ exposure: "full" })).toBe("full");
  });
});
