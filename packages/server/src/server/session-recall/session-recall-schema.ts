import type { SchemaModule } from "../database/index.js";

const SCHEMA_V1 = `
CREATE VIRTUAL TABLE session_recall_fts USING fts5(
  doc_key UNINDEXED, agent_id UNINDEXED, workspace_id UNINDEXED,
  source_kind UNINDEXED, seq UNINDEXED, updated_at UNINDEXED,
  title, content,
  tokenize = 'trigram case_sensitive 0'
);

CREATE TABLE session_recall_state (
  agent_id TEXT PRIMARY KEY,
  workspace_id TEXT,
  last_indexed_timeline_seq INTEGER NOT NULL DEFAULT 0,
  recap_summary TEXT,
  recap_updated_at TEXT,
  topic_count INTEGER NOT NULL DEFAULT 0,
  last_title_eval_turn INTEGER NOT NULL DEFAULT 0,
  last_title_eval_at TEXT
);

CREATE INDEX session_recall_state_workspace
  ON session_recall_state (workspace_id)
  WHERE workspace_id IS NOT NULL;

CREATE TABLE session_topics (
  agent_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('provisional', 'living', 'manual')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, seq)
);

CREATE INDEX session_topics_agent_created
  ON session_topics (agent_id, created_at DESC);
`;

const SCHEMA_V2 = `
ALTER TABLE session_recall_state ADD COLUMN indexed_title TEXT;
`;

/** The session recall index schema in the daemon database. */
export const sessionRecallSchema: SchemaModule = {
  name: "session_recall",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }, { up: (sql) => sql.exec(SCHEMA_V2) }],
};
