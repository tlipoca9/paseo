import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AgentExtensionsRail } from "./rail.web";

const rail = vi.hoisted(() => ({ width: 196 }));
vi.mock("@/chat-rail", () => ({ useChatExtensionsRailWidth: () => rail.width }));
vi.mock("./use-agent-extensions", () => ({
  useAgentExtensionsQuery: () => ({
    mcpServers: [{ name: "tools", source: "plugin", badges: ["browser"] }],
    skills: [{ name: "review", scope: "workspace", description: "Check a change" }],
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it("uses only available chat margin, exposes session usage, and remembers collapse", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const storage = "paseo.agentExtensionsRail.collapsed";
  const find = (id: string) =>
    host.querySelector<HTMLElement>(`[data-testid="agent-extensions-${id}"]`)!;
  const render = () =>
    act(async () =>
      root.render(
        <AgentExtensionsRail
          serverId="host"
          agentId="agent"
          streamItems={[{ id: "1", timestamp: new Date(), kind: "user_message", text: "$review" }]}
        />,
      ),
    );
  try {
    localStorage.removeItem(storage);
    await render();
    expect(find("rail").getBoundingClientRect().width).toBe(196);
    await act(async () => find("skills-toggle").click());
    expect(find("skills-section").hasAttribute("open")).toBe(true);
    expect(find("skill-review").dataset.used).toBe("true");
    await act(async () => find("mcp-toggle").click());
    expect(find("mcp-tools").textContent).toContain("browser");
    await act(async () => find("rail-collapse").click());
    rail.width = 0;
    await render();
    expect(find("rail")).toBeNull();
    rail.width = 228;
    await render();
    expect(find("rail-expand").textContent).toContain("MCP 1 · Skills 1");
    await act(async () => find("rail-expand").click());
    expect(find("rail").getBoundingClientRect().width).toBe(228);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    localStorage.removeItem(storage);
  }
});
