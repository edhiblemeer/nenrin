#!/usr/bin/env bun
/**
 * nenrin — UserPromptSubmit hook
 *
 * 2つの仕事を持つ。どちらも transcript の量から発火する。
 *
 *   1. PERSONA ANCHOR の再注入 (v1 から)
 *      判断基準が薄れる前に、cwd の CLAUDE.md 先頭のアンカーを読み直させる。
 *      既定 60K トークンごと。env NENRIN_REINJECT_TOKENS。
 *
 *   2. 現在地の書き出しを促す (v2 で追加)
 *      圧縮が来る前に「今なにの途中か」を INBOX へ書かせる。
 *      圧縮が始まってからでは、モデルは考える余地が無い。まだ全部覚えている
 *      うちに自分の言葉で残させるのが、この設計でいちばん効く一手になる。
 *      既定 150K トークンごと。env NENRIN_CHECKPOINT_TOKENS。
 *
 * 判定はどちらも「前回からの増分」で行う。transcript は追記のみで伸び続け、
 * 圧縮しても縮まないため、絶対値では現在のコンテキスト量を表せない。
 *
 * Safety: 例外時・アンカー未導入時は「何も出力せず exit 0」。
 * Portable: 絶対パス非依存。state は ~/.claude/nenrin-state.json。
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { readHookInput, loadState, saveState, sessionOf } from "./lib/hookio.ts";
import { estimateTokens } from "./lib/tokens.ts";
import { today } from "./lib/paths.ts";

const REINJECT_TOKENS = parseInt(process.env.NENRIN_REINJECT_TOKENS ?? "60000", 10);

/**
 * --no-anchor : PERSONA ANCHOR の再注入を行わず、現在地の書き出しだけを担当する。
 *
 * v1 のプラグインを入れたまま v2 を並走させる場合に使う。両方がアンカーを
 * 注入すると二重に出るため、アンカーは片方に任せる。
 */
const NO_ANCHOR = process.argv.includes("--no-anchor");

/** 実測が貯まるまでの暫定値。1M コンテキストを想定して置いている。 */
const CHECKPOINT_FALLBACK = parseInt(process.env.NENRIN_CHECKPOINT_TOKENS ?? "250000", 10);
/** 1周期あたり何回 書かせるか。3 なら最後の1回が周期の 2/3 あたりに来る。 */
const CHECKPOINTS_PER_CYCLE = parseInt(process.env.NENRIN_CHECKPOINTS_PER_CYCLE ?? "3", 10);
/** 促しすぎを防ぐ下限。 */
const CHECKPOINT_FLOOR = 60000;

/**
 * 現在地を書かせる間隔を決める。
 *
 * 固定値にすると必ずどこかで外れる。コンテキスト長も圧縮の設定も環境ごとに違い、
 * 同じ 1 周期でも短い日と長い日がある。そこで実際の圧縮間隔を観測し、
 * その 1/CHECKPOINTS_PER_CYCLE を間隔にする。
 * env で明示されていればそれを優先する（実測より人の指定を上に置く）。
 */
function checkpointThreshold(observedInterval?: number): number {
  if (process.env.NENRIN_CHECKPOINT_TOKENS) return CHECKPOINT_FALLBACK;
  if (!observedInterval || observedInterval <= 0) return CHECKPOINT_FALLBACK;
  return Math.max(Math.round(observedInterval / CHECKPOINTS_PER_CYCLE), CHECKPOINT_FLOOR);
}

const ANCHOR_START = /PERSONA ANCHOR/i;
const ANCHOR_END = /\/PERSONA ANCHOR/i;

