/**
 * nenrin v2 — transcript からのトークン量推定
 *
 * v1 の nenrin-reinject.ts にあった実装をそのまま切り出したもの。
 * 挙動は変えていない（v1 の閾値判定が変わらないようにするため）。
 *
 * v3.1 β (2026-07-27 boss 助言): incremental read。前回読んだ byte offset と
 * 累積 chars を state で持ち、追記された分だけ読んで前回累積に足す。file が
 * truncate/rotate された場合 (今回 size < 前回 offset) のみ full-read fallback。
 * 意味論は「累積」のまま (増分判定で使う限り絶対値精度は要らない)、O(new bytes)
 * になるため大 transcript (1.44GB 級) で毎回 full-read していた perf を回復する。
 */

import {
  readFileSync,
  existsSync,
  statSync,
  openSync,
  readSync,
  closeSync,
} from "node:fs";

const CHARS_PER_TOKEN = 3; // 日本語 / 英語混在 + tool 出力 の粗い近似

/**
 * tool_use の巨大 引数 (Bash の script 全文・Read の巨大 file 内容など) を丸ごと
 * 積むと、絶対値が跳ね上がって threshold 判定の意味が薄れる。part.content は
 * 1 部分あたり 5000 chars で cap する。増分ベース判定なので絶対値精度は要らない。
 * boss review (2026-07-27) の副産物 α 対応。
 */
const PART_CONTENT_MAX = 5000;

/**
 * chunk / 全 file から content 文字数を積む pure helper。
 * jsonl 前提 (1 行 1 JSON)、parse fail 行は line.length を代入して数だけ確保する。
 * byte offset 途中で切れた multi-byte 化け行も parse fail 経路で吸収される
 * (1 行分の noise は増分ベースで無害)。
 */
function accumulateChars(raw: string): number {
  let chars = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const content = (obj.message ?? obj)?.content;
      if (typeof content === "string") chars += content.length;
      else if (Array.isArray(content)) {
        for (const part of content) {
          if (typeof part === "string") chars += part.length;
          else if (part?.text) chars += String(part.text).length;
          else if (part?.content) {
            const s = JSON.stringify(part.content);
            chars += Math.min(s.length, PART_CONTENT_MAX);
          }
        }
      }
    } catch {
      chars += line.length;
    }
  }
  return chars;
}

/**
 * transcript file から累積 tokens を推定する。
 *
 * これは「transcript の累積 tokens」であって、Claude 側の現状 context window
 * 消費とは違う。transcript は追記のみで縮まず、圧縮で discard されたぶんも
 * 含んでいるため、絶対値としては 実測 (usage API の値) の数十〜数百倍になる。
 *
 * 呼び出し側は `tokens - lastCheckpointTokens` の増分で判定する前提。増分ベース
 * で使う限り、絶対値がずれていても threshold 判定は機能する。
 *
 * incremental (v3.1 β): prevOffset / prevAccumulatedChars を渡すと差分だけ読む。
 * truncate/rotate (今回 size < prev offset) は full-read fallback。default (0, 0)
 * を渡すと初回 full-read と等価。
 */
export function estimateTokens(
  transcriptPath: string,
  prevOffset: number = 0,
  prevAccumulatedChars: number = 0,
): { tokens: number; newOffset: number; newAccumulatedChars: number } {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) {
      return { tokens: 0, newOffset: 0, newAccumulatedChars: 0 };
    }
    const size = statSync(transcriptPath).size;

    // truncate / rotate 検知: 今回 size < prev offset なら state を捨てて fresh read
    if (size < prevOffset) {
      const raw = readFileSync(transcriptPath, "utf8");
      const chars = accumulateChars(raw);
      return {
        tokens: Math.floor(chars / CHARS_PER_TOKEN),
        newOffset: size,
        newAccumulatedChars: chars,
      };
    }

    // 変化なし (同じ turn の複数 hook が呼ぶケース等)
    if (size === prevOffset) {
      return {
        tokens: Math.floor(prevAccumulatedChars / CHARS_PER_TOKEN),
        newOffset: prevOffset,
        newAccumulatedChars: prevAccumulatedChars,
      };
    }

    // 前回位置から追記分だけ読む (O(new bytes))
    const fd = openSync(transcriptPath, "r");
    try {
      const bufferSize = size - prevOffset;
      const buffer = Buffer.alloc(bufferSize);
      readSync(fd, buffer, 0, bufferSize, prevOffset);
      const chunk = buffer.toString("utf8");
      const added = accumulateChars(chunk);
      const newAccumulated = prevAccumulatedChars + added;
      return {
        tokens: Math.floor(newAccumulated / CHARS_PER_TOKEN),
        newOffset: size,
        newAccumulatedChars: newAccumulated,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { tokens: 0, newOffset: prevOffset, newAccumulatedChars: prevAccumulatedChars };
  }
}
