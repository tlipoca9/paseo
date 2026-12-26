import type { DesktopSidebarMode } from "@/hooks/use-settings/storage";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { CommandCenterContribution, CommandCenterIcon } from "./contributions";

export function selectLeftSidebarToggle<T extends () => void>(options: {
  isCompact: boolean;
  desktopSidebarMode: DesktopSidebarMode;
  overlayLeftSidebar?: boolean;
  toggleMobileAgentList: T;
  toggleDesktopAgentList: T;
}): T {
  const usesOverlay =
    options.isCompact || (options.overlayLeftSidebar ?? options.desktopSidebarMode === "rail");
  return usesOverlay ? options.toggleMobileAgentList : options.toggleDesktopAgentList;
}

export interface GroupingCommandCenterSource {
  groupMode: SidebarGroupMode;
  labels: {
    section: string;
    groupByRecent: string;
    groupByProject: string;
    groupByStatus: string;
  };
  icons: {
    recent?: CommandCenterIcon;
    project?: CommandCenterIcon;
    status?: CommandCenterIcon;
  };
  setGroupMode(mode: SidebarGroupMode): void;
}

const GROUPING_MODES: readonly SidebarGroupMode[] = ["recent", "project", "status"];

// Emit one entry for each sidebar grouping mode the user is not currently in.
export function buildGroupingContributions(
  source: GroupingCommandCenterSource,
): CommandCenterContribution[] {
  const titleByMode: Record<SidebarGroupMode, string> = {
    recent: source.labels.groupByRecent,
    project: source.labels.groupByProject,
    status: source.labels.groupByStatus,
  };
  const iconByMode: Record<SidebarGroupMode, CommandCenterIcon | undefined> = {
    recent: source.icons.recent,
    project: source.icons.project,
    status: source.icons.status,
  };
  const keywordsByMode: Record<SidebarGroupMode, readonly string[]> = {
    recent: ["group", "grouping", "sort", "sidebar", "recent", "timeline", "date"],
    project: ["group", "grouping", "sort", "sidebar", "project", "repo"],
    status: ["group", "grouping", "sort", "sidebar", "status"],
  };

  return GROUPING_MODES.filter((mode) => mode !== source.groupMode).map((target, index) => ({
    id: `sidebar-grouping-${target}`,
    group: "actions",
    groupRank: 0,
    rank: 8 + index,
    keywords: keywordsByMode[target],
    visibility: "query",
    run: () => source.setGroupMode(target),
    presentation: {
      kind: "action",
      title: titleByMode[target],
      sectionTitle: source.labels.section,
      icon: iconByMode[target],
    },
  }));
}
