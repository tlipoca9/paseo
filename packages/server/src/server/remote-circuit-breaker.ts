import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import { isGitFetchAuthError } from "./workspace-git-fetch.js";

export const CIRCUIT_BREAKER_MAX_BACKOFF_MS = 3_600_000;
export const DEFAULT_FORGE_CIRCUIT_BREAKER_BASE_MS = 60_000;

export type RemoteFailureKind = "auth" | "offline" | "transient";

export interface CircuitBreakerEntry {
  kind: RemoteFailureKind;
  consecutiveFailures: number;
  openedAtMs: number;
  retryAfterMs: number;
  lastErrorMessage: string;
}

export type CircuitBreakerDecision =
  | { allowed: true }
  | {
      allowed: false;
      retryAfterMs: number;
      remainingMs: number;
      entry: CircuitBreakerEntry;
    };

export interface RemoteCircuitBreakerOptions {
  baseDelayMs: number;
  maxDelayMs?: number;
}

export interface RemoteCircuitBreaker {
  canAttempt(key: string, nowMs: number): CircuitBreakerDecision;
  recordFailure(
    key: string,
    kind: RemoteFailureKind,
    nowMs: number,
    errorMessage?: string,
  ): CircuitBreakerEntry;
  recordSuccess(key: string): void;
  reset(key: string): void;
  resetByPrefix(prefix: string): void;
  resetAll(): void;
  getEntry(key: string): CircuitBreakerEntry | null;
}

export interface ExponentialBackoffInput {
  baseDelayMs: number;
  consecutiveFailures: number;
  maxDelayMs?: number;
}

const EXTRA_AUTH_ERROR_PATTERN =
  /\b(not logged in|not logged into|gh auth login|unauthenticated|token expired|invalid token|requires authentication|must be authenticated)\b/i;

const OFFLINE_ERROR_PATTERN =
  /\b(enotfound|eai_again|enetunreach|ehostunreach|econnrefused|econnreset|etimedout|epipe|could not resolve host|failed to connect|network is unreachable|temporary failure in name resolution|name or service not known|no route to host|getaddrinfo|socket hang up|fetch failed|dial tcp|connection refused|connection timed out|connection reset by peer|offline)\b/i;

function hasStringStderr(value: unknown): value is { stderr: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    "stderr" in value &&
    typeof value.stderr === "string"
  );
}

function extractErrorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    const stderr = hasStringStderr(error) ? error.stderr : "";
    return stderr ? `${error.message}\n${stderr}` : error.message;
  }
  if (hasStringStderr(error)) {
    return error.stderr;
  }
  return String(error);
}

export function classifyRemoteError(error: unknown): RemoteFailureKind {
  if (isGitFetchAuthError(error)) {
    return "auth";
  }
  const text = extractErrorText(error);
  if (EXTRA_AUTH_ERROR_PATTERN.test(text)) {
    return "auth";
  }
  if (OFFLINE_ERROR_PATTERN.test(text)) {
    return "offline";
  }
  return "transient";
}

export function computeExponentialBackoffMs(input: ExponentialBackoffInput): number {
  const maxDelayMs = input.maxDelayMs ?? CIRCUIT_BREAKER_MAX_BACKOFF_MS;
  if (input.consecutiveFailures <= 0) {
    return Math.min(input.baseDelayMs, maxDelayMs);
  }
  const exponent = Math.min(input.consecutiveFailures - 1, 12);
  return Math.min(input.baseDelayMs * 2 ** exponent, maxDelayMs);
}

export function remoteHostFromUrl(remoteUrl: string | null | undefined): string | null {
  if (!remoteUrl) {
    return null;
  }
  const parsed = parseGitRemoteLocation(remoteUrl);
  if (parsed?.host) {
    return parsed.host.toLowerCase();
  }
  return null;
}

export function createRemoteCircuitBreaker(
  options: RemoteCircuitBreakerOptions,
): RemoteCircuitBreaker {
  const maxDelayMs = options.maxDelayMs ?? CIRCUIT_BREAKER_MAX_BACKOFF_MS;
  const entries = new Map<string, CircuitBreakerEntry>();

  function canAttempt(key: string, nowMs: number): CircuitBreakerDecision {
    const entry = entries.get(key);
    if (!entry) {
      return { allowed: true };
    }
    if (nowMs >= entry.retryAfterMs) {
      return { allowed: true };
    }
    return {
      allowed: false,
      retryAfterMs: entry.retryAfterMs,
      remainingMs: entry.retryAfterMs - nowMs,
      entry,
    };
  }

  function recordFailure(
    key: string,
    kind: RemoteFailureKind,
    nowMs: number,
    errorMessage = "",
  ): CircuitBreakerEntry {
    const previous = entries.get(key);
    const consecutiveFailures = (previous?.consecutiveFailures ?? 0) + 1;
    const delayMs = computeExponentialBackoffMs({
      baseDelayMs: options.baseDelayMs,
      consecutiveFailures,
      maxDelayMs,
    });
    const entry: CircuitBreakerEntry = {
      kind,
      consecutiveFailures,
      openedAtMs: nowMs,
      retryAfterMs: nowMs + delayMs,
      lastErrorMessage: errorMessage,
    };
    entries.set(key, entry);
    return entry;
  }

  function recordSuccess(key: string): void {
    entries.delete(key);
  }

  function reset(key: string): void {
    entries.delete(key);
  }

  function resetByPrefix(prefix: string): void {
    for (const key of entries.keys()) {
      if (key.startsWith(prefix)) {
        entries.delete(key);
      }
    }
  }

  function resetAll(): void {
    entries.clear();
  }

  function getEntry(key: string): CircuitBreakerEntry | null {
    return entries.get(key) ?? null;
  }

  return {
    canAttempt,
    recordFailure,
    recordSuccess,
    reset,
    resetByPrefix,
    resetAll,
    getEntry,
  };
}
