import { type Href, router, usePathname } from "expo-router";
import {
  CalendarClock,
  CircleGauge,
  FolderPlus,
  History,
  Kanban,
  Plus,
  Search,
  Server,
  Settings,
  type LucideIcon,
} from "lucide-react-native";
import { memo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragRegion } from "@/components/desktop/titlebar-drag-region";
import { HostPicker } from "@/components/hosts/host-picker";
import {
  foregroundIconColorMapping as bright,
  mutedIconColorMapping as muted,
} from "@/components/ui/icon-color";
import { useStableEvent } from "@/hooks/use-stable-event";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { useAddHost } from "@/hosts/add-host";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useShortcutKeys } from "@/hooks/use-shortcut-keys";
import { openSettingsFromSidebar, returnFromSettings } from "@/navigation/settings-navigation";
import { returnToWorkspaceOrBack } from "@/navigation/return-to-workspace";
import { usePluginInstallations } from "@/plugins/registry";
import { buildPluginSurfaceRoute, hostIdFromPathname } from "@/plugins/routes";
import { canCreateWorktreeForProjectKind } from "@/projects/host-projects";
import { useHostFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import {
  type BuiltinSidebarItemId,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
} from "@/sidebar-nav/model";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useSessionStore } from "@/stores/session-store";
import { UsageSidebarRoot, useOpenSidebarUsage } from "@/usage";
import {
  buildNewWorkspaceRoute,
  buildSchedulesRoute,
  buildSessionsRoute,
  buildSettingsHostSectionRoute,
} from "@/utils/host-routes";

export const DESKTOP_ICON_RAIL_WIDTH = 52;

const attentionStates = new Set(["needs_input", "failed", "attention"]);
const addProject = { id: "add-project", icon: FolderPlus, shortcut: "new-agent" };
const BOARD = "paseo-board";
const RailIcon = withUnistyles(({ icon: Icon, color }: { icon: LucideIcon; color: string }) => (
  <Icon size={18} strokeWidth={1.7} color={color} />
));
interface Action {
  onPress(): void;
  active?: boolean;
}
interface ButtonProps extends Action {
  id: string;
  icon: LucideIcon;
  label: string;
  attention?: boolean;
  shortcut?: string | null;
}

const control = { paseoControl: "icon-button" };
const selectedControl = { ...control, railActive: "true" };
const normalStyle = ({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => [
  styles.button,
  hovered && styles.hover,
  pressed && styles.pressed,
];
function RailButton(props: ButtonProps) {
  const { id, icon, label, active, attention, shortcut } = props;
  const keys = useShortcutKeys(shortcut ?? null);
  const press = useStableEvent(() => props.onPress());
  return (
    <Tooltip delayDuration={240}>
      <TooltipTrigger
        testID={`desktop-rail-${id}`}
        accessibilityRole="button"
        accessibilityLabel={label}
        aria-pressed={active}
        dataSet={active ? selectedControl : control}
        onPress={press}
        style={active ? [styles.button, styles.selected] : normalStyle}
      >
        {({ hovered }) => (
          <>
            <RailIcon icon={icon} uniProps={active || hovered ? bright : muted} />
            {attention && !active && <View style={styles.attentionDot} pointerEvents="none" />}
          </>
        )}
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
  const addHost = useAddHost();
  const openProject = useOpenAddProject();
  const openUsage = useOpenSidebarUsage();
  const isCompact = useIsCompactFormFactor();
  const selection = useActiveWorkspaceSelection();
  const serverId = selection?.serverId ?? null;
  const workspace = useWorkspace(serverId, selection?.workspaceId ?? null);
  const multiple = useHostFeature(serverId, "workspaceMultiplicity");
  const attention = useSessionStore((state) => {
    for (const session of Object.values(state.sessions)) {
      for (const ws of session.workspaces.values()) {
        if (
          !ws.background &&
          !ws.parentWorkspaceId &&
          !ws.archivingAt &&
          attentionStates.has(ws.status)
        )
          return true;
      }
    }
    return false;
  });
  const hostsWithBoard = usePluginInstallations(BOARD)
    .filter((plugin) => plugin.surfaces.some((screen) => screen.id === "board"))
    .map((plugin) => plugin.serverId);
  const candidates = [hostIdFromPathname(pathname), serverId];
  const preferred = candidates.find((id) => id && hostsWithBoard.includes(id));
  const preferredServerId = preferred ?? hostsWithBoard[0] ?? hosts[0]?.serverId ?? null;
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
    return <RailButton {...action} id={id} icon={icon} label={label} shortcut={shortcut} />;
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
  const board =
    hostsWithBoard.length && preferredServerId
      ? buildPluginSurfaceRoute(preferredServerId, BOARD, { kind: "surface", id: "board" })
      : null;
  return (
    <View style={styles.rail}>
      <View style={styles.group}>
        {board && (
          <RailButton
            id="board"
            icon={Kanban}
            label={t("settings.appearance.layout.startupHomeBoard")}
            attention={attention}
            {...destination(board)}
          />
        )}
        {builtin("new-workspace", Plus, { onPress: newWorkspace })}
        {builtin("search", Search, { onPress: search })}
        {builtin("history", History, destination(buildSessionsRoute()))}
        {builtin("schedules", CalendarClock, destination(buildSchedulesRoute()))}
      </View>
      <View style={styles.group}>
        <RailButton {...addProject} label={t("sidebar.actions.addProject")} onPress={openProject} />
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
            <RailButton id="hosts" icon={Server} label={hostLabel} onPress={showHosts} />
          </View>
        </HostPicker>
        <RailButton
          id="settings"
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
  },
  tooltipRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  tooltipText: { fontSize: theme.fontSize.sm, color: theme.colors.popoverForeground },
}));
