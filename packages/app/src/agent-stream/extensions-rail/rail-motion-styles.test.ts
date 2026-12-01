import { describe, expect, it } from "vitest";
import { RAIL_MOTION_CSS } from "@/agent-stream/extensions-rail/rail-motion-styles";

describe("RAIL_MOTION_CSS", () => {
  it("contains no backdrop-filter blur rules", () => {
    expect(RAIL_MOTION_CSS).not.toMatch(/backdrop-filter\s*:/i);
  });

  it("contains no infinite CSS animations or infinite keyframes", () => {
    expect(RAIL_MOTION_CSS).not.toMatch(/\binfinite\b/i);
    expect(RAIL_MOTION_CSS).not.toContain("paseo-rail-breathe");
    expect(RAIL_MOTION_CSS).not.toContain("paseo-rail-ping");
    expect(RAIL_MOTION_CSS).not.toContain("paseo-rail-shimmer");
  });

  it("preserves single-shot interactive transitions and reduced-motion suppression", () => {
    expect(RAIL_MOTION_CSS).toContain(".paseo-rail-accordion");
    expect(RAIL_MOTION_CSS).toContain(".paseo-rail-chevron");
    expect(RAIL_MOTION_CSS).toContain(".paseo-rail-meter-fill");
    expect(RAIL_MOTION_CSS).toContain(".paseo-rail-row-hover");
    expect(RAIL_MOTION_CSS).toContain("@media (prefers-reduced-motion: reduce)");
  });
});
