CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '',
  root_paths_json TEXT NOT NULL DEFAULT '[]', git_remote TEXT, aliases_json TEXT NOT NULL DEFAULT '[]',
  devices_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
INSERT OR IGNORE INTO projects(id,name,slug,created_at,updated_at)
VALUES('inbox','未归类','inbox',strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now'));
-- Paths observed during import must not override an explicit local mapping.
CREATE TABLE IF NOT EXISTS project_path_rules (
  root TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS source_sync_runs (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('healthy','partial','missing','error')),
  scanned INTEGER NOT NULL, added INTEGER NOT NULL, updated INTEGER NOT NULL, message_count INTEGER NOT NULL,
  warnings_json TEXT NOT NULL, redactions INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
  started_at TEXT NOT NULL, synced_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_source ON source_sync_runs(source,id DESC);
CREATE VIEW IF NOT EXISTS source_status AS SELECT * FROM source_sync_runs
  WHERE id IN (SELECT max(id) FROM source_sync_runs GROUP BY source);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, external_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects,
  title TEXT NOT NULL, cwd TEXT, device_name TEXT, model TEXT, message_count INTEGER NOT NULL,
  started_at TEXT, updated_at TEXT, content_hash TEXT NOT NULL, raw_path TEXT,
  pinned INTEGER NOT NULL DEFAULT 0, redactions INTEGER NOT NULL DEFAULT 0, UNIQUE(source,external_id)
);
CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id,updated_at DESC);
CREATE INDEX IF NOT EXISTS sessions_source ON sessions(source,updated_at DESC);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE, seq INTEGER NOT NULL,
  role TEXT NOT NULL, content TEXT NOT NULL, timestamp TEXT, tool_summary TEXT, token_estimate INTEGER NOT NULL,
  UNIQUE(session_id,seq)
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects, topic_key TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL, category TEXT NOT NULL CHECK(category IN ('personal','project','workflow','failure','task')),
  scope TEXT NOT NULL CHECK(scope IN ('global','project')), agent_tag TEXT,
  status TEXT NOT NULL CHECK(status IN ('candidate','active','superseded','forgotten')),
  superseded_by_id TEXT REFERENCES memories, source_session_id TEXT, source_message_id TEXT, source_excerpt TEXT,
  current_rev_id TEXT, rev_count INTEGER NOT NULL DEFAULT 0, hit_count INTEGER NOT NULL DEFAULT 0, last_accessed_at TEXT,
  device_name TEXT, origin_flag TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK ((scope='global')=(project_id IS NULL))
);
CREATE INDEX IF NOT EXISTS memory_topic ON memories(project_id,topic_key,status);
CREATE INDEX IF NOT EXISTS memory_status ON memories(status,updated_at DESC);
CREATE INDEX IF NOT EXISTS memory_source ON memories(source_session_id);
CREATE TABLE IF NOT EXISTS memory_revisions (
  id TEXT PRIMARY KEY, memory_id TEXT NOT NULL REFERENCES memories, rev_no INTEGER NOT NULL,
  parent_rev_id TEXT, action TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
  reason TEXT NOT NULL, author_agent TEXT, device_name TEXT, created_at TEXT NOT NULL, UNIQUE(memory_id,rev_no)
);
CREATE TRIGGER IF NOT EXISTS revisions_no_update BEFORE UPDATE ON memory_revisions
  BEGIN SELECT RAISE(ABORT, 'append-only revision'); END;
CREATE TRIGGER IF NOT EXISTS revisions_no_delete BEFORE DELETE ON memory_revisions
  BEGIN SELECT RAISE(ABORT, 'append-only revision'); END;
CREATE TABLE IF NOT EXISTS memory_conflicts (
  id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects, topic_key TEXT NOT NULL,
  memory_a_id TEXT NOT NULL REFERENCES memories, memory_b_id TEXT NOT NULL REFERENCES memories,
  reason TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', resolution TEXT,
  created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS conflict_status ON memory_conflicts(status,project_id);
CREATE TABLE IF NOT EXISTS sync_snapshots (
  id TEXT PRIMARY KEY, direction TEXT NOT NULL, device_name TEXT, content_hash TEXT, summary_json TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(content,content='messages',content_rowid='rowid',tokenize='trigram');
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(title,content,content='memories',content_rowid='rowid',tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid,content) VALUES(new.rowid,new.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts,rowid,content) VALUES('delete',old.rowid,old.content);
END;
CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
  INSERT INTO messages_fts(messages_fts,rowid,content) VALUES('delete',old.rowid,old.content);
  INSERT INTO messages_fts(rowid,content) VALUES(new.rowid,new.content);
END;
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid,title,content) VALUES(new.rowid,new.title,new.content);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts,rowid,title,content) VALUES('delete',old.rowid,old.title,old.content);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF title,content ON memories BEGIN
  INSERT INTO memories_fts(memories_fts,rowid,title,content) VALUES('delete',old.rowid,old.title,old.content);
  INSERT INTO memories_fts(rowid,title,content) VALUES(new.rowid,new.title,new.content);
END;
