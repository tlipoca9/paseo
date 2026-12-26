import type { PluginSessionSearchHit, PluginSessionSearchInput } from "@getpaseo/plugin/server";
import type { SessionRecallTopic } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import type { AgentTimeline } from "../agent/timeline/index.js";
import type { DaemonDatabase, SqlValue, WriteSql } from "../database/index.js";

interface SessionRecallIndexContext {
  workspaceId?: string | null;
  title?: string | null;
}
export interface SessionRecallStateRecord {
  agentId: string;
  workspaceId: string | null;
  lastIndexedTimelineSeq: number;
  indexedTitle: string | null;
  recapSummary: string | null;
  recapUpdatedAt: string | null;
  topicCount: number;
  lastTitleEvalTurn: number;
  lastTitleEvalAt: string | null;
}
interface Candidate extends Omit<PluginSessionSearchHit, "matchSource" | "snippet"> {
  matchSource: PluginSessionSearchHit["matchSource"] | "topic";
  matchSeq: number | null;
  title: string;
  content: string;
}
export interface SessionRecallBackfillOptions {
  limit?: number;
  agentIds?: readonly string[];
  resolveContext?: (id: string) => SessionRecallIndexContext | Promise<SessionRecallIndexContext>;
}
export interface SessionRecallIndexOptions {
  database: DaemonDatabase;
  timeline: Pick<AgentTimeline, "describe" | "fetch">;
  logger: Pick<Logger, "warn">;
  debounceMs?: number;
}
export interface Agent {
  agentId: string;
  workspaceId?: string | null;
}
export interface Message {
  seq: number;
  timestamp: string;
  role: "user" | "assistant";
  text: string;
}

function clean(text: string) {
  return text.replaceAll("\0", "").trim();
}

export async function readConversation(
  timeline: SessionRecallIndexOptions["timeline"],
  agentId: string,
  after = 0,
) {
  const head = await timeline.describe({ agentId });
  const messages: Message[] = [];
  let clearFrom = Infinity;
  if (!head) return { messages, seq: after, clearFrom };
  if (head.seq < after) clearFrom = 0;
  let seq = Math.min(after, clearFrom);
  // Advance across non-text items too, but never skip unread pages at the batch boundary.
  for (let i = 0; seq < head.seq && i < 25; i++) {
    const cursor = { epoch: head.epoch, seq };
    const page = await timeline.fetch(
      { agentId },
      { direction: "after", cursor, limit: 200, payloadMode: "expanded" },
    );
    // Rewinds advance the cursor even when a page contains only a retirement.
    for (const cut of page.retirements) clearFrom = Math.min(clearFrom, cut.retireFromSeq);
    for (const row of page.rows) {
      const { item, seqStart, timestamp } = row;
      if (item.type !== "user_message" && item.type !== "assistant_message") continue;
      const text = clean(item.text);
      const role = item.type === "user_message" ? "user" : "assistant";
      if (text) messages.push({ seq: seqStart, timestamp, role, text });
    }
    const next = Math.max(page.endSeq ?? seq, page.hasNewer ? seq : head.seq);
    if (next <= seq) break;
    seq = next;
  }
  return { messages, seq, clearFrom };
}

