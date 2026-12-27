import type { TFunction } from "i18next";
import type { AgentActivitySummary } from "@getpaseo/protocol/agent-activity";
import type { AgentLifecycleStatus } from "@getpaseo/protocol/agent-lifecycle";
import { isOwnTurnRunning } from "@getpaseo/protocol/agent-state-bucket";
import { i18n } from "@/i18n/i18next";

export type StopAgentActivityScope = "all" | "delegated" | "plugins";

export interface StopAgentActivityClient {
  stopAgentActivity(input: {
    agentId: string;
    scope: StopAgentActivityScope;
    pluginId?: string;
    itemId?: string;
    requestId?: string;
    timeout?: number;
  }): Promise<{ agentId: string; stoppedCount: number; failedCount: number }>;
}

export interface StopAgentActivityRequest {
  agentId: string;
  scope?: StopAgentActivityScope;
  pluginId?: string;
  itemId?: string;
  requestId?: string;
  timeout?: number;
}

export interface StopActivityControlAgentInput {
  status?: AgentLifecycleStatus | null;
  isTurnActive?: boolean | null;
  turn?: { phase?: "idle" | "open" } | null;
  activity?: AgentActivitySummary | null;
  archivedAt?: Date | string | null;
}

export interface StopActivityVisibilityInput {
  agent?: StopActivityControlAgentInput | null;
  supportsAgentActivityStop: boolean;
}

export interface StopActivitySessionLookup {
  readonly agents: ReadonlyMap<string, StopActivityControlAgentInput>;
  readonly agentDetails?: ReadonlyMap<string, StopActivityControlAgentInput>;
  readonly serverInfo?: {
    readonly features?: {
      readonly agentActivityStop?: boolean;
    };
  } | null;
}

export interface StopAgentActivityDeps {
  getClient: () => StopAgentActivityClient | null | undefined;
  reportError: (message: string) => void;
  t?: TFunction;
}

export type StopAgentActivityOutcome =
  | {
      status: "stopped";
      agentId: string;
      stoppedCount: number;
      failedCount: 0;
    }
  | {
      status: "partial_failure";
      agentId: string;
      stoppedCount: number;
      failedCount: number;
      errorMessage: string;
    }
  | {
      status: "failed";
      agentId: string;
      stoppedCount: 0;
      failedCount: number;
      errorMessage: string;
    }
  | {
      status: "error";
      agentId: string;
      error: unknown;
      errorMessage: string;
    };

export interface StopAgentActivityState {
  readonly isStopping: boolean;
}

export interface StopAgentActivityController {
  getSnapshot(): StopAgentActivityState;
  subscribe(listener: () => void): () => void;
  stop(
    request?: Partial<Omit<StopAgentActivityRequest, "agentId">>,
  ): Promise<StopAgentActivityOutcome>;
  dispose(): void;
}

function defaultTranslate(key: string, options?: Record<string, unknown>): string {
  return String(i18n.t(key as never, options as never));
}

function normalizePositiveInt(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function extractErrorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim();
  }
  if (typeof error === "string") {
    return error.trim();
  }
  return "";
}

/**
 * Returns the stoppable active work count for the compact scoped-stop control,
 * or `0` whenever the control must remain hidden:
 * - the host does not advertise `features.agentActivityStop === true`,
 * - the agent is missing or archived,
 * - the agent's own turn is currently running (Composer owns own-turn Stop), or
 * - `activity.stoppableCount` is zero.
 */
export function resolveStoppableActivityCount(input: StopActivityVisibilityInput): number {
  if (!input.supportsAgentActivityStop || !input.agent || input.agent.archivedAt != null) {
    return 0;
  }
  const isTurnActive = input.agent.isTurnActive ?? input.agent.turn?.phase === "open";
  if (isOwnTurnRunning({ status: input.agent.status, isTurnActive })) {
    return 0;
  }
  return normalizePositiveInt(input.agent.activity?.stoppableCount);
}

/**
 * True only when the compact scoped-stop control should be shown for this agent.
 */
export function canShowStopActivityControl(input: StopActivityVisibilityInput): boolean {
  return resolveStoppableActivityCount(input) > 0;
}

/**
 * Store selector helper shared by `AgentTracks` / `StopActivityPill` so visibility
 * gating reads `agents` with `agentDetails` fallback and `serverInfo.features.agentActivityStop`.
 */
export function selectStoppableActivityCount(
  sessions: Readonly<Record<string, StopActivitySessionLookup | undefined>>,
  serverId: string,
  agentId: string,
): number {
  const session = sessions[serverId];
  const agent = session?.agents.get(agentId) ?? session?.agentDetails?.get(agentId);
  return resolveStoppableActivityCount({
    agent,
    supportsAgentActivityStop: session?.serverInfo?.features?.agentActivityStop === true,
  });
}

