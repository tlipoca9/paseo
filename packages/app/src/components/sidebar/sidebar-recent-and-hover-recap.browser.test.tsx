import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Text, View } from "react-native";
import { PortalProvider } from "@gorhom/portal";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";

vi.mock("@/components/sidebar-workspace-list", () => ({
  PrBadge: () => null,
}));

vi.mock("lucide-react-native", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const stub = () => null;
  return {
    ...actual,
    Check: actual.Check ?? stub,
    Copy: actual.Copy ?? stub,
    ExternalLink: actual.ExternalLink ?? stub,
    FileDiff: actual.FileDiff ?? stub,
    Folder: actual.Folder ?? stub,
    GitBranch: actual.GitBranch ?? stub,
    Server: actual.Server ?? stub,
  };
});
import { i18n } from "@/i18n/i18next";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  clearWorkspaceHoverRecapCache,
  WORKSPACE_HOVER_OPEN_DELAY_MS,
  WorkspaceHoverCard,
} from "@/components/workspace-hover-card";
import { SidebarActiveIndicatorHost } from "./sidebar-active-indicator";
import { SidebarGroupModeSwitcher } from "./sidebar-group-mode-switcher";
import { buildRecentGroups } from "./sidebar-recent-groups";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const host = document.createElement("div");
host.style.position = "relative";
host.style.width = "320px";
host.style.height = "600px";
document.body.appendChild(host);
const root = createRoot(host);

function makeWorkspace(
  id: string,
  name: string,
  statusEnteredAt: Date | null,
): SidebarWorkspaceEntry {
  return {
    workspaceKey: `srv-1:${id}`,
    serverId: "srv-1",
    workspaceId: id,
    projectViewKey: "proj-1",
    projectName: "Paseo",
    projectKind: "git",
    workspaceKind: "worktree",
    name,
    workspaceDirectory: `/repo/${id}`,
    workspaceDirectoryLabel: id,
    title: name,
    currentBranch: `feat/${id}`,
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
  };
}

function SidebarSwitcherHarness({
  selectedId,
  workspaces,
  now,
}: {
  selectedId: string;
  workspaces: SidebarWorkspaceEntry[];
  now: Date;
}) {
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const recentGroups = buildRecentGroups(
    workspaces,
    new Map([["proj-1", "Paseo"]]),
    i18n.t,
    now,
  );

  return (
    <I18nextProvider i18n={i18n}>
      <PortalProvider>
        <View style={{ padding: 8, gap: 8 }}>
          <SidebarGroupModeSwitcher />
          <SidebarActiveIndicatorHost activeKey={`srv-1:${selectedId}`} style={{ gap: 4 }}>
            {groupMode === "recent"
              ? recentGroups.map((group) => (
                  <View key={`recent:${group.bucket}`} testID={`recent-group-${group.bucket}`}>
                    <Text>{group.label}</Text>
                    {group.rows.map((ws) => (
                      <View
                        key={ws.workspaceKey}
                        testID={`row-${ws.workspaceId}`}
                        dataSet={
                          ws.workspaceId === selectedId ? { sidebarSelectedRow: "true" } : undefined
                        }
                        style={{ height: 34, justifyContent: "center" }}
                      >
                        <Text>{ws.name}</Text>
                      </View>
                    ))}
                  </View>
                ))
              : workspaces.map((ws) => (
                  <View
                    key={ws.workspaceKey}
                    testID={`row-${ws.workspaceId}`}
                    dataSet={
                      ws.workspaceId === selectedId ? { sidebarSelectedRow: "true" } : undefined
                    }
                    style={{ height: 34, justifyContent: "center" }}
                  >
                    <Text>{ws.name}</Text>
                  </View>
                ))}
          </SidebarActiveIndicatorHost>
        </View>
      </PortalProvider>
    </I18nextProvider>
  );
}

