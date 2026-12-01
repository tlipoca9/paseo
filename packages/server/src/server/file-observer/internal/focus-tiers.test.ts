import { describe, expect, test } from "vitest";
import { createFocusTierLru, MAX_WARM_DIRECTORIES } from "./focus-tiers.js";

describe("FocusTierLru", () => {
  test("registers directories as cold by default and enforces 1 focused + at most 3 warm LRU", () => {
    const lru = createFocusTierLru();
    const dirs = ["/ws/1", "/ws/2", "/ws/3", "/ws/4", "/ws/5", "/ws/6"];

    for (const dir of dirs) {
      expect(lru.register(dir)).toEqual([]);
      expect(lru.getTier(dir)).toBe("cold");
    }
    expect(lru.getCounts()).toEqual({ focused: 0, warm: 0, cold: 6 });

    expect(lru.focus("/ws/1")).toEqual([
      { directory: "/ws/1", previousTier: "cold", nextTier: "focused" },
    ]);
    expect(lru.focus("/ws/2")).toEqual([
      { directory: "/ws/1", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/2", previousTier: "cold", nextTier: "focused" },
    ]);
    expect(lru.focus("/ws/3")).toEqual([
      { directory: "/ws/2", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/3", previousTier: "cold", nextTier: "focused" },
    ]);
    expect(lru.focus("/ws/4")).toEqual([
      { directory: "/ws/3", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/4", previousTier: "cold", nextTier: "focused" },
    ]);
    expect(lru.getCounts()).toEqual({ focused: 1, warm: MAX_WARM_DIRECTORIES, cold: 2 });

    // Focusing a 5th directory evicts the oldest warm directory (/ws/1) to cold.
    expect(lru.focus("/ws/5")).toEqual([
      { directory: "/ws/4", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/1", previousTier: "warm", nextTier: "cold" },
      { directory: "/ws/5", previousTier: "cold", nextTier: "focused" },
    ]);
    expect(lru.getTier("/ws/1")).toBe("cold");
    expect(lru.getTier("/ws/5")).toBe("focused");
    expect(lru.listByTier("warm")).toEqual(["/ws/2", "/ws/3", "/ws/4"]);
    expect(lru.getCounts()).toEqual({ focused: 1, warm: 3, cold: 2 });
  });

  test("refocusing a warm directory refreshes recency and avoids duplicating warm entries", () => {
    const lru = createFocusTierLru();
    for (const dir of ["/ws/1", "/ws/2", "/ws/3", "/ws/4", "/ws/5"]) {
      lru.register(dir);
    }

    lru.focus("/ws/1");
    lru.focus("/ws/2");
    lru.focus("/ws/3");
    lru.focus("/ws/4");
    // Now focused: /ws/4, warm LRU (oldest -> newest): [/ws/1, /ws/2, /ws/3]

    expect(lru.focus("/ws/1")).toEqual([
      { directory: "/ws/4", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/1", previousTier: "warm", nextTier: "focused" },
    ]);
    // Now focused: /ws/1, warm LRU: [/ws/2, /ws/3, /ws/4]
    expect(lru.listByTier("warm")).toEqual(["/ws/2", "/ws/3", "/ws/4"]);

    // Focusing /ws/5 must evict /ws/2 (oldest warm), NOT /ws/1 or /ws/4.
    expect(lru.focus("/ws/5")).toEqual([
      { directory: "/ws/1", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/2", previousTier: "warm", nextTier: "cold" },
      { directory: "/ws/5", previousTier: "cold", nextTier: "focused" },
    ]);
    expect(lru.listByTier("warm")).toEqual(["/ws/3", "/ws/4", "/ws/1"]);
    expect(lru.getCounts()).toEqual({ focused: 1, warm: 3, cold: 1 });
  });

  test("shares one slot across multiple references to the same directory until final release", () => {
    const lru = createFocusTierLru();
    lru.register("/ws/shared", "focused");
    lru.register("/ws/shared", "cold");

    expect(lru.getTier("/ws/shared")).toBe("focused");
    expect(lru.getCounts()).toEqual({ focused: 1, warm: 0, cold: 0 });

    // Releasing the first reference preserves the directory's focused tier.
    expect(lru.unregister("/ws/shared")).toBeNull();
    expect(lru.getTier("/ws/shared")).toBe("focused");
    expect(lru.getCounts()).toEqual({ focused: 1, warm: 0, cold: 0 });

    // Releasing the final reference removes the directory completely.
    expect(lru.unregister("/ws/shared")).toBe("focused");
    expect(lru.getTier("/ws/shared")).toBeUndefined();
    expect(lru.getCounts()).toEqual({ focused: 0, warm: 0, cold: 0 });
  });

  test("supports explicit warm/cold transitions and clearing focus", () => {
    const lru = createFocusTierLru();
    lru.register("/ws/a", "focused");
    lru.register("/ws/b", "warm");
    lru.register("/ws/c", "warm");
    lru.register("/ws/d", "warm");

    // Demoting focused to warm evicts oldest warm (/ws/b) to cold.
    expect(lru.clearFocus()).toEqual([
      { directory: "/ws/a", previousTier: "focused", nextTier: "warm" },
      { directory: "/ws/b", previousTier: "warm", nextTier: "cold" },
    ]);
    expect(lru.getCounts()).toEqual({ focused: 0, warm: 3, cold: 1 });

    // Explicit setTier to cold frees a warm slot.
    expect(lru.setTier("/ws/c", "cold")).toEqual([
      { directory: "/ws/c", previousTier: "warm", nextTier: "cold" },
    ]);
    expect(lru.getCounts()).toEqual({ focused: 0, warm: 2, cold: 2 });
  });
});
