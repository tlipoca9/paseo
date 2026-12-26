import { describe, expect, it } from "vitest";
import type { SidebarGroupMode } from "@/stores/sidebar-view-store";
import type { CommandCenterIconProps } from "./contributions";
import {
  buildGroupingContributions,
  selectLeftSidebarToggle,
  type GroupingCommandCenterSource,
} from "./root-contributions";

function RecentIcon(_props: CommandCenterIconProps) {
  return null;
}

function ProjectIcon(_props: CommandCenterIconProps) {
  return null;
}

function StatusIcon(_props: CommandCenterIconProps) {
  return null;
}

function source(groupMode: SidebarGroupMode): {
  value: GroupingCommandCenterSource;
  applied: SidebarGroupMode[];
} {
  const applied: SidebarGroupMode[] = [];
  return {
    value: {
      groupMode,
      labels: {
        section: "Actions",
        groupByRecent: "Group by recent",
        groupByProject: "Group by project",
        groupByStatus: "Group by status",
      },
      icons: { recent: RecentIcon, project: ProjectIcon, status: StatusIcon },
      setGroupMode: (mode) => applied.push(mode),
    },
    applied,
  };
}

describe("grouping command center contributions", () => {
  it("offers recent and status while grouped by project", () => {
    const fixture = source("project");
    const contributions = buildGroupingContributions(fixture.value);

    expect(contributions.map((entry) => entry.presentation)).toEqual([
      expect.objectContaining({ title: "Group by recent", icon: RecentIcon }),
      expect.objectContaining({ title: "Group by status", icon: StatusIcon }),
    ]);

    contributions[0]!.run();
    contributions[1]!.run();
    expect(fixture.applied).toEqual(["recent", "status"]);
  });

  it("offers project and status while grouped by recent", () => {
    const fixture = source("recent");
    const contributions = buildGroupingContributions(fixture.value);

    expect(contributions.map((entry) => entry.presentation)).toEqual([
      expect.objectContaining({ title: "Group by project", icon: ProjectIcon }),
      expect.objectContaining({ title: "Group by status", icon: StatusIcon }),
    ]);

    contributions[0]!.run();
    expect(fixture.applied).toEqual(["project"]);
  });

  it("offers recent and project while grouped by status", () => {
    const fixture = source("status");
    const contributions = buildGroupingContributions(fixture.value);

    expect(contributions.map((entry) => entry.presentation)).toEqual([
      expect.objectContaining({ title: "Group by recent", icon: RecentIcon }),
      expect.objectContaining({ title: "Group by project", icon: ProjectIcon }),
    ]);
  });

  it("stays out of the default empty-query list with deterministic ranks", () => {
    for (const mode of ["recent", "project", "status"] as const) {
      const contributions = buildGroupingContributions(source(mode).value);
      expect(contributions).toHaveLength(2);
      for (const contribution of contributions) {
        expect(contribution.visibility).toBe("query");
        expect(contribution.group).toBe("actions");
      }
      expect(contributions[0]!.rank).toBe(8);
      expect(contributions[1]!.rank).toBe(9);
    }
  });

  it("routes left sidebar toggle to the overlay drawer on compact layouts and desktop rail mode", () => {
    const mobile = () => "mobile";
    const desktop = () => "desktop";
    expect(
      selectLeftSidebarToggle({
        isCompact: false,
        desktopSidebarMode: "rail",
        toggleMobileAgentList: mobile,
        toggleDesktopAgentList: desktop,
      }),
    ).toBe(mobile);
    expect(
      selectLeftSidebarToggle({
        isCompact: true,
        desktopSidebarMode: "dock",
        toggleMobileAgentList: mobile,
        toggleDesktopAgentList: desktop,
      }),
    ).toBe(mobile);
    expect(
      selectLeftSidebarToggle({
        isCompact: false,
        desktopSidebarMode: "dock",
        toggleMobileAgentList: mobile,
        toggleDesktopAgentList: desktop,
      }),
    ).toBe(desktop);
    // Division layout disables desktop icon rail even if user prefers rail mode.
    expect(
      selectLeftSidebarToggle({
        isCompact: false,
        desktopSidebarMode: "rail",
        overlayLeftSidebar: false,
        toggleMobileAgentList: mobile,
        toggleDesktopAgentList: desktop,
      }),
    ).toBe(desktop);
  });
});
