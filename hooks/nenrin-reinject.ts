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

import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import { readHookInput, loadState, saveState, sessionOf } from "./lib/hookio.ts";
import type { SessionState } from "./lib/hookio.ts";
import { estimateTokens } from "./lib/tokens.ts";
import { today, inboxPath, inboxDir } from "./lib/paths.ts";
import { openDB, dbPath } from "./lib/db.ts";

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
 * v4 M3: 何 turn ごとに memory 見直し reminder を出すか。env で調整可。
 * 2026-07-31: 80 → 40 に変更 (代表 directive)。80 は Opus 5 / 1M context の compact 発火想定
 * (200-400 turn) から逆算した値だったが、実地では 1 セッションで 80 turn に到達する前に
 * 話題が入れ替わることが多く、間隔として長すぎた。
 */
const TURN_REMINDER_INTERVAL = parseInt(process.env.NENRIN_TURN_REMINDER ?? "40", 10);
/** v4 M1: 初回 auto-load で 頻度上位 何件 pull するか。 */
const M1_TOP_FREQ = 10;
/** v4 M1: 初回 auto-load で 併せて pull する label 名。 */
const M1_LABELS = ["permanent", "decision"] as const;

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

function checkpointPrompt(threshold: number, cwd: string): string {
  // ★2026-08-02 修正 (issue #8・タステックの指摘)★
  //
  //   旧: const path = `.nenrin/inbox/${today()}.md`;   ← ★相対パス★
  //
  //   「どこ基準か」が書いていないので、受け取った側は自分の作業フォルダを
  //   知っている前提で解釈することになる。タステックは正しく書けたが、
  //   ★それは自分の cwd を知っていたから★ であって、合図が示していたわけではない。
  //
  //   hook は cwd を受け取っているので、★絶対パスで出せる。★
  //   複数レーンが同じ機械で動く環境では、相対だと どこに書くか判断が要る。
  //   表示用に / へ正規化する。Windows の \ は Markdown で escape 文字に見え、
  //   受け取った側が貼り直す時に壊れることがある (人が読む文字列なので / が安全)。
  const path = inboxPath(cwd).split("\\").join("/");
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
    `- ★今日 扱った対象★: (誰に・何を・いくらで。★会社名 / 商材 / 金額 / 場所 を固有名詞で★)\n` +
    `- 新しいルール: (運用規律・約束事があれば・無ければ「なし」)\n` +
    `- 新しい事実: (状態変化・訂正・supersedes すべき旧記憶があれば)\n` +
    `- 新しい数値: (KPI・金額・比率など具体値があれば)\n` +
    `- いま何の途中か: (作業の流れ)\n` +
    `- 次の一手: \n\n` +
    `読み手は「圧縮で流れを失った直後の自分」です。` +
    `略語や文脈に頼った省略は通じません。固有名詞は省略せずに書いてください。\n` +
    `「無ければ 無し」でよいので各項目を埋めて、圧縮で消えたら困るものだけ残してください。\n\n` +
    // ★2026-08-02 追加★ 「対象」の枠を先頭に置いた理由を、書く側に伝える。
    //   実測 (全レーン): boss 8本中「事業」0本 / 秘書 56本中「顧客」「売上」0本 /
    //   tasteck 84本中「軽貨物」0本 (その日 20 通とも軽貨物の会社に送っている)。
    //   ★8 本でも 84 本でも同じ穴。本数の問題ではない。★
    //   boss:「やり方は毎日 失敗するので刻まれます。対象は失敗しないので刻まれません」
    //   実害: boss が tasteck に軽貨物 44 社を集めさせ、代表に止められた
    //        (軽貨物は boost の担当)。★会社境界を間違えた★。
    //        そして boss の 8 本のうち唯一「対象」が入っている 1 本が
    //        「会社境界を認識していなかった」で、その通りに間違えた。
    `★「今日 扱った対象」を先頭に置いています。★ ` +
    `記録は放っておくと「やり方」ばかりになります` +
    `（やり方は毎日 失敗するので書かれ、対象は失敗しないので書かれないため）。\n` +
    `ですが後で判断に要るのは「誰に何を売っているか」の方です。` +
    `うまくいっている取引先・商材・金額こそ、固有名詞で 1 行 残してください。\n`
  );
}

