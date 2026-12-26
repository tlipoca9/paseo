import { describe, expect, it } from "vitest";
import {
  selectReturnWorkspaceTarget,
  type ReturnWorkspaceCandidate,
} from "./return-to-workspace";

function candidate(
  id: string,
  overrides: Partial<ReturnWorkspaceCandidate> = {},
): ReturnWorkspaceCandidate {
  return {
    id,
    background: false,
    archivingAt: null,
    lastUserMessageAt: new Date("2026-12-25T10:00:00.000Z"),
    statusEnteredAt: new Date("2026-12-25T10:00:00.000Z"),
    createdAt: new Date("2026-12-25T09:00:00.000Z"),
    ...overrides,
  };
}

describe("selectReturnWorkspaceTarget", () => {
  it("returns the last selected workspace when it is still live", () => {
    const target = selectReturnWorkspaceTarget({
      lastSelection: { serverId: "srv-1", workspaceId: "ws-a" },
      sessions: {
        "srv-1": {
          workspaces: new Map([
            ["ws-a", candidate("ws-a", { lastUserMessageAt: new Date("2026-12-25T08:00:00.000Z") })],
            ["ws-b", candidate("ws-b", { lastUserMessageAt: new Date("2026-12-25T12:00:00.000Z") })],
          ]),
        },
      },
      preferredServerId: "srv-1",
    });

    expect(target).toEqual({ serverId: "srv-1", workspaceId: "ws-a" });
  });

  it("falls back to the most recently active live workspace when the last workspace is gone or archiving", () => {
    const target = selectReturnWorkspaceTarget({
      lastSelection: { serverId: "srv-1", workspaceId: "ws-archived" },
      sessions: {
        "srv-1": {
          workspaces: new Map([
            [
              "ws-archived",
              candidate("ws-archived", { archivingAt: "2026-12-25T11:00:00.000Z" }),
            ],
            [
              "ws-bg",
              candidate("ws-bg", {
                background: true,
                lastUserMessageAt: new Date("2026-12-25T23:00:00.000Z"),
              }),
            ],
            ["ws-older", candidate("ws-older", { lastUserMessageAt: new Date("2026-12-25T09:00:00.000Z") })],
            ["ws-newest", candidate("ws-newest", { lastUserMessageAt: new Date("2026-12-25T15:00:00.000Z") })],
          ]),
        },
      },
      preferredServerId: "srv-1",
    });

    expect(target).toEqual({ serverId: "srv-1", workspaceId: "ws-newest" });
  });

  it("prefers the preferred host over other hosts when no last selection exists", () => {
    const target = selectReturnWorkspaceTarget({
      lastSelection: null,
      sessions: {
        "srv-other": {
          workspaces: new Map([
            ["ws-other", candidate("ws-other", { lastUserMessageAt: new Date("2026-12-26T12:00:00.000Z") })],
          ]),
        },
        "srv-pref": {
          workspaces: new Map([
            ["ws-pref", candidate("ws-pref", { lastUserMessageAt: new Date("2026-12-25T12:00:00.000Z") })],
          ]),
        },
      },
      preferredServerId: "srv-pref",
    });

    expect(target).toEqual({ serverId: "srv-pref", workspaceId: "ws-pref" });
  });

  it("returns null when no live workspaces exist", () => {
    const target = selectReturnWorkspaceTarget({
      lastSelection: { serverId: "srv-1", workspaceId: "ws-gone" },
      sessions: {
        "srv-1": {
          workspaces: new Map([
            ["ws-bg", candidate("ws-bg", { background: true })],
          ]),
        },
      },
      preferredServerId: "srv-1",
    });

    expect(target).toBeNull();
  });
});
