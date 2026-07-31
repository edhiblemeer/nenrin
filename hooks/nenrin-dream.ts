#!/usr/bin/env bun
/**
 * nenrin v3 — Dreaming hook (SessionStart で発火)
 *
 * 「1 日 = 1 batch = 1 LLM call」設計の入り口。この turn では 2 段のうち 1 段目
 * (INBOX md → events への取り込み) だけを実装する。LLM 呼び出しによる
 * memories 生成は次段で追加。
 *
 * SessionStart hook で発火する意図:
 *   - 外部 cron は使わない (月額プラン内で動かすため session 内から起動)
 *   - 「動いていない」は「今日 Claude Code を起動していない」と等価にする
 *
 * MVP スコープ (この commit):
 *   1. 過去 N 日 (既定 7) の INBOX md を列挙
 *   2. 各日について、dreaming_batches に該当行が無ければ:
 *      a. INBOX md 全文を 1 event (event_type='inbox_snapshot') として events に append
 *      b. dreaming_batches に status='partial' で 1 行 INSERT (LLM 未処理)
 *   3. 既に status='partial' or 'done' があれば skip (idempotent)
 *
 * 次段:
 *   - status='partial' の batch を検出し、LLM (Claude Code の内部呼び出し) で
 *     memories を生成 → INSERT → status='done'
 *
 * Safety:
 *   - openDB 失敗時は黙って exit (v2 の hook 挙動を壊さない)
 *   - Dreaming の flock は adversarial C10 対応。UNIQUE (batch_date, ...) で
 *     並列 INSERT を防いでいるので、追加 flock は Phase 5 (LLM 呼び出し時) に足す
 */

import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { readHookInput } from "./lib/hookio.ts";
import { inboxDir } from "./lib/paths.ts";
import {
  openDB,
  appendEvent,
  CLASSIFIER_VERSION,
  PROJECTION_VERSION,
  MODEL_ID_DEFAULT,
  contentHash,
  kvGet,
  kvSet,
} from "./lib/db.ts";

const LOOKBACK_DAYS = parseInt(process.env.NENRIN_DREAM_LOOKBACK ?? "7", 10);
const DATE_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;

type Batch = { id: number; status: string };

