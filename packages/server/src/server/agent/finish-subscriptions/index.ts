import { setTimeout as pause } from "node:timers/promises";
import { HostObservationError } from "../host-operations/index.js";
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { FinishObservationResult } from "./internal/observation-buffer.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  formatFinishNotificationBody,
  finishNotificationEvents,
  type FinishNotificationReason,
} from "./internal/notification.js";
import {
  createFollowing,
  FOLLOW_LIMIT,
  type Decision,
  type FollowOutcome,
  type Notice,
} from "./internal/following.js";
import { createReportTracker, type ReportTracker } from "./internal/report-tracker.js";
export { createJsonFinishSubscriptionStore } from "./internal/json-store.js";

export interface FinishSubscription {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** Creation subscriptions stop reporting after the child is detached. */
  requireParentOwnership?: boolean;
  /** ISO timestamp when the subscription was registered. */
  createdAt?: string;
  /**
   * Set once the child ended a turn with work pending that will start its next turn. The
   * subscription then follows the child silently until it settles or the follow limit passes.
   */
  followingSince?: string;
  /** The agent message whose completion this reports. Withdrawing it ends the subscription. */
  messageId?: string;
}

/** Public read-only snapshot of an active finish subscription watch group. */
export interface FinishSubscriptionSnapshot {
  id: string;
  callerAgentId: string;
  childAgentId: string;
  serverId?: string;
  /** True while waiting for a queued follow-up prompt to dispatch before observing. */
  pending: boolean;
  /** True once the terminal outcome was dispatched or suppressed and only store removal remains. */
  dispatched?: boolean;
  createdAt?: string;
  followingSince?: string;
}
/**
 * Work that will start the child's next turn without a new prompt from the caller.
 * Recurring triggers such as heartbeats are not pending work: they never settle.
 */
export type PendingWork = "turn" | "background work" | "queued messages" | "delegated agents";
export interface FinishSubscriptionStore {
  list(): Promise<FinishSubscription[]>;
  put(subscription: FinishSubscription): Promise<void>;
  remove(id: string): Promise<void>;
}
export interface FinishObservationSession {
  next(): Promise<FinishObservationResult>;
  close(): Promise<void>;
}
/** What finish subscriptions need from message delivery. */
export type FinishMessages = Pick<
  AgentMessageDelivery,
  "dispatchOf" | "enqueue" | "hasPending" | "onEnqueued" | "waitForDispatch"
>;
export type FinishObservationReportTracker = Pick<ReportTracker, "onActivity" | "isReported">;
export interface FinishObservation {
  open(
    subscription: FinishSubscription,
    signal: AbortSignal,
    reportTracker?: FinishObservationReportTracker,
  ): Promise<FinishObservationSession>;
  /** The child's own pending work. Empty when its host cannot tell, as for remote children. */
  pendingWork(subscription: FinishSubscription): readonly PendingWork[];
  /** Whether the child currently has an in-flight turn (including starting turns). */
  isTurnRunning?(subscription: FinishSubscription): boolean;
  /** Subscribes to out-of-band pending work changes (e.g. plugin waking work clearing) for local agents. */
  subscribePendingWorkChanges?(listener: (agentIds: readonly string[]) => void): () => void;
}
interface Dependencies extends FinishObservation {
  store: FinishSubscriptionStore;
  messages(): FinishMessages;
  callerIsActive(agentId: string): Promise<boolean>;
  serverId: string;
  logger: Logger;
  retryDelayMs?: number;
  /** How long a child with pending work is followed before its last reply is reported. */
  followLimitMs?: number;
}
export interface FinishRegistration {
  /** The prompt was accepted. Replaces preceding registrations for this pair. */
  accept(): void;
  /** Rejected dispatch preserves preceding registrations. */
  reject(): Promise<void>;
}
export interface FinishSubscriptions {
  start(): Promise<void>;
  /** True until `start()` has finished restoring persisted subscriptions. */
  isRecovering(): boolean;
  /** Pending notification intent, including registration, recovery and unacknowledged delivery. */
  hasPendingForCaller(agentId: string): boolean;
  /** Snapshot of active finish subscriptions, coalesced per (caller, child, serverId) pair. */
  list(): FinishSubscriptionSnapshot[];
  /** Subscribes to changes in the active finish subscriptions snapshot. */
  subscribe(listener: (items: FinishSubscriptionSnapshot[]) => void): () => void;
  register(
    input: Omit<FinishSubscription, "id">,
    pendingDispatch?: boolean,
  ): Promise<FinishRegistration>;
  /** The message was withdrawn before delivery, so there is no completion to report. */
  withdraw(messageId: string): Promise<void>;
  /** The caller agent was archived, so none of its pending finish callbacks can be delivered. */
  archive(callerAgentId: string): Promise<void>;
  close(): Promise<void>;
}
interface Watch {
  records: FinishSubscription[];
  controller: AbortController;
  decision: Promise<boolean>;
  decide(accepted: boolean): void;
  pending: boolean;
  dispatched?: boolean;
  finishing?: boolean;
  recheckOnStop?: Set<Watch>;
  reportTracker: ReportTracker;
  task?: Promise<void>;
  /** Decides a followed child's state again; see `createFollowing`. */
  recheck?(): void;
}
function key(
  record: Pick<FinishSubscription, "callerAgentId" | "childAgentId" | "serverId">,
): string {
  return JSON.stringify([record.callerAgentId, record.childAgentId, record.serverId]);
}
const DEFAULT_FOLLOW_LIMIT_MS = 24 * 60 * 60_000;

