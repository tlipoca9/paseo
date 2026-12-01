/**
 * @vitest-environment jsdom
 */
import React, { act, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { AgentOptionControl, ProviderOptions } from "@getpaseo/protocol/agent-types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDraftProviderOptions } from "./use-draft-provider-options";

const SPEED_CONTROL: AgentOptionControl = {
  type: "select",
  key: "service_tier",
  label: "Speed",
  defaultValue: "default",
  choices: [
    { value: "default", label: "Standard" },
    { value: "priority", label: "Fast" },
  ],
};

const { mockClient, mockPreferences, mockUpdatePreferences } = vi.hoisted(() => ({
  mockClient: {
    listProviderControls: vi.fn(),
  },
  mockPreferences: {
    current: {
      provider: "cursor",
      providerPreferences: {
        cursor: {
          options: { service_tier: "priority" } as ProviderOptions,
        },
      },
    },
  },
  mockUpdatePreferences: vi.fn(async () => mockPreferences.current),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: () => mockClient,
  useHostRuntimeIsConnected: () => true,
}));

vi.mock("./use-form-preferences", () => ({
  useFormPreferences: () => ({
    preferences: mockPreferences.current,
    isLoading: false,
    updatePreferences: mockUpdatePreferences,
  }),
  mergeProviderPreferences: ({ preferences }: { preferences: unknown }) => preferences,
}));

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

describe("useDraftProviderOptions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("breaks requestKey oscillation without throwing Maximum update depth exceeded when a follow-up controls query returns empty controls", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Request A (no providerOptions) advertises SPEED_CONTROL;
    // Request B (with remembered service_tier: "priority") simulates a cold timeout fallback with empty controls.
    // Without cycle breaking, cached A -> B -> A -> B loops synchronously until React Error #185.
    let renderCount = 0;
    mockClient.listProviderControls.mockImplementation(
      async (config: { providerOptions?: ProviderOptions }) => {
        if (!config.providerOptions) {
          return {
            controls: [SPEED_CONTROL],
            options: { service_tier: "default" },
          };
        }
        return {
          controls: [],
          options: { service_tier: "priority" },
        };
      },
    );

    const { result, rerender } = renderHook(
      ({ modelId }: { modelId: string }) => {
        renderCount += 1;
        return useDraftProviderOptions({
          serverId: "srv_local",
          provider: "cursor",
          getProvider: () => "cursor",
          cwd: "/repo/project",
          modeId: "agent",
          modelId,
          thinkingOptionId: null,
        });
      },
      {
        initialProps: { modelId: "cursor-model-a" },
        wrapper: createWrapper(queryClient),
      },
    );

    await waitFor(() => {
      expect(mockClient.listProviderControls).toHaveBeenCalledTimes(2);
    });

    // Give React a microtask/macrotask turn to confirm no runaway re-render loop occurs.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(renderCount).toBeLessThan(20);
    expect(mockClient.listProviderControls).toHaveBeenCalledTimes(2);

    // Switching models resets the base-form epoch so real controls apply again cleanly.
    mockClient.listProviderControls.mockImplementation(
      async (config: { providerOptions?: ProviderOptions }) => ({
        controls: [SPEED_CONTROL],
        options: config.providerOptions ?? { service_tier: "default" },
      }),
    );

    rerender({ modelId: "cursor-model-b" });

    await waitFor(() => {
      expect(result.current.optionControls?.controls).toEqual([SPEED_CONTROL]);
      expect(result.current.optionControls?.options).toEqual({ service_tier: "priority" });
    });
  });
});
