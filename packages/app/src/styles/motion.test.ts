import { describe, expect, it } from "vitest";
import {
  DEFAULT_MOTION_FEEL,
  MOTION_EASINGS,
  REANIMATED_SPRINGS,
  getActiveMotionFeel,
  resolveMotionProfile,
  setActiveMotionFeel,
} from "./motion";

describe("motion kernel", () => {
  it("defaults to calm tactile motion with non-linear curves", () => {
    const profile = resolveMotionProfile("calm", false);
    expect(profile.feel).toBe("calm");
    expect(profile.reduced).toBe(false);
    expect(profile.pressScale).toBeCloseTo(0.97, 2);
    expect(profile.overlayEnterEasing).toBe(MOTION_EASINGS.springCalm);
    expect(profile.overlayExitDurationMs).toBeLessThan(profile.overlayEnterDurationMs);
    expect(profile.spring).toEqual(REANIMATED_SPRINGS.calm);
  });

  it("switches to livelier springs for lively feel", () => {
    const profile = resolveMotionProfile("lively", false);
    expect(profile.feel).toBe("lively");
    expect(profile.reduced).toBe(false);
    expect(profile.pressScale).toBeLessThan(0.97);
    expect(profile.overlayEnterEasing).toBe(MOTION_EASINGS.springLively);
    expect(profile.spring.damping).toBeLessThan(REANIMATED_SPRINGS.calm.damping);
  });

  it("disables press scaling and spatial spring bounce under reduced preference or OS setting", () => {
    for (const profile of [
      resolveMotionProfile("reduced", false),
      resolveMotionProfile("calm", true),
      resolveMotionProfile("lively", true),
    ]) {
      expect(profile.reduced).toBe(true);
      expect(profile.pressScale).toBe(1);
      expect(profile.overlayEnterEasing).toBe("ease-out");
      expect(profile.sheetDurationMs).toBeLessThanOrEqual(1);
    }
  });

  it("updates active motion feel synchronously", () => {
    setActiveMotionFeel("lively");
    expect(getActiveMotionFeel()).toBe("lively");
    setActiveMotionFeel(DEFAULT_MOTION_FEEL);
    expect(getActiveMotionFeel()).toBe("calm");
  });
});
