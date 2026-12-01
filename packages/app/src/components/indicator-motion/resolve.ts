export interface IndicatorMotionInput {
  panelActive: boolean;
  appVisible: boolean;
  allowAmbientMotion: boolean;
  reducedMotion: boolean;
}

export function resolveIndicatorMotion(input: IndicatorMotionInput): boolean {
  return input.panelActive && input.appVisible && input.allowAmbientMotion && !input.reducedMotion;
}
