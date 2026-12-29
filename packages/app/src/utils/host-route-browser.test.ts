/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  replaceBrowserRouteWithCanonicalHostWorkspaceRoute,
  stripHostWorkspaceRouteEchoSearchFromBrowserUrl,
} from "./host-route-browser";

describe("host-route-browser", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("preserves window.history.state when stripping workspace route echo params", () => {
    const routerState = { id: "entry-1" };
    window.history.replaceState(
      routerState,
      "",
      "/h/srv-1/workspace/wks-a?serverId=srv-1&pop=true",
    );

    stripHostWorkspaceRouteEchoSearchFromBrowserUrl();

    expect(window.location.pathname + window.location.search).toBe("/h/srv-1/workspace/wks-a");
    expect(window.history.state).toEqual(routerState);
  });

  it("preserves window.history.state when replacing with a canonical workspace route", () => {
    const routerState = { id: "entry-2" };
    window.history.replaceState(routerState, "", "/h/srv-1/workspace/wks-a?open=agent%3A1");

    replaceBrowserRouteWithCanonicalHostWorkspaceRoute("/h/srv-1/workspace/wks-a?pop=true");

    expect(window.location.pathname + window.location.search).toBe("/h/srv-1/workspace/wks-a");
    expect(window.history.state).toEqual(routerState);
  });
});
