import { SPACING } from "@/styles/theme";

export const EXTENSIONS_RAIL_RIGHT_INSET = SPACING[3];
const gap = 2 * EXTENSIONS_RAIL_RIGHT_INSET;
export const EXTENSIONS_RAIL_MIN_MARGIN_WIDTH = 196 + gap;

export function resolveChatRightMarginWidth(input: {
  paneWidth: number;
  contentMaxWidth?: number;
}) {
  const { paneWidth, contentMaxWidth } = input;
  return Math.max(0, Math.floor((paneWidth - (contentMaxWidth ?? paneWidth)) / 2));
}

export function resolveExtensionsRailWidth(margin: number) {
  if (margin < EXTENSIONS_RAIL_MIN_MARGIN_WIDTH) return 0;
  return margin >= 228 + gap ? 228 : 196;
}
