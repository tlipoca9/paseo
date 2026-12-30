const NOTIFICATION_CONTROL_CHARS = /[\r\n\u0000-\u001f\u007f]/;

export interface AgentMessageNotificationInput {
  label?: string;
  source?: string;
}

/**
 * Shared semantic validator & normalizer for notification metadata fields (`label`, `source`).
 * Checks raw input for ASCII control characters BEFORE trimming whitespace so leading/trailing
 * `\n`, `\r`, `\t`, etc. are rejected consistently by both the SDK and daemon.
 */
export function normalizeAgentMessageNotification(
  input: AgentMessageNotificationInput,
): { label?: string; source?: string } {
  const normalizeField = (
    raw: string | undefined,
    name: "label" | "source",
    maxLen: number,
  ): string | undefined => {
    if (raw === undefined) return undefined;
    if (NOTIFICATION_CONTROL_CHARS.test(raw)) {
      throw new Error(
        `Notification ${name} must be non-empty single-line text without control characters (<= ${maxLen} chars).`,
      );
    }
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > maxLen) {
      throw new Error(
        `Notification ${name} must be non-empty single-line text without control characters (<= ${maxLen} chars).`,
      );
    }
    return trimmed;
  };
  const label = normalizeField(input.label, "label", 120);
  const source = normalizeField(input.source, "source", 80);
  return {
    ...(label !== undefined ? { label } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}
