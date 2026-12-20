import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Maximize2, Minimize2, Plus, Terminal, Trash2, X } from "lucide-react-native";
import type {
  PluginAgentPanelProps,
  PluginTab,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useOverlayRegistration } from "@/keyboard";
import { openUrlInWorkspaceBrowser } from "@/desktop/browser/open-url-in-workspace";
import { useHostRuntimeClient, useHosts } from "@/runtime/host-runtime";
import { usePluginHostNavigation } from "@/plugins/host-navigation";
import { pluginIconComponent } from "@/plugins/icons";
import { PluginInstallationProvider } from "@/plugins/installation-provider";
import { resolvePluginPlatform } from "@/plugins/platform";
import { pluginRegistry } from "@/plugins/registry";
import { SurfaceErrorBoundary } from "@/plugins/surface-error-boundary";
import { toPluginTheme } from "@/plugins/theme";
import type { EvaluatedPluginWorkspacePanelContribution, InstalledPlugin } from "@/plugins/types";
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

const ThemedMaximize2 = withUnistyles(Maximize2);
const ThemedX = withUnistyles(X);
const ThemedTerminal = withUnistyles(Terminal);
const ThemedPlus = withUnistyles(Plus);
const ThemedMinimize2 = withUnistyles(Minimize2);
const ThemedTrash2 = withUnistyles(Trash2);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

const foregroundIconMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const subtleIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundExtraMuted });
const pluginThemeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

const SLOT_PADDING_TOP = 6;
const SLOT_PADDING_BOTTOM = 10;
const SLOT_VERTICAL_CHROME = SLOT_PADDING_TOP + SLOT_PADDING_BOTTOM;

const ICON_BUTTON_MOTION_DATASET = isWeb ? ({ paseoControl: "icon-button" } as const) : undefined;
const CHIP_MOTION_DATASET = isWeb ? ({ paseoControl: "chip" } as const) : undefined;

// Temporary bridge for local ambient inspector plugins before they explicitly declare
// `locations: ["drawer"]`. Action-oriented panels (such as conversation-share) are excluded.
const AMBIENT_DRAWER_PLUGIN_ORDER: Readonly<Record<string, number>> = {
  "paseo-bg-shell": 0,
  "observational-memory": 1,
};

interface DrawerPluginEntry {
  tabId: string;
  plugin: InstalledPlugin;
  contribution: EvaluatedPluginWorkspacePanelContribution;
  title: string;
  order: number;
}

export interface DockableOpenTerminal {
  tabId: string;
  terminalId: string;
}

