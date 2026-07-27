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
