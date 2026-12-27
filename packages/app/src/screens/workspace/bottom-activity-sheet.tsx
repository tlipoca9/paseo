import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Text, View, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Maximize2, Minimize2, Plus, Terminal, Trash2, X } from "lucide-react-native";
import type { PluginTab } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useStableEvent } from "@/hooks/use-stable-event";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration } from "@/keyboard";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { usePluginHostNavigation } from "@/plugins/host-navigation";
import { pluginIconComponent } from "@/plugins/icons";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { resolvePluginPlatform } from "@/plugins/platform";
import { useInstalledPlugins } from "@/plugins/registry";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
import { toPluginTheme } from "@/plugins/theme";
import { panelDefaults } from "@/plugins/workspace-panels/defaults";
import type { InstalledPlugin } from "@/plugins/types";
import {
  clampBottomDrawerHeight,
  CLOSED_BOTTOM_DRAWER_STATE,
  pluginDrawerTabId,
  TERMINAL_DRAWER_TAB_ID,
  useBottomDrawerStore,
} from "@/stores/bottom-drawer-store";
import { useMotionProfile } from "@/styles/motion";
import type { Theme } from "@/styles/theme";
import { showExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";

const LazyTerminalPane = lazy(() =>
  import("@/components/terminal-pane").then((mod) => ({ default: mod.TerminalPane })),
);

export interface DockableOpenTerminal {
  tabId: string;
  terminalId: string;
}

interface SheetProps {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
  workspaceDirectory: string | null;
  activeAgentId: string | null;
  drawerTerminalIds: readonly string[];
  dockableOpenTerminal: DockableOpenTerminal | null;
  isCreatingTerminal?: boolean;
  maxContainerHeight?: number;
  isWorkspaceFocused: boolean;
  onCreateDrawerTerminal: () => void;
  onCloseDrawerTerminal?: (terminalId: string) => void;
  onDockOpenTerminal: (tabId: string, terminalId: string) => void;
  onPopOutTarget: (target: WorkspaceTabTarget) => void;
  onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => void;
}

const Spinner = withUnistyles(LoadingSpinner);
const muted = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const bright = (theme: Theme) => ({ color: theme.colors.foreground });
type IconType = React.ComponentType<{ size: number; color: string }>;
const SheetIcon = withUnistyles(({ icon: Icon, color }: { icon: IconType; color: string }) => (
  <Icon size={14} color={color} />
));
const pluginTheme = (theme: Theme) => ({ theme: toPluginTheme(theme) });
const emptyParams = {};

interface Entry {
  plugin: InstalledPlugin;
  panel: InstalledPlugin["workspacePanels"][number];
  id: string;
  title: string;
  order: number;
}
function drawerPanels(plugins: InstalledPlugin[], serverId: string, agentId: string | null) {
  const entries: Entry[] = [];
  for (const plugin of plugins) {
    if (plugin.serverId !== serverId) continue;
    for (const panel of plugin.workspacePanels) {
      if (!panel.locations.includes("drawer")) continue;
      if (!agentId && panel.context === "agent") continue;
      const id = pluginDrawerTabId(plugin.id, panel.id);
      const title = plugin.i18n.resolve(panel.title);
      const { order } = panelDefaults(plugin.id, panel.id);
      entries.push({ plugin, panel, id, title, order });
    }
  }
  return entries.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}
interface PluginBodyProps {
  entry: Entry;
  agentId: string | null;
  workspaceId: string;
  theme: PluginTheme;
}
const PluginBody = withUnistyles(function PluginBody(props: PluginBodyProps) {
  const { entry, agentId, workspaceId, theme } = props;
  const { plugin, panel, id } = entry;
  const { serverId } = plugin;
  const client = useHostRuntimeClient(serverId);
  const label = useHosts().find((host) => host.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label }), [serverId, label]);
  const layout = useMemo(() => ({ compact: false, platform: resolvePluginPlatform() }), []);
  const navigation = usePluginHostNavigation(serverId);
  const [state, setState] = useState<JsonValue>();
  const panelTab = useMemo<PluginTab>(
    () => ({ id: `drawer:${id}`, state, setState, setModified() {} }),
    [id, state],
  );
  const params = useMemo(() => ({ agentId: agentId ?? "" }), [agentId]);
  if (!client) return <Text style={styles.label}>Plugin host is offline.</Text>;
  const shared = { workspaceId, theme, host, layout, navigation, tab: panelTab, revision: 0 };
  return (
    <SurfaceErrorBoundary installation={plugin} Surface={panel.Component}>
      <PluginInstallationProvider plugin={plugin}>
        {panel.context === "workspace" ? (
          <panel.Component {...shared} context="workspace" params={emptyParams} />
        ) : (
          agentId && (
            <panel.Component {...shared} context="agent" agentId={agentId} params={params} />
          )
        )}
      </PluginInstallationProvider>
    </SurfaceErrorBoundary>
  );
});

