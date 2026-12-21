import type {
  SessionRecallMatchSource,
  SessionRecallTopic,
  SessionRecallTopicSource,
} from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import type { AgentTimeline } from "../agent/timeline/index.js";
import type { DaemonDatabase, ReadSql, SqlValue, WriteSql } from "../database/index.js";
import type { MemoryLedgerReader } from "./memory-ledger-reader.js";

export interface SessionRecallIndexContext {
  workspaceId?: string | null;
  title?: string | null;
}

export interface SessionRecallStateRecord {
  agentId: string;
  workspaceId: string | null;
  lastIndexedTimelineSeq: number;
  lastIndexedOmSeq: number;
  recapSummary: string | null;
  recapUpdatedAt: string | null;
  topicCount: number;
  lastTitleEvalTurn: number;
  lastTitleEvalAt: string | null;
}

export interface SessionRecallSearchOptions {
  query: string;
  limit?: number;
  workspaceId?: string;
}

export interface SessionRecallSearchMatch {
  agentId: string;
  workspaceId: string | null;
  matchSource: SessionRecallMatchSource;
  snippet: string;
  matchSeq: number | null;
  recap: string | null;
  topics: SessionRecallTopic[];
  updatedAt: string;
}

export interface SessionRecallRecapResult {
  recap: string | null;
  topics: SessionRecallTopic[];
  latestActivityAt: string | null;
}

export interface SessionRecallBackfillOptions {
  limit?: number;
  agentIds?: readonly string[];
  resolveContext?: (
    agentId: string,
  ) => SessionRecallIndexContext | Promise<SessionRecallIndexContext>;
}

export interface SessionRecallBackfillResult {
  indexedAgents: number;
  remainingAgents: number;
}

export interface SessionRecallIndexOptions {
  database: DaemonDatabase;
  timeline: Pick<AgentTimeline, "describe" | "fetch">;
  memoryLedgerReader: MemoryLedgerReader;
  logger: Pick<Logger, "debug" | "warn">;
  debounceMs?: number;
}

interface RawStateRow {
  agent_id: string;
  workspace_id: string | null;
  last_indexed_timeline_seq: number;
  last_indexed_om_seq: number;
  recap_summary: string | null;
  recap_updated_at: string | null;
  topic_count: number;
  last_title_eval_turn: number;
  last_title_eval_at: string | null;
}

interface RawTopicRow {
  seq: number;
  title: string;
  source: SessionRecallTopicSource;
  created_at: string;
}

interface RawFtsCandidate {
  doc_key: string;
  agent_id: string;
  workspace_id: string | null;
  source_kind: SessionRecallMatchSource;
  seq: number | null;
  title: string;
  content: string;
  updated_at: string;
}

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_BACKFILL_LIMIT = 25;
const DEFAULT_DEBOUNCE_MS = 150;
const TIMELINE_FETCH_PAGE_SIZE = 200;
const MAX_TIMELINE_PAGES_PER_INDEX = 25;
const MAX_SNIPPET_LENGTH = 180;
const MAX_RECAP_FALLBACK_LENGTH = 220;

