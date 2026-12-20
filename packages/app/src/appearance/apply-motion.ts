import { setActiveMotionFeel, type MotionFeel } from "@/styles/motion";

export function applyMotionFeel(feel: MotionFeel): void {
  setActiveMotionFeel(feel);
}

export function runWithViewTransition(update: () => void): void {
  update();
}
