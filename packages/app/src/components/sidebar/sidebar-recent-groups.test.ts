import { i18n } from "@/i18n/i18next";
import { ar } from "@/i18n/resources/ar";
import { en } from "@/i18n/resources/en";
import { es } from "@/i18n/resources/es";
import { fr } from "@/i18n/resources/fr";
import { ja } from "@/i18n/resources/ja";
import { ko } from "@/i18n/resources/ko";
import { ptBR } from "@/i18n/resources/pt-BR";
import { ru } from "@/i18n/resources/ru";
import { zhCN } from "@/i18n/resources/zh-CN";
import { describe, expect, it } from "vitest";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { buildRecentGroups, classifyRecentBucket } from "./sidebar-recent-groups";

function makeEntry(
  id: string,
  statusEnteredAt: Date | null,
  overrides: Partial<SidebarWorkspaceEntry> = {},
): SidebarWorkspaceEntry {
  return {
    workspaceKey: `srv:${id}`,
    serverId: "srv",
    workspaceId: id,
    projectViewKey: "proj-a",
    projectName: "Project A",
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    workspaceDirectory: `/repo/${id}`,
    workspaceDirectoryLabel: id,
    title: null,
    currentBranch: null,
    statusBucket: "done",
    statusEnteredAt,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    labels: [],
    ...overrides,
  };
}

describe("sidebar-recent-groups", () => {
  const now = new Date(2026, 11, 21, 14, 30, 0, 0); // Dec 21, 2026 14:30 local time

  it("classifies timestamps into today, lastTwoDays, and earlier by local calendar day boundaries", () => {
    // Exact start of today (Dec 21 00:00:00.000) -> today
    expect(classifyRecentBucket(new Date(2026, 11, 21, 0, 0, 0, 0), now)).toBe("today");
    // Later today -> today
    expect(classifyRecentBucket(new Date(2026, 11, 21, 14, 0, 0, 0), now)).toBe("today");
    // 1ms before today (Dec 20 23:59:59.999) -> lastTwoDays
    expect(classifyRecentBucket(new Date(2026, 11, 20, 23, 59, 59, 999), now)).toBe("lastTwoDays");
    // Exact start of 2 days ago (Dec 19 00:00:00.000) -> lastTwoDays
    expect(classifyRecentBucket(new Date(2026, 11, 19, 0, 0, 0, 0), now)).toBe("lastTwoDays");
    // 1ms before 2 days ago (Dec 18 23:59:59.999) -> earlier
    expect(classifyRecentBucket(new Date(2026, 11, 18, 23, 59, 59, 999), now)).toBe("earlier");
    // Null timestamp -> earlier
    expect(classifyRecentBucket(null, now)).toBe("earlier");
  });

  it("groups workspaces chronologically, sorts newest first within each bucket, and omits empty buckets", () => {
    const todayOlder = makeEntry("today-older", new Date(2026, 11, 21, 8, 0, 0));
    const todayNewer = makeEntry("today-newer", new Date(2026, 11, 21, 13, 45, 0));
    const twoDaysAgo = makeEntry("two-days-ago", new Date(2026, 11, 19, 9, 0, 0));
    const yesterday = makeEntry("yesterday", new Date(2026, 11, 20, 18, 0, 0));
    const lastWeek = makeEntry("last-week", new Date(2026, 11, 12, 10, 0, 0));
    const noTimestamp = makeEntry("no-timestamp", null);

    const groups = buildRecentGroups(
      [noTimestamp, todayOlder, twoDaysAgo, lastWeek, todayNewer, yesterday],
      new Map([["proj-a", "Project A"]]),
      i18n.t,
      now,
    );

    expect(groups.map((g) => g.bucket)).toEqual(["today", "lastTwoDays", "earlier"]);
    expect(groups[0]?.rows.map((r) => r.workspaceId)).toEqual(["today-newer", "today-older"]);
    expect(groups[1]?.rows.map((r) => r.workspaceId)).toEqual(["yesterday", "two-days-ago"]);
    expect(groups[2]?.rows.map((r) => r.workspaceId)).toEqual(["last-week", "no-timestamp"]);
  });

  it("omits buckets that have no matching workspaces", () => {
    const onlyYesterday = makeEntry("yesterday", new Date(2026, 11, 20, 12, 0, 0));
    const groups = buildRecentGroups(
      [onlyYesterday],
      new Map([["proj-a", "Project A"]]),
      i18n.t,
      now,
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]?.bucket).toBe("lastTwoDays");
    expect(groups[0]?.label).toBe(i18n.t("sidebar.display.recentGroups.lastTwoDays"));
  });

  it("verifies required recent & hover-recap i18n keys exist across all 9 locales", () => {
    const allLocales = [ar, en, es, fr, ja, ko, ptBR, ru, zhCN];
    expect(allLocales).toHaveLength(9);

    for (const translation of allLocales) {
      expect(translation.sidebar.display.grouping.recent.trim().length).toBeGreaterThan(0);
      expect(translation.sidebar.display.recentGroups.today.trim().length).toBeGreaterThan(0);
      expect(translation.sidebar.display.recentGroups.lastTwoDays.trim().length).toBeGreaterThan(0);
      expect(translation.sidebar.display.recentGroups.earlier.trim().length).toBeGreaterThan(0);
      expect(translation.workspace.hoverCard.recapTitle.trim().length).toBeGreaterThan(0);
      expect(translation.workspace.hoverCard.topicsTitle.trim().length).toBeGreaterThan(0);
    }
  });
});