/**
 * ★2026-08-02 追加★ 最後に dreaming が走った日を見て、古ければ 1 行出す。
 *
 * ★なぜ「登録の有無」でなく「最後に走った日」を見るか★ (boss 提案):
 *
 *   2026-08-02 に Task Scheduler の dreaming 登録が消えていたことが分かった。
 *   ★6 日 誰も気づかなかった。★ boss の memory には 7/27 の時点で
 *   「PC が落ちたら二度と戻らない」と boss 自身が書いてあった。落ちて、戻していなかった。
 *
 *   だが「登録の有無」を検査するのは向きが違う:
 *     ・登録があっても走っていないことがある
 *       (実測: 再登録した dreaming_2200 は State=Ready なのに LastRunTime=1999年)
 *     ・登録が無くても手で走っていることがある
 *       (実測: 各レーンに 8/1・8/2 の batch がある。代表が直接声をかけていた)
 *
 *   ★どちらも「登録」からは分からない。結果 (最後に走った日) を見れば両方分かる。★
 *
 *   走っていれば何も出さない。静かなのが正常。
 */
const STALE_DREAM_DAYS = parseInt(process.env.NENRIN_STALE_DREAM_DAYS ?? "2", 10);

/**
 * ★2026-08-02 追加★ 紙が伸びたら「記憶にしてください」と促す。
 *
 * ★なぜ紙の量で見るか★ (代表 2026-08-02 19:45):
 *   「ドリーミング作業ってさ、1日一回でも、コンパクト回数でもなく
 *     テキスト量や紙の量によって自発的にやった方が良くない?
 *     ★じゃないと1日の途中でも必要になる★」
 *
 *   dreaming は SessionStart でしか走らない = ★1 日の途中で書いた分が入らない。★
 *
 *   実測 (同日 19:47・秘書の席):
 *     今日の紙        27,996 bytes
 *     記憶に入った分  11,259 bytes
 *     ★差 16,737 bytes が まだ記憶になっていない★
 *
 *   秘書は 8/1 に 8 ブロック書いたが、記憶になったのは翌日だった。
 *   その間「記憶に無い」が何度も起きている。
 *
 * ★なぜ transcript の量でなく紙 (inbox) の量か★:
 *   dreaming が読むのは紙であって transcript ではない。
 *   transcript が伸びても紙に書いていなければ、走らせても何も入らない。
 *   ⇒ 「入るものが在る」ことを条件にする。
 *
 * ★促すだけで、走らせない★:
 *   dreaming は AI が中身を読んで分類する必要があり、hook からは実行できない。
 *   hook にできるのは「今 走らせる価値がある」と伝えるところまで。
 */
const DREAM_PAPER_BYTES = parseInt(process.env.NENRIN_DREAM_PAPER_BYTES ?? "8000", 10);

/** 溜まっている限り鳴らすが、毎回は煩い。この turn 数だけ間を空ける。 */
const DREAM_PROMPT_EVERY_TURNS = parseInt(
  process.env.NENRIN_DREAM_PROMPT_EVERY_TURNS ?? "10",
  10,
);

/**
 * ★未記入 — 紙に書いたが、まだ記憶になっていない量★
 *
 * 紙の大きさから「どこまで読んだか」を引く。読んだ位置は events.source_path /
 * source_line に元から入っている (source_line は行番号ではなく ★何 byte 目まで★)。
 *
 * ★最初 私はこれを memories.source_event_id で測ろうとして失敗した★:
 *   56 本のうち紐づいていたのは 38 本、レーンによっては 0 本。
 *   ★測り方そのものが穴で、0 と出ても「溜まっていない」とは言えなかった。★
 */
