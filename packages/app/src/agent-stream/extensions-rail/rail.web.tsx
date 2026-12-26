import { memo, useMemo, useCallback, useState, type CSSProperties, type ReactNode } from "react";
import { withUnistyles } from "react-native-unistyles";
import { ChevronRight, PanelRightClose, PanelRightOpen } from "lucide-react-native";
import { useChatExtensionsRailWidth } from "@/chat-rail";
import type { Theme } from "@/styles/theme";
import { extractSessionExtensionActivity } from "./activity";
import { EXTENSIONS_RAIL_RIGHT_INSET } from "./geometry";
import type { AgentExtensionsRailProps } from "./rail";
import { RAIL_MOTION_CSS } from "./rail-motion-styles";
import { useAgentExtensionsQuery } from "./use-agent-extensions";

const storageKey = "paseo.agentExtensionsRail.collapsed";

function section(label: string, total: number, used: number, list: ReactNode) {
  if (!total) return null;
  const id = `agent-extensions-${label.toLowerCase()}`;
  return (
    <details className="paseo-rail-accordion" data-testid={`${id}-section`}>
      <summary className="paseo-rail-row-hover" data-testid={`${id}-toggle`}>
        <span className="paseo-rail-chevron">
          <ChevronRight size={12} color="currentColor" />
        </span>
        {label}
        <span>{`${used}/${total}`}</span>
      </summary>
      {list}
    </details>
  );
}

function row(kind: string, name: string, used: boolean, title: string, badge?: string) {
  const id = `agent-extensions-${kind}-${name}`;
  return (
    <div key={id} className="paseo-rail-item" data-testid={id} title={title} data-used={used}>
      {used ? "●" : "○"}
      <span>{name}</span>
      {badge && <small>{badge}</small>}
    </div>
  );
}

const themeColors = (theme: Theme) => ({ colors: theme.colors });
type RailProps = AgentExtensionsRailProps & {
  width: number;
  serverId: string;
  agentId: string;
  colors: Theme["colors"];
};
const Rail = withUnistyles(function Rail(props: RailProps) {
  const { serverId, agentId, streamItems, width, colors } = props;
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem(storageKey) === "true";
    } catch {
      return false;
    }
  });
  const toggle = useCallback(() => {
    setCollapsed(!collapsed);
    try {
      window.localStorage.setItem(storageKey, String(!collapsed));
    } catch {
      /* Private browsing */
    }
  }, [collapsed]);
  const data = useAgentExtensionsQuery(serverId, agentId);
  const activity = useMemo(
    () =>
      data &&
      extractSessionExtensionActivity({
        items: streamItems,
        availableMcpNames: data.mcpServers.map((server) => server.name),
        availableSkills: data.skills,
      }),
    [streamItems, data],
  );
  const style = useMemo(
    () =>
      ({
        width: collapsed ? "auto" : width,
        right: EXTENSIONS_RAIL_RIGHT_INSET,
        background: colors.surface1,
        borderColor: colors.border,
        color: colors.foregroundMuted,
        "--rail-hover": colors.surfaceHover,
        "--rail-active": colors.foreground,
      }) as CSSProperties,
    [width, collapsed, colors],
  );
  if (!data || !activity || !(data.mcpServers.length || data.skills.length)) return null;
  const { mcpServers, skills } = data;
  const { usedMcpServers, usedSkills } = activity;
  const Action = collapsed ? PanelRightOpen : PanelRightClose;
  const action = collapsed ? "expand" : "collapse";
  const servers =
    !collapsed &&
    mcpServers.map(({ name, source, badges, transport, detail }) => {
      const used = usedMcpServers.has(name);
      const browser = badges?.includes("browser") && "browser";
      const origin = ["plugin", "workspace"].includes(source) && source;
      const badge = [browser, origin].filter(Boolean).join(" · ");
      const title = [name, source, transport, detail, browser, used && "used in this session"];
      return row("mcp", name, used, title.filter(Boolean).join(" · "), badge);
    });
  const groups =
    !collapsed &&
    ["workspace", "global", "builtin", "provider"].map((scope) => {
      const group = skills.filter((skill) => skill.scope === scope);
      if (!group.length) return null;
      return (
        <div key={scope} data-testid={`agent-extensions-skills-${scope}`}>
          <div className="paseo-rail-group">{scope}</div>
          {group.map(({ name, description }) =>
            row("skill", name, usedSkills.has(name), `${name}\n${description}`),
          )}
        </div>
      );
    });
  return (
    <aside className="paseo-rail" style={style} data-testid="agent-extensions-rail">
      <style>{RAIL_MOTION_CSS}</style>
      <button
        type="button"
        className="paseo-rail-row-hover"
        onClick={toggle}
        aria-expanded={!collapsed}
        data-testid={`agent-extensions-rail-${action}`}
        aria-label={`${action} MCP and Skills`}
      >
        <span>
          {collapsed ? `MCP ${mcpServers.length} · Skills ${skills.length}` : "MCP & Skills"}
        </span>
        <Action size={14} color="currentColor" />
      </button>
      {servers && section("MCP", mcpServers.length, usedMcpServers.size, servers)}
      {groups && section("Skills", skills.length, usedSkills.size, groups)}
    </aside>
  );
});

export const AgentExtensionsRail = memo(function AgentExtensionsRail(
  props: AgentExtensionsRailProps,
) {
  const width = useChatExtensionsRailWidth();
  const { serverId, agentId } = props;
  if (!width || !serverId || !agentId) return null;
  return (
    <Rail {...props} serverId={serverId} agentId={agentId} width={width} uniProps={themeColors} />
  );
});
