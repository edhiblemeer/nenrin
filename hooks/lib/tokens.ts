/**
 * nenrin v2 — transcript からのトークン量推定
 *
 * v1 の nenrin-reinject.ts にあった実装をそのまま切り出したもの。
 * 挙動は変えていない（v1 の閾値判定が変わらないようにするため）。
 */

import { readFileSync, existsSync } from "node:fs";

const CHARS_PER_TOKEN = 3; // 日本語 / 英語混在 + tool 出力 の粗い近似

/**
 * tool_use の巨大 引数 (Bash の script 全文・Read の巨大 file 内容など) を丸ごと
 * 積むと、絶対値が跳ね上がって threshold 判定の意味が薄れる。part.content は
 * 1 部分あたり 5000 chars で cap する。増分ベース判定なので絶対値精度は要らない。
 * boss review (2026-07-27) の副産物 α 対応。
 */
const PART_CONTENT_MAX = 5000;

/**
 * transcript file 全行から content 文字数を積んで CHARS_PER_TOKEN で割る。
 *
 * これは「transcript の累積 tokens」であって、Claude 側の現状 context window
 * 消費とは違う。transcript は追記のみで縮まず、圧縮で discard されたぶんも
 * 含んでいるため、絶対値としては 実測 (usage API の値) の数十〜数百倍になる。
 *
 * 呼び出し側は `tokens - lastCheckpointTokens` の増分で判定する前提。増分ベース
 * で使う限り、絶対値がずれていても threshold 判定は機能する。
 */
export function estimateTokens(transcriptPath: string): number {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return 0;
    const raw = readFileSync(transcriptPath, "utf8");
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
    return Math.floor(chars / CHARS_PER_TOKEN);
  } catch {
    return 0;
  }
}
