#!/usr/bin/env bun
/**
 * nenrin v2 — 現在地の復元 (PostCompact / SessionStart 共用)
 *
 * 圧縮の直後と、セッションの起動時に、INBOX の「現在地」を読み直して context へ戻す。
 *
 * 読み込みを PreCompact ではなく PostCompact に置いているのは、
 * 圧縮前に入れた内容はその圧縮でまとめて要約されてしまうため。
 * 空になった直後に補充するのが正しい順序になる。
 *
 * 使い方:
 *   bun nenrin-restore.ts --mode=compact   圧縮直後。今日の現在地を戻す
 *   bun nenrin-restore.ts --mode=start     起動時。直近の日の現在地を戻す
 *
 * Safety: 現在地がまだ書かれていない場合は「何も出力せず正常終了」。
 *   → v2 を入れただけで何も書いていないプロジェクトには一切影響しない。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readHookInput, recordGiveUp } from "./lib/hookio.ts";
import { readLatestLocation, readLatestLocationAnyDay } from "./lib/inbox.ts";
import { inboxPath, today } from "./lib/paths.ts";
import { openDB, dbPath } from "./lib/db.ts";
import { healthReport } from "./lib/health.ts";

/**
 * v3: nenrin DB から critical/high の memory 上位 N 件を pull して stdout に注入する。
 *
 * 「常時ロードしない」が v3 の中核 idea だが、モデルの自由判断だけに任せると
 * 呼び忘れで形骸化する ── 節目 (圧縮直後・起動時) には自動で薄い注入をする、が
 * 代表 review (2026-07-27) で決まった折衷。全 memory ではなく critical/high の
 * 上位 5 件だけなので context の膨張は限定的。
 *
 * 呼び出し側の compact/start 各 mode の最後に組み込む。DB が無い project では
 * 何も出力せず正常終了 (v2 挙動を壊さない)。
 */
const MEMORY_PULL_LIMIT = 5;

async function pullCriticalMemories(cwd: string): Promise<string | null> {
  try {
    if (!existsSync(dbPath(cwd))) return null;
    const db = await openDB(cwd);
    try {
      const now = Date.now();
      const rows = db
        .prepare(
          `SELECT m.memory_uuid, m.memory_type, m.content, m.importance_level,
                  m.occurred_at,
                  (SELECT GROUP_CONCAT(l.name)
                     FROM memory_labels ml JOIN labels l ON l.id = ml.label_id
                     WHERE ml.memory_uuid = m.memory_uuid AND l.category = 'importance') AS labels
           FROM memories m
           WHERE m.importance_level IN ('critical','high')
             AND m.is_superseded = 0
             AND (m.valid_to IS NULL OR m.valid_to > ?)
           ORDER BY m.occurred_at DESC
           LIMIT ?`,
        )
        .all(now, MEMORY_PULL_LIMIT) as Array<{
        memory_type: string;
        content: string;
        importance_level: string;
        occurred_at: number;
        labels: string | null;
      }>;
      if (!rows.length) return null;
      const lines = rows.map((r) => {
        const d = new Date(r.occurred_at);
        const p = (n: number) => String(n).padStart(2, "0");
        const dstr = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        const labelStr = r.labels ? ` [${r.labels}]` : "";
        return `- [${r.memory_type}/${r.importance_level}]${labelStr} ${r.content} (${dstr})`;
      });
      return (
        `🌳 [nenrin / 記憶] 節目に必ず読み直すべき critical/high 上位 ` +
        `${rows.length} 件 (nenrin.search でさらに深堀り可):\n${lines.join("\n")}\n`
      );
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

type Mode = "compact" | "start";

function parseMode(): Mode {
  const arg = process.argv.find((a) => a.startsWith("--mode="));
  return arg?.slice("--mode=".length) === "start" ? "start" : "compact";
}

async function main() {
  try {
    const { cwd } = await readHookInput();
    if (!cwd) return;

    const mode = parseMode();

    const parts: string[] = [];

    if (mode === "compact") {
      // v4 M2: 圧縮直後は memory 見直しを促す短 reminder を先頭に置く。
      // 圧縮で MCP tool の存在感まで薄れがちなので、まず存在を思い出させる。
      parts.push(
        `🌳 [nenrin / M2 圧縮直後] memory 見直し。` +
          `話題に応じて nenrin.recall_by_topic / nenrin.recall_by_label / ` +
          `nenrin.recall_by_frequency で pull し直してください。\n`,
      );

      // v4 M2: 圧縮で判断基準が要約されて薄れるので CLAUDE.md 本体を再 inject。
      // 3,000 字 hard cap で truncate (context 膨張を抑える)。
      const claudeMd = extractClaudeMd(cwd);
      if (claudeMd) {
        parts.push(`🌳 [nenrin / M2 CLAUDE.md 再 inject]\n\n${claudeMd}\n`);
      }

      // 圧縮直後。今日の分だけを見る。今日まだ何も書いていなければスキップ。
      const block = readLatestLocation(inboxPath(cwd, today()));
      if (block) {
        parts.push(
          `🌳 [nenrin / 圧縮直後] 直前に自分で書いた現在地です。` +
            `圧縮で流れが切れているので、ここから再開してください:\n\n${block}\n`,
        );
      }
    } else {
      // 起動時。今日が無ければ、過去のいちばん新しい日から引く。
      const found = readLatestLocationAnyDay(cwd);
      if (found) {
        const when = found.date === today() ? "今日" : `${found.date}`;
        parts.push(
          `🌳 [nenrin / 起動] ${when}の時点で自分が書いた現在地です。` +
            `続きから始めてください:\n\n${found.block}\n`,
        );
      }
    }

    // v3: DB があれば critical/high の上位 memory を自動注入する。
    // モデルの search 呼び忘れで記憶が形骸化するのを節目で防ぐ (代表 review 起源)。
    const mem = await pullCriticalMemories(cwd);
    if (mem) parts.push(mem);

    // 2026-12-13: 夜の整理が止まっている・MCP が入っていない、を起動時に 1 回だけ知らせる。
    // 動いていれば何も出さない。
    if (mode === "start") {
      const health = healthReport(cwd);
      if (health) parts.push(health);
    }

    if (parts.length) process.stdout.write(parts.join("\n---\n"));
  } catch {
    recordGiveUp("restore: 例外");
  }
}

/**
 * v4 M2: CLAUDE.md 本体を抜き出す。cwd/CLAUDE.md → cwd/.claude/CLAUDE.md の順で探索。
 *
 * 親を辿らない (v1 の PERSONA ANCHOR 探索と同じ規律・人格の越境汚染を防ぐ)。
 * 3,000 字 hard cap で truncate: context 膨張を抑えつつ 判断基準の再固定に足りる長さ。
 * ファイルが無ければ null (呼び出し側で skip)。
 */
const CLAUDE_MD_MAX_CHARS = 3000;

function extractClaudeMd(cwd: string): string | null {
  const candidates = [join(cwd, "CLAUDE.md"), join(cwd, ".claude", "CLAUDE.md")];
  for (const path of candidates) {
    try {
      if (!existsSync(path)) continue;
      const text = readFileSync(path, "utf8");
      if (!text.trim()) continue;
      if (text.length > CLAUDE_MD_MAX_CHARS) {
        return (
          text.slice(0, CLAUDE_MD_MAX_CHARS) +
          `\n\n... (以下 ${text.length - CLAUDE_MD_MAX_CHARS} 字を truncate。` +
          `全文は ${path} を Read してください)`
        );
      }
      return text;
    } catch {
      continue;
    }
  }
  return null;
}

main();
