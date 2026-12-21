import React, { act, useCallback, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { Pressable, Text, TextInput, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  requestTimelineJump,
  useTimelineJumpIntentStore,
} from "@/stores/timeline-jump-intent-store";
import { createCommandCenterInteraction } from "./interaction";
import { COMMAND_CENTER_LIST_METRICS } from "./list-metrics";
import { CommandCenterMemoryPreviewPane } from "./memory-preview-pane";
import { projectCommandCenterRows } from "./results";
import { buildCommandCenterSections } from "./sections";
import { useSessionRecallSearch, type OpenRecallAgentInput } from "./session-recall";
import { createWorkspaceRanker } from "./workspace-search";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.stubGlobal("React", React);

const mocks = vi.hoisted(() => ({
  searchSessionRecall: vi.fn(),
  navigateToAgent: vi.fn(),
}));

vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({
    getClient: (serverId: string) =>
      serverId === "host-1" ? { searchSessionRecall: mocks.searchSessionRecall } : null,
  }),
}));

const HOSTS = [{ serverId: "host-1", label: "Mac Studio" }] as const;

function RecallCommandCenterHarness() {
  const [interaction] = useState(() => createCommandCenterInteraction(() => {}));
  const [rankWorkspaces] = useState(createWorkspaceRanker);
  const { query, activeId } = useSyncExternalStore(interaction.subscribe, interaction.getSnapshot);
  const recallSearch = useSessionRecallSearch({
    enabled: true,
    query,
    hosts: HOSTS,
  });

  const openRecallAgent = useCallback((input: OpenRecallAgentInput) => {
    if (input.matchSeq !== null) {
      requestTimelineJump({
        serverId: input.serverId,
        agentId: input.agentId,
        seq: input.matchSeq,
      });
    }
    mocks.navigateToAgent({
      serverId: input.serverId,
      agentId: input.agentId,
    });
  }, []);

  const sections = useMemo(
    () =>
      buildCommandCenterSections({
        tab: "all",
        query,
        rankWorkspaces,
        workspaces: [],
        archivedWorkspaces: [],
        archivedMatchedByHost: true,
        showBackground: false,
        currentWorkspaceId: null,
        contributions: [],
        files: [],
        recallHits: recallSearch.hits,
        showHost: false,
        openRecallAgent,
        titles: {
          recentWorkspaces: "Recent workspaces",
          workspaces: "Workspaces",
          memoryMatches: "Memory & transcript",
          files: "Files",
        },
      }),
    [openRecallAgent, query, rankWorkspaces, recallSearch.hits],
  );

  const projection = useMemo(
    () => projectCommandCenterRows(sections, COMMAND_CENTER_LIST_METRICS.compact),
    [sections],
  );
  const activeResult = useMemo(
    () => projection.selectableResults.find((result) => result.id === activeId) ?? null,
    [activeId, projection.selectableResults],
  );

  useLayoutEffect(() => {
    interaction.update({
      open: true,
      tab: "all",
      query,
      projection,
      loading: recallSearch.loading,
    });
  }, [interaction, projection, query, recallSearch.loading]);

  return (
    <View style={{ flexDirection: "row", width: 920, height: 520 }}>
      <View style={{ flex: 1 }}>
        <TextInput
          testID="command-center-input"
          value={query}
          onChangeText={interaction.setQuery}
          onSubmitEditing={() => activeResult?.run()}
        />
        {projection.selectableResults.map((result) => (
          <Pressable
            key={result.id}
            testID={`command-center-row-${result.id}`}
            onPress={() => result.run()}
          >
            <Text>{result.kind === "workspace" ? result.title : result.id}</Text>
          </Pressable>
        ))}
      </View>
      <CommandCenterMemoryPreviewPane
        result={activeResult}
        query={query}
        recallLoading={recallSearch.loading}
      />
    </View>
  );
}

const host = document.createElement("div");
host.style.width = "960px";
host.style.height = "600px";
document.body.appendChild(host);
const root = createRoot(host);

beforeEach(() => {
  mocks.searchSessionRecall.mockReset();
  mocks.navigateToAgent.mockReset();
  useTimelineJumpIntentStore.getState().reset();
});

afterEach(async () => {
  await act(async () => root.render(null));
});

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("CommandCenter memory recall preview", () => {
  it("renders the desktop Memory Preview pane for highlighted recall hits and emits a timeline jump on Enter", async () => {
    mocks.searchSessionRecall.mockResolvedValue({
      requestId: "req-1",
      hits: [
        {
          agentId: "agent-billing",
          workspaceId: "ws-billing",
          title: "Billing idempotency fix",
          workspaceName: "billing-fix",
          projectName: "payments",
          matchSource: "om_reflection",
          snippet: "Added idempotency keys to prevent duplicate billing webhooks",
          matchSeq: 17,
          recap: "Stabilized webhook retries and added idempotency guardrails.",
          topics: [
            {
              seq: 1,
              title: "Webhook retry audit",
              source: "living",
              createdAt: "2026-12-20T09:00:00.000Z",
            },
            {
              seq: 17,
              title: "Idempotency keys",
              source: "living",
              createdAt: "2026-12-20T10:00:00.000Z",
            },
          ],
          updatedAt: "2026-12-20T10:00:00.000Z",
          archived: false,
        },
      ],
    });

    await act(async () => {
      root.render(<RecallCommandCenterHarness />);
    });

    const input = host.querySelector<HTMLInputElement>('[data-testid="command-center-input"]');
    expect(input).not.toBeNull();

    await act(async () => {
      setNativeInputValue(input!, "idempotency");
    });

    await expect
      .poll(() => host.querySelector('[data-testid="command-center-preview-title"]')?.textContent)
      .toContain("Billing idempotency fix");

    expect(host.querySelector('[data-testid="command-center-preview-recap"]')?.textContent).toContain(
      "Stabilized webhook retries and added idempotency guardrails.",
    );
    expect(
      host.querySelector('[data-testid="command-center-preview-snippet"]')?.textContent,
    ).toContain("Added idempotency keys to prevent duplicate billing webhooks");
    expect(host.querySelector('[data-testid="command-center-preview-topics"]')?.textContent).toContain(
      "Webhook retry audit",
    );
    expect(host.querySelector('[data-testid="command-center-preview-topics"]')?.textContent).toContain(
      "Idempotency keys",
    );
    expect(
      host.querySelector('[data-testid="command-center-preview-jump-hint"]')?.textContent?.trim(),
    ).not.toBe("");

    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    expect(useTimelineJumpIntentStore.getState().pendingByAgent["host-1:agent-billing"]).toEqual(
      expect.objectContaining({
        serverId: "host-1",
        agentId: "agent-billing",
        seq: 17,
      }),
    );
    expect(mocks.navigateToAgent).toHaveBeenCalledWith({
      serverId: "host-1",
      agentId: "agent-billing",
    });
  });
});