interface BottomActivitySheetProps {
  workspaceKey: string;
  serverId: string;
  workspaceId: string;
  workspaceDirectory: string | null;
  activeAgentId: string | null;
  /** Strictly terminals owned by or available exclusively to the drawer (never open in top tabs). */
  drawerTerminalIds: readonly string[];
  /** An open terminal tab in the main workspace that can be moved into the drawer without duplicating. */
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

function useDrawerPluginEntries(
  serverId: string,
  activeAgentId: string | null,
): DrawerPluginEntry[] {
  const plugins = useSyncExternalStore(
    pluginRegistry.subscribe,
    pluginRegistry.getSnapshot,
    pluginRegistry.getSnapshot,
  );

  return useMemo(() => {
    const entries: DrawerPluginEntry[] = [];
    for (const plugin of plugins) {
      if (plugin.serverId !== serverId) continue;
      for (const panel of plugin.workspacePanels) {
        const explicitDrawer = panel.locations.includes("drawer");
        const bridgedAmbient = plugin.id in AMBIENT_DRAWER_PLUGIN_ORDER;
        if (!explicitDrawer && !bridgedAmbient) continue;
        if (panel.context === "agent" && !activeAgentId) continue;
        entries.push({
          tabId: pluginDrawerTabId(plugin.id, panel.id),
          plugin,
          contribution: panel,
          title: plugin.i18n.resolve(panel.title),
          order: AMBIENT_DRAWER_PLUGIN_ORDER[plugin.id] ?? 10,
        });
      }
    }
    entries.sort((left, right) => left.order - right.order || left.title.localeCompare(right.title));
    return entries;
  }, [activeAgentId, plugins, serverId]);
}

function DrawerPluginBodyBase({
  entry,
  serverId,
  workspaceId,
  activeAgentId,
  theme,
}: {
  entry: DrawerPluginEntry;
  serverId: string;
  workspaceId: string;
  activeAgentId: string | null;
  theme: PluginTheme;
}) {
  const [tabState, setTabState] = useState<JsonValue | undefined>(undefined);
  const client = useHostRuntimeClient(serverId);
  const hosts = useHosts();
  const hostLabel = hosts.find((candidate) => candidate.serverId === serverId)?.label ?? serverId;
  const host = useMemo(() => ({ id: serverId, label: hostLabel }), [hostLabel, serverId]);
  const layout = useMemo(() => ({ compact: false, platform: resolvePluginPlatform() }), []);
  const navigation = usePluginHostNavigation(serverId);
  const tab = useMemo<PluginTab>(
    () => ({
      id: `drawer:${entry.tabId}`,
      state: tabState,
      setState: (next) => setTabState(next),
      setModified: () => {},
    }),
    [entry.tabId, tabState],
  );

  if (!client) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyText}>Plugin host is offline.</Text>
      </View>
    );
  }

  let content = null;
  let Surface: unknown = null;
  if (entry.contribution.context === "workspace") {
    const props: PluginWorkspacePanelProps = {
      context: "workspace",
      params: {},
      revision: 0,
      tab,
      theme,
      host,
      layout,
      navigation,
      workspaceId,
    };
    const Component = entry.contribution.Component;
    Surface = Component;
    content = <Component {...props} />;
  } else if (activeAgentId) {
    const props: PluginAgentPanelProps = {
      context: "agent",
      params: { agentId: activeAgentId },
      revision: 0,
      tab,
      theme,
      host,
      layout,
      navigation,
      workspaceId,
      agentId: activeAgentId,
    };
    const Component = entry.contribution.Component;
    Surface = Component;
    content = <Component {...props} />;
  }

  return (
    <View style={styles.pluginSurfaceWrap}>
      <SurfaceErrorBoundary
        installation={entry.plugin}
        Surface={Surface}
        key={`drawer/${serverId}/${entry.tabId}/${activeAgentId ?? "workspace"}`}
      >
        <PluginInstallationProvider plugin={entry.plugin}>{content}</PluginInstallationProvider>
      </SurfaceErrorBoundary>
    </View>
  );
}

const DrawerPluginBody = withUnistyles(DrawerPluginBodyBase);

function SecondaryPluginChipBase({
  entry,
  active,
  onSelect,
  iconColor,
}: {
  entry: DrawerPluginEntry;
  active: boolean;
  onSelect: (tabId: string) => void;
  iconColor: string;
}) {
  const Icon = pluginIconComponent(entry.contribution.icon);
  const handlePress = useCallback(() => onSelect(entry.tabId), [entry.tabId, onSelect]);
  return (
    <Pressable
      testID={`workspace-bottom-sheet-plugin-${entry.plugin.id}`}
      dataSet={CHIP_MOTION_DATASET}
      accessibilityRole="tab"
      accessibilityState={{ selected: active }}
      onPress={handlePress}
      style={({ hovered, pressed }) => [
        styles.secondaryTab,
        active && styles.secondaryTabActive,
        (hovered || pressed) && !active && styles.secondaryTabHovered,
      ]}
    >
      <Icon size={12} color={iconColor} />
      <Text
        numberOfLines={1}
        style={[styles.secondaryTabLabel, active && styles.secondaryTabLabelActive]}
      >
        {entry.title}
      </Text>
    </Pressable>
  );
}

const SecondaryPluginChip = withUnistyles(SecondaryPluginChipBase);

