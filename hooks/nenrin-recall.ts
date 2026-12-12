#!/usr/bin/env bun
/**
 * nenrin — UserPromptSubmit hook: 名前が出たら年輪を引く
 *
 * ## なぜ (2026-11-21 代表と白石)
 *
 * CLAUDE.md には「以前の約束を扱う時は recall_by_topic」等の引く決めがあるが、
 * どれも「自分で気づいて引く」前提で、仕組みにはなっていなかった
 * (秘書の席・九条の席を見て確認)。仕組みで差し込まれる現在地や検問は毎回効くのに、
 * 引く側だけ人の注意に頼っていた → DB に移しても「読まれない倉庫」になる。
 *
 * 代表「保険としてあった方がいい」「推奨で進めて」(11/21 21:55):
 *   - 名前 (会社・人・案件) に当たった時だけ
 *   - 出すのは 3 件まで・1 件 1 行
 *
 * ## 作り
 *
 * - 入ってきた文から、Discord / LINE の送り主の札 (誰から来たか) を外す。
 *   札の名前で毎回当たると雑音になるため。
 * - entities の名前から「呼ばれ方」を作る (株式会社を外す・人は姓だけ 等)。
 *   記憶には「山田太郎」、便には「山田さん」と書かれるので、全名一致では当たらない。
 * - 当たった名前の記憶を、重要度 → 新しい順に 3 件。
 * - 同じセッションで一度出した記憶は二度出さない (毎ターン同じ物が出る雑音を防ぐ)。
 *
 * Safety: 例外時・DB 無し時は何も出さず exit 0 (セッションを壊さない)。
 * DB はその席の cwd/.nenrin/nenrin.db だけを読む = 他の席の記憶は出ない。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readHookInput, loadState, saveState, sessionOf, recordGiveUp } from "./lib/hookio.ts";
import { dbPath } from "./lib/db.ts";

const MAX_HITS = 3;
const MAX_LINE = 100;

/** 呼ばれ方にしても意味の無い語。
 *  席ごとに毎回出る名前（自分・代表の実名など）は公開の台本に書かず、
 *  その席の .nenrin/recall_stop.txt に 1 行 1 語で置く (2026-12-12)。 */
const STOP = new Set([
  "代表",
  "株式会社", "合同会社", "有限会社", "さん", "様", "先生",
  "nenrin", "年輪", "Discord", "LINE", "Gmail", "Box",
]);

/** 送り主の札を外す: [Discord→bridge] [ch:#..] 名前(id:..): / [LINE]［..］名前 HH:MM */
export function stripHeaders(text: string): string {
  return text
    .replace(/<channel[^>]*>/g, "")
    .replace(/<\/channel>/g, "")
    .replace(/\[Discord→bridge\]\s*\[ch:[^\]]*\]\s*[^:\n]*\(id:\d+\):/g, "")
    .replace(/\[LINE\]［[^］]*］\S*\s+\d{1,2}:\d{2}/g, "");
}

const isCJK = (s: string) => /[぀-ヿ㐀-鿿]/.test(s);

/** 1 つの名前から、便の中で使われそうな呼ばれ方を作る */
export function aliasesOf(name: string, type: string): string[] {
  const out = new Set<string>();
  const base = name
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/株式会社|合同会社|有限会社|一般社団法人/g, "")
    .replace(/様|さん|先生/g, "")
    .trim();
  const nospace = base.replace(/[\s　]+/g, "");
  if (nospace) out.add(nospace);
  if (type === "person") {
    const parts = base.split(/[\s　]+/).filter(Boolean);
    if (parts.length >= 2) out.add(parts[0]!);
    else if (isCJK(nospace) && nospace.length >= 3) out.add(nospace.slice(0, 2));
  }
  // 「ACME Service 売却」→「ACME」のように先頭の英字語も
  const head = base.match(/^[A-Za-z][A-Za-z0-9+\-]{2,}/);
  if (head) out.add(head[0]);
  return [...out].filter((a) => {
    if (STOP.has(a)) return false;
    if (isCJK(a)) return a.length >= 2;
    return a.length >= 3;
  });
}

type Row = {
  memory_uuid: string;
  content: string;
  memory_type: string;
  importance_level: string;
  occurred_at: number;
};