function sanitizeText(value: string): string {
  return value.replace(/\u0000/g, "").trim();
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function escapeFtsPhrase(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateText(value: string, maxLength: number): string {
  const collapsed = collapseWhitespace(value);
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

function buildSnippet(
  title: string,
  content: string,
  tokens: readonly string[],
  maxLength: number = MAX_SNIPPET_LENGTH,
): string {
  const primary = collapseWhitespace(content || title);
  if (!primary) return "";
  if (primary.length <= maxLength) return primary;

  const lower = primary.toLowerCase();
  let matchIndex = -1;
  for (const token of tokens) {
    const idx = lower.indexOf(token.toLowerCase());
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }

  if (matchIndex === -1) {
    return truncateText(primary, maxLength);
  }

  const leadingContext = 45;
  const start = Math.max(0, matchIndex - leadingContext);
  const end = Math.min(primary.length, start + maxLength);
  const slice = primary.slice(start, end).trim();
  const prefix = start > 0 ? "…" : "";
  const suffix = end < primary.length ? "…" : "";
  return `${prefix}${slice}${suffix}`;
}

function mapStateRow(row: RawStateRow): SessionRecallStateRecord {
  return {
    agentId: row.agent_id,
    workspaceId: row.workspace_id ?? null,
    lastIndexedTimelineSeq: Number(row.last_indexed_timeline_seq ?? 0),
    lastIndexedOmSeq: Number(row.last_indexed_om_seq ?? 0),
    recapSummary: row.recap_summary ?? null,
    recapUpdatedAt: row.recap_updated_at ?? null,
    topicCount: Number(row.topic_count ?? 0),
    lastTitleEvalTurn: Number(row.last_title_eval_turn ?? 0),
    lastTitleEvalAt: row.last_title_eval_at ?? null,
  };
}

function mapTopicRow(row: RawTopicRow): SessionRecallTopic {
  return {
    seq: Number(row.seq),
    title: row.title,
    source: row.source,
    createdAt: row.created_at,
  };
}

function ensureStateRow(
  sql: WriteSql,
  agentId: string,
  workspaceId?: string | null,
): void {
  sql.run(
    `INSERT INTO session_recall_state (agent_id, workspace_id)
     VALUES (?, ?)
     ON CONFLICT (agent_id) DO UPDATE SET
       workspace_id = COALESCE(excluded.workspace_id, session_recall_state.workspace_id)`,
    agentId,
    workspaceId ?? null,
  );
}

function readTopicsForAgent(sql: ReadSql, agentId: string): SessionRecallTopic[] {
  return sql
    .all<RawTopicRow>(
      `SELECT seq, title, source, created_at
       FROM session_topics
       WHERE agent_id = ?
       ORDER BY seq ASC`,
      agentId,
    )
    .map(mapTopicRow);
}

function readFallbackRecapForAgent(sql: ReadSql, agentId: string): string | null {
  const reflection = sql.get<{ content: string }>(
    `SELECT content
     FROM session_recall_fts
     WHERE agent_id = ? AND source_kind = 'om_reflection'
     ORDER BY seq DESC
     LIMIT 1`,
    agentId,
  );
  if (reflection?.content) {
    return truncateText(reflection.content, MAX_RECAP_FALLBACK_LENGTH);
  }

  const timelineRow = sql.get<{ content: string }>(
    `SELECT content
     FROM session_recall_fts
     WHERE agent_id = ? AND source_kind = 'timeline'
     ORDER BY seq ASC
     LIMIT 1`,
    agentId,
  );
  if (timelineRow?.content) {
    return truncateText(timelineRow.content, MAX_RECAP_FALLBACK_LENGTH);
  }

  return null;
}

function readLatestActivityForAgent(sql: ReadSql, agentId: string): string | null {
  const row = sql.get<{ latest: string | null }>(
    `SELECT MAX(updated_at) AS latest
     FROM session_recall_fts
     WHERE agent_id = ?`,
    agentId,
  );
  return row?.latest ?? null;
}

function upsertFtsDoc(
  sql: WriteSql,
  doc: {
    docKey: string;
    agentId: string;
    workspaceId: string | null;
    sourceKind: SessionRecallMatchSource;
    seq: number | null;
    updatedAt: string;
    title: string;
    content: string;
  },
): void {
  sql.run("DELETE FROM session_recall_fts WHERE doc_key = ?", doc.docKey);
  sql.run(
    `INSERT INTO session_recall_fts (
      doc_key, agent_id, workspace_id, source_kind, seq, updated_at, title, content
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    doc.docKey,
    doc.agentId,
    doc.workspaceId,
    doc.sourceKind,
    doc.seq,
    doc.updatedAt,
    sanitizeText(doc.title),
    sanitizeText(doc.content),
  );
}

export class SessionRecallIndex {
  private readonly database: DaemonDatabase;
  private readonly timeline: Pick<AgentTimeline, "describe" | "fetch">;
  private readonly memoryLedgerReader: MemoryLedgerReader;
  private readonly logger: Pick<Logger, "debug" | "warn">;
  private readonly debounceMs: number;
  private readonly pendingAgents = new Map<string, SessionRecallIndexContext>();
  private readonly inFlightAgents = new Map<string, Promise<void>>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: SessionRecallIndexOptions) {
    this.database = options.database;
    this.timeline = options.timeline;
    this.memoryLedgerReader = options.memoryLedgerReader;
    this.logger = options.logger;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  dispose(): void {
    this.disposed = true;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingAgents.clear();
  }

  scheduleIndexAgent(agentId: string, context: SessionRecallIndexContext = {}): void {
    if (this.disposed || !agentId) return;
    const existing = this.pendingAgents.get(agentId);
    this.pendingAgents.set(agentId, {
      workspaceId: context.workspaceId !== undefined ? context.workspaceId : existing?.workspaceId,
      title: context.title !== undefined ? context.title : existing?.title,
    });
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushScheduled();
      }, this.debounceMs);
      this.flushTimer.unref?.();
    }
  }

  private async flushScheduled(): Promise<void> {
    if (this.disposed) return;
    const batch = Array.from(this.pendingAgents.entries());
    this.pendingAgents.clear();
    for (const [agentId, context] of batch) {
      if (this.disposed) return;
      try {
        await this.indexAgent(agentId, context);
      } catch (error) {
        this.logger.warn({ err: error, agentId }, "Failed incremental session recall indexing");
      }
    }
  }

  async indexAgent(agentId: string, context: SessionRecallIndexContext = {}): Promise<void> {
    if (this.disposed || !agentId) return;
    const existing = this.inFlightAgents.get(agentId);
    if (existing) {
      await existing;
      return;
    }
    const run = this.indexAgentInternal(agentId, context).finally(() => {
      this.inFlightAgents.delete(agentId);
    });
    this.inFlightAgents.set(agentId, run);
    await run;
  }

  private async indexAgentInternal(
    agentId: string,
    context: SessionRecallIndexContext,
  ): Promise<void> {
    const state = this.getState(agentId);
    const workspaceId =
      context.workspaceId !== undefined ? context.workspaceId : (state?.workspaceId ?? null);
    const title = context.title ?? "";

    // 1. Incremental timeline ingestion
    let head = null;
    try {
      head = await this.timeline.describe({ agentId });
    } catch {
      head = null;
    }

    let lastTimelineSeq = state?.lastIndexedTimelineSeq ?? 0;
    let resetTimelineDocs = false;
    if (head && head.seq < lastTimelineSeq) {
      lastTimelineSeq = 0;
      resetTimelineDocs = true;
    }

    const timelineDocs: Array<{
      docKey: string;
      seq: number;
      updatedAt: string;
      content: string;
    }> = [];
    let nextTimelineWatermark = lastTimelineSeq;

    if (head && head.seq > lastTimelineSeq) {
      let cursorSeq = lastTimelineSeq;
      let reachedEnd = false;
      for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES_PER_INDEX; pageIndex += 1) {
        const page = await this.timeline.fetch(
          { agentId },
          {
            direction: "after",
            cursor: { epoch: head.epoch, seq: cursorSeq },
            limit: TIMELINE_FETCH_PAGE_SIZE,
            payloadMode: "expanded",
          },
        );
        if (page.rows.length === 0) {
          reachedEnd = !page.hasNewer;
          break;
        }
        let maxRowSeq = cursorSeq;
        for (const row of page.rows) {
          if (row.seqEnd > maxRowSeq) {
            maxRowSeq = row.seqEnd;
          }
          if (row.item.type === "user_message" || row.item.type === "assistant_message") {
            const text = sanitizeText(row.item.text);
            if (text.length > 0) {
              timelineDocs.push({
                docKey: `timeline:${agentId}:${row.seqStart}`,
                seq: row.seqStart,
                updatedAt: row.timestamp,
                content: text,
              });
            }
          }
        }
        nextTimelineWatermark = Math.max(nextTimelineWatermark, maxRowSeq);
        if (!page.hasNewer || maxRowSeq <= cursorSeq) {
          reachedEnd = !page.hasNewer;
          break;
        }
        cursorSeq = maxRowSeq;
      }
      if (reachedEnd && head.seq > nextTimelineWatermark) {
        nextTimelineWatermark = head.seq;
      }
    }

    // 2. Read-only OM ledger ingestion (silently empty when absent/unreadable)
    const omSnapshot = this.memoryLedgerReader.readAgentMemories(agentId);
    const lastOmSeq = state?.lastIndexedOmSeq ?? 0;
    const shouldSyncOm =
      omSnapshot.maxSeq > lastOmSeq ||
      (lastOmSeq === 0 &&
        (omSnapshot.reflections.length > 0 || omSnapshot.observations.length > 0));

    // 3. Persist updates atomically in one SQLite write transaction
    if (
      resetTimelineDocs ||
      timelineDocs.length > 0 ||
      nextTimelineWatermark !== (state?.lastIndexedTimelineSeq ?? 0) ||
      shouldSyncOm ||
      (workspaceId !== null && workspaceId !== state?.workspaceId)
    ) {
      this.database.write((sql) => {
        ensureStateRow(sql, agentId, workspaceId);

        if (resetTimelineDocs) {
          sql.run(
            "DELETE FROM session_recall_fts WHERE agent_id = ? AND source_kind = 'timeline'",
            agentId,
          );
        }

        for (const doc of timelineDocs) {
          upsertFtsDoc(sql, {
            docKey: doc.docKey,
            agentId,
            workspaceId,
            sourceKind: "timeline",
            seq: doc.seq,
            updatedAt: doc.updatedAt,
            title,
            content: doc.content,
          });
        }

        if (shouldSyncOm) {
          sql.run(
            "DELETE FROM session_recall_fts WHERE agent_id = ? AND source_kind IN ('om_reflection', 'om_observation')",
            agentId,
          );
          for (const reflection of omSnapshot.reflections) {
            const content = sanitizeText(reflection.content);
            if (!content) continue;
            upsertFtsDoc(sql, {
              docKey: `om_reflection:${agentId}:${reflection.id}`,
              agentId,
              workspaceId,
              sourceKind: "om_reflection",
              seq: reflection.seq,
              updatedAt: reflection.createdAt,
              title,
              content,
            });
          }
          for (const observation of omSnapshot.observations) {
            const content = sanitizeText(observation.content);
            if (!content) continue;
            upsertFtsDoc(sql, {
              docKey: `om_observation:${agentId}:${observation.id}`,
              agentId,
              workspaceId,
              sourceKind: "om_observation",
              seq: observation.seq,
              updatedAt: observation.createdAt,
              title,
              content,
            });
          }
        }

        sql.run(
          `UPDATE session_recall_state
           SET workspace_id = COALESCE(?, workspace_id),
               last_indexed_timeline_seq = ?,
               last_indexed_om_seq = ?
           WHERE agent_id = ?`,
          workspaceId,
          nextTimelineWatermark,
          shouldSyncOm ? omSnapshot.maxSeq : lastOmSeq,
          agentId,
        );
      });
    }
  }

  async backfillBatch(
    options: SessionRecallBackfillOptions = {},
  ): Promise<SessionRecallBackfillResult> {
    if (this.disposed) {
      return { indexedAgents: 0, remainingAgents: 0 };
    }
    const limit = Math.max(1, options.limit ?? DEFAULT_BACKFILL_LIMIT);
    const pendingIds = this.findUnindexedAgentIds(options.agentIds);
    const batch = pendingIds.slice(0, limit);
    let indexedAgents = 0;

    for (const agentId of batch) {
      if (this.disposed) break;
      try {
        const context = options.resolveContext ? await options.resolveContext(agentId) : {};
        await this.indexAgent(agentId, context);
        indexedAgents += 1;
      } catch (error) {
        this.logger.warn({ err: error, agentId }, "Failed session recall backfill for agent");
      }
    }

    return {
      indexedAgents,
      remainingAgents: Math.max(0, pendingIds.length - batch.length),
    };
  }

  private findUnindexedAgentIds(explicitAgentIds?: readonly string[]): string[] {
    const timelinePending = this.database.read((sql) => {
      const rows = sql.all<{ agent_id: string }>(
        `SELECT ts.agent_id
         FROM timeline_scopes ts
         LEFT JOIN session_recall_state srs ON srs.agent_id = ts.agent_id
         WHERE ts.subagent_id IS NULL
           AND (ts.next_seq - 1) > COALESCE(srs.last_indexed_timeline_seq, 0)
         ORDER BY ts.id DESC`,
      );
      return rows.map((row) => row.agent_id);
    });

    const knownSet = new Set<string>(timelinePending);

    // Include agents present in OM ledger that haven't been indexed yet.
    const omAgentIds = this.memoryLedgerReader.listAgentIds();
    if (omAgentIds.length > 0) {
      const indexedOmAgents = this.database.read((sql) => {
        const rows = sql.all<{ agent_id: string }>(
          "SELECT agent_id FROM session_recall_state WHERE last_indexed_om_seq > 0",
        );
        return new Set(rows.map((row) => row.agent_id));
      });
      for (const id of omAgentIds) {
        if (!indexedOmAgents.has(id)) {
          knownSet.add(id);
        }
      }
    }

    if (explicitAgentIds) {
      const allowed = new Set(explicitAgentIds);
      return Array.from(knownSet).filter((id) => allowed.has(id));
    }

    return Array.from(knownSet);
  }

  recordTopic(input: {
    agentId: string;
    workspaceId?: string | null;
    seq: number;
    title: string;
    source: SessionRecallTopicSource;
    createdAt?: string;
  }): void {
    const cleanTitle = sanitizeText(input.title);
    if (!input.agentId || !cleanTitle) return;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const workspaceId = input.workspaceId ?? null;

    this.database.write((sql) => {
      ensureStateRow(sql, input.agentId, workspaceId);
      sql.run(
        `INSERT INTO session_topics (agent_id, seq, title, source, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (agent_id, seq) DO UPDATE SET
           title = excluded.title,
           source = excluded.source,
           created_at = excluded.created_at`,
        input.agentId,
        input.seq,
        cleanTitle,
        input.source,
        createdAt,
      );

      upsertFtsDoc(sql, {
        docKey: `topic:${input.agentId}:${input.seq}`,
        agentId: input.agentId,
        workspaceId,
        sourceKind: "topic",
        seq: input.seq,
        updatedAt: createdAt,
        title: cleanTitle,
        content: cleanTitle,
      });

      const countRow = sql.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM session_topics WHERE agent_id = ?",
        input.agentId,
      );
      sql.run(
        `UPDATE session_recall_state
         SET workspace_id = COALESCE(?, workspace_id),
             topic_count = ?
         WHERE agent_id = ?`,
        workspaceId,
        Number(countRow?.count ?? 0),
        input.agentId,
      );
    });
  }

  setRecap(input: {
    agentId: string;
    workspaceId?: string | null;
    recap: string | null;
    updatedAt?: string;
  }): void {
    if (!input.agentId) return;
    const updatedAt = input.updatedAt ?? new Date().toISOString();
    const cleanRecap = input.recap === null ? null : sanitizeText(input.recap);

    this.database.write((sql) => {
      ensureStateRow(sql, input.agentId, input.workspaceId ?? null);
      sql.run(
        `UPDATE session_recall_state
         SET workspace_id = COALESCE(?, workspace_id),
             recap_summary = ?,
             recap_updated_at = ?
         WHERE agent_id = ?`,
        input.workspaceId ?? null,
        cleanRecap,
        updatedAt,
        input.agentId,
      );
    });
  }

  updateTitleEvalState(input: {
    agentId: string;
    workspaceId?: string | null;
    lastTitleEvalTurn: number;
    lastTitleEvalAt?: string;
  }): void {
    if (!input.agentId) return;
    const evalAt = input.lastTitleEvalAt ?? new Date().toISOString();
    this.database.write((sql) => {
      ensureStateRow(sql, input.agentId, input.workspaceId ?? null);
      sql.run(
        `UPDATE session_recall_state
         SET workspace_id = COALESCE(?, workspace_id),
             last_title_eval_turn = ?,
             last_title_eval_at = ?
         WHERE agent_id = ?`,
        input.workspaceId ?? null,
        input.lastTitleEvalTurn,
        evalAt,
        input.agentId,
      );
    });
  }

  getState(agentId: string): SessionRecallStateRecord | null {
    return this.database.read((sql) => {
      const row = sql.get<RawStateRow>(
        "SELECT * FROM session_recall_state WHERE agent_id = ?",
        agentId,
      );
      return row ? mapStateRow(row) : null;
    });
  }

  listTopics(agentId: string): SessionRecallTopic[] {
    return this.database.read((sql) => readTopicsForAgent(sql, agentId));
  }

  removeAgent(agentId: string): void {
    this.pendingAgents.delete(agentId);
    this.database.write((sql) => {
      sql.run("DELETE FROM session_recall_fts WHERE agent_id = ?", agentId);
      sql.run("DELETE FROM session_topics WHERE agent_id = ?", agentId);
      sql.run("DELETE FROM session_recall_state WHERE agent_id = ?", agentId);
    });
  }

  async getRecap(
    agentId: string,
    context: SessionRecallIndexContext = {},
  ): Promise<SessionRecallRecapResult> {
    await this.indexAgent(agentId, context);
    return this.database.read((sql) => {
      const stateRow = sql.get<RawStateRow>(
        "SELECT * FROM session_recall_state WHERE agent_id = ?",
        agentId,
      );
      const topics = readTopicsForAgent(sql, agentId);
      const recap = stateRow?.recap_summary ?? readFallbackRecapForAgent(sql, agentId);
      const latestActivityAt =
        readLatestActivityForAgent(sql, agentId) ?? stateRow?.recap_updated_at ?? null;
      return {
        recap,
        topics,
        latestActivityAt,
      };
    });
  }

  search(options: SessionRecallSearchOptions): SessionRecallSearchMatch[] {
    const rawQuery = sanitizeText(options.query);
    if (!rawQuery) {
      return [];
    }
    const tokens = rawQuery.split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length === 0) {
      return [];
    }

    const limit = Math.min(
      MAX_SEARCH_LIMIT,
      Math.max(1, options.limit ?? DEFAULT_SEARCH_LIMIT),
    );
    const candidateLimit = Math.min(limit * 6, 300);

    const trigramTokens = tokens.filter((token) => token.length >= 3);
    const shortTokens = tokens.filter((token) => token.length < 3);

    return this.database.read((sql) => {
      const conditions: string[] = [];
      const params: SqlValue[] = [];

      if (trigramTokens.length > 0) {
        conditions.push("session_recall_fts MATCH ?");
        params.push(trigramTokens.map(escapeFtsPhrase).join(" AND "));
      }

      if (options.workspaceId) {
        conditions.push("workspace_id = ?");
        params.push(options.workspaceId);
      }

      for (const token of shortTokens) {
        const pattern = `%${escapeLikePattern(token.toLowerCase())}%`;
        conditions.push("(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\')");
        params.push(pattern, pattern);
      }

      const orderBy =
        trigramTokens.length > 0
          ? "ORDER BY bm25(session_recall_fts, 0, 0, 0, 0, 0, 0, 2.0, 1.0) ASC, updated_at DESC"
          : "ORDER BY updated_at DESC";

      const querySql = `
        SELECT doc_key, agent_id, workspace_id, source_kind, seq, title, content, updated_at
        FROM session_recall_fts
        WHERE ${conditions.join(" AND ")}
        ${orderBy}
        LIMIT ?
      `;
      params.push(candidateLimit);

      const candidates = sql.all<RawFtsCandidate>(querySql, ...params);
      const seenAgents = new Set<string>();
      const matches: SessionRecallSearchMatch[] = [];

      for (const row of candidates) {
        if (seenAgents.has(row.agent_id)) {
          continue;
        }
        seenAgents.add(row.agent_id);

        const stateRow = sql.get<RawStateRow>(
          "SELECT * FROM session_recall_state WHERE agent_id = ?",
          row.agent_id,
        );
        const topics = readTopicsForAgent(sql, row.agent_id);
        const recap = stateRow?.recap_summary ?? readFallbackRecapForAgent(sql, row.agent_id);
        const snippet = buildSnippet(row.title, row.content, tokens);

        matches.push({
          agentId: row.agent_id,
          workspaceId: row.workspace_id ?? stateRow?.workspace_id ?? null,
          matchSource: row.source_kind,
          snippet,
          matchSeq: row.seq !== null && row.seq !== undefined ? Number(row.seq) : null,
          recap,
          topics,
          updatedAt: row.updated_at || stateRow?.recap_updated_at || "",
        });

        if (matches.length >= limit) {
          break;
        }
      }

      return matches;
    });
  }
}
