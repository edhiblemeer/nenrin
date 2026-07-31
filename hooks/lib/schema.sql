-- nenrin v3 schema
-- project ローカル: <cwd>/.nenrin/nenrin.db
--
-- 詳細設計: docs/DB.md
--
-- 変更方針:
--   列追加のみは PRAGMA user_version bump + ALTER TABLE で自動追随。
--   列型変更 / UNIQUE 後付けは dual-write cutover pattern を書き足す。
--
-- PRAGMA (journal_mode / foreign_keys / user_version) は db.ts 側で
-- open 直後に流す。schema.sql は「毎回流しても安全 (IF NOT EXISTS)」を保つため
-- pragma を含めない。

------------------------------------------------------------
-- Event 層 (生 data・append-only)
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT,
  transcript_path TEXT NOT NULL,
  event_type      TEXT NOT NULL CHECK (event_type IN (
                    'user_utterance','model_utterance',
                    'compact_boundary','inbox_snapshot',
                    'tool_call','file_write','session_start'
                  )),
  content         TEXT NOT NULL CHECK (length(content) < 65536),
  content_hash    TEXT NOT NULL,
  occurred_at     INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  source_path     TEXT,
  source_line     INTEGER,
  UNIQUE (transcript_path, source_path, source_line, content_hash)
);

CREATE INDEX IF NOT EXISTS idx_ev_occurred ON events(occurred_at);
CREATE INDEX IF NOT EXISTS idx_ev_type     ON events(event_type);

-- append-only を DB 側で強制する
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

CREATE TABLE IF NOT EXISTS evidence (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       INTEGER NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  evidence_type  TEXT NOT NULL CHECK (evidence_type IN (
                   'message_id','tool_result','github_commit',
                   'calendar_event','mail_id','image_path','url'
                 )),
  reference      TEXT NOT NULL,
  captured_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evid_event ON evidence(event_id);

CREATE TRIGGER IF NOT EXISTS evidence_no_delete BEFORE DELETE ON evidence
  WHEN old.event_id IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;

------------------------------------------------------------
-- Dreaming batch 記録
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS dreaming_batches (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_date           TEXT NOT NULL,
  started_at           INTEGER NOT NULL,
  ended_at             INTEGER,
  events_processed     INTEGER,
  memories_generated   INTEGER,
  classifier_version   TEXT NOT NULL,
  projection_version   TEXT NOT NULL,
  model_id             TEXT NOT NULL,
  prompt_hash          TEXT NOT NULL,
  input_tokens         INTEGER,
  output_tokens        INTEGER,
  status               TEXT NOT NULL CHECK (status IN (
                         'running','done','failed','partial'
                       )),
  notes                TEXT,
  UNIQUE (batch_date, classifier_version, projection_version)
);

CREATE INDEX IF NOT EXISTS idx_batch_date ON dreaming_batches(batch_date DESC);

------------------------------------------------------------
-- Projection 層 (Dreaming が作り直す)
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS memories (
  memory_uuid        TEXT PRIMARY KEY,          -- hash(batch_id + seq + classifier + projection)
  batch_id           INTEGER NOT NULL REFERENCES dreaming_batches(id),
  within_batch_seq   INTEGER NOT NULL,
  classifier_version TEXT NOT NULL,
  projection_version TEXT NOT NULL,

  memory_type       TEXT NOT NULL CHECK (memory_type IN (
                      'fact','episode','decision','rule'
                    )),
  content           TEXT NOT NULL,
  importance_level  TEXT NOT NULL CHECK (importance_level IN (
                      'critical','high','normal','low'
                    )),
  confidence        REAL NOT NULL DEFAULT 1.0 CHECK (confidence BETWEEN 0 AND 1),
  assigned_by       TEXT NOT NULL CHECK (assigned_by IN (
                      'user_explicit','model_inferred','rule_engine',
                      'dreaming','human_review'
                    )),
  locked            INTEGER NOT NULL DEFAULT 0,

  occurred_at       INTEGER NOT NULL,
  valid_from        INTEGER,
  valid_to          INTEGER,
  is_superseded     INTEGER NOT NULL DEFAULT 0,
  supersedes        TEXT REFERENCES memories(memory_uuid),

  reasoning_trace   TEXT,

  source_event_id   INTEGER REFERENCES events(id),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_batch      ON memories(batch_id);
CREATE INDEX IF NOT EXISTS idx_mem_type       ON memories(memory_type);
CREATE INDEX IF NOT EXISTS idx_mem_level      ON memories(importance_level);
CREATE INDEX IF NOT EXISTS idx_mem_valid      ON memories(valid_to);
CREATE INDEX IF NOT EXISTS idx_mem_active     ON memories(is_superseded, valid_to);
CREATE INDEX IF NOT EXISTS idx_mem_supersedes ON memories(supersedes);
CREATE INDEX IF NOT EXISTS idx_mem_occurred   ON memories(occurred_at);

-- 全文検索 (日本語のため trigram)
-- FTS5 external content mode → sync trigger 必須
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content, content='memories', content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content)
    VALUES('delete', old.rowid, old.content);
END;
CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content)
    VALUES('delete', old.rowid, old.content);
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;

