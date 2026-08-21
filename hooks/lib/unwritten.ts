/**
 * nenrin — 未記入 (紙に書いたが、まだ記憶になっていない量)
 *
 * ★なぜ要るか★ (代表 2026-08-02 20:15):
 *   「ドリーミング作業ってさ、1日一回でも、コンパクト回数でもなく
 *     ★テキスト量や紙の量によって自発的にやった方が良くない?★
 *     じゃないと1日の途中でも必要になる」
 *   「nenrin 記憶DB呼び出し時に上記をやればいい。★未記入のテキスト量で促す。★
 *     22時って概念は最低ラインで頻繁にやっていい」
 *
 * ★測り方を 2 回 間違えた記録★ (同じ穴を踏まないために残す):
 *
 *   1 回目: memories.source_event_id で「記憶になった出来事」を数えた。
 *           → 56 本のうち紐づいていたのは 38 本、レーンによっては 0 本。
 *             ★測り方そのものに穴があり、0 と出ても「無い」とは言えなかった。★
 *
 *   2 回目: events.source_line (紙の何 byte 目まで読んだか) で測った。
 *           → ★その持ち方は 2026-07-31 に捨てられていた。★
 *             紙は新しいものを上に足す形なので、位置は足すたびにずれる。
 *             入れる側は既に「節の指紋」に移っており、source_line は
 *             「記録した時点の位置」の覚え書きとして残っていただけ。
 *           → ★入っている節も未記入として数え、94,610 bytes という嘘を出した。★
 *
 *   3 回目 (これ): ★入れる側と同じ割り方で節に割り、同じ指紋で照らす。★
 *           割り方は lib/sections.ts に 1 箇所だけ置き、両側から使う。
 *
 * ★教訓★: 「入れる側」と「測る側」で前提がずれると、
 *   測った数は そのまま嘘になる。しかも ★それらしい数が出るので気づけない。★
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inboxDir } from "./paths.ts";
import { contentHash, dbPath, openDB } from "./db.ts";
import { splitSections } from "./sections.ts";

/**
 * ★記憶になるまでには 2 つの段がある★ (2026-08-02 実測で分かった)
 *
 *   段1  紙 → 出来事   SessionStart の dreaming が節ごとに取り込む   ★自動で動く★
 *   段2  出来事 → 記憶  AI が中身を読んで分類し dream_commit する    ★誰かが呼ばないと動かない★
 *
 * ★実測 (2026-08-02・fleet 全 8 席)★:
 *   段1 は全席で動いていた。まだ取り込まれていない節は tasteck-manager の 4 節だけ。
 *   ★段2 は 7 席すべてで止まっていた★ (未処理の箱 14 個・107 節)。
 *   古い箱 (_hub) は 7/27 から 5 日分・64 節が未処理のまま。
 *
 * ⇒ 「紙は書いているのに記憶が 0 本」の正体は ★段2★ だった。
 *   促すなら段2 の量を見なければ意味がない。
 */
export type Unwritten = {
  /** 段1 + 段2 の合計 byte 数 (促すかどうかはこれで決める) */
  total: number;
  /** 段1: まだ取り込まれていない節の byte 数 */
  notIngested: number;
  /** 段2: 取り込まれたが、まだ記憶になっていない節の byte 数 */
  notMemorized: number;
  /**
   * 段2 で未記憶の分が残っている ★日★ の数。
   * ★箱の数ではない★ — 1 日に箱が複数ある形 ("2026-08-02#2") があるため。
   * (2026-08-20 boss 実測: 「箱が N 個」と出していて、
   *  dream_partial_batches の返り値と数が合わず 2 度 空振りさせた)
   */
  pendingDayCount: number;
  /** 段2 の未処理の箱の ★実数★ (dream_partial_batches が返す数と同じ) */
  pendingBatches: number;
  /** いちばん多く残っている紙 (例 "2026-08-02.md") */
  worst: string | null;
  /**
   * ★DB を読めたか★。false なら notIngested は当てにならない
   * (取り込み済みの指紋が引けないので、全部が未取り込みに見える)。
   * 2026-08-21: これが無いために「1.6MB 溜まっている」という
   * ★存在しない数★ を他席へ渡した。測れなかったことは測れなかったと言う。
   */
  dbReadable: boolean;
  /** まだ記憶になっていない節の総数 (段1 + 段2) */
  sections: number;
};

