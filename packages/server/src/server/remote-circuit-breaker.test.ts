import { describe, expect, test } from "vitest";
import {
  CIRCUIT_BREAKER_MAX_BACKOFF_MS,
  classifyRemoteError,
  computeExponentialBackoffMs,
  createRemoteCircuitBreaker,
  remoteHostFromUrl,
} from "./remote-circuit-breaker.js";

describe("classifyRemoteError", () => {
  test.each([
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "auth"],
    ["git@github.com: Permission denied (publickey).", "auth"],
    ["HTTP 401 Unauthorized: bad credentials", "auth"],
    ["gh: You are not logged into any GitHub hosts. Run gh auth login", "auth"],
    [
      "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
      "offline",
    ],
    ["getaddrinfo ENOTFOUND api.github.com", "offline"],
    ["connect ECONNREFUSED 127.0.0.1:443", "offline"],
    ["request failed: network is unreachable", "offline"],
    ["The requested URL returned error: 503", "transient"],
    ["internal server error", "transient"],
  ] as const)("classifies %j as %s", (message, expected) => {
    expect(classifyRemoteError(new Error(message))).toBe(expected);
  });
});

describe("computeExponentialBackoffMs", () => {
  test("doubles exponentially and caps at 1 hour", () => {
    expect(CIRCUIT_BREAKER_MAX_BACKOFF_MS).toBe(3_600_000);
    const delays = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) =>
      computeExponentialBackoffMs({
        baseDelayMs: 60_000,
        consecutiveFailures: attempt,
        maxDelayMs: CIRCUIT_BREAKER_MAX_BACKOFF_MS,
      }),
    );
    expect(delays).toEqual([
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000,
    ]);
  });
});

describe("RemoteCircuitBreaker", () => {
  test("blocks attempts during open backoff window, allows after expiry, and clears on manual reset", () => {
    const breaker = createRemoteCircuitBreaker({
      baseDelayMs: 60_000,
      maxDelayMs: CIRCUIT_BREAKER_MAX_BACKOFF_MS,
    });
    const key = "forge:github:github.com";

    expect(breaker.canAttempt(key, 1_000)).toEqual({ allowed: true });

    const first = breaker.recordFailure(key, "offline", 1_000, "ENOTFOUND github.com");
    expect(first.consecutiveFailures).toBe(1);
    expect(first.retryAfterMs).toBe(61_000);

    expect(breaker.canAttempt(key, 30_000)).toMatchObject({
      allowed: false,
      retryAfterMs: 61_000,
      remainingMs: 31_000,
    });
    expect(breaker.canAttempt(key, 61_000)).toEqual({ allowed: true });

    // Second consecutive failure doubles the backoff window to 120s.
    const second = breaker.recordFailure(key, "offline", 61_000, "ENOTFOUND github.com");
    expect(second.consecutiveFailures).toBe(2);
    expect(second.retryAfterMs).toBe(181_000);
    expect(breaker.canAttempt(key, 100_000)).toMatchObject({ allowed: false });

    // Manual refresh resets immediately.
    breaker.reset(key);
    expect(breaker.canAttempt(key, 100_000)).toEqual({ allowed: true });
    expect(breaker.getEntry(key)).toBeNull();
  });

  test("extracts normalized hostnames from HTTPS and SSH remote URLs", () => {
    expect(remoteHostFromUrl("https://github.com/org/repo.git")).toBe("github.com");
    expect(remoteHostFromUrl("git@github.com:org/repo.git")).toBe("github.com");
    expect(remoteHostFromUrl("ssh://git@gitlab.internal:2222/org/repo.git")).toBe(
      "gitlab.internal",
    );
    expect(remoteHostFromUrl(null)).toBeNull();
  });
});
