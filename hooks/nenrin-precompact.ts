#!/usr/bin/env bun
/**
 * nenrin v2 — PreCompact hook
 *
 * 圧縮の直前に、その時点の境界を INBOX へ記録する。
 *
 * ここでは会話の本文をコピーしない。原文は Claude Code が transcript(.jsonl) に
 * 保存し続けており、圧縮前の内容もそこに残る。必要なのは複製ではなく、
 * 「どこで切れたか」という境界と、どの transcript を見ればよいかという道しるべ。
 *
 * また、この時点ではもう圧縮が始まっているのでモデルは考えられない。
 * 「今なにの途中か」を言葉にするのは、もっと手前（トークン閾値）でやる仕事で、
 * ここは取りこぼしを防ぐ機械的な保険にすぎない。
 *
 * Safety: 何が起きても黙って正常終了する。ただし諦めた事実だけは数える。
 */

import { existsSync, readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { readHookInput, loadState, saveState, sessionOf, recordGiveUp } from "./lib/hookio.ts";
import { appendCompactRecord } from "./lib/inbox.ts";
import { estimateTokens } from "./lib/tokens.ts";
import { openDB, appendEvent } from "./lib/db.ts";
import { inboxPath, inboxDir, today } from "./lib/paths.ts";

/**
 * v3 追加: モデルが checkpoint を書き忘れた場合の fallback。
 * transcript.jsonl の末尾 N ターンから生 user/model 発話を抽出し、
 * INBOX md の「## ログ」節に自動 append する。
 *
 * 「圧縮で失われるのが怖い」という代表 review (2026-07-27) 起源。
 * モデル判断に頼らない安全網として動く。1 dump は 5000 文字で cap。
 */
const TRANSCRIPT_DUMP_MAX_CHARS = 5000;
const TRANSCRIPT_DUMP_LAST_LINES = 40;

function dumpTranscriptToInbox(cwd: string, transcriptPath: string): boolean {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return false;
    // ★fix (boss verify 2026-07-27 起源): 「末尾 N 行を先に slice」だと、
    // 圧縮を呼ぶタイミングは道具を大量に使った直後なので、
    // 末尾 40 行が queue-operation / bridge-session / attachment / permission-mode 等の
    // メタデータ行や text ブロック 0 の tool 呼び出し結果で埋まり、抽出 0 件になる。
    // 「必要な時ほど 0 件」の paradox。全行走査して会話行のみ拾ってから末尾 N 件を取る。
    const raw = readFileSync(transcriptPath, "utf8");
    const lines = raw.split("\n").filter(Boolean);

    const allExtracts: string[] = [];
    for (const line of lines) {
      try {
        const j = JSON.parse(line);
        const type = j.type ?? j.message?.role;
        if (type !== "user" && type !== "assistant") continue;
        const role = type === "user" ? "user" : "model";
        const content = j.message?.content ?? j.content ?? "";
        const text = typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.map((c: unknown) => {
                if (typeof c === "string") return c;
                const co = c as { type?: string; text?: string };
                return co.type === "text" ? (co.text ?? "") : "";
              }).join("")
            : "";
        const oneLine = text.replace(/\s+/g, " ").trim().slice(0, 200);
        if (oneLine) allExtracts.push(`  - [${role}] ${oneLine}`);
      } catch {
        continue;
      }
    }
    const extracts = allExtracts.slice(-TRANSCRIPT_DUMP_LAST_LINES);

    if (!extracts.length) {
      // ★fix: 抽出 0 件を silent false でなく giveUp として数える。
      // 会話行が本当に 0 なのか、jsonl 形式が変わったのかを気づけるようにする。
      recordGiveUp("precompact: transcript dump 抽出 0 件 (会話行なし)");
      return false;
    }

    // 5000 文字 cap (超過分は切り捨てて "[…]" 付ける)
    let body = extracts.join("\n");
    if (body.length > TRANSCRIPT_DUMP_MAX_CHARS) {
      body = body.slice(0, TRANSCRIPT_DUMP_MAX_CHARS) + "\n  - […truncated by nenrin]";
    }

    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    const header = `\n- ${hhmm} 圧縮直前の transcript 末尾 dump (nenrin fallback / モデルの checkpoint 忘れ対策):\n`;

    try {
      mkdirSync(inboxDir(cwd), { recursive: true });
    } catch {
      /* ignore */
    }
    appendFileSync(inboxPath(cwd, today()), header + body + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function main() {
  try {
    const { session_id, transcript_path, cwd, trigger } = await readHookInput();
    if (!cwd || !session_id) return;

    const state = loadState();
    const s = sessionOf(state, session_id);
    const count = (s.compactCount ?? 0) + 1;
    s.compactCount = count;

    const { tokens, newOffset, newAccumulatedChars } = estimateTokens(
      transcript_path ?? "",
      s.lastReadOffset ?? 0,
      s.lastAccumulatedChars ?? 0,
    );
    s.lastReadOffset = newOffset;
    s.lastAccumulatedChars = newAccumulatedChars;

    // 圧縮の間隔を測る。コンテキスト長も圧縮の設定も環境ごとに違うので、
    // 「現在地を書け」と促す頻度は固定値ではなく実測に合わせる。
    // transcript は追記のみなので、圧縮ごとの差分がその周期の会話量になる。
    if (s.lastCompactTokens !== undefined) {
      const interval = tokens - s.lastCompactTokens;
      if (interval > 0) {
        // 1周期ぶんで置き換えず、直前の観測と平均して均す
        // (1回だけ極端に短い / 長い周期に引きずられないように)
        s.observedCompactInterval = s.observedCompactInterval
          ? Math.round((s.observedCompactInterval + interval) / 2)
          : interval;
      }
    }
    s.lastCompactTokens = tokens;

    // 圧縮をまたぐと推定トークンが落ちるので、次の閾値判定の基準を今の値に寄せる。
    // これをしないと圧縮直後に「まだ閾値に達していない」と誤判定し続ける。
    s.lastCheckpointTokens = tokens;
    s.lastInjectTokens = tokens;
    saveState(state);

    const line =
      `- 圧縮 #${count}  ${stamp()}  ` +
      `契機=${trigger ?? "auto"}  推定${Math.round(tokens / 1000)}K tokens  ` +
      `transcript=\`${transcript_path ?? "unknown"}\``;

    if (!appendCompactRecord(cwd, line)) {
      recordGiveUp("precompact: INBOX へ追記できなかった");
    }

    // v3 fallback: モデルが checkpoint を書き忘れても transcript 末尾を
    // 生 dump しておく。Dreaming がこれを読んで memory 抽出できる。
    if (transcript_path) {
      const dumped = dumpTranscriptToInbox(cwd, transcript_path);
      if (!dumped) {
        // 読めなかった / 抽出 0 件は正常な状況 (INBOX 追記だけ動けば良い)
      }
    }

    // v3: events にも同じ境界を append。DB が無い/開けない環境では黙って
    // v2 の md 追記だけ動く (project ローカル DB は opt-in)。
    try {
      const db = await openDB(cwd);
      const rowid = appendEvent(db, {
        session_id,
        transcript_path: transcript_path ?? "unknown",
        event_type: "compact_boundary",
        content: line,
        occurred_at: Date.now(),
      });
      if (rowid === null) {
        // UNIQUE 衝突 = 既に同じ境界が入っている (二重発火 or resume)。これは正常。
      }
      db.close();
    } catch (e) {
      // DB 側の失敗は v2 の md 追記を邪魔しない。giveUp は JSON 側にだけ記録。
      recordGiveUp("precompact: DB append 失敗 " + String((e as Error)?.message).slice(0, 80));
    }
  } catch {
    recordGiveUp("precompact: 例外");
  }
}

main();
