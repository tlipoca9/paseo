import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

export interface MemoryLedgerReflection {
  id: string;
  agentId: string;
  seq: number;
  content: string;
  createdAt: string;
}

export interface MemoryLedgerObservation {
  id: string;
  agentId: string;
  seq: number;
  content: string;
  relevance: string;
  createdAt: string;
}

export interface AgentMemoryLedgerSnapshot {
  reflections: MemoryLedgerReflection[];
  observations: MemoryLedgerObservation[];
  maxSeq: number;
}

export interface MemoryLedgerReader {
  readAgentMemories(agentId: string): AgentMemoryLedgerSnapshot;
  listAgentIds(): string[];
}

export interface SqliteMemoryLedgerReaderOptions {
  dbPath?: string;
  paseoHome?: string;
  env?: NodeJS.ProcessEnv;
  busyTimeoutMs?: number;
}

const DEFAULT_BUSY_TIMEOUT_MS = 2000;

export function defaultMemoryLedgerPath(
  env: NodeJS.ProcessEnv = process.env,
  paseoHome?: string,
): string {
  const override = env.PASEO_OM_DB_PATH?.trim();
  if (override) {
    return override;
  }
  const baseHome = paseoHome?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(baseHome, "plugins-data", "observational-memory", "ledger.sqlite");
}

function loadSqlite(): typeof import("node:sqlite") | null {
  return typeof process.getBuiltinModule === "function"
    ? (process.getBuiltinModule("node:sqlite") ?? null)
    : null;
}

function emptySnapshot(): AgentMemoryLedgerSnapshot {
  return { reflections: [], observations: [], maxSeq: 0 };
}

function withReadOnlyLedger<T>(
  dbPath: string,
  busyTimeoutMs: number,
  fallback: T,
  fn: (db: DatabaseSync) => T,
): T {
  if (!dbPath || !existsSync(dbPath)) {
    return fallback;
  }
  const sqlite = loadSqlite();
  if (!sqlite) {
    return fallback;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, {
      readOnly: true,
      timeout: busyTimeoutMs,
    });
    return fn(db);
  } catch {
    return fallback;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on degraded read-only handles.
    }
  }
}

export function createSqliteMemoryLedgerReader(
  options: SqliteMemoryLedgerReaderOptions = {},
): MemoryLedgerReader {
  const resolvedPath =
    options.dbPath ?? defaultMemoryLedgerPath(options.env ?? process.env, options.paseoHome);
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;

  return {
    readAgentMemories(agentId: string): AgentMemoryLedgerSnapshot {
      return withReadOnlyLedger(resolvedPath, busyTimeoutMs, emptySnapshot(), (db) => {
        const reflectionRows = db
          .prepare(
            `SELECT id, agent_id, seq, content, created_at
             FROM om_reflections
             WHERE agent_id = ?
             ORDER BY seq ASC, rowid ASC`,
          )
          .all(agentId) as Array<Record<string, unknown>>;

        const observationRows = db
          .prepare(
            `SELECT o.id, o.agent_id, o.seq, o.content, o.relevance, o.created_at
             FROM om_observations o
             LEFT JOIN om_drops d
               ON d.agent_id = o.agent_id AND d.observation_id = o.id
             WHERE o.agent_id = ? AND d.observation_id IS NULL
             ORDER BY o.seq ASC, o.rowid ASC`,
          )
          .all(agentId) as Array<Record<string, unknown>>;

        const reflections: MemoryLedgerReflection[] = reflectionRows.map((row) => ({
          id: String(row.id),
          agentId: String(row.agent_id),
          seq: Number(row.seq ?? 0),
          content: String(row.content ?? ""),
          createdAt: String(row.created_at ?? ""),
        }));

        const observations: MemoryLedgerObservation[] = observationRows.map((row) => ({
          id: String(row.id),
          agentId: String(row.agent_id),
          seq: Number(row.seq ?? 0),
          content: String(row.content ?? ""),
          relevance: String(row.relevance ?? "medium"),
          createdAt: String(row.created_at ?? ""),
        }));

        let maxSeq = 0;
        for (const r of reflections) {
          if (r.seq > maxSeq) maxSeq = r.seq;
        }
        for (const o of observations) {
          if (o.seq > maxSeq) maxSeq = o.seq;
        }

        // Also account for drop seqs so watermark reflects observation removals.
        const dropMaxRow = db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM om_drops WHERE agent_id = ?")
          .get(agentId) as { max_seq?: number } | undefined;
        const dropMaxSeq = Number(dropMaxRow?.max_seq ?? 0);
        if (dropMaxSeq > maxSeq) {
          maxSeq = dropMaxSeq;
        }

        return { reflections, observations, maxSeq };
      });
    },

    listAgentIds(): string[] {
      return withReadOnlyLedger(resolvedPath, busyTimeoutMs, [], (db) => {
        const rows = db
          .prepare(
            `SELECT DISTINCT agent_id FROM (
               SELECT agent_id FROM om_reflections
               UNION
               SELECT agent_id FROM om_observations
             ) ORDER BY agent_id ASC`,
          )
          .all() as Array<{ agent_id?: unknown }>;
        return rows
          .map((row) => (typeof row.agent_id === "string" ? row.agent_id : ""))
          .filter((id) => id.length > 0);
      });
    },
  };
}
