import { useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "@/components/ui/segmented-control";
import { useSidebarViewStore, type SidebarGroupMode } from "@/stores/sidebar-view-store";

type PrimarySidebarGroupMode = Extract<SidebarGroupMode, "recent" | "project">;

/**
 * Compact one-click Recent / Project switcher for the desktop sidebar header.
 * When the user selects `"status"` from the display preferences menu, neither
 * segment is highlighted until they flip back to Recent or Project.
 */
export function SidebarGroupModeSwitcher(): ReactElement {
  const { t } = useTranslation();
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const setGroupMode = useSidebarViewStore((state) => state.setGroupMode);

  const selectedValue: PrimarySidebarGroupMode | null =
    groupMode === "recent" || groupMode === "project" ? groupMode : null;

  const options = useMemo<SegmentedControlOption<PrimarySidebarGroupMode>[]>(
    () => [
      {
        value: "recent",
        label: t("sidebar.display.grouping.recent"),
        testID: "sidebar-group-mode-recent",
      },
      {
        value: "project",
        label: t("sidebar.display.grouping.project"),
        testID: "sidebar-group-mode-project",
      },
    ],
    [t],
  );

  const handleChange = useCallback(
    (next: PrimarySidebarGroupMode) => {
      setGroupMode(next);
    },
    [setGroupMode],
  );

  return (
    <View style={styles.container} testID="sidebar-group-mode-switcher">
      <SegmentedControl
        surface="recessed"
        size="sm"
        fill
        options={options}
        value={selectedValue}
        onValueChange={handleChange}
        style={styles.control}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1.5],
  },
  control: {
    width: "100%",
  },
}));