async function unwrittenBytes(
  cwd: string,
): Promise<{ total: number; worst: string | null } | null> {
  try {
    const dir = inboxDir(cwd);
    if (!existsSync(dir)) return null;

    // ★どこまで読んだか★ を引く。
    //
    // ★DB がまだ無い場合は「読んだ位置ゼロ」として続ける。★
    //   ここで黙ると、★一度も記憶にしていない席 (= 未記入 100%) で
    //   いちばん促すべき時に何も出ない★。
    //   (実測 2026-08-02: 隔離環境で紙 12KB を置いても促しが出ず、
    //    原因は「DB が無いので測れない → null → 黙る」だった)
    const read = new Map<string, number>();
    if (existsSync(dbPath(cwd))) {
      try {
        const db = await openDB(cwd);
        try {
          for (const r of db
            .prepare(
              `SELECT source_path AS p, MAX(source_line) AS mx FROM events
                WHERE source_path IS NOT NULL GROUP BY source_path`,
            )
            .all() as { p: string; mx: number | null }[]) {
            read.set(basename(r.p), r.mx ?? 0);
          }
        } finally {
          db.close();
        }
      } catch {
        // 読めなければ「読んだ位置ゼロ」のまま続ける (多めに促す側に倒す)
      }
    }

    let total = 0;
    let worst: string | null = null;
    let worstLeft = 0;
    for (const f of readdirSync(dir).filter((x) =>
      /^\d{4}-\d{2}-\d{2}\.md$/.test(x),
    )) {
      const size = statSync(join(dir, f)).size;
      const left = Math.max(0, size - (read.get(f) ?? 0));
      total += left;
      if (left > worstLeft) {
        worstLeft = left;
        worst = f;
      }
    }
    return { total, worst };
  } catch {
    return null;
  }
}

/**
 * ★差分ではなく累積で促す★ (代表 2026-08-02 20:15
 *   「未記入のテキスト量で促す。22時って概念は最低ラインで頻繁にやっていい」)
 *
 * ★前の版 (同日 PR #38) は「前回 促してからの伸び」= 差分で見ていた。★
 *   差分だと、一度 促した時点で基準が引き直される。
 *   ⇒ 溜まったまま放っておいても、それ以上は鳴らない。
 *   実測 (2026-08-02・秘書の席): その作りが見逃していた累積は ★94,610 bytes★。
 *   7/28 の紙は 9,996 bytes のうち ★34 bytes しか読まれていなかった★。
 *
 * ★黙らせる方法を「記憶にする」の一つだけにする★:
 *   溜まっている限り (間を空けつつ) 鳴り続ける。減らせば静かになる。
 *   時刻でも回数でもなく、★中身の量★が条件。
 */
async function paperGrewPrompt(cwd: string, s: SessionState): Promise<string | null> {
  try {
    const u = await unwrittenBytes(cwd);
    if (!u || u.total < DREAM_PAPER_BYTES) return null;

    // 溜まっていても毎ターンは鳴らさない
    const turn = s.turnCount ?? 0;
    const last = s.lastDreamPromptTurn ?? -DREAM_PROMPT_EVERY_TURNS;
    if (turn - last < DREAM_PROMPT_EVERY_TURNS) return null;
    s.lastDreamPromptTurn = turn;

    const kb = (u.total / 1000).toFixed(1);
    return (
      `🌳 [nenrin] ★紙に書いたまま記憶になっていない分が ${kb}KB あります` +
      (u.worst ? ` (いちばん多いのは ${u.worst})` : "") +
      "。いま記憶にしてください。★\n" +
      "   夜まで待つと、この会話が終わった時点で入らないものが出ます。\n" +
      "   22 時は最低ラインであって、溜まったらいつ走らせても構いません。\n" +
      '   1. nenrin.dream_open_batch({note: "なぜ今 開けたか"})\n' +
      "   2. nenrin.dream_get_batch({batch_id}) で中身を読む\n" +
      "   3. nenrin.dream_commit({batch_id, memories}) で記憶にする\n" +
      "   ※ 抽出できるものが無ければ memories:[] で commit して構いません。\n" +
      "   ※ この知らせは記憶にするまで、間を空けて出ます。"
    );
  } catch {
    return null; // 出せなくても本業を止めない
  }
}

