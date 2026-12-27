import { describe, expect, it } from "vitest";
import { createArchiveFinishedSubagents, type ManagedSubagentSnapshot } from "./archive-finished";
import type { PaseoSubagentRow, ProviderSubagentRow } from "./select";

function paseo(
  id: string,
  status: PaseoSubagentRow["status"] = "idle",
  serverId = "server-1",
): PaseoSubagentRow {
  return {
    kind: "paseo",
    address: { serverId, agentId: id },
    id,
    provider: "codex",
    title: id,
    description: null,
    subtitle: null,
    status,
    turn:
      status === "running"
        ? { phase: "open", turnId: null, startedAt: null, cancellationRequestId: null }
        : { phase: "idle", cancellationRequestId: null },
    requiresAttention: false,
    createdAt: new Date(),
  };
}

function provider(
  id: string,
  status: ProviderSubagentRow["status"] = "completed",
): ProviderSubagentRow {
  return {
    kind: "provider",
    id,
    parentAgentId: "parent",
    provider: "codex",
    title: id,
    description: null,
    subtitle: null,
    status,
    requiresAttention: false,
    createdAt: new Date(),
  };
}

function managed(
  id: string,
  status: ManagedSubagentSnapshot["status"] = "idle",
  overrides: Partial<ManagedSubagentSnapshot> = {},
): ManagedSubagentSnapshot {
  return {
    id,
    status,
    parentAgentId: "parent",
    archivedAt: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("createArchiveFinishedSubagents", () => {
  it("dismisses provider rows before sequential managed archives and reports combined progress", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
      ["resumed", managed("resumed", "running")],
    ]);
    const events: string[] = [];
    const archive = createArchiveFinishedSubagents(
      [provider("native"), paseo("first"), paseo("second", "error"), paseo("resumed")],
      {
        parentAgentId: "parent",
        concurrency: 1,
        getManagedSubagent: ({ agentId: id }) => current.get(id),
        archiveManagedSubagent: ({ agentId: id }) => {
          events.push(`archive:${id}`);
          return id === "first" ? first.promise : second.promise;
        },
        dismissProviderSubagents: (ids) => events.push(`dismiss:${ids.join(",")}`),
      },
    );
    const progress: string[] = [];
    archive.subscribe(() => {
      const status = archive.getState().status;
      if (status.kind === "archiving") {
        progress.push(`${status.completedCount}/${status.totalCount}`);
      }
    });

    const operation = archive.archiveFinished();
    expect(archive.getState()).toEqual({
      eligibleCount: 4,
      status: { kind: "archiving", completedCount: 1, totalCount: 4 },
    });
    expect(events).toEqual(["dismiss:native", "archive:first"]);

    first.resolve();
    await Promise.resolve();
    expect(archive.getState()).toEqual({
      eligibleCount: 4,
      status: { kind: "archiving", completedCount: 2, totalCount: 4 },
    });
    expect(events).toEqual(["dismiss:native", "archive:first", "archive:second"]);

    second.resolve();
    await expect(operation).resolves.toEqual({
      archivedPaseoIds: ["first", "second"],
      dismissedProviderIds: ["native"],
      skippedPaseoIds: ["resumed"],
      failures: [],
    });
    expect(progress).toEqual(["0/4", "1/4", "2/4", "3/4", "4/4"]);
    expect(archive.getState()).toEqual({ eligibleCount: 4, status: { kind: "idle" } });
  });

  it("retains failure through optimistic rollback, retries current rows, and resets for a later eligible-set change", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const retry = deferred<void>();
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
    ]);
    const responses = [first.promise, second.promise, retry.promise];
    const calls: string[] = [];
    const archive = createArchiveFinishedSubagents([paseo("first"), paseo("second")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagent: ({ agentId: id }) => {
        calls.push(id);
        const response = responses.shift();
        if (!response) throw new Error("Unexpected archive");
        return response;
      },
      dismissProviderSubagents: () => undefined,
    });

    const firstAttempt = archive.archiveFinished();
    archive.setRows([paseo("second")]);
    const firstError = new Error("first failed");
    first.reject(firstError);
    await Promise.resolve();
    second.resolve();
    archive.setRows([]);
    await expect(firstAttempt).resolves.toEqual({
      archivedPaseoIds: ["second"],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [{ id: "first", error: firstError }],
    });

    expect(archive.getState()).toEqual({
      eligibleCount: 0,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
    archive.setRows([paseo("first")]);

    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
    expect(calls).toEqual(["first", "second"]);

    archive.setRows([paseo("first", "error")]);
    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });

    const retryAttempt = archive.archiveFinished();
    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "archiving", completedCount: 0, totalCount: 1 },
    });
    expect(calls).toEqual(["first", "second", "first"]);
    const retryError = new Error("retry failed");
    retry.reject(retryError);
    await expect(retryAttempt).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [{ id: "first", error: retryError }],
    });

    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
    archive.setRows([paseo("first"), paseo("later")]);
    expect(archive.getState()).toEqual({ eligibleCount: 2, status: { kind: "idle" } });
  });

  it("keeps retained failure for eligible status changes and row reorder, then resets on membership change", async () => {
    const firstError = new Error("first failed");
    const secondError = new Error("second failed");
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
    ]);
    const archive = createArchiveFinishedSubagents([paseo("first"), paseo("second")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagent: async ({ agentId: id }) => {
        throw id === "first" ? firstError : secondError;
      },
      dismissProviderSubagents: () => undefined,
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await operation;
    archive.setRows([paseo("first"), paseo("second")]);

    archive.setRows([paseo("second", "error"), paseo("first", "error")]);
    expect(archive.getState()).toEqual({
      eligibleCount: 2,
      status: { kind: "failed", failedCount: 2, totalCount: 2 },
    });

    archive.setRows([paseo("second", "error")]);
    expect(archive.getState()).toEqual({ eligibleCount: 1, status: { kind: "idle" } });
  });

  it("clears retry state when the authoritative failed child is running", async () => {
    const current = new Map([["failed", managed("failed")]]);
    const archive = createArchiveFinishedSubagents([paseo("failed")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagent: async () => {
        current.set("failed", managed("failed", "running"));
        throw new Error("archive failed");
      },
      dismissProviderSubagents: () => undefined,
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await operation;
    archive.setRows([paseo("failed", "running")]);

    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [],
    });
  });

  it("clears retry state when the authoritative failed child is initializing", async () => {
    const current = new Map([["failed", managed("failed")]]);
    const archive = createArchiveFinishedSubagents([paseo("failed")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagent: async () => {
        current.set("failed", managed("failed", "initializing"));
        throw new Error("archive failed");
      },
      dismissProviderSubagents: () => undefined,
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await operation;
    archive.setRows([paseo("failed", "initializing")]);

    expect(archive.getState()).toEqual({ eligibleCount: 0, status: { kind: "idle" } });
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [],
    });
  });

  it.each([
    ["is missing", (current: Map<string, ManagedSubagentSnapshot>) => current.delete("failed")],
    [
      "is archived",
      (current: Map<string, ManagedSubagentSnapshot>) =>
        current.set("failed", managed("failed", "idle", { archivedAt: new Date() })),
    ],
    [
      "belongs to a different parent",
      (current: Map<string, ManagedSubagentSnapshot>) =>
        current.set("failed", managed("failed", "idle", { parentAgentId: "other-parent" })),
    ],
  ])(
    "clears retry state when the authoritative failed child %s",
    async (_label, updateSnapshot) => {
      const error = new Error("archive failed");
      const current = new Map([["failed", managed("failed")]]);
      const archive = createArchiveFinishedSubagents([paseo("failed")], {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId: id }) => current.get(id),
        archiveManagedSubagent: async () => {
          updateSnapshot(current);
          throw error;
        },
        dismissProviderSubagents: () => undefined,
      });

      await expect(archive.archiveFinished()).resolves.toEqual({
        archivedPaseoIds: [],
        dismissedProviderIds: [],
        skippedPaseoIds: [],
        failures: [{ id: "failed", error }],
      });
      expect(archive.getState()).toEqual({ eligibleCount: 1, status: { kind: "idle" } });
    },
  );

  it("retains only eligible rolled-back failures and retries only those children", async () => {
    const firstError = new Error("first failed");
    const secondError = new Error("second failed");
    const current = new Map([
      ["first", managed("first")],
      ["second", managed("second")],
    ]);
    const calls: string[] = [];
    const archive = createArchiveFinishedSubagents([paseo("first"), paseo("second")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagent: async ({ agentId: id }) => {
        calls.push(id);
        if (calls.length === 1) throw firstError;
        if (calls.length === 2) {
          current.set("second", managed("second", "running"));
          throw secondError;
        }
      },
      dismissProviderSubagents: () => undefined,
    });

    const operation = archive.archiveFinished();
    archive.setRows([]);
    await expect(operation).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [
        { id: "first", error: firstError },
        { id: "second", error: secondError },
      ],
    });
    archive.setRows([paseo("first"), paseo("second", "running")]);

    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });
    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: ["first"],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [],
    });
    expect(calls).toEqual(["first", "second", "first"]);
  });

  it("rechecks each managed child and skips resumed, missing, archived, reparented, running, and initializing rows", async () => {
    const rows = [
      paseo("first"),
      paseo("resumed"),
      paseo("missing"),
      paseo("archived"),
      paseo("reparented"),
      paseo("running"),
      paseo("initializing"),
    ];
    const current = new Map<string, ManagedSubagentSnapshot>([
      ["first", managed("first")],
      ["resumed", managed("resumed")],
      ["archived", managed("archived", "idle", { archivedAt: new Date() })],
      ["reparented", managed("reparented", "idle", { parentAgentId: "other-parent" })],
      ["running", managed("running", "running")],
      ["initializing", managed("initializing", "initializing")],
    ]);
    const archived: string[] = [];
    const archive = createArchiveFinishedSubagents(rows, {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId: id }) => current.get(id),
      archiveManagedSubagent: async ({ agentId: id }) => {
        archived.push(id);
        current.set("resumed", managed("resumed", "running"));
      },
      dismissProviderSubagents: () => undefined,
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: ["first"],
      dismissedProviderIds: [],
      skippedPaseoIds: ["resumed", "missing", "archived", "reparented", "running", "initializing"],
      failures: [],
    });

    expect(archived).toEqual(["first"]);
    expect(archive.getState()).toEqual({ eligibleCount: 7, status: { kind: "idle" } });
  });

  it("dismisses finished provider rows locally without removing their descriptors", async () => {
    const finished = provider("finished");
    const running = provider("running", "running");
    const descriptors = new Map([
      ["finished", finished],
      ["running", running],
    ]);
    const dismissed: string[][] = [];
    const archive = createArchiveFinishedSubagents([...descriptors.values()], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagent: async () => undefined,
      dismissProviderSubagents: (ids) => dismissed.push(ids),
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: ["finished"],
      skippedPaseoIds: [],
      failures: [],
    });

    expect(dismissed).toEqual([["finished"]]);
    expect(descriptors.get("finished")).toBe(finished);
    expect(descriptors.get("running")).toBe(running);
  });
});

