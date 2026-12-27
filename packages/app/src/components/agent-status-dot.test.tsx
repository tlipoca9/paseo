import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

const { theme } = vi.hoisted(() => ({
  theme: {
    borderRadius: { full: 9999 },
    colors: {
      statusDotWarning: "#warning",
      statusDotDanger: "#danger",
      statusDotRunning: "#running",
      statusDotSuccess: "#success",
      border: "#inactive",
    },
  },
}));

vi.mock("react-native", () => ({
  View: () => null,
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: (value: typeof theme) => unknown) => factory(theme),
  },
  useUnistyles: () => ({ theme }),
}));

import { AgentStatusDot } from "./agent-status-dot";

function renderedDotColor(element: ReactElement | null): string | null {
  if (!element) return null;
  const props = element.props as { color?: string };
  return props.color ?? null;
}

describe("AgentStatusDot", () => {
  it("renders running color for active backgroundWork and omits passive backgroundWork", () => {
    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "idle",
          requiresAttention: false,
          backgroundWork: { count: 1 },
        }),
      ),
    ).toBe("#running");

    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "idle",
          requiresAttention: false,
          backgroundWork: { count: 1, runningCount: 0 },
        }),
      ),
    ).toBeNull();
  });

  it("renders running color when delegated or plugin activity is running", () => {
    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "idle",
          requiresAttention: false,
          activity: {
            delegated: { running: 1, needsInput: 0, waitingCallbacks: 0 },
            plugins: { running: 0, needsInput: 0 },
            stoppableCount: 1,
          },
        }),
      ),
    ).toBe("#running");

    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "idle",
          requiresAttention: false,
          activity: {
            delegated: { running: 0, needsInput: 0, waitingCallbacks: 1 },
            plugins: { running: 0, needsInput: 0 },
            stoppableCount: 1,
          },
        }),
      ),
    ).toBe("#running");

    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "idle",
          requiresAttention: false,
          activity: {
            delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
            plugins: { running: 1, needsInput: 0 },
            stoppableCount: 1,
          },
        }),
      ),
    ).toBe("#running");
  });

  it("renders warning color when delegated or plugin activity needs input", () => {
    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "idle",
          requiresAttention: false,
          activity: {
            delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
            plugins: { running: 0, needsInput: 0 },
            stoppableCount: 0,
          },
        }),
      ),
    ).toBe("#warning");

    expect(
      renderedDotColor(
        AgentStatusDot({
          status: "running",
          requiresAttention: false,
          activity: {
            delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
            plugins: { running: 0, needsInput: 1 },
            stoppableCount: 0,
          },
        }),
      ),
    ).toBe("#warning");
  });
});
