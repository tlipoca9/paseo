import { useShallow } from "zustand/shallow";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

export function useAgentExtensionsQuery(serverId: string, agentId: string) {
  const active = useRetainedPanelActive();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const { supported, provider, cwd } = useSessionStore(
    useShallow((state) => {
      const session = state.sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
      return {
        supported: session?.serverInfo?.features?.agentExtensions,
        provider: agent?.provider,
        cwd: agent?.cwd,
      };
    }),
  );
  const enabled = Boolean(active && connected && supported && client);
  const query = useFetchQuery({
    queryKey: ["agent-extensions", serverId, agentId, provider ?? "", cwd ?? ""],
    queryFn: async () => {
      if (!client) throw new Error("Missing host client");
      const { error, mcpServers, skills } = await client.listAgentExtensions(agentId);
      if (error) throw new Error(error);
      return { mcpServers, skills };
    },
    enabled,
    subscribed: enabled,
    dataShape: "value",
    staleTimeMs: 60_000,
    retry: 1,
  });
  return query.data;
}
