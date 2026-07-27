/**
 * nenrin v2 — INBOX の読み書き
 *
 * INBOX は 1日1ファイルの Markdown。3つの節を持つ。
 *
 *   ## 現在地      今なにの途中か。モデルが書く。最新が上。上書きしない。
 *   ## ログ        起きたことを随時。訂正も追記で残す。
 *   ## 圧縮の記録  PreCompact が機械的に追記する。人は編集しない。
 *
 * 圧縮をまたいでも減らないことが唯一の役目なので、書式は緩く、
 * 壊れていても落ちないように読む。
 */

import { readFileSync, existsSync, appendFileSync, writeFileSync } from "node:fs";
import { inboxPath, latestInboxPath, ensureInboxDir, today } from "./paths.ts";

export const H_LOCATION = "## 現在地";
export const H_LOG = "## ログ";
export const H_COMPACT = "## 圧縮の記録";

function skeleton(date: string): string {
  return [
    `# ${date}`,
    ``,
    H_LOCATION,
    ``,
    `<!-- nenrin: 最新を上に足す。前のものは消さない。 -->`,
    ``,
    H_LOG,
    ``,
    `<!-- nenrin: 起きたことを随時。訂正は上書きせず「変わった」と書き足す。 -->`,
    ``,
    H_COMPACT,
    ``,
    `<!-- nenrin: PreCompact が機械的に追記する。編集しない。 -->`,
    ``,
  ].join("\n");
}

/** 今日の INBOX が無ければ雛形で作る。作れなければ false。 */
export function ensureInboxFile(cwd: string, date: string = today()): boolean {
  try {
    const path = inboxPath(cwd, date);
    if (existsSync(path)) return true;
    if (!ensureInboxDir(cwd)) return false;
    writeFileSync(path, skeleton(date), "utf8");
    return true;
  } catch {
    return false;
  }
}

/**
 * いちばん新しい「現在地」の記述を返す。
 * 見出し直後の最初の ### ブロックを取る。無ければ null。
 */
export function readLatestLocation(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const lines = readFileSync(filePath, "utf8").split("\n");

    const start = lines.findIndex((l) => l.trim().startsWith(H_LOCATION));
    if (start === -1) return null;

    // 現在地の節の終わり = 次の h2、無ければ末尾
    let sectionEnd = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
    if (sectionEnd === -1) sectionEnd = lines.length;

    const section = lines.slice(start + 1, sectionEnd);
    const firstEntry = section.findIndex((l) => /^###\s/.test(l));
    if (firstEntry === -1) return null;

    let entryEnd = section.findIndex((l, i) => i > firstEntry && /^###\s/.test(l));
    if (entryEnd === -1) entryEnd = section.length;

    const block = section.slice(firstEntry, entryEnd).join("\n").trim();
    return block || null;
  } catch {
    return null;
  }
}

/** 直近の INBOX（今日が無ければ過去のいちばん新しい日）から現在地を読む。 */
export function readLatestLocationAnyDay(
  cwd: string
): { date: string; block: string } | null {
  const path = latestInboxPath(cwd);
  if (!path) return null;
  const block = readLatestLocation(path);
  if (!block) return null;
  const m = path.match(/(\d{4}-\d{2}-\d{2})\.md$/);
  return { date: m?.[1] ?? "", block };
}

/**
 * 「圧縮の記録」に1行追記する。
 *
 * 常にファイル末尾へ追記する（節の途中には挿さない）。読んで書き戻す形にすると、
 * 同じ cwd で複数セッションが同時に走ったときに互いの追記を消し合う。
 * 追記だけなら競合しないので、「圧縮の記録」は最後の節に置く前提とする。
 * 節が無ければ見出しごと作る。ここで失敗しても投げない。
 */
export function appendCompactRecord(cwd: string, line: string): boolean {
  try {
    if (!ensureInboxFile(cwd)) return false;
    const path = inboxPath(cwd);
    const text = readFileSync(path, "utf8");
    if (!text.includes(H_COMPACT)) {
      appendFileSync(path, `\n${H_COMPACT}\n\n${line}\n`, "utf8");
    } else {
      appendFileSync(path, `${line}\n`, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}