async function staleDreamingWarning(cwd: string): Promise<string | null> {
  try {
    if (!existsSync(dbPath(cwd))) return null;
    const db = await openDB(cwd);
    try {
      const row = db
        .prepare(
          `SELECT batch_date, started_at, status FROM dreaming_batches
            ORDER BY started_at DESC LIMIT 1`,
        )
        .get() as { batch_date: string; started_at: number; status: string } | undefined;

      // まだ一度も走っていない場合と、しばらく走っていない場合を分ける
      if (!row) {
        const ev = (db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n;
        if (ev === 0) return null; // 出来事も無いなら まだ何も始まっていない。静かにする
        return (
          "🌳 [nenrin] ★記憶の整理が 一度も走っていません。★ " +
          `出来事は ${ev} 件 入っていますが、記憶になっていません。\n` +
          "   nenrin.dream_partial_batches で処理待ちを確認し、その場で記憶にしてください。"
        );
      }

      const days = Math.floor((Date.now() - row.started_at) / (24 * 60 * 60 * 1000));
      if (days < STALE_DREAM_DAYS) return null; // 走っている。静かなのが正常

      // 処理待ちがどれだけ溜まっているかも出す (数字がある方が動きやすい)
      const partial = (
        db
          .prepare(`SELECT COUNT(*) AS n FROM dreaming_batches WHERE status = 'partial'`)
          .get() as { n: number }
      ).n;

      return (
        `🌳 [nenrin] ★最後に記憶の整理が走ったのは ${days} 日前 (${row.batch_date}) です。★\n` +
        "   紙 (inbox) に書いた分が 記憶になっていない可能性があります。\n" +
        (partial > 0 ? `   処理待ちが ${partial} 件 あります。` : "   ") +
        "nenrin.dream_partial_batches で確認し、その場で記憶にしてください。\n" +
        "   ※ 自動の登録が消えていても この行は出ます (登録の有無ではなく、走った結果を見ています)。"
      );
    } finally {
      db.close();
    }
  } catch {
    return null; // 出せなくても本業を止めない
  }
}

/**
 * v4 M1: 初回 UserPromptSubmit で 頻度 top-N + permanent/decision label の
 * memory を DB から pull して format string で返す。
 *
 * DB が無い project では null を返し、呼び出し側で skip する。
 * top_n=10 cap + 1 session に 1 回のみ (firstPromptDone flag) で context 圧迫を抑える。
 */
async function firstPromptAutoLoad(cwd: string): Promise<string | null> {
  try {
    if (!existsSync(dbPath(cwd))) return null;
    const db = await openDB(cwd);
    try {
      const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;

      // 頻度 top-10 (7d window)
      const freqRows = db
        .prepare(
          `SELECT memory_uuid, memory_type, content, importance_level,
                  occurred_at, frequency_count
             FROM memories
             WHERE is_superseded = 0
               AND updated_at >= ?
             ORDER BY frequency_count DESC, occurred_at DESC
             LIMIT ?`,
        )
        .all(sevenDaysAgo, M1_TOP_FREQ) as Array<{
        memory_uuid: string;
        memory_type: string;
        content: string;
        importance_level: string;
        occurred_at: number;
        frequency_count: number;
      }>;

      // permanent + decision label
      const labelRows = db
        .prepare(
          `SELECT DISTINCT m.memory_uuid, m.memory_type, m.content,
                  m.importance_level, m.occurred_at
             FROM memories m
             JOIN memory_labels ml ON ml.memory_uuid = m.memory_uuid
             JOIN labels l ON l.id = ml.label_id
             WHERE l.name IN (?, ?)
               AND m.is_superseded = 0
             ORDER BY m.occurred_at DESC
             LIMIT ?`,
        )
        .all(M1_LABELS[0], M1_LABELS[1], M1_TOP_FREQ) as Array<{
        memory_uuid: string;
        memory_type: string;
        content: string;
        importance_level: string;
        occurred_at: number;
      }>;

      if (!freqRows.length && !labelRows.length) return null;

      const fmtDate = (ts: number): string => {
        const d = new Date(ts);
        const p = (n: number) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      };

      const parts: string[] = [
        `🌳 [nenrin / M1 初回 auto-load] session 起動直後の judgment 基盤として、` +
          `頻度上位 memory と permanent/decision label memory を注入します。` +
          `詳細は nenrin.get_event_detail / nenrin.recall_by_frequency で pull 可。`,
      ];

      if (freqRows.length) {
        parts.push(
          `\n**頻度 top-${freqRows.length} (7日 window)**:\n` +
            freqRows
              .map(
                (r) =>
                  `- [${r.memory_type}/${r.importance_level}] freq=${r.frequency_count} ` +
                  `${r.content} (${fmtDate(r.occurred_at)})`,
              )
              .join("\n"),
        );
      }

      if (labelRows.length) {
        parts.push(
          `\n**permanent / decision label (最新 ${labelRows.length} 件)**:\n` +
            labelRows
              .map(
                (r) =>
                  `- [${r.memory_type}/${r.importance_level}] ` +
                  `${r.content} (${fmtDate(r.occurred_at)})`,
              )
              .join("\n"),
        );
      }

      return parts.join("\n") + "\n";
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * v4 M3: N turn 経過ごとに memory 見直しを促す短 reminder。
 *
 * 長 session で MCP tool の存在自体を忘れる pain を軽減する。
 * turn 数だけで発火するので、DB や外部状態には依存しない。
 */
function turnReminderPrompt(turn: number): string {
  return (
    `🌳 [nenrin / M3 ${turn} turn 経過] ` +
    `long session で memory tool の存在が薄れがちです。` +
    `直近の話題に応じて nenrin.recall_by_topic / nenrin.recall_by_label / ` +
    `nenrin.recall_by_frequency を呼び、必要な judgment 基盤を pull し直してください。\n`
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
      // ★2026-08-02 (二度目の修正)★ 未記入の知らせは、この return より前に出す。
      //
      //   この return は transcript の基準を置くためのものだが、
      //   ★紙の判定まで巻き込んで飛ばしていた。★
      //
      //   一度目の修正では「初回は紙の基準を置くだけ」にした。差分で見ていたので
      //   基準が要ったからだが、★累積で見るなら基準は要らない★。
      //   むしろ ★起動直後こそ「昨日までの未記入」が溜まっている★ ので、
      //   ここで黙るのは いちばん出すべき時に出さないことになる。
      const first = await paperGrewPrompt(cwd, s);
      if (first) process.stdout.write(first);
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
      out.push(checkpointPrompt(cpThreshold, cwd));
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

    // v4 M1: 初回 UserPromptSubmit で 頻度 top-10 + permanent/decision を auto-load
    if (!s.firstPromptDone) {
      const loaded = await firstPromptAutoLoad(cwd);
      if (loaded) out.push(loaded);
      // ★2026-08-02 追加★ 記憶の整理が古ければ知らせる。
      //   M1 と同じく 1 session に 1 回だけ。走っていれば何も出さない。
      const stale = await staleDreamingWarning(cwd);
      if (stale) out.push(stale);
      s.firstPromptDone = true;
    }

    // ★2026-08-02 追加★ 紙が伸びたら記憶にするよう促す (代表提案)
    //   1 日 1 回でも compact 回数でもなく ★紙の量★ で見る。
    //   夜まで待つと、その会話が終わった時点で入らないものが出るため。
    const grew = await paperGrewPrompt(cwd, s);
    if (grew) out.push(grew);

    // v4 M3: N turn ごとに memory 見直し reminder
    s.turnCount = (s.turnCount ?? 0) + 1;
    if (s.turnCount - (s.lastTurnReminderTurn ?? 0) >= TURN_REMINDER_INTERVAL) {
      s.lastTurnReminderTurn = s.turnCount;
      out.push(turnReminderPrompt(s.turnCount));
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