const bucket = (r: Row) => (r.importance_level === "critical" || r.importance_level === "high" ? 0 : 1);

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export async function recall(cwd: string, prompt: string, seen: Set<string>) {
  const path = dbPath(cwd);
  if (!existsSync(path)) return null;
  const stopFile = join(dirname(path), "recall_stop.txt");
  if (existsSync(stopFile)) {
    for (const w of readFileSync(stopFile, "utf-8").split(/\r?\n/)) {
      const t = w.trim();
      if (t && !t.startsWith("#")) STOP.add(t);
    }
  }
  const { Database } = await import("bun:sqlite");
  const db = new Database(path, { readonly: true });
  try {
    const body = stripHeaders(prompt);
    if (!body.trim()) return null;
    const bodyLower = body.toLowerCase();

    const ents = db
      .query("SELECT DISTINCT entity_type, canonical_name, raw_name FROM entities")
      .all() as { entity_type: string; canonical_name: string; raw_name: string }[];

    // 当たった canonical_name → 当たった呼ばれ方 (長いものを優先して覚える)
    const hit = new Map<string, string>();
    for (const e of ents) {
      for (const n of [e.canonical_name, e.raw_name]) {
        for (const a of aliasesOf(n, e.entity_type)) {
          const found = isCJK(a) ? body.includes(a) : bodyLower.includes(a.toLowerCase());
          if (!found) continue;
          const prev = hit.get(e.canonical_name);
          if (!prev || a.length > prev.length) hit.set(e.canonical_name, a);
        }
      }
    }
    // 2026-12-13: 見出し (topic) でも引く。
    // 名前だけだと「Playwright を使え」のような道具・手順の決めに当たらず、
    // 記録があるのに代表に 2 回言わせた (12/10 統括の席)。見出しの語が文に出たら引く。
    // 2 文字の見出し (「広告」等) は毎回当たって雑音になるので、3 文字以上だけ。
    const topicHit = new Set<string>();
    try {
      const topics = db.query("SELECT DISTINCT topic FROM topics WHERE topic IS NOT NULL AND topic <> ''")
        .all() as { topic: string }[];
      for (const { topic } of topics) {
        const t = topic.trim();
        if (t.length < 3 || STOP.has(t)) continue;
        const found = isCJK(t) ? body.includes(t) : bodyLower.includes(t.toLowerCase());
        if (found) topicHit.add(t);
      }
    } catch {
      /* topics 表の無い古い DB では名前だけで引く */
    }
    if (hit.size === 0 && topicHit.size === 0) return null;

    const now = Date.now();
    const names = [...hit.keys()];
    const rows: Row[] = [];
    if (names.length) {
      const ph = names.map(() => "?").join(",");
      rows.push(...(db
        .query(
          `SELECT DISTINCT m.memory_uuid, m.content, m.memory_type, m.importance_level, m.occurred_at
             FROM memories m JOIN entities e ON e.memory_uuid = m.memory_uuid
            WHERE e.canonical_name IN (${ph})
              AND m.is_superseded = 0
              AND (m.valid_to IS NULL OR m.valid_to > ?)`,
        )
        .all(...names, now) as Row[]));
    }
    if (topicHit.size) {
      const ts = [...topicHit];
      const ph = ts.map(() => "?").join(",");
      const have = new Set(rows.map((r) => r.memory_uuid));
      for (const r of db
        .query(
          `SELECT DISTINCT m.memory_uuid, m.content, m.memory_type, m.importance_level, m.occurred_at
             FROM memories m JOIN topics t ON t.memory_uuid = m.memory_uuid
            WHERE t.topic IN (${ph})
              AND m.is_superseded = 0
              AND (m.valid_to IS NULL OR m.valid_to > ?)`,
        )
        .all(...ts, now) as Row[]) {
        if (!have.has(r.memory_uuid)) rows.push(r);
      }
      for (const t of ts) if (![...hit.values()].includes(t)) hit.set(`topic:${t}`, t);
    }

    const picked = rows
      .filter((r) => !seen.has(r.memory_uuid))
      .sort(
        (a, b) =>
          // 重い (critical/high) か軽いかの 2 段だけ見て、あとは新しい順。
          // 重要度だけで並べると 9 月の古い critical が毎回先に出て、今の話が埋もれる (実測)
          bucket(a) - bucket(b) || b.occurred_at - a.occurred_at,
      )
      .slice(0, MAX_HITS);
    if (picked.length === 0) return null;

    const keys = [...new Set(hit.values())].slice(0, 5).map((k) => `「${k}」`).join("");
    const lines = picked.map((r) => {
      const one = r.content.replace(/\s+/g, " ").trim();
      const cut = one.length > MAX_LINE ? one.slice(0, MAX_LINE) + "…" : one;
      return `- ${fmtDate(r.occurred_at)} [${r.memory_type}/${r.importance_level}] ${cut}`;
    });
    return {
      text:
        `🌳 [年輪 / 名前・見出しで引いた分] ${keys} に当たった記憶です（古い可能性あり・今の事実と食い違えば今を優先）:\n` +
        lines.join("\n") +
        "\n",
      uuids: picked.map((r) => r.memory_uuid),
    };
  } finally {
    db.close();
  }
}

async function main() {
  try {
    const input = await readHookInput();
    const { session_id, cwd } = input;
    const prompt = typeof input.prompt === "string" ? input.prompt : "";
    if (!session_id || !cwd || !prompt) return;

    const state = loadState();
    const s = sessionOf(state, session_id) as Record<string, unknown>;
    const seen = new Set<string>((s.recalledUuids as string[] | undefined) ?? []);

    const r = await recall(cwd, prompt, seen);
    if (!r) return;
    process.stdout.write(r.text);
    s.recalledUuids = [...seen, ...r.uuids].slice(-300);
    saveState(state);
  } catch (e) {
    recordGiveUp(`recall: ${String((e as Error)?.message ?? e)}`);
  }
}

if (import.meta.main) main();
