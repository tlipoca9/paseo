import { SquareTerminal } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PluginActivityTone } from "@getpaseo/plugin/client";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import {
  extraMutedIconColorMapping,
  iconButtonChromeGlyphSize,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import type { ShortcutKey } from "@/utils/format-shortcut";

const ThemedTerminalToggle = withUnistyles(SquareTerminal);

const IS_MAC_CLIENT =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform ?? "");
const ACTIVITY_TOGGLE_KEYS: ShortcutKey[] = IS_MAC_CLIENT ? ["mod", "J"] : ["ctrl", "shift", "J"];

interface WorkspaceActivityToggleProps {
  expanded: boolean;
  tone: PluginActivityTone;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
}

export function WorkspaceActivityToggle({
  expanded,
  tone,
  onPress,
  style,
}: WorkspaceActivityToggleProps) {
  const { t } = useTranslation();
  const label = t("workspace.tabs.activityDrawer.toggle");

  return (
    <HeaderToggleButton
      testID="workspace-activity-toggle"
      onPress={onPress}
      tooltipLabel={label}
      tooltipKeys={ACTIVITY_TOGGLE_KEYS}
      tooltipSide="bottom"
      style={style}
      accessible
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded }}
    >
      <View style={styles.iconWrap}>
        <ThemedTerminalToggle
          size={iconButtonChromeGlyphSize("large")}
          strokeWidth={1.5}
          uniProps={expanded ? mutedIconColorMapping : extraMutedIconColorMapping}
        />
        {tone !== "idle" ? (
          <View
            pointerEvents="none"
            testID={`workspace-activity-dot-${tone}`}
            style={[
              styles.dot,
              tone === "danger"
                ? styles.dotDanger
                : tone === "attention"
                  ? styles.dotAttention
                  : styles.dotRunning,
            ]}
          />
        ) : null}
      </View>
    </HeaderToggleButton>
  );
}

const styles = StyleSheet.create((theme) => ({
  iconWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    position: "absolute",
    top: -2,
    right: -3,
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    borderWidth: 1.5,
    borderColor: theme.colors.surface0,
  },
  dotRunning: {
    backgroundColor: theme.colors.statusDotRunning,
  },
  dotAttention: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  dotDanger: {
    backgroundColor: theme.colors.statusDotDanger,
  },
}));
