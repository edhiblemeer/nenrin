/**
 * nenrin v2 — transcript からのトークン量推定
 *
 * v1 の nenrin-reinject.ts にあった実装をそのまま切り出したもの。
 * 挙動は変えていない（v1 の閾値判定が変わらないようにするため）。
 */

import { readFileSync, existsSync } from "node:fs";

const CHARS_PER_TOKEN = 3; // 日本語 / 英語混在 + tool 出力 の粗い近似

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
            else if (part?.content) chars += JSON.stringify(part.content).length;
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
