import { describe, expect, it } from "vitest";
import { resolveIndicatorMotion } from "@/components/indicator-motion/resolve";

describe("resolveIndicatorMotion", () => {
  it("allows motion only when panel is active, app is visible, render budget allows ambient motion, and reduced motion is off", () => {
    expect(
      resolveIndicatorMotion({
        panelActive: true,
        appVisible: true,
        allowAmbientMotion: true,
        reducedMotion: false,
      }),
    ).toBe(true);
  });

  it("stops motion when render budget disables ambient motion", () => {
    expect(
      resolveIndicatorMotion({
        panelActive: true,
        appVisible: true,
        allowAmbientMotion: false,
        reducedMotion: false,
      }),
    ).toBe(false);
  });

  it("stops motion when retained panel is inactive, app is hidden, or reduced motion is enabled", () => {
    expect(
      resolveIndicatorMotion({
        panelActive: false,
        appVisible: true,
        allowAmbientMotion: true,
        reducedMotion: false,
      }),
    ).toBe(false);

    expect(
      resolveIndicatorMotion({
        panelActive: true,
        appVisible: false,
        allowAmbientMotion: true,
        reducedMotion: false,
      }),
    ).toBe(false);

    expect(
      resolveIndicatorMotion({
        panelActive: true,
        appVisible: true,
        allowAmbientMotion: true,
        reducedMotion: true,
      }),
    ).toBe(false);
  });
});