describe("closed managed subagents", () => {
  it("counts a closed child as finished", () => {
    const archive = createArchiveFinishedSubagents([paseo("closed-child", "closed")], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagent: async () => undefined,
      dismissProviderSubagents: () => undefined,
    });

    expect(archive.getState().eligibleCount).toBe(1);
  });

  it("archives a closed child instead of skipping it", async () => {
    const current = new Map([
      ["closed-child", managed("closed-child", "closed")],
      ["idle-child", managed("idle-child")],
    ]);
    const archived: string[] = [];
    const archive = createArchiveFinishedSubagents(
      [paseo("closed-child", "closed"), paseo("idle-child")],
      {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: async ({ agentId }) => {
          archived.push(agentId);
        },
        dismissProviderSubagents: () => undefined,
      },
    );

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: ["closed-child", "idle-child"],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [],
    });
    expect(archived).toEqual(["closed-child", "idle-child"]);
  });

  it("still skips a closed child that was resumed and is running by archive time", async () => {
    const current = new Map([["closed-child", managed("closed-child", "running")]]);
    const archive = createArchiveFinishedSubagents([paseo("closed-child", "closed")], {
      parentAgentId: "parent",
      getManagedSubagent: ({ agentId }) => current.get(agentId),
      archiveManagedSubagent: async () => undefined,
      dismissProviderSubagents: () => undefined,
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: ["closed-child"],
      failures: [],
    });
  });

  it("still skips a closed child that has live background work", async () => {
    const active = { ...paseo("closed-child", "closed"), backgroundWork: { count: 1 } };
    const archive = createArchiveFinishedSubagents([active], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagent: async () => undefined,
      dismissProviderSubagents: () => undefined,
    });

    expect(archive.getState().eligibleCount).toBe(0);
  });
});