------------------------------------------------------------
-- ラベル多対多
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS labels (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  category     TEXT NOT NULL CHECK (category IN ('importance','ring','custom')),
  description  TEXT
);

CREATE TABLE IF NOT EXISTS memory_labels (
  memory_uuid  TEXT NOT NULL REFERENCES memories(memory_uuid) ON DELETE CASCADE,
  label_id     INTEGER NOT NULL REFERENCES labels(id),
  weight       REAL DEFAULT 1.0,
  assigned_by  TEXT NOT NULL,
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (memory_uuid, label_id)
);

CREATE INDEX IF NOT EXISTS idx_ml_label ON memory_labels(label_id);

------------------------------------------------------------
-- 対象 (誰・何の話か)
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS entities (
  memory_uuid     TEXT NOT NULL REFERENCES memories(memory_uuid) ON DELETE CASCADE,
  entity_type     TEXT NOT NULL CHECK (entity_type IN (
                    'person','customer','project','file','url'
                  )),
  raw_name        TEXT NOT NULL,
  canonical_name  TEXT NOT NULL,
  assigned_by     TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (memory_uuid, entity_type, canonical_name)
);

CREATE INDEX IF NOT EXISTS idx_ent_canonical ON entities(entity_type, canonical_name);
CREATE INDEX IF NOT EXISTS idx_ent_raw       ON entities(entity_type, raw_name);

------------------------------------------------------------
-- トピック (自由タグ)
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS topics (
  memory_uuid  TEXT NOT NULL REFERENCES memories(memory_uuid) ON DELETE CASCADE,
  topic        TEXT NOT NULL,
  assigned_by  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (memory_uuid, topic)
);

CREATE INDEX IF NOT EXISTS idx_topic ON topics(topic COLLATE NOCASE);

------------------------------------------------------------
-- 名寄せの保留
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS aliases_pending (
  entity_type   TEXT NOT NULL,
  raw_name      TEXT NOT NULL,
  candidate     TEXT NOT NULL,
  confidence    REAL NOT NULL,
  first_seen    INTEGER NOT NULL,
  PRIMARY KEY (entity_type, raw_name, candidate)
);

------------------------------------------------------------
-- state (v2 の nenrin-state.json 相当を DB に統合)
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kv_state (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

------------------------------------------------------------
-- MCP tool 呼び出し記録
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS tool_calls (
  called_at   INTEGER NOT NULL,
  tool        TEXT NOT NULL,
  query       TEXT,
  hits        INTEGER NOT NULL,
  session_id  TEXT
);

CREATE INDEX IF NOT EXISTS idx_tc_called ON tool_calls(called_at DESC);

------------------------------------------------------------
-- 分類失敗の追跡 (retry / skip 判断)
------------------------------------------------------------

CREATE TABLE IF NOT EXISTS event_classify_status (
  event_id            INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE RESTRICT,
  classify_status     TEXT NOT NULL CHECK (classify_status IN (
                        'pending','done','failed'
                      )),
  classify_attempts   INTEGER NOT NULL DEFAULT 0,
  last_classify_error TEXT,
  updated_at          INTEGER NOT NULL
);

------------------------------------------------------------
-- 既定 labels
------------------------------------------------------------

INSERT OR IGNORE INTO labels (name, category, description) VALUES
  ('permanent',     'importance', '長期的に有効'),
  ('decision',      'importance', '意思決定'),
  ('commitment',    'importance', '約束・確定事項'),
  ('preference',    'importance', '好み・価値観'),
  ('identity',      'importance', '人物・組織の基本属性'),
  ('project_state', 'importance', '案件の現在状態'),
  ('deadline',      'importance', '期限あり'),
  ('unresolved',    'importance', '未解決'),
  ('correction',    'importance', '過去情報の訂正'),
  ('failure',       'importance', '失敗・再発防止'),
  ('transient',     'importance', '一時的'),
  ('root',      'ring', '絶対制約 (破らない)'),
  ('trunk',     'ring', '醸造された価値観・判断基準'),
  ('branch',    'ring', '役割ごとの判断傾向'),
  ('leaf',      'ring', 'リアルタイムの反応'),
  ('candidate', 'ring', '見習い (Dreaming で判定待ち)'),
  ('archived',  'ring', '剪定済み (順位を下げるが消さない)');

------------------------------------------------------------
-- v4: event 側 サブ label (多対多)
------------------------------------------------------------
CREATE TABLE IF NOT EXISTS event_labels (
  event_id     INTEGER NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  label_id     INTEGER NOT NULL REFERENCES labels(id),
  assigned_by  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (event_id, label_id)
);

CREATE INDEX IF NOT EXISTS idx_el_label ON event_labels(label_id);
