import { type Href, router, usePathname } from "expo-router";
import {
  CalendarClock,
  CircleGauge,
  FolderPlus,
  History,
  Plus,
  Search,
  Server,
  Settings,
  type LucideIcon,
} from "lucide-react-native";
import { memo, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import { HostPicker } from "@/components/hosts/host-picker";
import { DesktopRailButton } from "@/components/sidebar/desktop-rail-button";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useAddHost } from "@/hosts/add-host";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useStableEvent } from "@/hooks/use-stable-event";
import { openSettingsFromSidebar, returnFromSettings } from "@/navigation/settings-navigation";
import { returnToWorkspaceOrBack } from "@/navigation/return-to-workspace";
import { hostIdFromPathname } from "@/plugins/routes";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { useHostFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import {
  type BuiltinSidebarItemId,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
} from "@/sidebar-nav/model";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { UsageSidebarRoot, useOpenSidebarUsage } from "@/usage";
import {
  buildNewWorkspaceRoute,
  buildSchedulesRoute,
  buildSessionsRoute,
  buildSettingsHostSectionRoute,
} from "@/utils/host-routes";

export const DESKTOP_ICON_RAIL_WIDTH = 52;

const addProject = { testID: "desktop-rail-add-project", icon: FolderPlus, shortcut: "new-agent" };
interface Action {
  onPress(): void;
  active?: boolean;
}
const hostOptionId = (id: string) => `desktop-rail-host-row-${id}`;

function navigate(route: Href) {
  usePanelStore.getState().showMobileAgent();
  router.push(route);
}

function RailActions() {
  const { t } = useTranslation();
  const pathname = usePathname();
  const hosts = useHosts();
  const [open, setOpen] = useState(false);
  const anchor = useRef<View>(null);
  const topGroupRef = useRef<View | null>(null);
  const addHost = useAddHost();
  const openProject = useOpenAddProject();
  const openUsage = useOpenSidebarUsage();
  const isCompact = useIsCompactFormFactor();
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspace = useWorkspace(serverId, selection?.workspaceId ?? null);
  const multiple = useHostFeature(serverId, "workspaceMultiplicity");
  const { items: headerItems } = useSidebarNavItems("header");
  const visibleHeaderItems = useMemo(
    () => headerItems.filter((item) => item.visible),
    [headerItems],
  );
  const preferredServerId = hostIdFromPathname(pathname) ?? serverId ?? hosts[0]?.serverId ?? null;
  const settings = /^\/settings(?:\/|$)/.test(pathname);
  const settingsContext = { workspace: selection, isCompact };
  const hostLabel = t("sidebar.actions.hosts");

  function destination(route: Href & string) {
    const active = pathname === route || pathname.startsWith(route + "/");
    return {
      active,
      onPress: () => (active ? returnToWorkspaceOrBack({ preferredServerId }) : navigate(route)),
    };
  }
  function newWorkspace() {
    const project =
      workspace && (multiple || canCreateWorktreeForProjectKind(workspace.projectKind))
        ? { projectId: workspace.projectId, sourceDirectory: workspace.projectRootPath }
        : {};
    navigate(buildNewWorkspaceRoute(serverId ? { serverId, ...project } : {}));
  }
  function builtin(id: BuiltinSidebarItemId, icon: LucideIcon, action: Action) {
    const label = t(builtinSidebarNavLabelKey(id));
    const shortcut = builtinSidebarNavShortcutAction(id);
    return (
      <DesktopRailButton
        {...action}
        key={id}
        testID={`desktop-rail-${id}`}
        icon={icon}
        label={label}
        shortcut={shortcut}
      />
    );
  }
  const search = () => useKeyboardShortcutsStore.getState().setCommandCenterOpen(true);
  const showHosts = useStableEvent(() => setOpen(true));
  const selectHost = useStableEvent((id: string) =>
    openSettingsFromSidebar({
      ...settingsContext,
      route: buildSettingsHostSectionRoute(id, "daemon"),
    }),
  );
  const toggleSettings = useStableEvent(() =>
    settings ? returnFromSettings({ kind: "root" }) : openSettingsFromSidebar(settingsContext),
  );
  const headerBuiltins: Record<
    "new-workspace" | "search" | "history" | "schedules",
    () => ReactNode
  > = {
    "new-workspace": () => builtin("new-workspace", Plus, { onPress: newWorkspace }),
    search: () => builtin("search", Search, { onPress: search }),
    history: () => builtin("history", History, destination(buildSessionsRoute())),
    schedules: () => builtin("schedules", CalendarClock, destination(buildSchedulesRoute())),
  };

  return (
    <View style={styles.rail}>
      <View ref={topGroupRef} collapsable={false} style={styles.group}>
        {visibleHeaderItems.map((item) =>
          item.kind === "plugin" ? (
            <PluginSidebarItem
              key={item.key}
              group={item.group}
              section="header"
              presentation="rail"
              fallbackAnchorRef={topGroupRef}
            />
          ) : (
            headerBuiltins[item.id]()
          ),
        )}
      </View>
      <View style={styles.group}>
        <DesktopRailButton
          {...addProject}
          label={t("sidebar.actions.addProject")}
          onPress={openProject}
        />
        {builtin("usage", CircleGauge, { onPress: openUsage })}
        <HostPicker
          open={open}
          onOpenChange={setOpen}
          hosts={hosts}
          value=""
          anchorRef={anchor}
          onSelect={selectHost}
          includeAddHost
          onAddHost={addHost}
          showActiveConnection
          searchable
          title={hostLabel}
          desktopPlacement="top-start"
          desktopMinWidth={328}
          addHostTestID="desktop-rail-host-add"
          hostOptionTestID={hostOptionId}
        >
          <View ref={anchor} collapsable={false}>
            <DesktopRailButton
              testID="desktop-rail-hosts"
              icon={Server}
              label={hostLabel}
              onPress={showHosts}
            />
          </View>
        </HostPicker>
        <DesktopRailButton
          testID="desktop-rail-settings"
          icon={Settings}
          label={t("sidebar.actions.settings")}
          active={settings}
          shortcut="toggle-settings"
          onPress={toggleSettings}
        />
      </View>
    </View>
  );
}

export const DesktopIconRail = memo(function DesktopIconRail() {
  return (
    <UsageSidebarRoot>
      <View style={styles.root} testID="desktop-icon-rail">
        {isWeb && (
          <style>{`@media (prefers-contrast: more), (forced-colors: active) {
        [data-rail-active="true"] { border: 1px solid currentColor; }
      }`}</style>
        )}
        <View style={styles.topCap}>
          <TitlebarDragRegion />
        </View>
        <RailActions />
      </View>
    </UsageSidebarRoot>
  );
});

const styles = StyleSheet.create((theme) => ({
  root: { width: DESKTOP_ICON_RAIL_WIDTH, flexShrink: 0, userSelect: "none" },
  topCap: {
    height: HEADER_INNER_HEIGHT,
    backgroundColor: theme.colors.surface0,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  rail: {
    flex: 1,
    backgroundColor: theme.colors.surfaceSidebar,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "space-between",
  },
  group: { width: "100%", alignItems: "center", gap: 4 },
}));
