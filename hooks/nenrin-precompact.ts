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

import { readHookInput, loadState, saveState, sessionOf, recordGiveUp } from "./lib/hookio.ts";
import { appendCompactRecord } from "./lib/inbox.ts";
import { estimateTokens } from "./lib/tokens.ts";
import { openDB, appendEvent } from "./lib/db.ts";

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

    const tokens = estimateTokens(transcript_path ?? "");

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
