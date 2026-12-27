/**
 * @vitest-environment jsdom
 */
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useSessionStore,
  type ProjectDescriptor,
  type WorkspaceDescriptor,
} from "@/stores/session-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { SidebarModelProvider, useSidebarModel } from "./sidebar-model";

const TEST_HOST = "srv_test";
const TEST_HOSTS = [{ serverId: TEST_HOST, label: "Local" }];
const TEST_RUNTIME = { acquireDirectoryDemand: () => () => {} };

vi.mock("@/runtime/host-runtime", () => ({
  useHosts: () => TEST_HOSTS,
  useHostRegistryLoaded: () => true,
  getHostRuntimeStore: () => TEST_RUNTIME,
}));

function Provider({ children }: { children: ReactNode }) {
  return <SidebarModelProvider active>{children}</SidebarModelProvider>;
}

function makeWorkspace(
  overrides: Partial<WorkspaceDescriptor> & { id: string },
): WorkspaceDescriptor {
  return {
    projectId: "proj-1",
    projectDisplayName: "demo",
    projectRootPath: "/tmp/demo",
    projectKind: "git",
    workspaceDirectory: `/tmp/demo/${overrides.id}`,
    workspaceKind: "checkout",
    name: overrides.id,
    status: "done",
    statusEnteredAt: null,
    createdAt: new Date("2026-12-26T00:00:00.000Z"),
    lastUserMessageAt: null,
    archivingAt: null,
    pinnedAt: null,
    background: false,
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

afterEach(() => {
  useSessionStore.setState({ sessions: {} });
  useSidebarViewStore.setState({ showBackground: false });
});

describe("sidebar model", () => {
  // Every sidebar surface reads this model, so a new value re-renders the whole sidebar.
  it("keeps the model while a render changes none of its inputs", () => {
    const { result, rerender } = renderHook(() => useSidebarModel(), { wrapper: Provider });
    const previous = result.current;

    rerender();

    expect(result.current).toBe(previous);
  });

  it("hides child subagent workspaces carrying parentWorkspaceId even when showBackground is toggled on", () => {
    const project: ProjectDescriptor = {
      projectId: "proj-1",
      projectKey: "proj-1",
      projectDisplayName: "demo",
      projectCustomName: null,
      projectRootPath: "/tmp/demo",
      projectKind: "git",
    };
    const rootWs = makeWorkspace({ id: "ws-root", name: "Main task" });
    const subagentWs = makeWorkspace({
      id: "ws-sub",
      name: "Subagent worktree",
      parentWorkspaceId: "ws-root",
    });
    useSessionStore.setState({
      sessions: {
        [TEST_HOST]: {
          hasHydratedWorkspaces: true,
          projects: new Map([[project.projectId, project]]),
          workspaces: new Map([
            [rootWs.id, rootWs],
            [subagentWs.id, subagentWs],
          ]),
          workspaceAgentActivity: new Map(),
        } as never,
      },
    });
    useSidebarViewStore.setState({ showBackground: true });

    const { result } = renderHook(() => useSidebarModel(), { wrapper: Provider });

    expect([...result.current.workspaceEntriesByKey.keys()]).toEqual([`${TEST_HOST}:ws-root`]);
    const workspaceIds: string[] = [];
    for (const group of result.current.projects) {
      for (const workspace of group.workspaces) {
        workspaceIds.push(workspace.workspaceId);
      }
    }
    expect(workspaceIds).toEqual(["ws-root"]);
  });
});
