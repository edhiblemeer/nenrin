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

import { readFileSync, readdirSync, existsSync, statSync, realpathSync } from "node:fs";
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
        // 実体の道へ寄せてから記録する（2026-08-11 07:39 boss）。
        //   重複の判定は source_path で見ている（下の DELETE / SELECT）。
        //   .nenrin が近道（symlink）だと、同じ1本の紙が
        //   D:\dev\_hub\.nenrin\... と D:\dev\est-fort-site\.nenrin\... の
        //   2つの source_path で 別々に入る。
        //   実測 2026-08-11 06:45 ── 箱86 の event 561 と 578 が
        //   occurred_at も字数（5,411）も同一だった。
        //   ⇒ 未分類の字数が その席の分だけ約2倍に見え、量を根拠に急ぐと実態より重く見積もる。
        //   realpathSync が失敗する環境（権限・壊れた近道）では 元の道をそのまま使う。
        let real = p;
        try { real = realpathSync(p); } catch { /* 実体が引けなければ 元の道のまま */ }
        files.push({ date: m[1]!, path: real, mtime: st.mtimeMs });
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
      // ★2026-07-31 使わなくなりました（位置をやめて 節にしたため）★
      //   消さずに残します。次に「位置で覚える」を思いついた人が、
      //   ここに来て ★なぜやめたか★ を読めるようにするためです。
      //   （やめた理由は下の「節にします」の所に実測つきで書いてあります）
      const _cursorOf_unused = db.prepare(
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
        let prev = existsBatch.get(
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

        // ★2026-07-31 06:3x 全面的に書き直しました。位置をやめて 節にします★
        //
        //   ★なぜ★ 実測 2026-07-31 06:02 で根が出ました。
        //     紙は ★新しいものを上に足す★ 形です（### 22:14 が22バイト目・### 09:23 が19,436バイト目）。
        //     ところが取り込みは ★バイトの位置★ で「どこまで読んだか」を覚えていました
        //     ＝ ★紙が下に伸びる前提★。上に足すたびに、後ろの位置が全部ずれます。
        //
        //   ★実害2つ（どちらも実測）★
        //     (1) 18:20:34 位置が 100,149 → 59,971 へ戻った（ずれた位置で照合が失敗
        //         → 「書き替えられた」→ 先頭から読み直し → 60KBで切る → 59,97x に落ちる）
        //     (2) ★22:10 の「追記」も誤り★。位置100,149から読んだが、その中身は
        //         実際には106,110にあった＝5,961バイトずれ。★新しい所ではなく紙の途中★。
        //         私は「増分が紙より小さい」だけを見て「効いた」と報告しました。
        //
        //   ★直し方★ 位置という考え方をやめます。
        //     紙を ### HH:MM の節に割り、★節ごとの指紋★ で「まだ入っていない節」だけ入れます。
        //     ・上に足しても下に足しても、節の中身は変わらない → ずれません
        //     ・実測 2026-07-30 の紙: 節22件・指紋の重複0件・最大16,624字
        //       → ★60,000バイトで切る所にも当たりません★（ただし今日の紙1枚での実測）
        //
        //   ★捨てた仕掛け（消さずに書き残す）★
        //     cursorOf / sameUpToCursor / rewritten / from / consumedTo。
        //     どれも「位置」を前提にしたものです。位置をやめたので、全部 要らなくなりました。
        //     ★門を足すのではなく、前提を1つ外すと、門がまとめて要らなくなる形でした。★
        const text = raw.toString("utf8");
        // 節に割る（### HH:MM を境目にする。最初の見出しより前は「頭」として1つの節に）
        const SECTION_RE = /^### \d{1,2}:\d{2}.*$/gm;
        const marks: number[] = [];
        for (const m of text.matchAll(SECTION_RE)) marks.push(m.index!);
        const pieces: { body: string; at: number }[] = [];
        if (marks.length === 0) {
          pieces.push({ body: text, at: 0 });
        } else {
          if (marks[0]! > 0) pieces.push({ body: text.slice(0, marks[0]!), at: 0 });
          for (let i = 0; i < marks.length; i++) {
            const a = marks[i]!;
            const b = i + 1 < marks.length ? marks[i + 1]! : text.length;
            pieces.push({ body: text.slice(a, b), at: a });
          }
        }

        let addedHere = 0;
        let batchMadeHere = false;
        for (const piece of pieces) {
          if (!piece.body.trim()) continue;
          let content = piece.body;
          let truncated = false;
          const CONTENT_HARD_CAP_BYTES = 60000; // CHECK 65,536 に marker 余裕
          if (Buffer.byteLength(content, "utf8") > CONTENT_HARD_CAP_BYTES) {
            // ★節が大きすぎる場合の道★（今日の紙では0件だが、決めておく）
            //   切った分は ★次の走りでは入りません★（節の指紋が変わらないので）。
            //   ＝ ★切ったことを印で残し、人が見て割り直す★。黙って落とさないこと。
            const budget = CONTENT_HARD_CAP_BYTES - Buffer.byteLength(MARKER, "utf8");
            let lo = 0, hi = content.length;
            while (lo < hi) {
              const mid = Math.ceil((lo + hi + 1) / 2);
              if (Buffer.byteLength(content.slice(0, mid), "utf8") <= budget) lo = mid;
              else hi = mid - 1;
            }
            content = content.slice(0, lo) + MARKER;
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
          // ★節が いま紙のどこから始まるか★（読み終わりの位置ではありません）
          //   これは ★記録した時点の位置★ です。あとで上に足されればずれます。
          //   ★ずれても構いません。★ 入れる／入れないの判定は 指紋でやっています。
          //   位置は「その時どこにあったか」の覚え書きで、二度と判定に使いません。
          source_line: piece.at,
        });

        // events が UNIQUE で衝突（同じ節が既に入っている）なら 次へ
        if (evId === null) continue;
        addedHere += 1;

        // ★2026-07-31 07:20 実測で見つけた不具合★
        //   prev は 節の繰り返しの ★外★ で1回しか見ていませんでした。
        //   1つ目の節で束を作った後、2つ目の節でも「束が無い」と思って
        //   ★もう一度 束を作りに行き、UNIQUE で落ちて 黙って飲み込まれていました。★
        //   （出来事は入るが 束の数が合わず、知らせも出ない＝★静かに壊れる★）
        //   → 一度 作ったら、その後は数え上げる側へ回します。
        if (prev || batchMadeHere) {
          bumpBatch.run(
            truncated
              ? "section added (truncated; needs manual split)"
              : "section added",
            prev.id,
          );
          appended += 1;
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
          batchMadeHere = true; // ★以降の節は 数え上げる側へ★
          prev = existsBatch.get(
            t.date,
            CLASSIFIER_VERSION,
            PROJECTION_VERSION,
          ) as { id: number } | undefined;
        }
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
        if (appended > 0) parts.push(`${appended} 件の新しい節を入れました`);
        // ★2026-07-31: 「入れ直し」は無くなりました（位置をやめたので、書き替えの判定が要らない）★
        //   数え自体は残します。0 のままなら出ません。★出なくなったことに気づけるように残す。★
        if (rewrote > 0) parts.push(`${rewrote} 日分は入れ直しました（本来もう出ないはずの数です）`);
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
