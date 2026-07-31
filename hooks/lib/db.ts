/**
 * nenrin v3 — SQLite への薄い wrapper
 *
 * DB は project ローカル: <cwd>/.nenrin/nenrin.db
 * v1 で確立した「親を辿らない」規律を DB 層にも継承。
 *
 * ランタイムは bun:sqlite (Bun 標準組み込み)。追加依存ゼロ。
 * Bun 以外 (Node.js) で動かす場合は better-sqlite3 fallback を v3.1 で。
 *
 * Safety:
 *   - schema.sql は IF NOT EXISTS で書いてあるので何度流しても安全
 *   - 破損検出は SQLITE_CORRUPT / malformed のみに限定
 *     (SQLITE_BUSY を「壊れた」と誤判定しない)
 *   - 破損時は unlink せず nenrin.db.broken-<ts> にリネームだけ
 */

import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

type Stmt = {
  run: (...args: unknown[]) => { lastInsertRowid?: number | bigint; changes?: number };
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown[];
};
type DB = {
  prepare: (sql: string) => Stmt;
  exec: (sql: string) => void;
  close: () => void;
};

// bun:sqlite は Bun ランタイムでのみ解決される。
// dynamic import (function 内) にして top-level await を避ける。
let _Database: (new (path: string) => DB) | null = null;

async function loadDatabaseCtor(): Promise<new (path: string) => DB> {
  if (_Database) return _Database;
  try {
    // @ts-ignore - Bun 固有
    const mod = await import("bun:sqlite");
    _Database = mod.Database as new (path: string) => DB;
    return _Database;
  } catch {
    throw new Error(
      "nenrin v3 requires Bun runtime (bun:sqlite). Node.js support is v3.1+.",
    );
  }
}

export const CLASSIFIER_VERSION = "v3.0";
export const PROJECTION_VERSION = "v3.0";
export const MODEL_ID_DEFAULT = "claude-code-hook";
export const NENRIN_SCHEMA_VERSION = 4;

export function dbDir(cwd: string): string {
  return join(cwd, ".nenrin");
}

export function dbPath(cwd: string): string {
  return join(dbDir(cwd), "nenrin.db");
}

/**
 * schema.sql の絶対パスを解決する。
 * import.meta.url は "file:///D:/.../db.ts" の形なので、fileURLToPath で
 * Windows でも POSIX でも安全に絶対パス化する。
 */
function resolveSchemaPath(): string {
  const here = fileURLToPath(import.meta.url);
  return join(dirname(here), "schema.sql");
}

/**
 * DB を開く。無ければ新規作成し schema を流す。
 * 破損時 (SQLITE_CORRUPT / malformed) のみ作り直しを試み、それ以外は上に投げる。
 */
export async function openDB(cwd: string): Promise<DB> {
  try {
    mkdirSync(dbDir(cwd), { recursive: true });
  } catch {
    throw new Error(`nenrin: cannot create ${dbDir(cwd)}`);
  }

  const path = dbPath(cwd);
  const Database = await loadDatabaseCtor();

  try {
    const db = new Database(path);
    initPragmas(db);
    initSchema(db);
    migrateSchema(db);
    return db;
  } catch (e: unknown) {
    const msg = String((e as Error)?.message ?? e);
    if (/SQLITE_CORRUPT|malformed/i.test(msg)) {
      // 破損 → リネームだけして残す (unlink しない)
      const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      try {
        renameSync(path, `${path}.broken-${ts}`);
      } catch {
        /* リネームすら失敗したら諦めるが、消しはしない */
      }
      const db = new Database(path);
      initPragmas(db);
      initSchema(db);
      migrateSchema(db);
      return db;
    }
    throw e;
  }
}

/** open 直後に流す PRAGMA。schema.sql と分離しておくと migration がやりやすい。 */
function initPragmas(db: DB): void {
  db.exec(`PRAGMA journal_mode = WAL;`);
  db.exec(`PRAGMA foreign_keys = ON;`);
  db.exec(`PRAGMA busy_timeout = 5000;`);
}

