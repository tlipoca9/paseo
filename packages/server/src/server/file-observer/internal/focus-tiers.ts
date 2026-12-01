import type { FocusTier, FocusTierCounts } from "@getpaseo/native-engine";

export const MAX_FOCUSED_DIRECTORIES = 1;
export const MAX_WARM_DIRECTORIES = 3;

export interface FocusTierTransition {
  directory: string;
  previousTier: FocusTier;
  nextTier: FocusTier;
}

export interface FocusTierLru {
  register(directory: string, initialTier?: FocusTier): FocusTierTransition[];
  unregister(directory: string): FocusTier | null;
  focus(directory: string): FocusTierTransition[];
  clearFocus(): FocusTierTransition[];
  setTier(directory: string, tier: FocusTier): FocusTierTransition[];
  getTier(directory: string): FocusTier | undefined;
  getFocused(): string | null;
  listByTier(tier: FocusTier): string[];
  getCounts(): FocusTierCounts;
  size(): number;
}

interface DirectorySlot {
  tier: FocusTier;
  refCount: number;
}

const TIER_RANK: Record<FocusTier, number> = {
  cold: 0,
  warm: 1,
  focused: 2,
};

export function createFocusTierLru(maxWarmDirectories = MAX_WARM_DIRECTORIES): FocusTierLru {
  const slots = new Map<string, DirectorySlot>();
  const warmOrder = new Set<string>();
  let focusedDirectory: string | null = null;

  function recordTransition(
    transitions: FocusTierTransition[],
    directory: string,
    slot: DirectorySlot,
    nextTier: FocusTier,
  ): void {
    if (slot.tier === nextTier) {
      return;
    }
    const previousTier = slot.tier;
    slot.tier = nextTier;
    transitions.push({ directory, previousTier, nextTier });
  }

  function evictExcessWarm(transitions: FocusTierTransition[]): void {
    while (warmOrder.size > maxWarmDirectories) {
      const oldest = warmOrder.values().next().value;
      if (oldest === undefined) {
        break;
      }
      warmOrder.delete(oldest);
      const oldestSlot = slots.get(oldest);
      if (oldestSlot) {
        recordTransition(transitions, oldest, oldestSlot, "cold");
      }
    }
  }

  function promoteToWarm(
    directory: string,
    slot: DirectorySlot,
    transitions: FocusTierTransition[],
  ): void {
    if (focusedDirectory === directory) {
      focusedDirectory = null;
    }
    warmOrder.delete(directory);
    warmOrder.add(directory);
    recordTransition(transitions, directory, slot, "warm");
    evictExcessWarm(transitions);
  }

  function demoteFocusedToWarm(transitions: FocusTierTransition[]): void {
    if (focusedDirectory === null) {
      return;
    }
    const previousFocused = focusedDirectory;
    focusedDirectory = null;
    const previousSlot = slots.get(previousFocused);
    if (previousSlot) {
      warmOrder.delete(previousFocused);
      warmOrder.add(previousFocused);
      recordTransition(transitions, previousFocused, previousSlot, "warm");
      evictExcessWarm(transitions);
    }
  }

  function applyFocus(directory: string, slot: DirectorySlot): FocusTierTransition[] {
    if (focusedDirectory === directory && slot.tier === "focused") {
      return [];
    }
    const transitions: FocusTierTransition[] = [];
    warmOrder.delete(directory);
    demoteFocusedToWarm(transitions);
    focusedDirectory = directory;
    recordTransition(transitions, directory, slot, "focused");
    return transitions;
  }

  function setTier(directory: string, tier: FocusTier): FocusTierTransition[] {
    const existing = slots.get(directory);
    if (!existing) {
      return [];
    }
    if (tier === "focused") {
      return applyFocus(directory, existing);
    }
    if (tier === "warm") {
      const transitions: FocusTierTransition[] = [];
      promoteToWarm(directory, existing, transitions);
      return transitions;
    }
    const transitions: FocusTierTransition[] = [];
    if (focusedDirectory === directory) {
      focusedDirectory = null;
    }
    warmOrder.delete(directory);
    recordTransition(transitions, directory, existing, "cold");
    return transitions;
  }

  function register(directory: string, initialTier: FocusTier = "cold"): FocusTierTransition[] {
    const existing = slots.get(directory);
    if (existing) {
      existing.refCount += 1;
      if (TIER_RANK[initialTier] > TIER_RANK[existing.tier]) {
        return setTier(directory, initialTier);
      }
      return [];
    }

    const slot: DirectorySlot = { tier: "cold", refCount: 1 };
    slots.set(directory, slot);
    if (initialTier === "cold") {
      return [];
    }
    return setTier(directory, initialTier);
  }

  function unregister(directory: string): FocusTier | null {
    const existing = slots.get(directory);
    if (!existing) {
      return null;
    }
    existing.refCount -= 1;
    if (existing.refCount > 0) {
      return null;
    }
    const removedTier = existing.tier;
    slots.delete(directory);
    warmOrder.delete(directory);
    if (focusedDirectory === directory) {
      focusedDirectory = null;
    }
    return removedTier;
  }

  function focus(directory: string): FocusTierTransition[] {
    const existing = slots.get(directory);
    if (!existing) {
      return [];
    }
    return applyFocus(directory, existing);
  }

  function clearFocus(): FocusTierTransition[] {
    const transitions: FocusTierTransition[] = [];
    demoteFocusedToWarm(transitions);
    return transitions;
  }

  function getTier(directory: string): FocusTier | undefined {
    return slots.get(directory)?.tier;
  }

  function getFocused(): string | null {
    return focusedDirectory;
  }

  function listByTier(tier: FocusTier): string[] {
    if (tier === "warm") {
      return [...warmOrder];
    }
    if (tier === "focused") {
      return focusedDirectory ? [focusedDirectory] : [];
    }
    const cold: string[] = [];
    for (const [directory, slot] of slots) {
      if (slot.tier === "cold") {
        cold.push(directory);
      }
    }
    return cold;
  }

  function getCounts(): FocusTierCounts {
    let focused = 0;
    let warm = 0;
    let cold = 0;
    for (const slot of slots.values()) {
      if (slot.tier === "focused") {
        focused += 1;
      } else if (slot.tier === "warm") {
        warm += 1;
      } else {
        cold += 1;
      }
    }
    return { focused, warm, cold };
  }

  function size(): number {
    return slots.size;
  }

  return {
    register,
    unregister,
    focus,
    clearFocus,
    setTier,
    getTier,
    getFocused,
    listByTier,
    getCounts,
    size,
  };
}