/**
 * dreaming が見に行く紙の枚数。ここを超えて古い紙は、そもそも取り込まれない。
 *
 * ★範囲外の紙を未記入に数えてはいけない★:
 *   数えると「走らせても減らない量」を鳴らし続けることになり、
 *   ★黙らせる方法が無くなる★。促しは「やれば止まる」形でなければ、
 *   ただの雑音になって読まれなくなる。
 */
const LOOKBACK_DAYS = parseInt(process.env.NENRIN_DREAM_LOOKBACK ?? "7", 10);

/**
 * 未記入を測る。測れなければ null (数えられないことを「0」と言わない)。
 *
 * ★DB がまだ無い場合は「1 つも入っていない」として続ける★:
 *   ここで黙ると、一度も記憶にしていない席 (= 未記入 100%) という
 *   ★いちばん促すべき状態で 何も出ない★。
 */
export async function measureUnwritten(cwd: string): Promise<Unwritten | null> {
  try {
    const dir = inboxDir(cwd);
    if (!existsSync(dir)) return null;

    const papers = readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .reverse()
      .slice(0, LOOKBACK_DAYS);
    if (!papers.length) return null;

    // 既に取り込まれた節の指紋 (段1 の判定用)
    const known = new Set<string>();
    // 段2: まだ記憶になっていない箱の日付 → その日から取り込んだ節の byte 数
    const pendingDays = new Map<string, number>();
    // ★箱の実数★ — 日ではなく箱を数える。dream_partial_batches と揃える。
    let partialBatchCount = 0;
    // ★DB が「無い」と「開けない」を分ける★
    //   無い = まだ 1 度も取り込んでいない (全部が未取り込みで正しい)
    //   開けない = 分からない (数を出してはいけない)
    let dbReadable = !existsSync(dbPath(cwd));

    if (existsSync(dbPath(cwd))) {
      try {
        const db = await openDB(cwd);
        try {
          for (const r of db
            .prepare(
              `SELECT content_hash AS h FROM events WHERE event_type = 'inbox_snapshot'`,
            )
            .all() as { h: string }[]) {
            known.add(r.h);
          }

          // ★段2★ 未処理の箱 = 取り込みは済んだが、まだ記憶にしていない分。
          //   batch_date は "2026-08-02" / "2026-08-02#2" / "2026-08-02/manual-0948"
          //   の 3 通りがあるので、先頭 10 文字だけで日を見る (issue #9 と同じ形)。
          partialBatchCount = (
            db
              .prepare(
                `SELECT COUNT(*) AS n FROM dreaming_batches WHERE status = 'partial'`,
              )
              .get() as { n: number }
          ).n;

          for (const r of db
            .prepare(
              `SELECT DISTINCT substr(batch_date, 1, 10) AS d FROM dreaming_batches
                WHERE status = 'partial'`,
            )
            .all() as { d: string }[]) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(r.d)) continue;
            const row = db
              .prepare(
                `SELECT COALESCE(SUM(LENGTH(content)), 0) AS n FROM events
                  WHERE event_type = 'inbox_snapshot' AND source_path LIKE ?`,
              )
              .get(`%${r.d}.md`) as { n: number };
            pendingDays.set(r.d, row?.n ?? 0);
          }
          dbReadable = true;
        } finally {
          db.close();
        }
      } catch {
        // 読めなければ「1 つも入っていない」として続ける (多めに促す側へ倒す)
      }
    }

    let notIngested = 0;
    let notMemorized = 0;
    let sections = 0;
    let worst: string | null = null;
    let worstLeft = 0;
    const seenDays = new Set<string>();

    for (const f of papers) {
      let text: string;
      try {
        text = readFileSync(join(dir, f), "utf8");
      } catch {
        continue;
      }
      if (!text.trim()) continue;

      // 段1: まだ取り込まれていない節
      let left = 0;
      for (const sec of splitSections(text)) {
        if (known.has(contentHash(sec.content))) continue;
        left += sec.rawBytes;
        notIngested += sec.rawBytes;
        sections += 1;
      }

      // 段2: その日の箱がまだ記憶になっていないなら、取り込んだ分も残っている
      const day = f.slice(0, 10);
      const pend = pendingDays.get(day);
      if (pend !== undefined) {
        left += pend;
        notMemorized += pend;
        seenDays.add(day);
      }

      if (left > worstLeft) {
        worstLeft = left;
        worst = f;
      }
    }

    // 紙がもう無い日の箱も残っている場合がある (紙を消した / 期間の外)。
    // 数えないと ★走らせても減らない量★ になるので、ここでは足さない。
    // 代わりに 箱の数だけは そのまま伝える。
    return {
      total: notIngested + notMemorized,
      notIngested,
      notMemorized,
      dbReadable,
      pendingDayCount: seenDays.size,
      pendingBatches: partialBatchCount,
      worst,
      sections,
    };
  } catch {
    return null;
  }
}