/** schema.sql を流す。IF NOT EXISTS で書いてあるので毎回流して安全。 */
function initSchema(db: DB): void {
  const path = resolveSchemaPath();
  try {
    const sql = readFileSync(path, "utf8");
    db.exec(sql);
  } catch (e) {
    throw new Error(
      `nenrin: cannot load schema.sql from ${path}: ${(e as Error).message}`,
    );
  }
}

/** table に該当 column が存在するか (idempotent migration 用)。 */
function hasColumn(db: DB, table: string, column: string): boolean {
  // NOTE: table 名は呼出側で literal のみ許可 ("events" / "memories")。SQL injection なし。
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

/**
 * v4 migration: events / memories に summary/detail/topic を追加、
 * memories に frequency_count を追加、memories_fts を 1-column → 3-column に rebuild。
 *
 * Safe cutover:
 *   - PRAGMA user_version で判定 → 済み (>=4) なら no-op
 *   - transaction 完結 (失敗時 ROLLBACK で user_version 据置 → 次回再試行)
 *   - events は append-only trigger 有り → 一時 DROP → back-fill → 再 CREATE
 *   - memories_fts は旧 1-column を DROP → 新 3-column を CREATE → 既存行を INSERT で rebuild
 *
 * 既に施工済み: hasColumn / PRAGMA user_version の 2 段で idempotent。
 */
function migrateSchema(db: DB): void {
  const row = db.prepare(`PRAGMA user_version`).get() as
    | { user_version: number }
    | undefined;
  const current = row?.user_version ?? 0;
  if (current >= NENRIN_SCHEMA_VERSION) return;

  db.exec("BEGIN");
  try {
    // ────────────────────────────────────────────
    // 1. events: summary / detail / topic 追加 + back-fill
    // ────────────────────────────────────────────
    if (!hasColumn(db, "events", "summary")) {
      // events は append-only trigger が UPDATE を弾く → 一時 DROP して back-fill 後に再 CREATE
      db.exec(`DROP TRIGGER IF EXISTS events_no_update`);
      db.exec(`ALTER TABLE events ADD COLUMN summary TEXT`);
      db.exec(`ALTER TABLE events ADD COLUMN detail  TEXT`);
      db.exec(`ALTER TABLE events ADD COLUMN topic   TEXT`);
      db.exec(
        `UPDATE events SET summary = substr(content, 1, 100), detail = content WHERE summary IS NULL`,
      );
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
           BEGIN SELECT RAISE(ABORT, 'events is append-only'); END`,
      );
    }

    // ────────────────────────────────────────────
    // 2. memories: summary / detail / topic / frequency_count 追加 + back-fill
    // ────────────────────────────────────────────
    if (!hasColumn(db, "memories", "summary")) {
      db.exec(`ALTER TABLE memories ADD COLUMN summary TEXT`);
      db.exec(`ALTER TABLE memories ADD COLUMN detail  TEXT`);
      db.exec(`ALTER TABLE memories ADD COLUMN topic   TEXT`);
    }
    if (!hasColumn(db, "memories", "frequency_count")) {
      db.exec(
        `ALTER TABLE memories ADD COLUMN frequency_count INTEGER NOT NULL DEFAULT 0`,
      );
    }
    db.exec(
      `UPDATE memories SET summary = substr(content, 1, 100), detail = content WHERE summary IS NULL`,
    );

    // ────────────────────────────────────────────
    // 3. FTS5 rebuild: 旧 1-column (content) → 新 3-column (summary/detail/topic)
    //    external content mode なので sync trigger 3 本も差し替え
    // ────────────────────────────────────────────
    db.exec(`DROP TRIGGER IF EXISTS memories_fts_ai`);
    db.exec(`DROP TRIGGER IF EXISTS memories_fts_ad`);
    db.exec(`DROP TRIGGER IF EXISTS memories_fts_au`);
    db.exec(`DROP TABLE IF EXISTS memories_fts`);

    db.exec(`
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        summary, detail, topic,
        content='memories', content_rowid='rowid',
        tokenize='trigram'
      )
    `);
    db.exec(`
      CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, summary, detail, topic)
          VALUES (new.rowid, new.summary, new.detail, new.topic);
      END
    `);
    db.exec(`
      CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, summary, detail, topic)
          VALUES('delete', old.rowid, old.summary, old.detail, old.topic);
      END
    `);
    db.exec(`
      CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, summary, detail, topic)
          VALUES('delete', old.rowid, old.summary, old.detail, old.topic);
        INSERT INTO memories_fts(rowid, summary, detail, topic)
          VALUES (new.rowid, new.summary, new.detail, new.topic);
      END
    `);

    // 既存 memories を 新 FTS index に流し込む
    db.exec(`
      INSERT INTO memories_fts(rowid, summary, detail, topic)
        SELECT rowid, summary, detail, topic FROM memories
    `);

    // ────────────────────────────────────────────
    // 4. Mark schema version
    // ────────────────────────────────────────────
    db.exec(`PRAGMA user_version = ${NENRIN_SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* ROLLBACK すら失敗したら仕方ない。user_version は据置される。 */
    }
    throw e;
  }
}