export function formatStopActivityAccessibilityLabel(
  stoppableCount: number,
  isStopping: boolean,
  t: TFunction = defaultTranslate as TFunction,
): string {
  if (isStopping) {
    return String(t("message.agentActivity.stopping" as never));
  }
  const count = Math.max(1, normalizePositiveInt(stoppableCount));
  if (count === 1) {
    return String(t("message.agentActivity.stopAccessibilityOne" as never));
  }
  return String(t("message.agentActivity.stopAccessibilityMany" as never, { count } as never));
}

export function formatStopActivityFailure(
  result: { stoppedCount: number; failedCount: number },
  t: TFunction = defaultTranslate as TFunction,
): string | null {
  const failed = normalizePositiveInt(result.failedCount);
  if (failed === 0) {
    return null;
  }
  const stopped = normalizePositiveInt(result.stoppedCount);
  if (stopped > 0) {
    return String(
      t("message.agentActivity.stopPartialFailure" as never, {
        stopped,
        failed,
      } as never),
    );
  }
  if (failed === 1) {
    return String(t("message.agentActivity.stopFailedOne" as never));
  }
  return String(
    t("message.agentActivity.stopFailedMany" as never, {
      failed,
    } as never),
  );
}

export function formatStopActivityError(
  error: unknown,
  t: TFunction = defaultTranslate as TFunction,
): string {
  const reason = extractErrorReason(error);
  if (reason.length > 0) {
    return String(
      t("message.agentActivity.stopErrorWithReason" as never, {
        message: reason,
      } as never),
    );
  }
  return String(t("message.agentActivity.stopError" as never));
}

/**
 * Invokes `client.stopAgentActivity` and reports localized errors or partial failures
 * through `deps.reportError` without swallowing failures.
 */
export async function requestStopAgentActivity(
  input: StopAgentActivityRequest,
  deps: StopAgentActivityDeps,
): Promise<StopAgentActivityOutcome> {
  const translate = deps.t ?? (defaultTranslate as TFunction);
  const client = deps.getClient();
  if (!client) {
    const errorMessage = String(translate("workspaceSetup.errors.hostDisconnected" as never));
    deps.reportError(errorMessage);
    return {
      status: "error",
      agentId: input.agentId,
      error: new Error(errorMessage),
      errorMessage,
    };
  }

  try {
    const result = await client.stopAgentActivity({
      agentId: input.agentId,
      scope: input.scope ?? "all",
      ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
      ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
    });
    const stoppedCount = normalizePositiveInt(result.stoppedCount);
    const failedCount = normalizePositiveInt(result.failedCount);
    if (failedCount > 0) {
      const errorMessage =
        formatStopActivityFailure({ stoppedCount, failedCount }, translate) ??
        String(translate("message.agentActivity.stopError" as never));
      deps.reportError(errorMessage);
      if (stoppedCount > 0) {
        return {
          status: "partial_failure",
          agentId: result.agentId,
          stoppedCount,
          failedCount,
          errorMessage,
        };
      }
      return {
        status: "failed",
        agentId: result.agentId,
        stoppedCount: 0,
        failedCount,
        errorMessage,
      };
    }

    return {
      status: "stopped",
      agentId: result.agentId,
      stoppedCount,
      failedCount: 0,
    };
  } catch (error) {
    const errorMessage = formatStopActivityError(error, translate);
    deps.reportError(errorMessage);
    return {
      status: "error",
      agentId: input.agentId,
      error,
      errorMessage,
    };
  }
}

const IDLE_STATE: StopAgentActivityState = { isStopping: false };
const STOPPING_STATE: StopAgentActivityState = { isStopping: true };

/**
 * External-store controller that deduplicates concurrent stop presses for one agent
 * and tracks pending state for `useSyncExternalStore`.
 */
export function createStopAgentActivityController(
  agentId: string,
  deps: StopAgentActivityDeps,
): StopAgentActivityController {
  let state: StopAgentActivityState = IDLE_STATE;
  let inFlight: Promise<StopAgentActivityOutcome> | null = null;
  let disposed = false;
  const listeners = new Set<() => void>();

  const setState = (next: StopAgentActivityState) => {
    if (state === next) return;
    state = next;
    if (disposed) return;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop(request) {
      if (inFlight) {
        return inFlight;
      }
      setState(STOPPING_STATE);
      const promise = requestStopAgentActivity(
        {
          agentId,
          scope: request?.scope ?? "all",
          ...(request?.pluginId !== undefined ? { pluginId: request.pluginId } : {}),
          ...(request?.itemId !== undefined ? { itemId: request.itemId } : {}),
          ...(request?.requestId !== undefined ? { requestId: request.requestId } : {}),
          ...(request?.timeout !== undefined ? { timeout: request.timeout } : {}),
        },
        deps,
      ).finally(() => {
        inFlight = null;
        setState(IDLE_STATE);
      });
      inFlight = promise;
      return promise;
    },
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}
