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

      // ★2026-07-30 追加: 取り込んだ所までの byte 位置を events.source_line に持つ★
      //
      //   これまで source_line は 0 固定でした（「丸ごと 1 event なので line は 0」）。
      //   列を増やさずに済むので、ここに ★どこまで読んだか★ を入れます。
      //   UNIQUE (transcript_path, source_path, source_line, content_hash) が
      //   そのまま「同じ位置・同じ中身は二度入らない」保証として働きます。
      const cursorOf = db.prepare(
        `SELECT MAX(source_line) AS cur FROM events
          WHERE source_path = ? AND event_type = 'inbox_snapshot'`,
      );
      // ★2026-07-30 15:0x 追加。いちばん後ろの門★
      //
      //   ここまでの位置の計算が全部 間違っても、★同じ中身は二度 入りません。★
      //   UNIQUE (transcript_path, source_path, source_line, content_hash) は
      //   ★位置が違えば通してしまいます。★ 位置が戻ったときに効きません。
      //   → 位置を見ずに「その紙で その中身が既に在るか」だけを見ます。
      //
      //   ★門を1枚 増やすのではなく、いちばん後ろに置く。★
      //   前の門（位置の計算）が漏れても、ここで止まります。
      const sameContentExists = db.prepare(
        `SELECT 1 FROM events
          WHERE source_path = ? AND event_type = 'inbox_snapshot' AND content_hash = ?
          LIMIT 1`,
      );
      // ★2026-07-30 15:1x 追加。長さだけでは 書き替えが見えない★
      //
      //   実測（試験4）: 紙を縮めてから足し直し、★長さがちょうど位置と同じ★に戻ると、
      //   「変わっていない」と判定して ★新しい中身が丸ごと落ちました。★
      //   ＝ 元の不具合と同じ形です。★長さの比較は、書き替えを見られません。★
      //
      //   → 直前に入れた中身が、いまも紙の同じ場所に在るかを ★実際に照らします。★
      //     在れば「位置まではそのまま」＝ 長さの比較を信じてよい
      //     無ければ ★書き替えられた★ ＝ 先頭から読み直す
      //   （切った印が付いている中身は照らせないので、そのときは照らしません）
      const lastEventOf = db.prepare(
        `SELECT content FROM events
          WHERE source_path = ? AND event_type = 'inbox_snapshot'
          ORDER BY id DESC LIMIT 1`,
      );
      const bumpBatch = db.prepare(
        `UPDATE dreaming_batches
            SET events_processed = events_processed + 1,
                status = 'partial',
                notes = ?
          WHERE id = ?`,
      );

      const MARKER = "\n\n[truncated by nenrin-dream]";

      let ingested = 0;
      let appended = 0;
      let rewrote = 0;
      for (const t of targets) {
        const prev = existsBatch.get(
          t.date,
          CLASSIFIER_VERSION,
          PROJECTION_VERSION,
        ) as Batch | undefined;

        // ★byte で扱う★ — 位置を byte で持つので、読む側も byte にする。
        //   文字数で持つと、日本語で 1 文字 3 byte なので位置がずれます。
        let raw: Buffer;
        try {
          raw = readFileSync(t.path);
        } catch {
          continue;
        }
        const totalBytes = raw.length;
        // 空ファイルは skip
        if (!raw.toString("utf8").trim()) continue;

        // ★どこから読むかを決める★
        //
        //   これが この patch の本体です。以前は ★行が1つでもあれば skip★ でした:
        //       if (prev) continue;
        //   その日の紙は 1日かけて増えるのに、★朝いちばんの版だけが入って★
        //   それ以降 一度も入りません。実測 2026-07-30: 私の紙は 7KB → 83KB に
        //   増えましたが、events に入っていたのは ★朝の分だけ★ でした。
        //   ＝ 「動いています」も「入りました」も出るのに、★中身が入っていない★。
        let from = 0;
        let rewritten = false;
        if (prev) {
          const row = cursorOf.get(t.path) as { cur: number | null } | undefined;
          const cursor = row?.cur ?? 0;
          // ★2026-07-30 15:0x 削除した仕掛けについて（残しておく）★
          //   ここには「古い行（source_line=0）なら、直前に入れた中身の byte 数を
          //   位置として使う」という移行の仕掛けを書いていました。★消しました。★
          //
          //   ★貯めた中身の byte 数は、紙の中の位置とは別のものです。★
          //   実測 2026-07-30: そこから作った位置が ★文字の真ん中★ に落ち、
          //   subarray(from).toString("utf8") で壊れた1文字が 3 byte の別の字に化け、
          //   長さが 4 byte 増えました。その位置が紙より大きくなったので
          //   次の走りが「縮んだ＝書き替えられた」と判定し、先頭から読み直し、
          //   60KB で切ったため ★位置が 92,382 → 59,969 へ戻り★、
          //   ★既に入れた所をもう一度 入れました。★
          //
          //   ★推測して位置を作るのをやめます。位置=0 なら 0 から読み直します。★
          //   同じ中身は上の門（sameContentExists）が止めるので、二重には入りません。
          // ★位置までの紙が、いまも同じかを照らす★（長さでは書き替えが見えない）
          let sameUpToCursor = true;
          if (cursor > 0) {
            const le = lastEventOf.get(t.path) as { content: string } | undefined;
            if (le?.content && !le.content.endsWith(MARKER)) {
              const len = Buffer.byteLength(le.content, "utf8");
              const tail = raw
                .subarray(Math.max(0, cursor - len), Math.min(cursor, totalBytes))
                .toString("utf8");
              sameUpToCursor = tail === le.content;
            }
          }

          if (!sameUpToCursor) {
            // ★書き替えられている★ — 長さが同じでも中身が違う（試験4で中身が落ちた形）
            from = 0;
            rewritten = true;
          } else if (totalBytes > cursor) {
            from = cursor; // ★増えた分だけ読む★
          } else if (totalBytes < cursor) {
            // ★縮んだ = 書き替えられた★ → 丸ごと入れ直す。
            //   byte 数で見ているので、書き替えを ★見落とさない★。
            //   （行数で見ると、書き替えても行数が同じなら気づけません）
            from = 0;
            rewritten = true;
          } else {
            continue; // 変わっていない
          }
        }

        // ★2026-07-30 15:0x 追加: 位置が文字の真ん中なら 文字の頭まで戻す★
        //   UTF-8 の続きの byte は 10xxxxxx。そこから読むと1文字が化けます。
        //   化けた字は 3 byte になるので ★数えた長さが実際より増えます。★
        //   （実測: 4 byte ずれ → 位置が紙より大きくなり「縮んだ」と誤判定）
        //   ★戻す方向は「前」です。★ 後ろへ進めると1文字 落とします。
        while (from > 0 && from < totalBytes && (raw[from]! & 0xc0) === 0x80) {
          from -= 1;
        }

        let content = raw.subarray(from).toString("utf8");
        if (!content.trim()) continue;

        // 巨大な INBOX は先頭だけ切って残りは truncation 印を末尾に。
        // SQLite の CHECK (length(content) < 65536) は UTF-8 byte 数だが、
        // JavaScript の content.length は UTF-16 code unit 数 (chars)。日本語 3
        // bytes/char で 60000 chars = 最大 180,000 bytes になり CHECK 発火 →
        // e76c116 の silent skip 経路 (giveUps 記録) に落ちる。byte 数で判定し、
        // binary search で truncate 位置を精密決定して情報損失を最小化する。
        const CONTENT_HARD_CAP_BYTES = 60000; // CHECK 65,536 に marker 余裕
        let truncated = false;
        // ★実際に紙から読んだ所までの byte 位置★（切ったときは 切った所まで）
        let consumedTo = from + Buffer.byteLength(content, "utf8");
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
          const kept = content.slice(0, lo);
          // ★切った残りを捨てない★ — 位置を「切った所」までにしておくと、
          //   次に走ったときに残りが続きから入ります。
          //   以前は 60KB を超えた分が ★永久に入らなかった★（切った印だけ残る）。
          consumedTo = from + Buffer.byteLength(kept, "utf8");
          content = kept + MARKER;
          truncated = true;
        }

        // ★いちばん後ろの門★ — 位置の計算が間違っていても ここで止まる
        if (sameContentExists.get(t.path, contentHash(content))) continue;

        const now = Date.now();
        const evId = appendEvent(db, {
          transcript_path: t.path, // 出所ファイルを transcript_path 代わりに使う
          event_type: "inbox_snapshot",
          content,
          occurred_at: t.mtime,
          source_path: t.path,
          source_line: consumedTo, // ★どこまで読んだか（byte）★
        });

        // events が UNIQUE で衝突 (同じ位置・同じ中身が既に append 済み) なら
        // dreaming_batches も触らずに次へ
        if (evId === null) continue;

        if (prev) {
          // ★行を作り直さない★ — UNIQUE (batch_date, classifier, projection) が
          //   あるので INSERT すると失敗します。既にある行を数え上げます。
          bumpBatch.run(
            rewritten
              ? "re-ingested whole file (shrunk = rewritten)"
              : truncated
                ? "appended (truncated; rest continues next run)"
                : "appended",
            prev.id,
          );
          // ★数える所を分ける★ — 追記と 入れ直しは 別の出来事です。
          //   まとめて数えると、出す文が ★起きたことと違う★ ものになります。
          //   実測 2026-07-30: 縮んだ紙を入れ直したのに「増えた分を追記」と出ました。
          if (rewritten) rewrote += 1;
          else appended += 1;
        } else {
          insertBatch.run(
            t.date,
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
            truncated ? "truncated by nenrin-dream" : null,
          );
          ingested += 1;
        }
      }

      // Ingest 件数を stdout に。SessionStart hook の stdout は context に注入されるので、
      // モデルに「今 dream ingest しました」を伝える一言だけ。何もしていない時は黙る。
      if (ingested > 0 || appended > 0 || rewrote > 0) {
        // ★文をつなぎ合わせない★ — 語尾を後ろで足すと「追記ました」になります。
        //   1つずつ 言い切った形で持ちます。
        const parts: string[] = [];
        if (ingested > 0) parts.push(`${ingested} 日分を新しく取り込みました`);
        // ★追記した分も出す★ — 出さないと「静かなのは何も無かったから」と読めます。
        //   今日 その読み方で、入っていない状態を「入っている」と思い込みました。
        if (appended > 0) parts.push(`${appended} 日分の増えた分を追記しました`);
        if (rewrote > 0) parts.push(`${rewrote} 日分は書き替えられていたので入れ直しました`);
        process.stdout.write(
          `🌳 [nenrin dream] ${parts.join(" / ")} (LLM 分類は次段の実装で).`,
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