/**
 * 未記入を測った上での、人に出す一言。溜まっていなければ null。
 *
 * ★どの段で止まっているかで、やることが変わる★ ので文面を分ける。
 * 「記憶にしてください」とだけ言っても、どこが詰まっているか分からなければ動けない。
 */
export function unwrittenNotice(u: Unwritten | null, thresholdBytes: number): string | null {
  if (!u || u.total < thresholdBytes) return null;

  // ★測れなかった時は、測れなかったと言う★ (2026-08-21)
  //   DB が読めないと「取り込み済みの指紋」が引けず、
  //   ★全ての節が未取り込みに見える★。その数をそのまま出すと、
  //   受け取った側は「大量に溜まっている」と読む。区別が付かない。
  //   実際に この形で 存在しない 1.6MB を他席へ渡した。
  if (!u.dbReadable) {
    return (
      "🌳 [nenrin] ★未記入の量を測れませんでした（記憶の DB を開けません）。★\n" +
      "   紙は " + (u.total / 1000).toFixed(1) + "KB ありますが、" +
      "★このうち何が取り込み済みかは 分かっていません。★\n" +
      "   ⇒ この数を「溜まっている量」として読まないでください。\n" +
      "   ⇒ nenrin.stats を呼んで、数字が返るか先に確かめてください。\n"
    );
  }

  const kb = (u.total / 1000).toFixed(1);

  const head =
    `🌳 [nenrin] ★紙に書いたまま記憶になっていない分が ${kb}KB あります` +
    (u.worst ? ` — いちばん多いのは ${u.worst}` : "") +
    "。いま記憶にしてください。★\n" +
    "   夜まで待つと、この会話が終わった時点で入らないものが出ます。\n" +
    "   22 時は最低ラインであって、溜まったらいつ走らせても構いません。\n";

  const parts: string[] = [head];

  if (u.notMemorized > 0) {
    parts.push(
      `   ★未処理の箱が ${u.pendingBatches} 個` +
        (u.pendingDayCount > 0 ? ` (${u.pendingDayCount} 日分・${(u.notMemorized / 1000).toFixed(1)}KB)` : "") +
        "。取り込みは済んでいて、分類だけが残っています。★\n" +
        "   1. nenrin.dream_partial_batches で箱の番号を見る\n" +
        "   2. nenrin.dream_get_batch({batch_id}) で中身を読む\n" +
        "   3. nenrin.dream_commit({batch_id, memories}) で記憶にする\n" +
        "   ※ 抽出できるものが無ければ memories:[] で commit して構いません。\n",
    );
  }
  if (u.notIngested > 0) {
    parts.push(
      `   ★まだ取り込まれていない節が ${u.sections} 個 ` +
        `(${(u.notIngested / 1000).toFixed(1)}KB)。★\n` +
        "   これは SessionStart の dreaming が拾います。次の起動で入ります。\n" +
        "   すぐ入れたい場合は nenrin.dream_open_batch で手で刻んでください。\n",
    );
  }
  parts.push("   ※ この知らせは記憶にするまで、間を空けて出ます。");
  return parts.join("");
}