export const BottomActivitySheet = memo(function BottomActivitySheet({
  workspaceKey,
  serverId,
  workspaceId,
  workspaceDirectory,
  activeAgentId,
  drawerTerminalIds,
  dockableOpenTerminal,
  isCreatingTerminal = false,
  maxContainerHeight,
  isWorkspaceFocused,
  onCreateDrawerTerminal,
  onCloseDrawerTerminal,
  onDockOpenTerminal,
  onPopOutTarget,
  onOpenWorkspaceFile,
}: BottomActivitySheetProps) {
  const { t } = useTranslation();
  const motion = useMotionProfile();
  const drawerState = useBottomDrawerStore(
    (state) => state.byWorkspace[workspaceKey] ?? CLOSED_BOTTOM_DRAWER_STATE,
  );
  const storedHeight = useBottomDrawerStore((state) => state.height);
  const closeDrawer = useBottomDrawerStore((state) => state.close);
  const setActiveTab = useBottomDrawerStore((state) => state.setActiveTab);
  const setActiveTerminal = useBottomDrawerStore((state) => state.setActiveTerminal);
  const setStoredHeight = useBottomDrawerStore((state) => state.setHeight);

  const pluginEntries = useDrawerPluginEntries(serverId, activeAgentId);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [handleHovered, setHandleHovered] = useState(false);

  const isOpen = drawerState.open;
  const activeTerminalId = useMemo(() => {
    if (drawerState.activeTerminalId && drawerTerminalIds.includes(drawerState.activeTerminalId)) {
      return drawerState.activeTerminalId;
    }
    return drawerTerminalIds.at(-1) ?? null;
  }, [drawerState.activeTerminalId, drawerTerminalIds]);

  // Terminal is always the primary default view; auxiliary plugins are opt-in only.
  const resolvedTabId = useMemo(() => {
    if (
      drawerState.activeTabId &&
      drawerState.activeTabId !== TERMINAL_DRAWER_TAB_ID &&
      pluginEntries.some((entry) => entry.tabId === drawerState.activeTabId)
    ) {
      return drawerState.activeTabId;
    }
    return TERMINAL_DRAWER_TAB_ID;
  }, [drawerState.activeTabId, pluginEntries]);

  const isTerminalView = resolvedTabId === TERMINAL_DRAWER_TAB_ID;
  const activePluginEntry = useMemo(
    () => (isTerminalView ? null : (pluginEntries.find((e) => e.tabId === resolvedTabId) ?? null)),
    [isTerminalView, pluginEntries, resolvedTabId],
  );

  // Smooth mount/unmount height + transform transition on Web.
  const [isRendered, setIsRendered] = useState(isOpen);
  const [isExpanded, setIsExpanded] = useState(isOpen);

  useEffect(() => {
    if (!isWeb || motion.reduced) {
      setIsRendered(isOpen);
      setIsExpanded(isOpen);
      return;
    }
    if (isOpen) {
      setIsRendered(true);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setIsExpanded(true);
        });
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    setIsExpanded(false);
    const timer = setTimeout(() => {
      setIsRendered(false);
    }, motion.sheetDurationMs + 20);
    return () => clearTimeout(timer);
  }, [isOpen, motion.reduced, motion.sheetDurationMs]);

  // Auto-create a drawer terminal when the user opens the drawer onto an empty terminal view.
  const autoCreateRequestedRef = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      autoCreateRequestedRef.current = false;
      return;
    }
    if (drawerTerminalIds.length > 0) {
      autoCreateRequestedRef.current = true;
      return;
    }
    if (
      isTerminalView &&
      workspaceDirectory &&
      !isCreatingTerminal &&
      !autoCreateRequestedRef.current
    ) {
      autoCreateRequestedRef.current = true;
      onCreateDrawerTerminal();
    }
  }, [
    drawerTerminalIds.length,
    isCreatingTerminal,
    isOpen,
    isTerminalView,
    onCreateDrawerTerminal,
    workspaceDirectory,
  ]);

  // Escape dismisses auxiliary plugin sheets, but NEVER hijacks Escape inside an active terminal
  // (vim, less, fzf, Claude CLI, etc. all rely on Escape).
  useOverlayRegistration({
    active: isOpen && isWorkspaceFocused && !isTerminalView,
    layer: 15,
    keys: ["Escape"],
    onKeyDown: (event) => {
      if (event.key !== "Escape") return false;
      closeDrawer(workspaceKey);
      return true;
    },
  });

  const handleClose = useCallback(() => {
    closeDrawer(workspaceKey);
  }, [closeDrawer, workspaceKey]);

  const handleSelectTerminalTab = useCallback(() => {
    setActiveTab(workspaceKey, TERMINAL_DRAWER_TAB_ID);
  }, [setActiveTab, workspaceKey]);

  const handleSelectPluginTab = useCallback(
    (tabId: string) => {
      setActiveTab(workspaceKey, tabId);
    },
    [setActiveTab, workspaceKey],
  );

  const handleSelectTerminalInstance = useCallback(
    (terminalId: string) => {
      setActiveTab(workspaceKey, TERMINAL_DRAWER_TAB_ID);
      setActiveTerminal(workspaceKey, terminalId);
    },
    [setActiveTab, setActiveTerminal, workspaceKey],
  );

  const handleCloseTerminalInstance = useCallback(
    (terminalId: string) => {
      if (!onCloseDrawerTerminal) return;
      if (drawerTerminalIds.length <= 1) {
        closeDrawer(workspaceKey);
      }
      onCloseDrawerTerminal(terminalId);
    },
    [closeDrawer, drawerTerminalIds.length, onCloseDrawerTerminal, workspaceKey],
  );

  const handleDockCurrentTerminal = useCallback(() => {
    if (!dockableOpenTerminal) return;
    onDockOpenTerminal(dockableOpenTerminal.tabId, dockableOpenTerminal.terminalId);
  }, [dockableOpenTerminal, onDockOpenTerminal]);

  const handlePopOut = useCallback(() => {
    if (activePluginEntry) {
      const target: WorkspaceTabTarget =
        activePluginEntry.contribution.context === "agent" && activeAgentId
          ? {
              kind: "plugin",
              pluginId: activePluginEntry.plugin.id,
              panelId: activePluginEntry.contribution.id,
              context: "agent",
              agentId: activeAgentId,
            }
          : {
              kind: "plugin",
              pluginId: activePluginEntry.plugin.id,
              panelId: activePluginEntry.contribution.id,
              context: "workspace",
            };
      closeDrawer(workspaceKey);
      onPopOutTarget(target);
      return;
    }
    if (activeTerminalId) {
      closeDrawer(workspaceKey);
      useBottomDrawerStore.getState().releaseTerminal(workspaceKey, activeTerminalId);
      onPopOutTarget({ kind: "terminal", terminalId: activeTerminalId });
    }
  }, [activeAgentId, activePluginEntry, activeTerminalId, closeDrawer, onPopOutTarget, workspaceKey]);

  const handleOpenFileExplorer = useCallback(() => {
    if (!workspaceDirectory) return;
    showExplorerSidebar({ isCompact: false, workspaceKey });
  }, [workspaceDirectory, workspaceKey]);

  const handleOpenBrowserUrl = useCallback(
    (url: string) => openUrlInWorkspaceBrowser({ serverId, workspaceId, url }),
    [serverId, workspaceId],
  );

  const dragStartRef = useRef<{ y: number; height: number } | null>(null);
  const currentHeight = clampBottomDrawerHeight(dragHeight ?? storedHeight, maxContainerHeight);
  const isDragging = dragHeight !== null;

  const handleResizePointerDown = useCallback(
    (event: { clientY?: number; preventDefault?: () => void }) => {
      if (!isWeb || typeof window === "undefined") return;
      event.preventDefault?.();
      const startY = typeof event.clientY === "number" ? event.clientY : 0;
      const startHeight = currentHeight;
      dragStartRef.current = { y: startY, height: startHeight };

      const handleMove = (moveEvent: PointerEvent) => {
        const origin = dragStartRef.current;
        if (!origin) return;
        const delta = origin.y - moveEvent.clientY;
        setDragHeight(clampBottomDrawerHeight(origin.height + delta, maxContainerHeight));
      };
      const handleUp = (upEvent: PointerEvent) => {
        const origin = dragStartRef.current;
        dragStartRef.current = null;
        window.removeEventListener("pointermove", handleMove);
        window.removeEventListener("pointerup", handleUp);
        window.removeEventListener("pointercancel", handleUp);
        if (!origin) return;
        const delta = origin.y - upEvent.clientY;
        const finalHeight = clampBottomDrawerHeight(origin.height + delta, maxContainerHeight);
        setDragHeight(null);
        setStoredHeight(finalHeight, maxContainerHeight);
      };

      window.addEventListener("pointermove", handleMove);
      window.addEventListener("pointerup", handleUp);
      window.addEventListener("pointercancel", handleUp);
    },
    [currentHeight, maxContainerHeight, setStoredHeight],
  );

  if (!isRendered) {
    return null;
  }

  const webResizeProps = isWeb
    ? ({
        onPointerDown: handleResizePointerDown,
        onPointerEnter: () => setHandleHovered(true),
        onPointerLeave: () => setHandleHovered(false),
      } as Record<string, unknown>)
    : undefined;
  const webResizeCursorStyle = isWeb ? ({ cursor: "ns-resize" } as unknown as ViewStyle) : null;
  const canPopOut = Boolean(activePluginEntry || activeTerminalId);
  const slotHeight = isExpanded ? currentHeight + SLOT_VERTICAL_CHROME : 0;

  const dockSlotWebMotionStyle = isWeb
    ? ({
        height: slotHeight,
        opacity: isExpanded ? 1 : 0,
        transitionProperty: isDragging || motion.reduced ? "none" : "height, opacity",
        transitionDuration:
          isDragging || motion.reduced
            ? "0ms"
            : "var(--paseo-dur-sheet, 300ms), var(--paseo-dur-fast, 160ms)",
        transitionTimingFunction:
          "var(--paseo-ease-sheet, cubic-bezier(0.19, 1, 0.22, 1)), var(--paseo-ease-silk, cubic-bezier(0.22, 1, 0.36, 1))",
        willChange: isDragging ? "height" : "height, opacity",
      } as unknown as ViewStyle)
    : ({ height: currentHeight + SLOT_VERTICAL_CHROME } as ViewStyle);

  const sheetWebMotionStyle = isWeb
    ? ({
        transform: isExpanded ? "translateY(0px)" : "translateY(12px)",
        transitionProperty: isDragging || motion.reduced ? "none" : "transform",
        transitionDuration: isDragging || motion.reduced ? "0ms" : "var(--paseo-dur-sheet, 300ms)",
        transitionTimingFunction: "var(--paseo-ease-sheet, cubic-bezier(0.19, 1, 0.22, 1))",
      } as unknown as ViewStyle)
    : undefined;

  return (
    <View
      style={[styles.dockSlot, dockSlotWebMotionStyle]}
      pointerEvents={isOpen ? "auto" : "none"}
      testID="workspace-bottom-activity-slot"
    >
      <View
        testID="workspace-bottom-activity-sheet"
        style={[styles.sheet, { height: currentHeight }, sheetWebMotionStyle]}
      >
        <View
          testID="workspace-bottom-sheet-resize-handle"
          style={[styles.dragHandleHitArea, webResizeCursorStyle]}
          {...webResizeProps}
        >
          <View
            style={[
              styles.dragHandlePill,
              (handleHovered || isDragging) && styles.dragHandlePillActive,
            ]}
          />
        </View>

        <View style={styles.header}>
          <View style={styles.headerLeft} testID="workspace-bottom-sheet-tabs">
            {drawerTerminalIds.length > 1 ? (
              <View style={styles.terminalTabsRow}>
                {drawerTerminalIds.map((terminalId, index) => {
                  const active = isTerminalView && terminalId === activeTerminalId;
                  return (
                    <View
                      key={terminalId}
                      style={[styles.terminalTabChip, active && styles.terminalTabChipActive]}
                    >
                      <Pressable
                        dataSet={CHIP_MOTION_DATASET}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: active }}
                        onPress={() => handleSelectTerminalInstance(terminalId)}
                        style={styles.terminalTabChipMain}
                      >
                        <ThemedTerminal
                          size={12}
                          uniProps={active ? foregroundIconMapping : mutedIconMapping}
                        />
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.terminalTabLabel,
                            active && styles.terminalTabLabelActive,
                          ]}
                        >
                          {`${t("workspace.tabs.activityDrawer.terminal")} ${index + 1}`}
                        </Text>
                      </Pressable>
                      {onCloseDrawerTerminal ? (
                        <Pressable
                          testID={`workspace-bottom-sheet-close-terminal-${terminalId}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("common.close")}
                          onPress={() => handleCloseTerminalInstance(terminalId)}
                          style={({ hovered }) => [
                            styles.terminalTabClose,
                            hovered && styles.terminalTabCloseHovered,
                          ]}
                        >
                          <ThemedX size={11} uniProps={subtleIconMapping} />
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : (
              <Pressable
                testID="workspace-bottom-sheet-terminal-tab"
                dataSet={CHIP_MOTION_DATASET}
                accessibilityRole="tab"
                accessibilityState={{ selected: isTerminalView }}
                onPress={handleSelectTerminalTab}
                style={({ hovered }) => [
                  styles.primaryTerminalTab,
                  isTerminalView && styles.primaryTerminalTabActive,
                  hovered && !isTerminalView && styles.primaryTerminalTabHovered,
                ]}
              >
                <ThemedTerminal
                  size={13}
                  uniProps={isTerminalView ? foregroundIconMapping : mutedIconMapping}
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.primaryTerminalLabel,
                    isTerminalView && styles.primaryTerminalLabelActive,
                  ]}
                >
                  {t("workspace.tabs.activityDrawer.terminal")}
                </Text>
              </Pressable>
            )}

            <Tooltip enabledOnDesktop enabledOnMobile={false}>
              <TooltipTrigger
                testID="workspace-bottom-sheet-new-terminal"
                dataSet={ICON_BUTTON_MOTION_DATASET}
                accessibilityRole="button"
                accessibilityLabel={t("workspace.tabs.activityDrawer.newTerminal")}
                onPress={onCreateDrawerTerminal}
                style={({ hovered, pressed }) => [
                  styles.iconButton,
                  (hovered || pressed) && styles.iconButtonHovered,
                ]}
              >
                <ThemedPlus size={14} uniProps={mutedIconMapping} />
              </TooltipTrigger>
              <TooltipContent side="top" offset={6}>
                <Text style={styles.tooltipText}>
                  {t("workspace.tabs.activityDrawer.newTerminal")}
                </Text>
              </TooltipContent>
            </Tooltip>

            {isTerminalView && drawerTerminalIds.length === 1 && activeTerminalId && onCloseDrawerTerminal ? (
              <Tooltip enabledOnDesktop enabledOnMobile={false}>
                <TooltipTrigger
                  testID={`workspace-bottom-sheet-close-terminal-${activeTerminalId}`}
                  dataSet={ICON_BUTTON_MOTION_DATASET}
                  accessibilityRole="button"
                  accessibilityLabel={t("common.close")}
                  onPress={() => handleCloseTerminalInstance(activeTerminalId)}
                  style={({ hovered, pressed }) => [
                    styles.iconButton,
                    (hovered || pressed) && styles.iconButtonHovered,
                  ]}
                >
                  <ThemedTrash2 size={13} uniProps={subtleIconMapping} />
                </TooltipTrigger>
                <TooltipContent side="top" offset={6}>
                  <Text style={styles.tooltipText}>{t("common.close")}</Text>
                </TooltipContent>
              </Tooltip>
            ) : null}
          </View>

          <View style={styles.headerRight}>
            {pluginEntries.length > 0 ? (
              <View style={styles.secondaryTabsRow}>
                {pluginEntries.map((entry) => {
                  const active = resolvedTabId === entry.tabId;
                  return (
                    <SecondaryPluginChip
                      key={entry.tabId}
                      entry={entry}
                      active={active}
                      onSelect={handleSelectPluginTab}
                      uniProps={(theme: Theme) => ({
                        iconColor: active
                          ? theme.colors.foreground
                          : theme.colors.foregroundExtraMuted,
                      })}
                    />
                  );
                })}
                <View style={styles.headerDivider} />
              </View>
            ) : null}

            {isTerminalView && dockableOpenTerminal ? (
              <Tooltip enabledOnDesktop enabledOnMobile={false}>
                <TooltipTrigger
                  testID="workspace-bottom-sheet-dock-terminal"
                  dataSet={ICON_BUTTON_MOTION_DATASET}
                  accessibilityRole="button"
                  accessibilityLabel={t("workspace.tabs.activityDrawer.moveHere")}
                  onPress={handleDockCurrentTerminal}
                  style={({ hovered, pressed }) => [
                    styles.iconButton,
                    (hovered || pressed) && styles.iconButtonHovered,
                  ]}
                >
                  <ThemedMinimize2 size={13} uniProps={mutedIconMapping} />
                </TooltipTrigger>
                <TooltipContent side="top" offset={6}>
                  <Text style={styles.tooltipText}>
                    {t("workspace.tabs.activityDrawer.moveHere")}
                  </Text>
                </TooltipContent>
              </Tooltip>
            ) : null}

            {canPopOut ? (
              <Tooltip enabledOnDesktop enabledOnMobile={false}>
                <TooltipTrigger
                  testID="workspace-bottom-sheet-pop-out"
                  dataSet={ICON_BUTTON_MOTION_DATASET}
                  accessibilityRole="button"
                  accessibilityLabel={t("workspace.tabs.activityDrawer.popOut")}
                  onPress={handlePopOut}
                  style={({ hovered, pressed }) => [
                    styles.iconButton,
                    (hovered || pressed) && styles.iconButtonHovered,
                  ]}
                >
                  <ThemedMaximize2 size={13} uniProps={mutedIconMapping} />
                </TooltipTrigger>
                <TooltipContent side="top" offset={6}>
                  <Text style={styles.tooltipText}>
                    {t("workspace.tabs.activityDrawer.popOut")}
                  </Text>
                </TooltipContent>
              </Tooltip>
            ) : null}

            <Pressable
              testID="workspace-bottom-sheet-close"
              dataSet={ICON_BUTTON_MOTION_DATASET}
              accessibilityRole="button"
              accessibilityLabel={t("common.close")}
              onPress={handleClose}
              style={({ hovered, pressed }) => [
                styles.iconButton,
                (hovered || pressed) && styles.iconButtonHovered,
              ]}
            >
              <ThemedX size={14} uniProps={mutedIconMapping} />
            </Pressable>
          </View>
        </View>

        <View style={styles.body}>
          {activePluginEntry ? (
            <DrawerPluginBody
              entry={activePluginEntry}
              serverId={serverId}
              workspaceId={workspaceId}
              activeAgentId={activeAgentId}
              uniProps={pluginThemeMapping}
            />
          ) : activeTerminalId && workspaceDirectory ? (
            <View style={styles.terminalSection}>
              <View style={styles.terminalWell}>
                <Suspense fallback={null}>
                  <LazyTerminalPane
                    serverId={serverId}
                    cwd={workspaceDirectory}
                    terminalId={activeTerminalId}
                    isWorkspaceFocused={isWorkspaceFocused}
                    isPaneFocused={isWorkspaceFocused}
                    onOpenFileExplorer={handleOpenFileExplorer}
                    onOpenWorkspaceFile={onOpenWorkspaceFile}
                    onOpenBrowserUrl={handleOpenBrowserUrl}
                  />
                </Suspense>
              </View>
            </View>
          ) : isCreatingTerminal || (workspaceDirectory && autoCreateRequestedRef.current) ? (
            <View style={styles.emptyState} testID="workspace-bottom-sheet-terminal-loading">
              <ThemedLoadingSpinner size="small" uniProps={mutedIconMapping} />
            </View>
          ) : (
            <View style={styles.emptyState}>
              <Text style={styles.emptyText}>{t("workspace.tabs.activityDrawer.empty")}</Text>
              {workspaceDirectory ? (
                <Button size="sm" variant="secondary" onPress={onCreateDrawerTerminal}>
                  {t("workspace.tabs.activityDrawer.newTerminal")}
                </Button>
              ) : null}
            </View>
          )}
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  dockSlot: {
    flexShrink: 0,
    paddingHorizontal: 12,
    paddingTop: SLOT_PADDING_TOP,
    paddingBottom: SLOT_PADDING_BOTTOM,
    backgroundColor: "transparent",
    overflow: "hidden",
  },
  sheet: {
    width: "100%",
    borderRadius: 16,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    overflow: "hidden",
    ...(isWeb
      ? {
          boxShadow:
            theme.colorScheme === "dark"
              ? "0 12px 32px rgba(0, 0, 0, 0.36)"
              : "0 8px 26px rgba(24, 20, 14, 0.08)",
        }
      : theme.shadow.lg),
  },
  dragHandleHitArea: {
    height: 11,
    alignItems: "center",
    justifyContent: "center",
    userSelect: "none",
  },
  dragHandlePill: {
    width: 32,
    height: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.borderAccent,
    opacity: 0.45,
    ...(isWeb
      ? {
          transitionProperty: "opacity, width, background-color",
          transitionDuration: "160ms",
          transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
        }
      : {}),
  },
  dragHandlePillActive: {
    width: 44,
    opacity: 0.9,
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  header: {
    paddingHorizontal: 10,
    paddingTop: 1,
    paddingBottom: 7,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    userSelect: "none",
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  terminalTabsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    flexShrink: 1,
    minWidth: 0,
  },
  primaryTerminalTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: "transparent",
  },
  primaryTerminalTabActive: {
    backgroundColor: theme.colors.surface2,
  },
  primaryTerminalTabHovered: {
    backgroundColor: theme.colors.surface2,
    opacity: 0.85,
  },
  primaryTerminalLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.medium,
  },
  primaryTerminalLabelActive: {
    color: theme.colors.foreground,
  },
  terminalTabChip: {
    flexDirection: "row",
    alignItems: "center",
    height: 26,
    paddingLeft: 9,
    paddingRight: 4,
    borderRadius: 8,
    gap: 3,
    backgroundColor: "transparent",
  },
  terminalTabChipActive: {
    backgroundColor: theme.colors.surface2,
  },
  terminalTabChipMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: "100%",
  },
  terminalTabLabel: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  terminalTabLabelActive: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  terminalTabClose: {
    width: 18,
    height: 18,
    borderRadius: 5,
    alignItems: "center",
    justifyContent: "center",
  },
  terminalTabCloseHovered: {
    backgroundColor: theme.colors.surface3,
  },
  headerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  secondaryTabsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    marginRight: 2,
  },
  secondaryTab: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 7,
    backgroundColor: "transparent",
  },
  secondaryTabHovered: {
    backgroundColor: theme.colors.surface2,
  },
  secondaryTabActive: {
    backgroundColor: theme.colors.surface2,
  },
  secondaryTabLabel: {
    fontSize: 11.5,
    color: theme.colors.foregroundExtraMuted,
    fontWeight: theme.fontWeight.normal,
  },
  secondaryTabLabelActive: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  headerDivider: {
    width: 1,
    height: 14,
    backgroundColor: theme.colors.border,
    marginHorizontal: 4,
    opacity: 0.7,
  },
  iconButton: {
    width: 26,
    height: 26,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  iconButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  tooltipText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.popoverForeground,
  },
  body: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface1,
  },
  pluginSurfaceWrap: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: 10,
    paddingBottom: 10,
  },
  terminalSection: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: 8,
    paddingBottom: 8,
  },
  terminalWell: {
    flex: 1,
    minHeight: 0,
    borderRadius: 10,
    backgroundColor: theme.colors.terminal.background,
    paddingHorizontal: 8,
    paddingVertical: 4,
    overflow: "hidden",
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 16,
  },
  emptyText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
