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

    // 圧縮をまたぐと推定トークンが落ちるので、次の閾値判定の基準を今の値に寄せる。
    // これをしないと圧縮直後に「まだ閾値に達していない」と誤判定し続ける。
    const tokens = estimateTokens(transcript_path ?? "");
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
  } catch {
    recordGiveUp("precompact: 例外");
  }
}

main();
