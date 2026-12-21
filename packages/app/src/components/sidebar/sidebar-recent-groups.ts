import type { TFunction } from "i18next";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";

export type RecentBucket = "today" | "lastTwoDays" | "earlier";

export const RECENT_BUCKET_ORDER: readonly RecentBucket[] = [
  "today",
  "lastTwoDays",
  "earlier",
];

const RECENT_BUCKET_LABEL_KEYS: Record<RecentBucket, string> = {
  today: "sidebar.display.recentGroups.today",
  lastTwoDays: "sidebar.display.recentGroups.lastTwoDays",
  earlier: "sidebar.display.recentGroups.earlier",
};

export interface RecentGroup {
  bucket: RecentBucket;
  label: string;
  rows: SidebarWorkspaceEntry[];
}

export function getRecentBucketLabel(bucket: RecentBucket, t: TFunction): string {
  return t(RECENT_BUCKET_LABEL_KEYS[bucket]);
}

/**
 * Classifies an activity timestamp into local calendar day buckets:
 * - `today`: local calendar day 0 (00:00:00.000 today onwards)
 * - `lastTwoDays`: local calendar days -1 and -2 (00:00:00.000 two days ago up to start of today)
 * - `earlier`: older than 2 calendar days ago or missing timestamp
 */
export function classifyRecentBucket(
  activityAt: Date | null,
  now: Date = new Date(),
): RecentBucket {
  if (!activityAt) return "earlier";
  const time = activityAt.getTime();
  if (Number.isNaN(time)) return "earlier";

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (time >= startOfToday) return "today";

  const startOfLastTwoDays = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - 2,
  ).getTime();
  if (time >= startOfLastTwoDays) return "lastTwoDays";

  return "earlier";
}

export function buildRecentGroups(
  workspaces: readonly SidebarWorkspaceEntry[],
  projectNamesByViewKey: ReadonlyMap<string, string>,
  t: TFunction,
  now: Date = new Date(),
): RecentGroup[] {
  const bucketRows = new Map<RecentBucket, SidebarWorkspaceEntry[]>();

  for (const ws of workspaces) {
    const bucket = classifyRecentBucket(ws.statusEnteredAt, now);
    let rows = bucketRows.get(bucket);
    if (!rows) {
      rows = [];
      bucketRows.set(bucket, rows);
    }
    rows.push(ws);
  }

  const groups: RecentGroup[] = [];

  for (const bucket of RECENT_BUCKET_ORDER) {
    const rows = bucketRows.get(bucket);
    if (!rows || rows.length === 0) continue;

    rows.sort((a, b) => compareRecentRows(a, b, projectNamesByViewKey));
    groups.push({
      bucket,
      label: getRecentBucketLabel(bucket, t),
      rows,
    });
  }

  return groups;
}

function compareRecentRows(
  a: SidebarWorkspaceEntry,
  b: SidebarWorkspaceEntry,
  projectNamesByViewKey: ReadonlyMap<string, string>,
): number {
  const aTime = a.statusEnteredAt?.getTime() ?? null;
  const bTime = b.statusEnteredAt?.getTime() ?? null;

  if (aTime !== null && bTime !== null) {
    if (aTime !== bTime) return bTime - aTime;
  } else if (aTime !== null) {
    return -1;
  } else if (bTime !== null) {
    return 1;
  }

  const aProject = projectNamesByViewKey.get(a.projectViewKey) ?? "";
  const bProject = projectNamesByViewKey.get(b.projectViewKey) ?? "";
  const projectCmp = aProject.localeCompare(bProject);
  if (projectCmp !== 0) return projectCmp;

  const nameCmp = a.name.localeCompare(b.name);
  if (nameCmp !== 0) return nameCmp;

  return a.workspaceKey.localeCompare(b.workspaceKey);
}