const iconData = { paseoControl: "icon-button" };
const tabData = { paseoControl: "chip" };
const hoverTab = ({ hovered }: { hovered?: boolean }) => [styles.tab, hovered && styles.hover];
function action(id: string, icon: IconType, label: string, onPress: () => void) {
  const testID = `workspace-bottom-sheet-${id}`;
  const trigger = { testID, label, onPress, dataSet: iconData };
  return (
    <ToolbarButton {...trigger} tooltipSide="top" style={styles.action}>
      <SheetIcon icon={icon} uniProps={muted} />
    </ToolbarButton>
  );
}
function tab(id: string, icon: IconType, label: string, selected: boolean, onPress: () => void) {
  return (
    <PressHighlight
      testID={`workspace-bottom-sheet-${id}`}
      dataSet={tabData}
      accessibilityRole="tab"
      aria-selected={selected}
      onPress={onPress}
      highlightStyle={styles.pressed}
      style={selected ? [styles.tab, styles.selected] : hoverTab}
    >
      <SheetIcon icon={icon} uniProps={selected ? bright : muted} />
      <Text numberOfLines={1} style={[styles.label, selected && styles.bright]}>
        {label}
      </Text>
    </PressHighlight>
  );
}

function useSheetMotion(open: boolean) {
  const { reduced, sheetDurationMs } = useMotionProfile();
  const animate = isWeb && !reduced;
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);
  useEffect(() => {
    if (!animate) return;
    if (!open) {
      setExpanded(false);
      const timer = setTimeout(() => setMounted(false), sheetDurationMs + 20);
      return () => clearTimeout(timer);
    }
    setMounted(true);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setExpanded(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [open, animate, sheetDurationMs]);
  return { visible: open || (animate && mounted), expanded: animate ? expanded : open, animate };
}

const dragArea = {
  cursor: "ns-resize",
  touchAction: "none",
  display: "grid",
  placeItems: "center",
  height: 8,
};
function useResize(max?: number) {
  const stored = useBottomDrawerStore((state) => state.height);
  const [drag, setDrag] = useState<number | null>(null);
  const origin = useRef(0);
  const height = clampBottomDrawerHeight(drag ?? stored, max);
  const start = useStableEvent((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    origin.current = height + event.clientY;
    setDrag(height);
  });
  const onDrag = useStableEvent((event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const next = origin.current - event.clientY;
    if (event.type === "pointerup") useBottomDrawerStore.getState().setHeight(next, max);
    else setDrag(next);
  });
  const stop = useStableEvent(() => setDrag(null));
  const resize = {
    onPointerDown: start,
    onPointerMove: onDrag,
    onPointerUp: onDrag,
    onLostPointerCapture: stop,
  };
  const handle = isWeb && (
    <div data-testid="workspace-bottom-sheet-resize-handle" style={dragArea} {...resize}>
      <View style={[styles.grip, drag !== null && styles.dragging]} />
    </div>
  );
  return { height, handle, dragging: drag !== null };
}

interface SheetHeaderProps {
  title: string;
  ids: readonly string[];
  terminal?: string;
  panels: readonly Entry[];
  active?: Entry;
  dock?: DockableOpenTerminal | null;
  t: (key: string) => string;
  onSelectTerminal: (id?: string) => void;
  onSelectPanel: (id: string) => void;
  onCreate: () => void;
  onKill?: (id: string) => void;
  onDock: (tabId: string, terminalId: string) => void;
  onPopOut: () => void;
  onClose: () => void;
}

function renderSheetHeader({
  title,
  ids,
  terminal,
  panels,
  active,
  dock,
  t,
  onSelectTerminal,
  onSelectPanel,
  onCreate,
  onKill,
  onDock,
  onPopOut,
  onClose,
}: SheetHeaderProps) {
  const multi = ids.length > 1;
  const canDeleteSingle = !multi && !active && Boolean(terminal) && Boolean(onKill);
  const canPopOut = Boolean(active ? active.panel.locations.includes("workspace") : terminal);

  return (
    <View style={[styles.row, styles.header]}>
      <View style={[styles.row, styles.tabs]} testID="workspace-bottom-sheet-tabs">
        {(multi ? ids : [terminal]).map((id, i) => {
          const name = multi ? `terminal-${id}` : "terminal-tab";
          const label = multi ? `${title} ${i + 1}` : title;
          const selected = !active && id === terminal;
          return (
            <View key={name} style={[styles.row, styles.shrink]}>
              {tab(name, Terminal, label, selected, () => onSelectTerminal(id))}
              {multi &&
                id &&
                onKill &&
                action(`close-terminal-${id}`, X, t("common.close"), () => onKill(id))}
            </View>
          );
        })}
        {action("new-terminal", Plus, t("workspace.tabs.activityDrawer.newTerminal"), onCreate)}
        {panels.length > 0 && <View style={styles.divider} />}
        {panels.map((entry) => {
          const name = `plugin-${entry.plugin.id}`;
          const icon = pluginIconComponent(entry.panel.icon);
          return (
            <View key={entry.id} style={styles.shrink}>
              {tab(name, icon, entry.title, entry === active, () => onSelectPanel(entry.id))}
            </View>
          );
        })}
      </View>
      <View style={styles.actions}>
        {canDeleteSingle &&
          terminal &&
          onKill &&
          action(`close-terminal-${terminal}`, Trash2, t("common.close"), () => {
            onClose();
            onKill(terminal);
          })}
        {!active &&
          dock &&
          action("dock-terminal", Minimize2, t("workspace.tabs.activityDrawer.moveHere"), () =>
            onDock(dock.tabId, dock.terminalId),
          )}
        {canPopOut &&
          action("pop-out", Maximize2, t("workspace.tabs.activityDrawer.popOut"), onPopOut)}
        {action("close", X, t("common.close"), onClose)}
      </View>
    </View>
  );
}

export const BottomActivitySheet = memo(function BottomActivitySheet(props: SheetProps) {
  const {
    workspaceKey: key,
    serverId,
    workspaceId,
    activeAgentId: agentId,
    workspaceDirectory: cwd,
    drawerTerminalIds: ids,
    dockableOpenTerminal: dock,
    isCreatingTerminal,
    onCreateDrawerTerminal: create,
    onCloseDrawerTerminal: kill,
    isWorkspaceFocused: focused,
  } = props;
  const { t } = useTranslation();
  const drawer = useBottomDrawerStore((s) => s.byWorkspace[key]) ?? CLOSED_BOTTOM_DRAWER_STATE;
  const store = useBottomDrawerStore.getState();
  const close = () => store.close(key);
  const plugins = useInstalledPlugins();
  const panels = useMemo(
    () => drawerPanels(plugins, serverId, agentId),
    [plugins, serverId, agentId],
  );
  const active = panels.find((panel) => panel.id === drawer.activeTabId);
  const terminal = ids.find((id) => id === drawer.activeTerminalId) ?? ids.at(-1);
  const { visible, expanded, animate } = useSheetMotion(drawer.open);
  const { height, handle, dragging } = useResize(props.maxContainerHeight);
  const requested = useRef<string | null>(null);
  useEffect(() => {
    if (!drawer.open) requested.current = null;
    else if (ids.length) requested.current = key;
    else if (!active && cwd && !isCreatingTerminal && requested.current !== key) {
      requested.current = key;
      create();
    }
  }, [drawer.open, ids.length, active, cwd, isCreatingTerminal, create, key]);

  // Terminal applications own Escape.
  useOverlayRegistration({
    active: drawer.open && focused && !!active,
    layer: 15,
    keys: ["Escape"],
    onKeyDown: (event) => {
      if (event.key !== "Escape") return false;
      close();
      return true;
    },
  });

  const explorer = { isCompact: false, workspaceKey: key };
  const showFiles = useStableEvent(() => showExplorerSidebar(explorer));
  const openUrl = useStableEvent((url: string) =>
    openUrlInWorkspaceBrowser({ serverId, workspaceId, url }),
  );
  if (!visible) return null;

  function popOut() {
    close();
    if (active) {
      const { plugin, panel } = active;
      const target = { kind: "plugin" as const, pluginId: plugin.id, panelId: panel.id };
      props.onPopOutTarget(
        panel.context === "agent" && agentId
          ? { ...target, context: "agent", agentId }
          : { ...target, context: "workspace" },
      );
    } else if (terminal) {
      store.releaseTerminal(key, terminal);
      props.onPopOutTarget({ kind: "terminal", terminalId: terminal });
    }
  }

  function body() {
    if (active) {
      const owner = active.panel.context === "agent" ? agentId : null;
      const panelKey = JSON.stringify([key, active.id, owner]);
      const panel = { entry: active, workspaceId, agentId };
      return <PluginBody key={panelKey} {...panel} uniProps={pluginTheme} />;
    }
    if (terminal && cwd)
      return (
        <View style={styles.well}>
          <Suspense fallback={null}>
            <LazyTerminalPane
              serverId={serverId}
              cwd={cwd}
              terminalId={terminal}
              isWorkspaceFocused={focused}
              isPaneFocused={focused}
              onOpenFileExplorer={showFiles}
              onOpenWorkspaceFile={props.onOpenWorkspaceFile}
              onOpenBrowserUrl={openUrl}
            />
          </Suspense>
        </View>
      );
    if (isCreatingTerminal ?? (cwd && requested.current === key))
      return (
        <View style={styles.empty} testID="workspace-bottom-sheet-terminal-loading">
          <Spinner size="small" uniProps={muted} />
        </View>
      );
    return (
      <View style={styles.empty}>
        <Text style={styles.label}>{t("workspace.tabs.activityDrawer.empty")}</Text>
        {cwd && (
          <Button size="sm" variant="secondary" onPress={create}>
            {t("workspace.tabs.activityDrawer.newTerminal")}
          </Button>
        )}
      </View>
    );
  }
  const transition =
    animate && !dragging
      ? "var(--paseo-dur-sheet, 300ms) var(--paseo-ease-sheet, cubic-bezier(0.19,1,0.22,1))"
      : "0ms";
  const slotStyle = {
    pointerEvents: drawer.open ? "auto" : "none",
    height: expanded ? height + 16 : 0,
    opacity: expanded ? 1 : 0,
    ...(isWeb && { transition: `height ${transition}, opacity ${transition}` }),
  } as ViewStyle;
  const sheetStyle = {
    height,
    ...(isWeb && {
      transform: `translateY(${expanded ? 0 : 12}px)`,
      transition: `transform ${transition}`,
    }),
  } as ViewStyle;
  const title = t("workspace.tabs.activityDrawer.terminal");
  const selectTerminal = (id?: string) => {
    store.setActiveTab(key, TERMINAL_DRAWER_TAB_ID);
    if (id) store.setActiveTerminal(key, id);
  };
  const selectPanel = (id: string) => store.setActiveTab(key, id);

  return (
    <View testID="workspace-bottom-activity-slot" style={[styles.slot, slotStyle]}>
      <View testID="workspace-bottom-activity-sheet" style={[styles.sheet, sheetStyle]}>
        {handle}
        {renderSheetHeader({
          title,
          ids,
          terminal,
          panels,
          active,
          dock,
          t,
          onSelectTerminal: selectTerminal,
          onSelectPanel: selectPanel,
          onCreate: create,
          onKill: kill,
          onDock: props.onDockOpenTerminal,
          onPopOut: popOut,
          onClose: close,
        })}
        <View style={styles.body}>{body()}</View>
      </View>
    </View>
  );
});

const row = { flexDirection: "row", alignItems: "center", gap: 4 } as const;
const styles = StyleSheet.create((theme) => ({
  slot: { paddingHorizontal: 12, paddingTop: 6, paddingBottom: 10, overflow: "hidden" },
  sheet: {
    borderRadius: 16,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    overflow: "hidden",
    ...theme.shadow.lg,
  },
  grip: {
    width: 28,
    height: 3,
    borderRadius: 2,
    backgroundColor: theme.colors.borderAccent,
    opacity: 0.7,
  },
  dragging: { width: 44, backgroundColor: theme.colors.foregroundExtraMuted, opacity: 1 },
  row,
  shrink: { minWidth: 0, flexShrink: 1 },
  header: { paddingHorizontal: 10, paddingVertical: 5, gap: 8, userSelect: "none" },
  tabs: { flex: 1, minWidth: 0, gap: 4 },
  divider: {
    width: 1,
    height: 14,
    marginHorizontal: 4,
    backgroundColor: theme.colors.border,
    flexShrink: 0,
  },
  actions: { flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 },
  tab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
    height: 26,
    paddingHorizontal: 8,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: "transparent",
  },
  action: { width: 26, height: 26, borderRadius: 7 },
  hover: { backgroundColor: theme.colors.surfaceHover },
  pressed: { backgroundColor: theme.colors.surfaceActive },
  selected: { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
  label: { fontSize: theme.fontSize.sm, lineHeight: 18, color: theme.colors.foregroundMuted },
  bright: { color: theme.colors.foreground, fontWeight: theme.fontWeight.medium },
  body: { flex: 1, minHeight: 0, marginHorizontal: 8, marginBottom: 8 },
  well: {
    flex: 1,
    borderRadius: 10,
    backgroundColor: theme.colors.terminal.background,
    paddingHorizontal: 8,
    paddingVertical: 4,
    overflow: "hidden",
  },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: 10 },
}));