function HoverRecapHarness({
  workspace,
  isActive = false,
  isDragging = false,
}: {
  workspace: SidebarWorkspaceEntry;
  isActive?: boolean;
  isDragging?: boolean;
}) {
  return (
    <I18nextProvider i18n={i18n}>
      <PortalProvider>
        <View style={{ padding: 24 }}>
          <WorkspaceHoverCard
            workspace={workspace}
            prHint={null}
            isActive={isActive}
            isDragging={isDragging}
          >
            <View
              testID={`hover-trigger-${workspace.workspaceId}`}
              style={{ width: 200, height: 36, justifyContent: "center" }}
            >
              <Text>{workspace.name}</Text>
            </View>
          </WorkspaceHoverCard>
        </View>
        <FloatingPanelPortalHost />
      </PortalProvider>
    </I18nextProvider>
  );
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Sidebar Recent/Project switcher and WorkspaceHoverCard recap", () => {
  const runtime = getHostRuntimeStore() as unknown as {
    getClient: (serverId: string) => unknown;
  };
  let originalGetClient: (serverId: string) => unknown;

  beforeEach(async () => {
    await page.viewport(1280, 800);
    originalGetClient = runtime.getClient;
    clearWorkspaceHoverRecapCache();
    useSidebarViewStore.setState({ groupMode: "recent" });
  });

  afterEach(async () => {
    runtime.getClient = originalGetClient;
    clearWorkspaceHoverRecapCache();
    await act(async () => root.render(null));
  });

  it("switches between Recent and Project while keeping row DOM identity and active indicator stable", async () => {
    const now = new Date(2026, 11, 21, 15, 0, 0);
    const workspaces = [
      makeWorkspace("ws-today", "Today task", new Date(2026, 11, 21, 14, 0, 0)),
      makeWorkspace("ws-yesterday", "Yesterday task", new Date(2026, 11, 20, 12, 0, 0)),
      makeWorkspace("ws-earlier", "Older task", new Date(2026, 11, 10, 9, 0, 0)),
    ];

    await act(async () => {
      root.render(
        <SidebarSwitcherHarness selectedId="ws-today" workspaces={workspaces} now={now} />,
      );
    });

    const getIndicator = () =>
      host.querySelector<HTMLElement>('[data-testid="sidebar-active-indicator"]');

    expect(host.querySelector('[data-testid="recent-group-today"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="recent-group-lastTwoDays"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="recent-group-earlier"]')).not.toBeNull();

    // Capture DOM node references before switching active workspace in Recent mode.
    const todayNodeBefore = host.querySelector('[data-testid="row-ws-today"]');
    const yesterdayNodeBefore = host.querySelector('[data-testid="row-ws-yesterday"]');
    const earlierNodeBefore = host.querySelector('[data-testid="row-ws-earlier"]');

    await expect.poll(() => getIndicator()?.getBoundingClientRect().height).toBeGreaterThanOrEqual(16);

    // Switch active session within Recent mode — row DOM nodes MUST remain identical.
    await act(async () => {
      root.render(
        <SidebarSwitcherHarness selectedId="ws-earlier" workspaces={workspaces} now={now} />,
      );
    });

    expect(host.querySelector('[data-testid="row-ws-today"]')).toBe(todayNodeBefore);
    expect(host.querySelector('[data-testid="row-ws-yesterday"]')).toBe(yesterdayNodeBefore);
    expect(host.querySelector('[data-testid="row-ws-earlier"]')).toBe(earlierNodeBefore);

    const earlierRect = earlierNodeBefore!.getBoundingClientRect();
    await expect
      .poll(() => {
        const rect = getIndicator()?.getBoundingClientRect();
        return rect ? rect.top >= earlierRect.top && rect.bottom <= earlierRect.bottom : false;
      })
      .toBe(true);

    // Flip switcher from Recent -> Project in one click.
    const projectButton = host.querySelector<HTMLElement>(
      '[data-testid="sidebar-group-mode-project"]',
    );
    expect(projectButton).not.toBeNull();
    await act(async () => {
      projectButton!.click();
    });
    expect(useSidebarViewStore.getState().groupMode).toBe("project");
    expect(host.querySelector('[data-testid="recent-group-today"]')).toBeNull();

    await expect.poll(() => getIndicator()?.getBoundingClientRect().height).toBeGreaterThanOrEqual(16);
  });

  it("delays hover recap by 260ms, renders fetched recap and up to 3 topics, and caches repeats", async () => {
    const getSessionRecap = vi.fn().mockResolvedValue({
      requestId: "req-1",
      agentId: "agent-1",
      workspaceId: "ws-inactive",
      title: "Sidebar recall",
      recap: "Added chronological sidebar buckets and hover recap caching with calm typography.",
      topics: [
        { seq: 1, title: "Schema design", createdAt: "2026-12-21T01:00:00Z" },
        { seq: 2, title: "Recent buckets", createdAt: "2026-12-21T02:00:00Z" },
        { seq: 3, title: "Hover recap", createdAt: "2026-12-21T03:00:00Z" },
        { seq: 4, title: "Browser tests", createdAt: "2026-12-21T04:00:00Z" },
      ],
      latestActivityAt: "2026-12-21T04:00:00Z",
    });
    runtime.getClient = () => ({ getSessionRecap });

    const workspace = makeWorkspace("ws-inactive", "Sidebar recall", new Date());
    await act(async () => {
      root.render(<HoverRecapHarness workspace={workspace} isActive={false} />);
    });

    const triggerLocator = page.getByTestId("hover-trigger-ws-inactive");
    const trigger = host.querySelector<HTMLElement>('[data-testid="hover-trigger-ws-inactive"]')!;
    await userEvent.hover(triggerLocator);

    // Must NOT appear before the 260ms hover-intent delay elapses.
    await act(async () => {
      await wait(100);
    });
    expect(document.querySelector('[data-testid="workspace-hover-card"]')).toBeNull();
    expect(getSessionRecap).not.toHaveBeenCalled();

    // After 260ms, the card opens and fetches the recap + renders up to 3 topic pills.
    await act(async () => {
      await wait(WORKSPACE_HOVER_OPEN_DELAY_MS);
    });

    await expect
      .poll(() => document.querySelector('[data-testid="hover-card-recap-text"]')?.textContent)
      .toContain("chronological sidebar buckets");

    const topicPills = document.querySelectorAll('[data-testid="hover-card-recap-topic-pill"]');
    expect(topicPills).toHaveLength(3);
    expect(Array.from(topicPills).map((node) => node.textContent)).toEqual([
      "Recent buckets",
      "Hover recap",
      "Browser tests",
    ]);
    expect(getSessionRecap).toHaveBeenCalledTimes(1);
    expect(getSessionRecap).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-inactive" }),
    );

    // Dismiss via pointer-down immediately closes the card.
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.querySelector('[data-testid="workspace-hover-card"]')).toBeNull();

    // Leave and re-hover: should reuse short-TTL cache without another RPC call.
    await userEvent.unhover(triggerLocator);
    await userEvent.hover(triggerLocator);
    await act(async () => {
      await wait(WORKSPACE_HOVER_OPEN_DELAY_MS + 60);
    });
    expect(document.querySelector('[data-testid="hover-card-recap-text"]')?.textContent).toContain(
      "chronological sidebar buckets",
    );
    expect(getSessionRecap).toHaveBeenCalledTimes(1);
  });

  it("strictly suppresses hover recap for active workspaces and on pointer-down before 260ms", async () => {
    const getSessionRecap = vi.fn().mockResolvedValue({
      requestId: "req-2",
      agentId: "agent-2",
      workspaceId: "ws-active",
      title: "Active workspace",
      recap: "Should never be fetched or shown.",
      topics: [],
      latestActivityAt: "2026-12-21T04:00:00Z",
    });
    runtime.getClient = () => ({ getSessionRecap });

    // 1. Active workspace: never opens or fetches.
    const activeWorkspace = makeWorkspace("ws-active", "Active workspace", new Date());
    await act(async () => {
      root.render(<HoverRecapHarness workspace={activeWorkspace} isActive={true} />);
    });

    await userEvent.hover(page.getByTestId("hover-trigger-ws-active"));
    await act(async () => {
      await wait(WORKSPACE_HOVER_OPEN_DELAY_MS + 100);
    });
    expect(document.querySelector('[data-testid="workspace-hover-card"]')).toBeNull();
    expect(getSessionRecap).not.toHaveBeenCalled();

    // 2. Inactive workspace clicked during 260ms intent delay: pointerdown cancels open so no flash.
    const clickedWorkspace = makeWorkspace("ws-clicked", "Clicked workspace", new Date());
    await act(async () => {
      root.render(<HoverRecapHarness workspace={clickedWorkspace} isActive={false} />);
    });

    const clickedTrigger = host.querySelector<HTMLElement>(
      '[data-testid="hover-trigger-ws-clicked"]',
    )!;
    await userEvent.hover(page.getByTestId("hover-trigger-ws-clicked"));
    await act(async () => {
      await wait(80);
      clickedTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await wait(WORKSPACE_HOVER_OPEN_DELAY_MS + 100);
    });
    expect(document.querySelector('[data-testid="workspace-hover-card"]')).toBeNull();
    expect(getSessionRecap).not.toHaveBeenCalled();
  });
});
