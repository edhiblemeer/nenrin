/**
 * nenrin — 起動時の点検 (2026-12-13)
 *
 * ## なぜ
 * 2026-12-12 に各席へ聞いて回って分かった 2 つの穴:
 *   - 夜の整理 (distill) が 8/22〜12/11 の間、毎晩「開始」と書いて黙って止まっていた。
 *     エラーはどこにも出ず、誰も気づけなかった。
 *   - 記憶を引く MCP の道具が、席によっては一度も入っていなかった
 *     (hook だけ入って、.mcp.json の登録が無い)。
 * どちらも「動いていない」ことが本人に見えない。起動の度に 1 回だけ点検して、
 * 止まっている時だけ知らせる。動いていれば何も出さない。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DAY = 24 * 60 * 60 * 1000;
/** 夜の整理は毎晩。2 晩続けて走っていなければ止まっていると見る */
const DISTILL_STALE_MS = 2 * DAY + 2 * 60 * 60 * 1000;

function readJson(path: string): any {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return null;
  }
}

/** ログの行頭 "YYYY-MM-DD HH:MM:SS" を ms に */
function lineTime(line: string): number | null {
  const m = line.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!).getTime();
}

const fmt = (ms: number) => {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 夜の整理: distill_run.log の最後の「実行 … rc=0」がいつか */
export function checkDistill(cwd: string, now = Date.now()): string | null {
  const dir = join(cwd, ".nenrin");
  if (!existsSync(join(dir, "nenrin.db"))) return null; // v3 を入れていない席は対象外
  const log = join(dir, "distill_run.log");
  if (!existsSync(log)) {
    return (
      `⚠️ 夜の整理 (distill) の記録がありません。定時に入っていない可能性があります。` +
      ` scripts/nenrin_distill_run.sh を毎晩走らせる設定を確かめてください (README「夜の整理」)。`
    );
  }
  const lines = readFileSync(log, "utf-8").split(/\r?\n/).filter((l) => l.trim());
  let lastOk: number | null = null;
  let lastStart: number | null = null;
  for (const l of lines) {
    const t = lineTime(l);
    if (t === null) continue;
    if (/実行/.test(l) && /rc=0/.test(l)) lastOk = t;
    if (/開始/.test(l)) lastStart = t;
  }
  if (lastOk !== null && now - lastOk < DISTILL_STALE_MS) return null;
  const since = lastOk !== null ? `最後に終わったのは ${fmt(lastOk)}` : "一度も最後まで終わっていません";
  const started =
    lastStart !== null && (lastOk === null || lastStart > lastOk)
      ? `（${fmt(lastStart)} に「開始」だけ書いて止まっています）`
      : "";
  return (
    `⚠️ 夜の整理 (distill) が止まっています。${since}${started}。` +
    ` ${log} の最後の数行を読み、手で 1 回 scripts/nenrin_distill_run.sh を走らせて原因を確かめてください。`
  );
}

/** 記憶を引く MCP の道具が、この席で使える形に登録されているか */
export function checkMcp(cwd: string): string | null {
  if (!existsSync(join(cwd, ".nenrin", "nenrin.db"))) return null;

  // (a) ユーザー側の登録 (claude mcp add -s user / -s local)
  const userCfg = readJson(join(homedir(), ".claude.json"));
  if (userCfg?.mcpServers?.nenrin) return null;
  const projects = userCfg?.projects ?? {};
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
  for (const [k, v] of Object.entries<any>(projects)) {
    if (norm(k) === norm(cwd) && v?.mcpServers?.nenrin) return null;
  }

  // (b) プロジェクトの .mcp.json + 有効化
  const mcpJson = readJson(join(cwd, ".mcp.json"));
  const inMcpJson = !!mcpJson?.mcpServers?.nenrin;
  if (inMcpJson) {
    for (const f of ["settings.local.json", "settings.json"]) {
      const s = readJson(join(cwd, ".claude", f));
      if (!s) continue;
      if (s.enableAllProjectMcpServers === true) return null;
      if (Array.isArray(s.enabledMcpjsonServers) && s.enabledMcpjsonServers.includes("nenrin")) return null;
    }
    return (
      `⚠️ 記憶を引く道具 (nenrin.search など) が有効になっていません。` +
      ` .mcp.json に nenrin はありますが、.claude/settings.local.json に ` +
      `{"enabledMcpjsonServers": ["nenrin"]} が無いため、道具の一覧に出ません。`
    );
  }
  return (
    `⚠️ 記憶を引く道具 (nenrin.search など) がこの席に登録されていません。` +
    ` 記憶は溜まっていますが、自分からは引けません。README「MCP の登録」の手順で` +
    ` .mcp.json と enabledMcpjsonServers を入れてください。`
  );
}

/** 起動時に出す点検の結果。全部通れば null */
export function healthReport(cwd: string): string | null {
  const out: string[] = [];
  for (const f of [checkDistill, checkMcp]) {
    try {
      const w = f(cwd);
      if (w) out.push(w);
    } catch {
      /* 点検の失敗でセッションを壊さない */
    }
  }
  if (!out.length) return null;
  return `🌳 [nenrin / 点検] 年輪の一部が動いていません:\n${out.map((l) => `- ${l}`).join("\n")}\n`;
}