it("excludes live background work and rechecks it before each archive", async () => {
  const first = deferred<void>();
  const active = { ...paseo("active"), backgroundWork: { count: 1 } };
  const current = new Map([
    ["first", managed("first")],
    ["later", managed("later")],
    ["active", managed("active", "idle", { backgroundWork: { count: 1 } })],
  ]);
  const calls: string[] = [];
  const archive = createArchiveFinishedSubagents([paseo("first"), paseo("later"), active], {
    parentAgentId: "parent",
    concurrency: 1,
    getManagedSubagent: ({ agentId }) => current.get(agentId),
    archiveManagedSubagent: ({ agentId }) => {
      calls.push(agentId);
      return first.promise;
    },
    dismissProviderSubagents: () => undefined,
  });
  expect(archive.getState().eligibleCount).toBe(2);
  const operation = archive.archiveFinished();
  current.set("later", managed("later", "idle", { backgroundWork: { count: 1 } }));
  first.resolve();
  expect(await operation).toMatchObject({
    archivedPaseoIds: ["first"],
    skippedPaseoIds: ["later"],
  });
  expect(calls).toEqual(["first"]);
});

describe("bounded concurrency and batch settlement", () => {
  it("caps in-flight managed archives at the default concurrency of 6", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `agent-${index + 1}`);
    const current = new Map(ids.map((id) => [id, managed(id)]));
    const pending = new Map<string, ReturnType<typeof deferred<void>>>();
    let inFlight = 0;
    let maxInFlight = 0;

    const archive = createArchiveFinishedSubagents(
      ids.map((id) => paseo(id)),
      {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: async ({ agentId }) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const gate = deferred<void>();
          pending.set(agentId, gate);
          try {
            await gate.promise;
          } finally {
            inFlight -= 1;
          }
        },
        dismissProviderSubagents: () => undefined,
      },
    );

    const operation = archive.archiveFinished();
    expect(inFlight).toBe(6);
    expect(maxInFlight).toBe(6);

    while (pending.size > 0) {
      const next = pending.entries().next().value;
      if (!next) break;
      const [id, gate] = next;
      pending.delete(id);
      gate.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    const outcome = await operation;
    expect(maxInFlight).toBe(6);
    expect(outcome.archivedPaseoIds).toHaveLength(10);
    expect(new Set(outcome.archivedPaseoIds)).toEqual(new Set(ids));
    expect(outcome.failures).toEqual([]);
    expect(outcome.skippedPaseoIds).toEqual([]);
  });

  it("respects custom concurrency and clamps values <= 0 to 1", async () => {
    const runWithConcurrency = async (concurrency: number, count: number) => {
      const ids = Array.from({ length: count }, (_, index) => `agent-${index + 1}`);
      const current = new Map(ids.map((id) => [id, managed(id)]));
      const pending = new Map<string, ReturnType<typeof deferred<void>>>();
      let inFlight = 0;
      let maxInFlight = 0;

      const archive = createArchiveFinishedSubagents(
        ids.map((id) => paseo(id)),
        {
          parentAgentId: "parent",
          concurrency,
          getManagedSubagent: ({ agentId }) => current.get(agentId),
          archiveManagedSubagent: async ({ agentId }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            const gate = deferred<void>();
            pending.set(agentId, gate);
            try {
              await gate.promise;
            } finally {
              inFlight -= 1;
            }
          },
          dismissProviderSubagents: () => undefined,
        },
      );

      const operation = archive.archiveFinished();
      while (pending.size > 0) {
        const next = pending.entries().next().value;
        if (!next) break;
        const [id, gate] = next;
        pending.delete(id);
        gate.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }

      const outcome = await operation;
      expect(outcome.archivedPaseoIds).toHaveLength(count);
      return maxInFlight;
    };

    expect(await runWithConcurrency(2, 5)).toBe(2);
    expect(await runWithConcurrency(0, 3)).toBe(1);
    expect(await runWithConcurrency(-1, 3)).toBe(1);
  });

  it("reports monotonic progress from 0/N to N/N when concurrent items settle out of order", async () => {
    const ids = ["a", "b", "c", "d"];
    const current = new Map(ids.map((id) => [id, managed(id)]));
    const gates = new Map(ids.map((id) => [id, deferred<void>()]));
    const progress: string[] = [];

    const archive = createArchiveFinishedSubagents(
      ids.map((id) => paseo(id)),
      {
        parentAgentId: "parent",
        concurrency: 4,
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: ({ agentId }) => {
          const gate = gates.get(agentId);
          if (!gate) throw new Error(`Missing gate for ${agentId}`);
          return gate.promise;
        },
        dismissProviderSubagents: () => undefined,
      },
    );
    archive.subscribe(() => {
      const status = archive.getState().status;
      if (status.kind === "archiving") {
        progress.push(`${status.completedCount}/${status.totalCount}`);
      }
    });

    const operation = archive.archiveFinished();
    for (const id of ["c", "a", "d", "b"]) {
      gates.get(id)?.resolve();
      await Promise.resolve();
    }

    const outcome = await operation;
    expect(progress).toEqual(["0/4", "1/4", "2/4", "3/4", "4/4"]);
    expect(outcome.archivedPaseoIds).toEqual(["c", "a", "d", "b"]);
    expect(archive.getState()).toEqual({ eligibleCount: 4, status: { kind: "idle" } });
  });

  it("re-validates queued items before a worker picks them up and skips newly ineligible rows", async () => {
    const ids = ["first", "second", "becomes-running", "gets-bg-work"];
    const current = new Map(ids.map((id) => [id, managed(id)]));
    const gates = new Map([
      ["first", deferred<void>()],
      ["second", deferred<void>()],
    ]);
    const calls: string[] = [];

    const archive = createArchiveFinishedSubagents(
      ids.map((id) => paseo(id)),
      {
        parentAgentId: "parent",
        concurrency: 2,
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: ({ agentId }) => {
          calls.push(agentId);
          return gates.get(agentId)?.promise ?? Promise.resolve();
        },
        dismissProviderSubagents: () => undefined,
      },
    );

    const operation = archive.archiveFinished();
    expect(calls).toEqual(["first", "second"]);

    current.set("becomes-running", managed("becomes-running", "running"));
    current.set("gets-bg-work", managed("gets-bg-work", "idle", { backgroundWork: { count: 1 } }));

    gates.get("first")?.resolve();
    gates.get("second")?.resolve();

    await expect(operation).resolves.toEqual({
      archivedPaseoIds: ["first", "second"],
      dismissedProviderIds: [],
      skippedPaseoIds: ["becomes-running", "gets-bg-work"],
      failures: [],
    });
    expect(calls).toEqual(["first", "second"]);
  });

  it("retains only retryable failures under concurrent partial failures and retries them", async () => {
    const ids = ["ok-1", "fail-retryable", "fail-running", "ok-2"];
    const current = new Map(ids.map((id) => [id, managed(id)]));
    const gates = new Map(ids.map((id) => [id, deferred<void>()]));
    const retryableError = new Error("transient failure");
    const runningError = new Error("resumed mid-archive");
    const calls: string[] = [];

    const archive = createArchiveFinishedSubagents(
      ids.map((id) => paseo(id)),
      {
        parentAgentId: "parent",
        concurrency: 2,
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: ({ agentId }) => {
          calls.push(agentId);
          return gates.get(agentId)?.promise ?? Promise.resolve();
        },
        dismissProviderSubagents: () => undefined,
      },
    );

    const firstAttempt = archive.archiveFinished();
    archive.setRows([]);

    gates.get("fail-retryable")?.reject(retryableError);
    await Promise.resolve();
    await Promise.resolve();

    gates.get("ok-1")?.resolve();
    await Promise.resolve();
    await Promise.resolve();

    current.set("fail-running", managed("fail-running", "running"));
    gates.get("fail-running")?.reject(runningError);
    gates.get("ok-2")?.resolve();

    const outcome = await firstAttempt;
    expect(new Set(outcome.archivedPaseoIds)).toEqual(new Set(["ok-1", "ok-2"]));
    expect(outcome.failures).toEqual([
      { id: "fail-retryable", error: retryableError },
      { id: "fail-running", error: runningError },
    ]);

    archive.setRows([paseo("fail-retryable"), paseo("fail-running", "running")]);
    expect(archive.getState()).toEqual({
      eligibleCount: 1,
      status: { kind: "failed", failedCount: 1, totalCount: 1 },
    });

    gates.set("fail-retryable", deferred<void>());
    const retryAttempt = archive.archiveFinished();
    gates.get("fail-retryable")?.resolve();
    await expect(retryAttempt).resolves.toEqual({
      archivedPaseoIds: ["fail-retryable"],
      dismissedProviderIds: [],
      skippedPaseoIds: [],
      failures: [],
    });
    expect(calls).toEqual(["ok-1", "fail-retryable", "fail-running", "ok-2", "fail-retryable"]);
    expect(archive.getState()).toEqual({ eligibleCount: 1, status: { kind: "idle" } });
  });

  it("calls onBatchSettled once after all workers settle with deduplicated attempted serverIds", async () => {
    const gates = new Map([
      ["a1", deferred<void>()],
      ["a2", deferred<void>()],
      ["b1", deferred<void>()],
    ]);
    const current = new Map([
      ["a1", managed("a1")],
      ["a2", managed("a2")],
      ["b1", managed("b1")],
      ["c1", managed("c1", "running")],
    ]);
    const settledCalls: Array<string[]> = [];

    const archive = createArchiveFinishedSubagents(
      [
        paseo("a1", "idle", "server-a"),
        paseo("a2", "idle", "server-a"),
        paseo("b1", "idle", "server-b"),
        paseo("c1", "idle", "server-c"),
      ],
      {
        parentAgentId: "parent",
        concurrency: 2,
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: ({ agentId }) => {
          const gate = gates.get(agentId);
          if (!gate) throw new Error(`Unexpected archive for ${agentId}`);
          return gate.promise;
        },
        dismissProviderSubagents: () => undefined,
        onBatchSettled: (serverIds) => {
          settledCalls.push([...serverIds].sort());
        },
      },
    );

    const operation = archive.archiveFinished();
    gates.get("a1")?.resolve();
    await Promise.resolve();
    expect(settledCalls).toEqual([]);

    gates.get("a2")?.resolve();
    await Promise.resolve();
    expect(settledCalls).toEqual([]);

    gates.get("b1")?.reject(new Error("server-b failed"));
    const outcome = await operation;

    expect(outcome.archivedPaseoIds).toEqual(["a1", "a2"]);
    expect(outcome.skippedPaseoIds).toEqual(["c1"]);
    expect(outcome.failures).toHaveLength(1);
    expect(settledCalls).toEqual([["server-a", "server-b"]]);
  });

  it("calls onBatchSettled once with an empty set when only provider rows are dismissed", async () => {
    const settledCalls: Array<string[]> = [];
    const archive = createArchiveFinishedSubagents([provider("native-1"), provider("native-2")], {
      parentAgentId: "parent",
      getManagedSubagent: () => undefined,
      archiveManagedSubagent: async () => undefined,
      dismissProviderSubagents: () => undefined,
      onBatchSettled: (serverIds) => {
        settledCalls.push([...serverIds]);
      },
    });

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: ["native-1", "native-2"],
      skippedPaseoIds: [],
      failures: [],
    });
    expect(settledCalls).toEqual([[]]);
  });

  it("calls onBatchSettled once with an empty set when all managed rows are skipped", async () => {
    const settledCalls: Array<string[]> = [];
    const current = new Map([
      ["running-1", managed("running-1", "running")],
      ["archived-1", managed("archived-1", "idle", { archivedAt: new Date() })],
    ]);
    const archive = createArchiveFinishedSubagents(
      [paseo("running-1", "idle", "server-a"), paseo("archived-1", "idle", "server-b")],
      {
        parentAgentId: "parent",
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: async () => undefined,
        dismissProviderSubagents: () => undefined,
        onBatchSettled: (serverIds) => {
          settledCalls.push([...serverIds]);
        },
      },
    );

    await expect(archive.archiveFinished()).resolves.toEqual({
      archivedPaseoIds: [],
      dismissedProviderIds: [],
      skippedPaseoIds: ["running-1", "archived-1"],
      failures: [],
    });
    expect(settledCalls).toEqual([[]]);
  });
});