function searchQuery(input: PluginSessionSearchInput) {
  const query = clean(input.query ?? "").toLowerCase();
  const tokens = query.match(/\S+/g) ?? [];
  const params: SqlValue[] = [];
  const scope: string[] = [];
  if (input.workspaceId !== undefined) {
    scope.push("workspace_id=?");
    params.push(input.workspaceId);
  }
  if (input.workspaceIds) {
    scope.push("workspace_id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(input.workspaceIds));
  }
  const sessions = `SELECT agent_id AS agentId, workspace_id AS workspaceId, recap_summary AS recap,
    recap_updated_at AS updatedAt FROM session_recall_state WHERE ${scope.join(" AND ") || "1"}`;
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  if (!tokens.length) {
    const sql = `SELECT *, 'recent' AS matchSource, NULL AS matchSeq, '' AS title, '' AS content
      FROM (${sessions}) WHERE recap IS NOT NULL ORDER BY updatedAt DESC, agentId LIMIT ?`;
    return { sql, params: [...params, limit], tokens };
  }
  const patterns = tokens.map((t) => `%${t.replace(/[\\%_]/g, "\\$&")}%`);
  const conditions = ["f.source_kind IN ('title','topic','timeline')"];
  const phrases: string[] = [];
  tokens.forEach((token, i) => {
    if ([...token].length >= 3) phrases.push(`"${token.replaceAll('"', '""')}"`);
    else {
      conditions.push("(LOWER(f.title) LIKE ? ESCAPE '\\' OR LOWER(f.content) LIKE ? ESCAPE '\\')");
      params.push(patterns[i], patterns[i]);
    }
  });
  if (phrases.length) {
    conditions.push("session_recall_fts MATCH ? AND rank MATCH 'bm25(0,0,0,0,0,0,2,1)'");
    params.push(phrases.join(" AND "));
  }
  const summaries = patterns.map(() => "LOWER(recap) LIKE ? ESCAPE '\\'");
  params.push(...patterns, limit);
  // Rank document IDs before loading the winning text, so repeated hits cannot consume the limit.
  const sql = `WITH sessions AS (${sessions}), hits AS (
      SELECT s.agentId, f.updated_at AS updatedAt, f.rowid AS doc, ${phrases.length ? "rank" : "0"} AS score
      FROM session_recall_fts f JOIN sessions s ON s.agentId=f.agent_id WHERE ${conditions.join(" AND ")}
      UNION ALL SELECT agentId, updatedAt, NULL, 1 FROM sessions WHERE ${summaries.join(" AND ")}
    ), ranked AS (
      SELECT *,row_number() OVER (PARTITION BY agentId ORDER BY score,updatedAt DESC,doc DESC) AS pos FROM hits
    )
    SELECT r.agentId, s.workspaceId, s.recap, r.updatedAt, COALESCE(f.source_kind,'recap') AS matchSource,
      f.seq AS matchSeq, COALESCE(f.title,'') AS title, COALESCE(f.content,s.recap) AS content
    FROM ranked r JOIN sessions s USING(agentId) LEFT JOIN session_recall_fts f ON f.rowid=r.doc
    WHERE pos=1 ORDER BY score,r.updatedAt DESC,r.agentId LIMIT ?`;
  return { sql, params, tokens };
}

function match(row: Candidate, tokens: string[]): PluginSessionSearchHit {
  const { agentId, workspaceId, recap, updatedAt, title, content } = row;
  const titleOnly =
    row.matchSource === "title" ||
    (row.matchSource === "timeline" && tokens.every((t) => title.toLowerCase().includes(t)));
  const matchSource = titleOnly || row.matchSource === "topic" ? "title" : row.matchSource;
  const text = (titleOnly ? title : content).replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  const first = Math.min(...tokens.map((t) => lower.indexOf(t)).filter((i) => i >= 0));
  const start = Number.isFinite(first) ? Math.max(0, first - 45) : 0;
  const snippet =
    matchSource === "recent"
      ? null
      : (start ? "…" : "") +
        text.slice(start, start + 180) +
        (text.length > start + 180 ? "…" : "");
  return { agentId, workspaceId, recap, updatedAt, matchSource, snippet };
}

const insertDocument = `INSERT INTO session_recall_fts
  (doc_key,agent_id,workspace_id,source_kind,seq,updated_at,title,content) VALUES (?,?,?,?,?,?,?,?)`;

export class SessionRecallIndex {
  private pending = new Map<string, SessionRecallIndexContext>();
  private active = new Map<string, Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private cleaned = false;
  constructor(private readonly options: SessionRecallIndexOptions) {}

  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.pending.clear();
    this.active.clear();
  }

  scheduleIndexAgent(agentId: string, context: SessionRecallIndexContext = {}) {
    if (this.disposed || !agentId) return;
    this.pending.set(agentId, { ...this.pending.get(agentId), ...context });
    this.timer ??= setTimeout(async () => {
      this.timer = undefined;
      const batch = this.pending;
      this.pending = new Map();
      for (const [id, ctx] of batch) {
        try {
          await this.indexAgent(id, ctx);
        } catch (err) {
          this.options.logger.warn({ err, agentId: id }, "Session indexing failed");
        }
      }
    }, this.options.debounceMs ?? 150).unref();
  }

  private yieldBackground() {
    return new Promise<void>((resolve) => {
      const timer = setImmediate(resolve);
      timer.unref?.();
    });
  }

  private async retireLegacyDocuments() {
    if (this.cleaned || this.disposed) return;
    const columns = await this.options.database.readAsync<{ name: string }>({
      sql: "PRAGMA table_info(session_recall_state)",
    });
    if (this.disposed) return;
    if (!columns.some((col) => col.name === "last_indexed_om_seq")) {
      this.cleaned = true;
      return;
    }
    const legacy = await this.options.database.readAsync<{ found: number }>({
      sql: "SELECT 1 AS found FROM session_recall_state WHERE last_indexed_om_seq > 0 LIMIT 1",
    });
    if (this.disposed) return;
    if (!legacy.length) {
      this.cleaned = true;
      return;
    }
    while (!this.disposed) {
      const batch = await this.options.database.readAsync<{ rowid: number }>({
        sql: "SELECT rowid FROM session_recall_fts WHERE source_kind IN ('om_reflection','om_observation') LIMIT 200",
      });
      if (this.disposed) return;
      if (!batch.length) break;
      const placeholders = batch.map(() => "?").join(",");
      const rowids = batch.map((row) => row.rowid);
      this.options.database.write((sql) =>
        sql.run(`DELETE FROM session_recall_fts WHERE rowid IN (${placeholders})`, ...rowids),
      );
      await this.yieldBackground();
    }
    if (this.disposed) return;
    this.options.database.write((sql) =>
      sql.run(
        "UPDATE session_recall_state SET last_indexed_om_seq = 0 WHERE last_indexed_om_seq > 0",
      ),
    );
    this.cleaned = true;
  }

  async indexAgent(agentId: string, context: SessionRecallIndexContext = {}) {
    if (this.disposed || !agentId) return;
    const previous = this.active.get(agentId);
    if (previous) {
      if (context.title !== undefined || context.workspaceId !== undefined) {
        this.scheduleIndexAgent(agentId, context);
      }
      return previous;
    }
    const run = this.ingest(agentId, context).finally(() => {
      if (this.active.get(agentId) === run) this.active.delete(agentId);
    });
    this.active.set(agentId, run);
    return run;
  }

  private async ingest(agentId: string, context: SessionRecallIndexContext) {
    const state = this.getState(agentId);
    const after = state?.lastIndexedTimelineSeq ?? 0;
    const { timeline } = this.options;
    const { messages, seq: head, clearFrom } = await readConversation(timeline, agentId, after);
    if (!this.active.has(agentId)) return;
    const workspaceId = context.workspaceId ?? state?.workspaceId ?? null;
    const explicitTitle = context.title !== undefined;
    const title = clean(context.title ?? "");
    const previousTitle = state?.indexedTitle ?? null;
    const titleChanged =
      explicitTitle && (previousTitle !== null ? previousTitle !== title : title.length > 0);
    const workspaceChanged = workspaceId !== (state?.workspaceId ?? null);
    if (head === after && !workspaceChanged && !titleChanged) return;
    const effectiveTitle = explicitTitle ? title : (previousTitle ?? "");
    const nextIndexedTitle = explicitTitle ? title : previousTitle;
    this.write({ agentId, workspaceId }, (sql) => {
      const clear =
        "DELETE FROM session_recall_fts WHERE agent_id=? AND source_kind='timeline' AND seq>=?";
      if (clearFrom <= after) sql.run(clear, agentId, clearFrom);
      for (const { seq, timestamp, text } of messages) {
        const key = `timeline:${agentId}:${seq}`;
        // A streamed row can span the cursor and return its full text under the same key.
        if (seq <= after) sql.run("DELETE FROM session_recall_fts WHERE doc_key=?", key);
        sql.run(
          insertDocument,
          key,
          agentId,
          workspaceId,
          "timeline",
          seq,
          timestamp,
          effectiveTitle,
          text,
        );
      }
      if (titleChanged || workspaceChanged) {
        const updated = sql.run(
          "UPDATE session_recall_fts SET title=?, workspace_id=? WHERE agent_id=? AND source_kind='timeline'",
          effectiveTitle,
          workspaceId,
          agentId,
        );
        const titleKey = `title:${agentId}`;
        sql.run("DELETE FROM session_recall_fts WHERE doc_key=?", titleKey);
        if (updated.changes === 0 && messages.length === 0 && effectiveTitle) {
          sql.run(
            insertDocument,
            titleKey,
            agentId,
            workspaceId,
            "title",
            0,
            new Date().toISOString(),
            effectiveTitle,
            "",
          );
        }
      } else if (messages.length > 0) {
        sql.run("DELETE FROM session_recall_fts WHERE doc_key=?", `title:${agentId}`);
      }
      const progress =
        "UPDATE session_recall_state SET last_indexed_timeline_seq=?, indexed_title=? WHERE agent_id=?";
      sql.run(progress, head, nextIndexedTitle, agentId);
    });
  }

  async backfillBatch(options: SessionRecallBackfillOptions = {}) {
    if (this.disposed) return { indexedAgents: 0, remainingAgents: 0 };
    await this.yieldBackground();
    if (this.disposed) return { indexedAgents: 0, remainingAgents: 0 };
    await this.retireLegacyDocuments();
    if (this.disposed) return { indexedAgents: 0, remainingAgents: 0 };
    const query = `SELECT t.agent_id AS id FROM timeline_scopes t LEFT JOIN session_recall_state s USING(agent_id)
      WHERE t.subagent_id IS NULL AND t.next_seq-1 != COALESCE(s.last_indexed_timeline_seq,0)
      ORDER BY t.id DESC`;
    const rows = this.options.database.read((sql) => sql.all<{ id: string }>(query));
    const allowed = options.agentIds && new Set(options.agentIds);
    const pending: { id: string; context?: SessionRecallIndexContext }[] = (
      allowed ? rows.filter((row) => allowed.has(row.id)) : rows
    ).map(({ id }) => ({ id }));
    if (options.resolveContext) {
      const queued = new Set(pending.map((item) => item.id));
      const states = this.options.database.read((sql) =>
        sql.all<{ id: string; indexedTitle: string | null }>(
          "SELECT agent_id AS id, indexed_title AS indexedTitle FROM session_recall_state ORDER BY rowid DESC",
        ),
      );
      for (const row of states) {
        if (this.disposed) break;
        if (queued.has(row.id) || (allowed && !allowed.has(row.id))) continue;
        const context = await options.resolveContext(row.id);
        if (context?.title === undefined) continue;
        const nextTitle = clean(context.title ?? "");
        const prevTitle = row.indexedTitle;
        if (prevTitle !== null ? prevTitle !== nextTitle : nextTitle.length > 0) {
          pending.push({ id: row.id, context });
          queued.add(row.id);
        }
      }
    }
    const batch = pending.slice(0, Math.max(1, options.limit ?? 25));
    let indexedAgents = 0;
    for (const item of batch) {
      if (this.disposed) break;
      try {
        await this.indexAgent(item.id, item.context ?? (await options.resolveContext?.(item.id)));
        indexedAgents++;
      } catch (err) {
        this.options.logger.warn({ err, agentId: item.id }, "Session backfill failed");
      }
    }
    return { indexedAgents, remainingAgents: pending.length - indexedAgents };
  }

  private write({ agentId, workspaceId }: Agent, update: (sql: WriteSql) => void) {
    if (!agentId || this.disposed) return;
    const ensure = `INSERT INTO session_recall_state(agent_id,workspace_id) VALUES(?,?)
      ON CONFLICT(agent_id) DO UPDATE SET workspace_id=COALESCE(excluded.workspace_id,workspace_id)`;
    this.options.database.write((sql) => {
      sql.run(ensure, agentId, workspaceId ?? null);
      update(sql);
    });
  }

  recordTopic(
    input: Agent & Required<Omit<SessionRecallTopic, "createdAt">> & { createdAt?: string },
  ) {
    const { agentId, seq, source, createdAt = new Date().toISOString() } = input;
    const title = clean(input.title);
    if (!title) return;
    this.write(input, (sql) => {
      const upsert = `INSERT OR REPLACE INTO session_topics(agent_id,seq,title,source,created_at) VALUES(?,?,?,?,?)`;
      sql.run(upsert, agentId, seq, title, source, createdAt);
      const key = `topic:${agentId}:${seq}`;
      const workspace = input.workspaceId ?? null;
      sql.run("DELETE FROM session_recall_fts WHERE doc_key=?", key);
      sql.run(insertDocument, key, agentId, workspace, "topic", seq, createdAt, title, title);
      const count = `UPDATE session_recall_state SET topic_count=(SELECT count(*) FROM session_topics WHERE agent_id=?) WHERE agent_id=?`;
      sql.run(count, agentId, agentId);
    });
  }

  setRecap(input: Agent & { recap: string | null; updatedAt?: string }) {
    const update =
      "UPDATE session_recall_state SET recap_summary=?,recap_updated_at=? WHERE agent_id=?";
    const at = input.updatedAt ?? new Date().toISOString();
    this.write(input, (sql) =>
      sql.run(update, clean(input.recap ?? "") || null, at, input.agentId),
    );
  }

  updateTitleEvalState(input: Agent & { lastTitleEvalTurn: number; lastTitleEvalAt?: string }) {
    const update =
      "UPDATE session_recall_state SET last_title_eval_turn=?,last_title_eval_at=? WHERE agent_id=?";
    const at = input.lastTitleEvalAt ?? new Date().toISOString();
    this.write(input, (sql) => sql.run(update, input.lastTitleEvalTurn, at, input.agentId));
  }

  getState(agentId: string) {
    const query = `SELECT agent_id AS agentId, workspace_id AS workspaceId, last_indexed_timeline_seq AS lastIndexedTimelineSeq,
      indexed_title AS indexedTitle,
      recap_summary AS recapSummary, recap_updated_at AS recapUpdatedAt, topic_count AS topicCount,
      last_title_eval_turn AS lastTitleEvalTurn, last_title_eval_at AS lastTitleEvalAt
      FROM session_recall_state WHERE agent_id=?`;
    return this.options.database.read(
      (sql) => sql.get<SessionRecallStateRecord>(query, agentId) ?? null,
    );
  }

  listTopics(agentId: string) {
    const query =
      "SELECT seq,title,source,created_at AS createdAt FROM session_topics WHERE agent_id=? ORDER BY seq";
    return this.options.database.read((sql) => sql.all<SessionRecallTopic>(query, agentId));
  }

  removeAgent(agentId: string) {
    this.pending.delete(agentId);
    this.active.delete(agentId);
    this.options.database.write((sql) => {
      for (const table of ["session_recall_fts", "session_topics", "session_recall_state"])
        sql.run(`DELETE FROM ${table} WHERE agent_id=?`, agentId);
    });
  }

  private fallback(agentId: string) {
    const query =
      "SELECT content FROM session_recall_fts WHERE agent_id=? AND source_kind='timeline' ORDER BY seq LIMIT 1";
    const row = this.options.database.read((sql) => sql.get<{ content: string }>(query, agentId));
    const text = row?.content.replace(/\s+/g, " ");
    return text && text.length > 220 ? text.slice(0, 219) + "…" : (text ?? null);
  }

  async getRecap(agentId: string, context: SessionRecallIndexContext = {}) {
    await this.indexAgent(agentId, context);
    const state = this.getState(agentId);
    const query = "SELECT MAX(updated_at) AS at FROM session_recall_fts WHERE agent_id=?";
    const latest = this.options.database.read((sql) =>
      sql.get<{ at: string | null }>(query, agentId),
    );
    return {
      recap: state?.recapSummary ?? this.fallback(agentId),
      topics: this.listTopics(agentId),
      latestActivityAt: latest?.at ?? state?.recapUpdatedAt ?? null,
    };
  }

  search(input: PluginSessionSearchInput = {}) {
    const { sql, params, tokens } = searchQuery(input);
    const rows = this.options.database.read((db) => db.all<Candidate>(sql, ...params));
    return rows.map((row) => this.withTopics(row, tokens));
  }

  private withTopics(row: Candidate, tokens: string[]) {
    const hit = match(row, tokens);
    const matchSource = row.matchSource === "topic" ? "topic" : hit.matchSource;
    const topics = this.listTopics(row.agentId);
    const recap = row.recap ?? this.fallback(row.agentId);
    const snippet = hit.snippet ?? recap ?? "";
    return { ...hit, matchSource, matchSeq: row.matchSeq, topics, recap, snippet };
  }

  async searchSessions(input: PluginSessionSearchInput): Promise<PluginSessionSearchHit[]> {
    const query = searchQuery(input);
    const rows = await this.options.database.readAsync<Candidate>(query);
    return rows.map((row) => match(row, query.tokens));
  }
}
