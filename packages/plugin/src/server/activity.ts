/** Strictly live, active states. Historical failures belong in plugin panels or recency-decayed client hints. */
export type PluginAgentActivityState = "running" | "needs_input";

export interface PluginAgentActivityInput {
  /** Stable identifier within (plugin, agent). Pattern: /^[a-zA-Z0-9._:-]{1,128}$/. */
  id: string;
  agentId: string;
  state: PluginAgentActivityState;
  /** Short human-readable label (trimmed, max 120 chars; stored server-side for diagnostics/stop logs). */
  label: string;
  /**
   * True when completion of this work will wake/prompt the target agent (default: false).
   * Ordering contract: a plugin holding a `wakesAgent: true` entry MUST await prompt/message
   * enqueue (e.g., `paseo.agents.ref(agentId).send(...)`) BEFORE removing the activity entry,
   * so AttentionGate observes the queued/active turn before `wakesAgent` drops.
   */
  wakesAgent?: boolean;
  /** True when state === "running" should count toward running indicators (default: true). */
  countsAsRunning?: boolean;
  /** Optional async stop handler invoked when the user stops this work from Paseo UI/CLI. */
  onStop?: () => void | Promise<void>;
}

export interface PluginAgentActivityRegistration {
  update(patch: Partial<Omit<PluginAgentActivityInput, "id" | "agentId">>): void;
  remove(): void;
}

export interface PluginAgentActivities {
  upsert(input: PluginAgentActivityInput): PluginAgentActivityRegistration;
  remove(agentId: string, id: string): void;
  clearAgent(agentId: string): void;
}