/**
 * events に 1 行 append する。同じ (transcript_path, source_path, source_line, content_hash)
 * が既にあれば UNIQUE 制約で弾かれる (idempotent)。
 * 返り値: 実際に INSERT された時のみ rowid、既存衝突は null。
 */
export function appendEvent(
  db: DB,
  args: {
    session_id?: string;
    transcript_path: string;
    event_type: string;
    content: string;
    occurred_at: number;
    source_path?: string;
    source_line?: number;
  },
): number | null {
  const hash = contentHash(args.content);
  const now = Date.now();
  try {
    const info = db
      .prepare(
        `INSERT INTO events (session_id, transcript_path, event_type, content, content_hash,
                             occurred_at, created_at, source_path, source_line)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        args.session_id ?? null,
        args.transcript_path,
        args.event_type,
        args.content,
        hash,
        args.occurred_at,
        now,
        args.source_path ?? null,
        args.source_line ?? null,
      );
    const id = info?.lastInsertRowid;
    return typeof id === "bigint" ? Number(id) : (id ?? null);
  } catch (e: unknown) {
    const msg = String((e as Error)?.message ?? e);
    // UNIQUE 制約違反 = idempotent 前提の既存衝突。silent null return が意図通り。
    if (/UNIQUE/i.test(msg)) return null;
    // CHECK 制約違反 (現状 content < 65536 の length CHECK 等) = 想定外の巨大 event。
    // ここも silent に null を返すと呼び出し側が「既存衝突」と区別できず、event が
    // DB に載っていないことに気づけない。数だけ数えてから null を返す (throw して
    // hook を壊さない・呼び出し側は捨てる想定)。
    if (/CHECK constraint/i.test(msg)) {
      try {
        incrementGiveUp(db, `event too large (${args.event_type}): ${msg.slice(0, 100)}`);
      } catch { /* 記録にすら失敗したら仕方ない */ }
      return null;
    }
    throw e;
  }
}

/** kv_state に upsert する。 */
export function kvSet(db: DB, key: string, value: string): void {
  db.prepare(
    `INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, Date.now());
}

export function kvGet(db: DB, key: string): string | null {
  const row = db.prepare(`SELECT value FROM kv_state WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

/** giveUps カウントを +1 する (v2 の JSON 版から DB 版へ)。安全弁の観測点。 */
export function incrementGiveUp(db: DB, reason: string): void {
  const key = `giveUps:${todayKey()}`;
  const cur = parseInt(kvGet(db, key) ?? "0", 10);
  kvSet(db, key, String(cur + 1));
  kvSet(db, "lastGiveUpReason", reason);
}

function todayKey(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * SHA-256 の短い hex (先頭 32 文字)。idempotency 用途で衝突は無視できる範囲。
 * Bun runtime では Bun.CryptoHasher を使う。無ければ FNV-1a 弱 hash に fallback
 * (暗号化用途ではない — event の重複検出さえできれば足りる)。
 */
export function contentHash(s: string): string {
  try {
    // @ts-ignore Bun 固有
    if (typeof Bun !== "undefined" && (Bun as any).CryptoHasher) {
      // @ts-ignore
      return new (Bun as any).CryptoHasher("sha256").update(s).digest("hex").slice(0, 32);
    }
  } catch {
    /* fallthrough */
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
