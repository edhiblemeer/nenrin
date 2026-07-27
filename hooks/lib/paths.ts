/**
 * nenrin v2 — 場所の解決
 *
 * INBOX はプロジェクトローカルに置く。v1 の PERSONA ANCHOR 探索と同じ思想で、
 * 親ディレクトリは辿らない。複数のレーンを並行で走らせたとき、
 * 別レーンの現在地が混ざるのを構造的に防ぐため。
 *
 *   <cwd>/.nenrin/inbox/YYYY-MM-DD.md   現在地とログ（人が読む / モデルが書く）
 *   ~/.claude/nenrin-state.json         セッション単位の状態（v1 と共用）
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readdirSync } from "node:fs";

export const STATE_PATH = join(homedir(), ".claude", "nenrin-state.json");

/** ローカル日付を YYYY-MM-DD で返す。UTC ではなく実行環境のローカル日。 */
export function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function inboxDir(cwd: string): string {
  return join(cwd, ".nenrin", "inbox");
}

export function inboxPath(cwd: string, date: string = today()): string {
  return join(inboxDir(cwd), `${date}.md`);
}

/** 書き込み前に .nenrin/inbox を用意する。失敗しても投げない（呼び出し側で握る）。 */
export function ensureInboxDir(cwd: string): boolean {
  try {
    mkdirSync(inboxDir(cwd), { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 直近の INBOX を返す。今日の分が無ければ、日付降順でいちばん新しいものを探す。
 * SessionStart で「昨日の続き」を復元するために使う。
 */
export function latestInboxPath(cwd: string): string | null {
  try {
    const dir = inboxDir(cwd);
    if (!existsSync(dir)) return null;
    const files = readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .reverse();
    return files.length ? join(dir, files[0]!) : null;
  } catch {
    return null;
  }
}
