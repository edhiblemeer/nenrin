#!/usr/bin/env bun
/**
 * nenrin — PERSONA ANCHOR auto re-injection hook (UserPromptSubmit)
 *
 * 長期セッションで判断基準(人格レイヤー)が薄れる前に、cwd の CLAUDE.md 先頭の
 * PERSONA ANCHOR ブロックを定期的に context へ再注入する。
 *
 * Trigger: 前回注入から推定 N トークン(default 60K)の会話が経過したら再注入。
 *   - transcript(.jsonl) の文字量から推定 (chars/3 ≒ tokens の粗い近似)。
 *   - 閾値は env NENRIN_REINJECT_TOKENS で変更可。
 *
 * Safety: 例外時・PERSONA ANCHOR 未導入時は「何も出力せず exit 0」。
 *   → アンカー未設置のプロジェクトには一切影響しない。
 *
 * Portable: 絶対パス非依存。state は ~/.claude/nenrin-state.json。
 */

import { homedir } from "node:os";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const THRESHOLD_TOKENS = parseInt(process.env.NENRIN_REINJECT_TOKENS ?? "60000", 10);
const CHARS_PER_TOKEN = 3; // mixed JP/EN + tool output の粗い近似
const STATE_PATH = join(homedir(), ".claude", "nenrin-state.json");
const ANCHOR_START = /PERSONA ANCHOR/i;
const ANCHOR_END = /\/PERSONA ANCHOR/i;

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    setTimeout(() => resolve(data), 1500); // stdin が来ない環境向けの保険
  });
}

function estimateTokens(transcriptPath: string): number {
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

function extractAnchor(cwd: string): string | null {
  // プロジェクトローカルのみ探索する。親ディレクトリ(..)は辿らない:
  // 親に別目的の CLAUDE.md(例: モノレポ親 / ハブ)があると、その人格を
  // 誤って継承注入してしまう(人格の越境汚染)。人格は自分のプロジェクト内に置く。
  const candidates = [
    join(cwd, "CLAUDE.md"),
    join(cwd, ".claude", "CLAUDE.md"),
  ];
  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue;
      const lines = readFileSync(path, "utf8").split("\n");
      const start = lines.findIndex((l) => ANCHOR_START.test(l));
      if (start === -1) continue;
      let end = lines.findIndex((l, i) => i > start && ANCHOR_END.test(l));
      if (end === -1) {
        const nextH1 = lines.findIndex((l, i) => i > start && /^#\s/.test(l));
        end = nextH1 === -1 ? Math.min(start + 60, lines.length) : nextH1;
      } else {
        end += 1;
      }
      const block = lines.slice(start, end).join("\n").trim();
      if (block) return block;
    } catch {
      continue;
    }
  }
  return null;
}

function loadState(): Record<string, number> {
  try {
    if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  } catch {}
  return {};
}

function saveState(state: Record<string, number>): void {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  } catch {}
}

async function main() {
  try {
    const { session_id, transcript_path, cwd } = JSON.parse((await readStdin()) || "{}");
    if (!session_id || !cwd) return;

    const anchor = extractAnchor(cwd);
    if (!anchor) return; // PERSONA ANCHOR 未導入 → 無影響

    const tokens = estimateTokens(transcript_path ?? "");
    const state = loadState();
    const last = state[session_id] ?? -Infinity;

    // 初回は基準だけ記録（起動直後は CLAUDE.md が既に読まれている前提）
    if (last === -Infinity) {
      state[session_id] = tokens;
      saveState(state);
      return;
    }

    if (tokens - last >= THRESHOLD_TOKENS) {
      state[session_id] = tokens;
      saveState(state);
      // UserPromptSubmit は stdout がそのまま context に追加される
      process.stdout.write(
        `🌳 [nenrin / 約${Math.round(THRESHOLD_TOKENS / 1000)}K tokens経過] ` +
          `判断基準が薄れている可能性があります。以下の PERSONA ANCHOR を読み直し、` +
          `カナリアアイコンの付与を継続してください:\n\n${anchor}\n`
      );
    }
  } catch {
    // 何が起きても黙って正常終了（セッションを壊さない）
  }
}

main();
