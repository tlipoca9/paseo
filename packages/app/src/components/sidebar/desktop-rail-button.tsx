import type { ComponentType } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  foregroundIconColorMapping as bright,
  mutedIconColorMapping as muted,
} from "@/components/ui/icon-color";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { useStableEvent } from "@/hooks/use-stable-event";

export type DesktopRailIcon = ComponentType<{
  size: number;
  color: string;
  strokeWidth?: number;
}>;

export interface DesktopRailButtonProps {
  testID: string;
  icon: DesktopRailIcon | null;
  label: string;
  active?: boolean;
  attention?: boolean;
  shortcut?: string | null;
  onPress: () => void;
}

const RailIcon = withUnistyles(
  ({ icon: Icon, color }: { icon: DesktopRailIcon; color: string }) => (
    <Icon size={18} strokeWidth={1.7} color={color} />
  ),
);
const RailFallbackText = withUnistyles(({ label, color }: { label: string; color: string }) => (
  <Text style={[styles.fallbackText, { color }]}>{(label.trim()[0] ?? "?").toUpperCase()}</Text>
));

const control = { paseoControl: "icon-button" };
const selectedControl = { ...control, railActive: "true" };
const attentionDataset = { railAttention: "true" };
const normalStyle = ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [
  styles.button,
  hovered && styles.hover,
  pressed && styles.pressed,
];

export function DesktopRailButton(props: DesktopRailButtonProps) {
  const { testID, icon, label, active, attention, shortcut } = props;
  const keys = useShortcutKeys(shortcut ?? null);
  const press = useStableEvent(() => props.onPress());
  return (
    <Tooltip delayDuration={240}>
      <TooltipTrigger
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-pressed={active}
        dataSet={active ? selectedControl : control}
        onPress={press}
        style={active ? [styles.button, styles.selected] : normalStyle}
      >
        {({ hovered }) => {
          const tone = active || hovered ? bright : muted;
          return (
            <>
              {icon ? (
                <RailIcon icon={icon} uniProps={tone} />
              ) : (
                <RailFallbackText label={label} uniProps={tone} />
              )}
              {attention && !active && (
                <View style={styles.attentionDot} dataSet={attentionDataset} />
              )}
            </>
          );
        }}
      </TooltipTrigger>
      <TooltipContent side="right" align="center" offset={10}>
        <View style={styles.tooltipRow}>
          <Text style={styles.tooltipText}>{label}</Text>
          {keys && <Shortcut chord={keys} />}
        </View>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  hover: { backgroundColor: theme.colors.surfaceSidebarHover },
  selected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  pressed: { backgroundColor: theme.colors.surface3 },
  attentionDot: {
    position: "absolute",
    top: 6,
    right: 6,
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.statusWarning,
    borderWidth: 1.5,
    borderColor: theme.colors.surfaceSidebar,
    pointerEvents: "none",
  },
  fallbackText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  tooltipRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  tooltipText: { fontSize: theme.fontSize.sm, color: theme.colors.popoverForeground },
}));