function earliestTimestamp(values: Iterable<string | undefined>): string | undefined {
  let earliest: string | undefined;
  for (const value of values) {
    if (!value) continue;
    if (earliest === undefined || value < earliest) earliest = value;
  }
  return earliest;
}

function sameFinishSubscriptionSnapshots(
  left: readonly FinishSubscriptionSnapshot[],
  right: readonly FinishSubscriptionSnapshot[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.id !== b.id ||
      a.callerAgentId !== b.callerAgentId ||
      a.childAgentId !== b.childAgentId ||
      a.serverId !== b.serverId ||
      a.pending !== b.pending ||
      a.dispatched !== b.dispatched ||
      a.createdAt !== b.createdAt ||
      a.followingSince !== b.followingSince
    ) {
      return false;
    }
  }
  return true;
}

/** Owns durable intent, live observation, supersession, and dispatch acknowledgment. */
export function createFinishSubscriptions(deps: Dependencies): FinishSubscriptions {
  const tasks = new Set<Promise<void>>();
  const watches = new Map<string, Set<Watch>>();
  const listeners = new Set<(items: FinishSubscriptionSnapshot[]) => void>();
  let lastEmittedSnapshot: FinishSubscriptionSnapshot[] = [];
  let closed = false;
  let recovering = true;
  let unsubscribeEnqueued: (() => void) | undefined;
  let unsubscribePendingWorkChanges: (() => void) | undefined;
  const registering = new Map<string, number>();
  let mutations = Promise.resolve();
  function normalizeServerId(serverId: string | undefined): string | undefined {
    return serverId === deps.serverId ? undefined : serverId;
  }
  function buildSnapshot(): FinishSubscriptionSnapshot[] {
    const items: FinishSubscriptionSnapshot[] = [];
    for (const group of watches.values()) {
      if (!group.size) continue;
      let representative: Watch | undefined;
      for (const watch of group) {
        if (!watch.pending && !watch.dispatched) {
          representative = watch;
          break;
        }
        if (!watch.dispatched && (!representative || representative.dispatched)) {
          representative = watch;
        } else {
          representative ??= watch;
        }
      }
      if (!representative || !representative.records.length) continue;
      const head = representative.records[0]!;
      const createdAt = earliestTimestamp(representative.records.map((record) => record.createdAt));
      const followingSince = earliestTimestamp(
        representative.records.map((record) => record.followingSince),
      );
      items.push({
        id: head.id,
        callerAgentId: head.callerAgentId,
        childAgentId: head.childAgentId,
        ...(head.serverId ? { serverId: head.serverId } : {}),
        pending: representative.pending,
        ...(representative.dispatched ? { dispatched: true } : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(followingSince ? { followingSince } : {}),
      });
    }
    items.sort(
      (a, b) =>
        a.callerAgentId.localeCompare(b.callerAgentId) ||
        a.childAgentId.localeCompare(b.childAgentId) ||
        (a.serverId ?? "").localeCompare(b.serverId ?? "") ||
        a.id.localeCompare(b.id),
    );
    return items;
  }
  function emitChange(force = false): void {
    if (recovering) return;
    const next = buildSnapshot();
    if (!force && sameFinishSubscriptionSnapshots(lastEmittedSnapshot, next)) return;
    lastEmittedSnapshot = next;
    if (!listeners.size) return;
    for (const listener of listeners) {
      try {
        listener(next.map((item) => Object.assign({}, item)));
      } catch (error) {
        deps.logger.error({ err: error }, "Finish subscription listener failed");
      }
    }
  }
  function ensureMessageSubscription(): void {
    if (!unsubscribeEnqueued && !closed) {
      unsubscribeEnqueued = deps.messages().onEnqueued(({ recipientId, source }) => {
        if (source?.kind !== "agent-message") return;
        const group = watches.get(
          key({
            callerAgentId: recipientId,
            childAgentId: source.agentId,
            serverId: normalizeServerId(source.serverId),
          }),
        );
        if (!group) return;
        for (const watch of group) {
          if (!watch.pending) watch.reportTracker.markReported();
        }
      });
    }
    if (!unsubscribePendingWorkChanges && !closed && deps.subscribePendingWorkChanges) {
      unsubscribePendingWorkChanges = deps.subscribePendingWorkChanges((agentIds) => {
        for (const agentId of agentIds) recheckWatchedAgent(agentId);
      });
    }
  }
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = mutations.then(action);
    mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function attach(records: FinishSubscription[], pending: boolean, notify = true): Watch {
    let decide!: Watch["decide"];
    const decision = new Promise<boolean>((resolve) => {
      decide = resolve;
    });
    const watch: Watch = {
      records,
      controller: new AbortController(),
      pending,
      decision,
      decide,
      reportTracker: createReportTracker({ remote: Boolean(records[0]!.serverId) }),
    };
    const group = watches.get(key(records[0]!)) ?? new Set<Watch>();
    group.add(watch);
    watches.set(key(records[0]!), group);
    if (!pending) decide(true);
    watch.task = run(watch, group).catch((error) =>
      deps.logger.error({ err: error }, "Finish subscription failed"),
    );
    tasks.add(watch.task);
    void watch.task.then(() => tasks.delete(watch.task!));
    if (notify) emitChange();
    return watch;
  }
  function stop(watch: Watch, group: Set<Watch>, notify = true): void {
    watch.controller.abort();
    watch.decide(false);
    group.delete(watch);
    if (!group.size && watches.get(key(watch.records[0]!)) === group)
      watches.delete(key(watch.records[0]!));
    if (notify) emitChange();
  }
  /** Rechecks all local watches observing the given child agent. */
  function recheckWatchedAgent(agentId: string): void {
    for (const group of watches.values())
      for (const watcher of group) {
        const record = watcher.records[0]!;
        if (record.childAgentId === agentId && !record.serverId) watcher.recheck?.();
      }
  }
  /**
   * A watch that ends without telling its caller leaves that caller's own watchers with no event:
   * the caller may have no work left now.
   */
  function recheckCallerOf(watch: Watch): void {
    recheckWatchedAgent(watch.records[0]!.callerAgentId);
  }
  async function remove(watch: Watch): Promise<void> {
    // Only IDs captured by this observer are eligible; newer registrations survive.
    for (const record of watch.records) await deps.store.remove(record.id);
  }
  /** A watch that supersedes its group's older ones once its prompt is dispatched. */
  function attachPending(record: FinishSubscription, notifyInitial = true): FinishRegistration {
    const predecessors = [...(watches.get(key(record)) ?? [])];
    const watch = attach([record], true, notifyInitial);
    const group = watches.get(key(record))!;
    return {
      accept() {
        if (!watch.pending || closed) return;
        watch.pending = false;
        for (const prior of predecessors) stop(prior, group, false);
        watch.decide(true);
        emitChange();
        void serialize(async () => {
          for (const prior of predecessors) await remove(prior);
        }).catch((error) =>
          deps.logger.error({ err: error }, "Failed to remove superseded finish subscriptions"),
        );
      },
      reject: () =>
        serialize(async () => {
          await remove(watch);
          stop(watch, group);
        }),
    };
  }
  /** A subscription whose prompt is still queued waits for it, as it did before the restart. */
  function restore(records: FinishSubscription[]): void {
    const queued = records.flatMap((record) => {
      if (record.serverId || !record.messageId) return [];
      const dispatched = deps.messages().dispatchOf(record.childAgentId, record.messageId);
      return dispatched ? [{ record, dispatched }] : [];
    });
    const accepted = records.filter((record) => !queued.some((entry) => entry.record === record));
    if (accepted.length) attach(accepted, false);
    for (const { record, dispatched } of queued) {
      const registration = attachPending(record);
      void dispatched
        .then(registration.accept, registration.reject)
        .catch((error) =>
          deps.logger.error({ err: error }, "Failed to remove rejected finish subscription"),
        );
    }
  }
  async function delay(signal: AbortSignal, attempt: number): Promise<void> {
    try {
      await pause(
        Math.min((deps.retryDelayMs ?? 1000) * 2 ** Math.min(attempt, 3), 5000),
        undefined,
        { signal },
      );
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort!: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancellation]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  async function decisions(group: Set<Watch>): Promise<void> {
    // New candidates may arrive while an older dispatch decision is pending.
    while (true) {
      if (closed) return;
      const pending = [...group].filter((watch) => watch.pending);
      if (!pending.length) return;
      await Promise.all(pending.map((watch) => watch.decision));
    }
  }
  async function suppressed(
    record: FinishSubscription,
    result?: WaitForFinishResult,
  ): Promise<boolean> {
    if (!(await deps.callerIsActive(record.callerAgentId))) return true;
    if (!record.requireParentOwnership || !result?.final) return false;
    const parent = getParentAddressFromLabels(
      result.final.labels,
      record.serverId ?? deps.serverId,
    );
    return parent?.agentId !== record.callerAgentId || parent.serverId !== deps.serverId;
  }
  function reasonFor(result: FinishObservationResult): FinishNotificationReason {
    if (result.reason === "host unreachable" || result.reason === "host removed")
      return result.reason;
    if (!result.final) return "is unavailable";
    if (result.final.status === "closed") return "was closed";
    if (result.status === "error") return "errored";
    if (result.status === "permission") return "needs permission";
    return result.reason ?? "finished";
  }
  /** Interim notices repeat, so each is its own message. */
  function noticeId(
    record: FinishSubscription,
    notice: Notice,
    permissionId: string | undefined,
  ): string | undefined {
    if (permissionId) return `${record.id}:permission:${permissionId}`;
    return notice.pendingWork ? undefined : `${record.id}:final`;
  }
  async function deliver(
    record: FinishSubscription,
    notice: Notice,
    permissions: Set<string>,
    signal: AbortSignal,
  ): Promise<void> {
    const { reason, result } = notice;
    const requests = result?.final?.pendingPermissions ?? [];
    for (const id of permissions)
      if (!requests.some((request) => request.id === id)) permissions.delete(id);
    const acknowledgments: Promise<unknown>[] = [];
    for (const request of reason === "needs permission" ? requests : [undefined]) {
      if (signal.aborted) return;
      if (request && permissions.has(request.id)) continue;
      const title = result?.final?.title ?? record.childAgentId;
      const receipt = await deps.messages().enqueue({
        recipientId: record.callerAgentId,
        // A restart can observe the same outcome again while its notice is still queued.
        // Naming the notice after the outcome makes that the same message.
        messageId: noticeId(record, notice, request?.id),
        text: formatFinishNotificationBody({
          childAgentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          reason,
          lastAssistantMessage: result?.lastMessage ?? null,
          permissionRequest: request,
          pendingWork: notice.pendingWork,
          followLimit: notice.followLimit,
        }),
        source: {
          kind: "agent-notification",
          agentId: record.childAgentId,
          serverId: record.serverId ?? deps.serverId,
          title,
          event: finishNotificationEvents[reason],
        },
        // A finish report steers when the provider supports it and queues until turn end otherwise.
        activeTurnBehavior: "steer",
        unarchive: false,
      });
      const acknowledge = () => {
        if (request) permissions.add(request.id);
      };
      acknowledgments.push(
        receipt.dispatched.then(acknowledge, (error) => {
          // A withdrawn notice was removed on purpose. Sending it again would undo that.
          if (!(error instanceof DOMException) || error.name !== "AbortError") throw error;
          acknowledge();
        }),
      );
    }
    await abortable(Promise.all(acknowledgments), signal);
  }
  function delegationWatches(agentId: string): Watch[] {
    const matching: Watch[] = [];
    for (const group of watches.values())
      for (const watch of group)
        if (watch.records[0]!.callerAgentId === agentId) matching.push(watch);
    return matching;
  }
  function delegations(agentId: string): FinishSubscription[] {
    return delegationWatches(agentId).map((watch) => watch.records[0]!);
  }
  function delegates(agentId: string): boolean {
    return registering.has(agentId) || delegations(agentId).length > 0;
  }
  /**
   * Whether one of the agent's delegations can still bring it a notice. A delegate that has settled
   * is about to report; a delegate that only waits on agents in `chain` never will, so agents that
   * wait on each other settle together.
   */
  function awaitsDelegates(agentId: string, chain: Set<string>, observer?: Watch): boolean {
    if (registering.has(agentId)) return true;
    chain.add(agentId);
    return delegationWatches(agentId).some((watch) => {
      const delegation = watch.records[0]!;
      // A remote delegate's work is known only to its host.
      if (delegation.serverId) return true;
      const delegate = delegation.childAgentId;
      if (chain.has(delegate)) return false;
      const awaits =
        deps.pendingWork(delegation).length > 0 ||
        delegations(delegate).length === 0 ||
        awaitsDelegates(delegate, chain, observer);
      if (awaits && watch.finishing && observer) {
        watch.recheckOnStop ??= new Set();
        watch.recheckOnStop.add(observer);
      }
      return awaits;
    });
  }
  /** Everything that will start the child's next turn by itself. */
  function pendingWork(record: FinishSubscription, observer?: Watch): PendingWork[] {
    const work = [...deps.pendingWork(record)];
    // A remote child's own subscriptions live on its host.
    if (!record.serverId && awaitsDelegates(record.childAgentId, new Set(), observer))
      work.push("delegated agents");
    return work;
  }
  async function run(watch: Watch, group: Set<Watch>): Promise<void> {
    const signal = watch.controller.signal;
    if (!(await watch.decision) || signal.aborted) return;
    const record = {
      ...watch.records[0]!,
      requireParentOwnership: watch.records.every(
        (intent) => intent.requireParentOwnership === true,
      ),
    };
    const following = createFollowing({
      records: watch.records,
      store: deps.store,
      limitMs: deps.followLimitMs ?? DEFAULT_FOLLOW_LIMIT_MS,
      pendingWork: () => pendingWork(record, watch),
      isTurnRunning: () => deps.isTurnRunning?.(record) ?? false,
      reportedToCaller: () => watch.reportTracker.isReported(),
      onTurnCompleted: () => watch.reportTracker.onActivity({ type: "turn_completed" }),
      onFollowing: (followingSince) => {
        for (const item of watch.records) item.followingSince = followingSince;
        emitChange();
      },
      reasonFor,
    });
    watch.recheck = following.recheck;
    const permissions = new Set<string>();
    let observation: FinishObservationSession | undefined;
    /** One outcome and how far it got. Retries resume it: nothing is lost or sent twice. */
    let current: { outcome: FollowOutcome; decision?: Decision; sent: boolean } | undefined;
    let remoteFailures = 0;
    let retries = 0;
    let warned = false;
    async function observeNext(): Promise<FollowOutcome | undefined> {
      try {
        observation ??= await deps.open(record, signal, watch.reportTracker);
        const result = await following.next(abortable(observation.next(), signal), signal);
        remoteFailures = 0;
        return result;
      } catch (error) {
        await observation?.close();
        observation = undefined;
        signal.throwIfAborted();
        if (!(error instanceof HostObservationError) || !record.serverId) throw error;
        if (error.reason === "connecting") return undefined;
        if (error.reason === "unreachable" && ++remoteFailures < 3) return undefined;
        // Host visibility ends this subscription; it says nothing about child completion.
        return {
          status: "error",
          final: null,
          lastMessage: null,
          error: null,
          reason: error.reason === "removed" ? "host removed" : "host unreachable",
        };
      }
    }
    async function end(notified: boolean): Promise<true> {
      if (!watch.dispatched) {
        watch.dispatched = true;
        emitChange();
      }
      await remove(watch);
      stop(watch, group);
      if (!notified) recheckCallerOf(watch);
      else if (watch.recheckOnStop?.size) {
        for (const watcher of watch.recheckOnStop) watcher.recheck?.();
      }
      return true;
    }
    async function decide(outcome: FollowOutcome): Promise<Decision | "suppressed"> {
      // A queued follow-up cannot start until the current permission is answered.
      // Its pending registration must not hold the running turn's checkpoint.
      if (outcome === FOLLOW_LIMIT || outcome.status !== "permission" || watch.pending)
        await decisions(group);
      signal.throwIfAborted();
      if (await suppressed(record, outcome === FOLLOW_LIMIT ? undefined : outcome))
        return "suppressed";
      return following.decide(outcome);
    }
    /** Handles one outcome. Returns true once the subscription has ended. */
    async function step(): Promise<boolean> {
      if (await suppressed(record)) return end(false);
      if (!current) {
        const outcome = await observeNext();
        if (!outcome) {
          await delay(signal, retries++);
          return false;
        }
        current = { outcome, sent: false };
      }
      signal.throwIfAborted();
      let { decision } = current;
      if (!decision) {
        const decided = await decide(current.outcome);
        if (decided === "suppressed") return end(false);
        decision = decided;
        current = { ...current, decision };
      }
      const { notice, done } = decision;
      if (done) watch.finishing = true;
      if (notice && !current.sent) {
        await deliver(record, notice, permissions, signal);
        signal.throwIfAborted();
        current.sent = true;
      }
      // A removal failure retries only the commit, never the already accepted callback.
      if (done) return end(notice !== undefined);
      current = undefined;
      retries = 0;
      warned = false;
      return false;
    }
    try {
      while (!signal.aborted) {
        try {
          if (await step()) return;
        } catch (error) {
          if (signal.aborted) return;
          // Delivery and storage failures retain the captured outcome and durable intent.
          // They do not spend the remote-observation budget or change the child's outcome.
          if (!warned) {
            deps.logger.warn(
              { err: error, subscription: record.id },
              "Retrying finish subscription",
            );
            warned = true;
          }
          await delay(signal, retries++);
        }
      }
    } finally {
      await observation?.close();
    }
  }

  return {
    isRecovering() {
      return recovering;
    },
    hasPendingForCaller(agentId) {
      return recovering || delegates(agentId);
    },
    list() {
      return buildSnapshot();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () =>
      serialize(async () => {
        ensureMessageSubscription();
        const groups = new Map<string, FinishSubscription[]>();
        for (const record of await deps.store.list()) {
          const records = groups.get(key(record)) ?? [];
          records.push(record);
          groups.set(key(record), records);
        }
        for (const records of groups.values()) restore(records);
        recovering = false;
        emitChange(true);
      }),
    register: (input, pendingDispatch = false) => {
      registering.set(input.callerAgentId, (registering.get(input.callerAgentId) ?? 0) + 1);
      return serialize(async () => {
        if (closed) throw new Error("Finish subscriptions are closed");
        ensureMessageSubscription();
        const record: FinishSubscription = {
          ...input,
          serverId: normalizeServerId(input.serverId),
          createdAt: input.createdAt ?? new Date().toISOString(),
          id: randomUUID(),
        };
        await deps.store.put(record);
        const registration = attachPending(record, pendingDispatch);
        if (!pendingDispatch) registration.accept();
        return registration;
      }).finally(() => {
        const remaining = registering.get(input.callerAgentId)! - 1;
        if (remaining) registering.set(input.callerAgentId, remaining);
        else registering.delete(input.callerAgentId);
      });
    },
    withdraw: (messageId) =>
      serialize(async () => {
        for (const record of await deps.store.list())
          if (record.messageId === messageId) await deps.store.remove(record.id);
        for (const group of watches.values())
          for (const watch of group) {
            const kept = watch.records.filter((record) => record.messageId !== messageId);
            if (kept.length === watch.records.length) continue;
            if (kept.length) {
              watch.records.splice(0, watch.records.length, ...kept);
              continue;
            }
            stop(watch, group, false);
            recheckCallerOf(watch);
          }
        emitChange();
      }),
    archive: (callerAgentId) =>
      serialize(async () => {
        for (const record of await deps.store.list())
          if (record.callerAgentId === callerAgentId) await deps.store.remove(record.id);
        for (const group of watches.values())
          for (const watch of group) {
            if (watch.records[0]!.callerAgentId !== callerAgentId) continue;
            stop(watch, group, false);
            recheckCallerOf(watch);
          }
        emitChange();
      }),
    async close() {
      closed = true;
      listeners.clear();
      unsubscribeEnqueued?.();
      unsubscribeEnqueued = undefined;
      unsubscribePendingWorkChanges?.();
      unsubscribePendingWorkChanges = undefined;
      await mutations;
      for (const group of watches.values())
        for (const watch of group) {
          watch.controller.abort();
          watch.decide(false);
        }
      await mutations;
      await Promise.all(tasks);
      await deps.store.list();
      // Dispatch may still be pending. The delivery owner drains it after observers stop.
    },
  };
}

export { createFinishObservation } from "./internal/observation.js";