function extractAnchor(cwd: string): string | null {
  // プロジェクトローカルのみ探索する。親ディレクトリ(..)は辿らない:
  // 親に別目的の CLAUDE.md(例: モノレポ親 / ハブ)があると、その人格を
  // 誤って継承注入してしまう(人格の越境汚染)。人格は自分のプロジェクト内に置く。
  const candidates = [join(cwd, "CLAUDE.md"), join(cwd, ".claude", "CLAUDE.md")];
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

function checkpointPrompt(threshold: number): string {
  const path = `.nenrin/inbox/${today()}.md`;
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;

  // v2 refine: 前回圧縮 ~ 今 の間で "決まったこと" を書かせる。
  // 「いま何の途中か」だけでは失われる情報 (数値・訂正・新規決定) が多いという
  // 代表 review (2026-07-27) を反映。
  return (
    `🌳 [nenrin / 約${Math.round(threshold / 1000)}K tokens経過] ` +
    `圧縮が近づいています。前回の圧縮から今までの間に **新たに決まったこと** を ` +
    `\`${path}\` の「## 現在地」の先頭へ追記してください` +
    `（既にある記述は消さず、上に足す。ファイルが無ければ作る）。\n\n` +
    `### ${hhmm}\n` +
    `- 新しいルール: (運用規律・約束事があれば・無ければ「なし」)\n` +
    `- 新しい事実: (状態変化・訂正・supersedes すべき旧記憶があれば)\n` +
    `- 新しい数値: (KPI・金額・比率など具体値があれば)\n` +
    `- いま何の途中か: (作業の流れ)\n` +
    `- 次の一手: \n\n` +
    `読み手は「圧縮で流れを失った直後の自分」です。` +
    `略語や文脈に頼った省略は通じません。固有名詞は省略せずに書いてください。\n` +
    `「無ければ 無し」でよいので各項目を埋めて、圧縮で消えたら困るものだけ残してください。\n`
  );
}

async function main() {
  try {
    const { session_id, transcript_path, cwd } = await readHookInput();
    if (!session_id || !cwd) return;

    const state = loadState();
    const s = sessionOf(state, session_id);
    const { tokens, newOffset, newAccumulatedChars } = estimateTokens(
      transcript_path ?? "",
      s.lastReadOffset ?? 0,
      s.lastAccumulatedChars ?? 0,
    );
    s.lastReadOffset = newOffset;
    s.lastAccumulatedChars = newAccumulatedChars;

    // 初回は基準だけ記録（起動直後は CLAUDE.md が既に読まれている前提）
    if (s.lastInjectTokens === undefined) {
      s.lastInjectTokens = tokens;
      s.lastCheckpointTokens = tokens;
      saveState(state);
      return;
    }
    s.lastCheckpointTokens ??= tokens;

    // cap 切替 (v3.1 α) や transcript truncate/rotate で tokens が前回より減った
    // ケースの guard: 前回基準が高すぎて負の差になる。振り直して次の増分から測る。
    // 1 turn miss は許容 (害は checkpoint / inject が 1 回 skip されるだけ)。
    // boss review 助言 (2026-07-27) の切替時 lastCheckpointTokens 振り直し反映。
    if (tokens < (s.lastCheckpointTokens ?? 0)) s.lastCheckpointTokens = tokens;
    if (tokens < (s.lastInjectTokens ?? 0)) s.lastInjectTokens = tokens;

    const out: string[] = [];

    // 1) 現在地の書き出し（先に促す。圧縮が近い方が急ぐため）
    const cpThreshold = checkpointThreshold(s.observedCompactInterval);
    if (tokens - (s.lastCheckpointTokens ?? 0) >= cpThreshold) {
      s.lastCheckpointTokens = tokens;
      out.push(checkpointPrompt(cpThreshold));
    }

    // 2) PERSONA ANCHOR の再注入
    if (!NO_ANCHOR && tokens - (s.lastInjectTokens ?? 0) >= REINJECT_TOKENS) {
      const anchor = extractAnchor(cwd);
      if (anchor) {
        s.lastInjectTokens = tokens;
        out.push(
          `🌳 [nenrin / 約${Math.round(REINJECT_TOKENS / 1000)}K tokens経過] ` +
            `判断基準が薄れている可能性があります。以下の PERSONA ANCHOR を読み直し、` +
            `カナリアアイコンの付与を継続してください:\n\n${anchor}\n`
        );
      } else {
        // アンカー未導入。基準だけ進めて、以後も静かにしておく。
        s.lastInjectTokens = tokens;
      }
    }

    if (out.length) {
      saveState(state);
      // UserPromptSubmit は stdout がそのまま context に追加される
      process.stdout.write(out.join("\n---\n\n"));
    } else {
      saveState(state);
    }
  } catch {
    // 何が起きても黙って正常終了（セッションを壊さない）
  }
}

main();