async function main() {
  try {
    const { cwd } = await readHookInput();
    if (!cwd) return;

    const dir = inboxDir(cwd);
    if (!existsSync(dir)) return;

    // INBOX ファイル一覧を新しい順
    const files: Array<{ date: string; path: string; mtime: number }> = [];
    for (const f of readdirSync(dir)) {
      const m = f.match(DATE_RE);
      if (!m) continue;
      const p = join(dir, f);
      try {
        const st = statSync(p);
        files.push({ date: m[1]!, path: p, mtime: st.mtimeMs });
      } catch {
        continue;
      }
    }
    files.sort((a, b) => b.date.localeCompare(a.date));
    const targets = files.slice(0, LOOKBACK_DAYS);
    if (!targets.length) return;

    let db;
    try {
      db = await openDB(cwd);
    } catch {
      // DB が開けないなら黙って exit。v2 側の hook は動く。
      return;
    }

    try {
      const promptHash = contentHash(
        `nenrin-dream-mvp:${CLASSIFIER_VERSION}:${PROJECTION_VERSION}`,
      );

      const existsBatch = db.prepare(
        `SELECT id, status FROM dreaming_batches
         WHERE batch_date = ? AND classifier_version = ? AND projection_version = ?
         LIMIT 1`,
      );
      const insertBatch = db.prepare(
        `INSERT INTO dreaming_batches
           (batch_date, started_at, ended_at, events_processed, memories_generated,
            classifier_version, projection_version, model_id, prompt_hash,
            input_tokens, output_tokens, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      let ingested = 0;
      for (const t of targets) {
        // 🔴 2026-07-30 変更（代表の設計の意図に合わせた・代表 12:56「すべて許可します」）
        //
        //   代表「当初の設計の意図は本来 今日の作成分に追記をしていき、
        //         ドリーミングで SQL-DB に入れるって流れだったね」
        //
        //   それまでの作り: 日付ごとに1回だけ取り込み、2回目は skip。
        //   → 今日の file に追記しても ★二度と取り込まれなかった。
        //   → 2026-07-30 に18本 追記して、入らないことを実測した。
        //   → 「明日の日付の箱に置く」という回り道をしていた（意図と違う形）。
        //
        //   変えたこと: ★取り込み済の長さを覚えて、伸びた分だけを取り込む。
        //   ・1回目は これまでと同じ（batch_date = 日付・全文）＝ 既存の行と互換
        //   ・2回目以降は batch_date = "日付#2" のように連番（UNIQUE を満たすため）
        //   ・file が縮んでいたら（途中を書き換えた等）全文を取り込み直す
        //     → 途中を書き換えると、長さでは追記部分を切り出せないため
        let content = "";
        try {
          content = readFileSync(t.path, "utf8");
        } catch {
          continue;
        }
        if (!content.trim()) continue;

        const lenKey = `dream:ingestedLen:${t.date}`;
        const rawPrev = kvGet(db, lenKey);
        const curLen = content.length;

        // 🔴 2026-07-30 追加。この変更より前に取り込んだ日を、丸ごと作り直さないため。
        //
        //   実際に踏んだ: この変更の1回目の実行で 07-28 と 07-29 の batch が
        //   ★もう1つずつ 作られた（長さの記録が無いので prevLen=0 → 全文を「追記」と見た）。
        //   → 既に batch が在って 長さの記録が無い日は、★いまの長さを記録するだけにして取り込まない。
        //   → 次に追記されたら、そこからは差分で拾える。
        if (rawPrev === null) {
          const already = db
            .prepare(
              `SELECT COUNT(*) AS n FROM dreaming_batches
               WHERE (batch_date = ? OR batch_date LIKE ?)
                 AND classifier_version = ? AND projection_version = ?`,
            )
            .get(t.date, `${t.date}#%`, CLASSIFIER_VERSION, PROJECTION_VERSION) as {
            n: number;
          };
          if (already.n > 0) {
            kvSet(db, lenKey, String(curLen));
            continue;
          }
        }

        const prevLen = parseInt(rawPrev ?? "0", 10) || 0;
        if (curLen === prevLen) continue; // 追記なし

        let note: string | null = null;
        if (curLen < prevLen) {
          note = "re-ingest (file shrank)";
        } else if (prevLen > 0) {
          content = content.slice(prevLen);
          note = `appended tail (+${curLen - prevLen} chars)`;
        }
        if (!content.trim()) continue;

        // 連番を決める。1回目は これまでと同じ batch_date（既存の行と互換）
        const seq =
          (
            db
              .prepare(
                `SELECT COUNT(*) AS n FROM dreaming_batches
                 WHERE (batch_date = ? OR batch_date LIKE ?)
                   AND classifier_version = ? AND projection_version = ?`,
              )
              .get(t.date, `${t.date}#%`, CLASSIFIER_VERSION, PROJECTION_VERSION) as {
              n: number;
            }
          ).n + 1;
        const batchDate = seq === 1 ? t.date : `${t.date}#${seq}`;

        const prev = existsBatch.get(
          batchDate,
          CLASSIFIER_VERSION,
          PROJECTION_VERSION,
        ) as Batch | undefined;
        if (prev) continue; // 同じ連番が既に在る（並列実行）→ skip

        // 巨大な INBOX は先頭だけ切って残りは truncation 印を末尾に。
        // SQLite の CHECK (length(content) < 65536) は UTF-8 byte 数だが、
        // JavaScript の content.length は UTF-16 code unit 数 (chars)。日本語 3
        // bytes/char で 60000 chars = 最大 180,000 bytes になり CHECK 発火 →
        // e76c116 の silent skip 経路 (giveUps 記録) に落ちる。byte 数で判定し、
        // binary search で truncate 位置を精密決定して情報損失を最小化する。
        const CONTENT_HARD_CAP_BYTES = 60000; // CHECK 65,536 に marker 余裕
        const MARKER = "\n\n[truncated by nenrin-dream]";
        let truncated = false;
        if (Buffer.byteLength(content, "utf8") > CONTENT_HARD_CAP_BYTES) {
          const budget = CONTENT_HARD_CAP_BYTES - Buffer.byteLength(MARKER, "utf8");
          let lo = 0, hi = content.length;
          while (lo < hi) {
            const mid = Math.ceil((lo + hi + 1) / 2);
            if (Buffer.byteLength(content.slice(0, mid), "utf8") <= budget) {
              lo = mid;
            } else {
              hi = mid - 1;
            }
          }
          content = content.slice(0, lo) + MARKER;
          truncated = true;
        }

        const now = Date.now();
        const evId = appendEvent(db, {
          transcript_path: t.path, // 出所ファイルを transcript_path 代わりに使う
          event_type: "inbox_snapshot",
          content,
          occurred_at: t.mtime,
          source_path: t.path,
          source_line: 0, // 丸ごと 1 event なので line は 0
        });

        // events が UNIQUE で衝突 (同じ日のファイル内容が既に append 済み) なら
        // dreaming_batches も入れずに次へ
        if (evId === null) continue;

        insertBatch.run(
          batchDate,
          now, // started_at
          null, // ended_at (LLM 呼び出し完了時に埋める)
          1, // events_processed = inbox_snapshot 1 件
          0, // memories_generated = 0 (LLM 未実行)
          CLASSIFIER_VERSION,
          PROJECTION_VERSION,
          MODEL_ID_DEFAULT,
          promptHash,
          null,
          null,
          "partial", // LLM 呼び出しはまだ
          [note, truncated ? "truncated by nenrin-dream" : null]
            .filter(Boolean)
            .join(" / ") || null,
        );
        // ★取り込めた分だけ長さを進める。INSERT が通ってから書く（落ちたら次回 拾い直す）
        kvSet(db, lenKey, String(curLen));
        ingested += 1;
      }

      // Ingest 件数を stdout に。SessionStart hook の stdout は context に注入されるので、
      // モデルに「今 dream ingest しました」を伝える一言だけ。何もしていない時は黙る。
      if (ingested > 0) {
        process.stdout.write(
          `🌳 [nenrin dream] ${ingested} 日分の INBOX を events に取り込みました ` +
            `(LLM 分類は次段の実装で).`,
        );
      }
    } finally {
      db.close();
    }
  } catch {
    // 何が起きても黙って正常終了する (v1/v2 の規律)
  }
}

main();