describe("delegated activity, plugin work, and pending permission guards", () => {
  it("excludes idle managed subagents with active grandchildren, callbacks, plugin tasks, or pending permissions from eligibility", () => {
    const withRunningGrandchild: PaseoSubagentRow = {
      ...paseo("running-grandchild"),
      activity: {
        delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      },
    };
    const withWaitingCallback: PaseoSubagentRow = {
      ...paseo("waiting-callback"),
      activity: {
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 1 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 1,
      },
    };
    const withGrandchildNeedsInput: PaseoSubagentRow = {
      ...paseo("grandchild-needs-input"),
      activity: {
        delegated: { running: 0, needsInput: 1, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      },
    };
    const withPluginTask: PaseoSubagentRow = {
      ...paseo("plugin-task"),
      activity: {
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 1, needsInput: 0 },
        stoppableCount: 1,
      },
    };
    const withPluginNeedsInput: PaseoSubagentRow = {
      ...paseo("plugin-needs-input"),
      activity: {
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 1 },
        stoppableCount: 0,
      },
    };
    const withPendingPermission: PaseoSubagentRow = {
      ...paseo("pending-permission"),
      pendingPermissionCount: 1,
    };
    const trulyIdle: PaseoSubagentRow = {
      ...paseo("truly-idle"),
      pendingPermissionCount: 0,
      activity: {
        delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
        plugins: { running: 0, needsInput: 0 },
        stoppableCount: 0,
      },
    };

    const archive = createArchiveFinishedSubagents(
      [
        withRunningGrandchild,
        withWaitingCallback,
        withGrandchildNeedsInput,
        withPluginTask,
        withPluginNeedsInput,
        withPendingPermission,
        trulyIdle,
      ],
      {
        parentAgentId: "parent",
        getManagedSubagent: () => undefined,
        archiveManagedSubagent: async () => undefined,
        dismissProviderSubagents: () => undefined,
      },
    );

    expect(archive.getState().eligibleCount).toBe(1);
  });

  it("rechecks activity and pending permissions right before archiving and skips newly active intermediate subagents", async () => {
    const first = deferred<void>();
    const current = new Map<string, ManagedSubagentSnapshot>([
      ["first", managed("first")],
      ["spawns-grandchild", managed("spawns-grandchild")],
      ["starts-plugin-task", managed("starts-plugin-task")],
      ["gets-permission-count", managed("gets-permission-count")],
      ["gets-permission-list", managed("gets-permission-list")],
    ]);
    const calls: string[] = [];

    const archive = createArchiveFinishedSubagents(
      [
        paseo("first"),
        paseo("spawns-grandchild"),
        paseo("starts-plugin-task"),
        paseo("gets-permission-count"),
        paseo("gets-permission-list"),
      ],
      {
        parentAgentId: "parent",
        concurrency: 1,
        getManagedSubagent: ({ agentId }) => current.get(agentId),
        archiveManagedSubagent: ({ agentId }) => {
          calls.push(agentId);
          return first.promise;
        },
        dismissProviderSubagents: () => undefined,
      },
    );

    const operation = archive.archiveFinished();
    current.set(
      "spawns-grandchild",
      managed("spawns-grandchild", "idle", {
        activity: {
          delegated: { running: 1, needsInput: 0, waitingCallbacks: 1 },
          plugins: { running: 0, needsInput: 0 },
          stoppableCount: 1,
        },
      }),
    );
    current.set(
      "starts-plugin-task",
      managed("starts-plugin-task", "idle", {
        activity: {
          delegated: { running: 0, needsInput: 0, waitingCallbacks: 0 },
          plugins: { running: 1, needsInput: 0 },
          stoppableCount: 1,
        },
      }),
    );
    current.set(
      "gets-permission-count",
      managed("gets-permission-count", "idle", { pendingPermissionCount: 1 }),
    );
    current.set(
      "gets-permission-list",
      managed("gets-permission-list", "idle", {
        pendingPermissions: [
          {
            id: "perm-1",
            provider: "codex",
            name: "bash",
            title: "Run command",
            kind: "tool",
          },
        ],
      }),
    );

    first.resolve();

    await expect(operation).resolves.toEqual({
      archivedPaseoIds: ["first"],
      dismissedProviderIds: [],
      skippedPaseoIds: [
        "spawns-grandchild",
        "starts-plugin-task",
        "gets-permission-count",
        "gets-permission-list",
      ],
      failures: [],
    });
    expect(calls).toEqual(["first"]);
  });
});
