/**
 * nenrin — 紙を「節」に割る
 *
 * ★なぜ 1 箇所に出したか★ (2026-08-02):
 *   節の割り方は nenrin-dream.ts (入れる側) にしか無かった。
 *   そこへ「未記入がどれだけ残っているか」を測る側 (hook の促し / MCP の返り) を
 *   足したとき、私は ★測る側だけ違う割り方★ をしてしまった。
 *
 *   具体的には events.source_line (= 紙の何 byte 目まで読んだか) で測ったが、
 *   ★その持ち方は 2026-07-31 に捨てられていた★。紙は新しいものを上に足す形なので、
 *   位置は上に足すたびに全部ずれる。入れる側は既に「節の指紋」に移っており、
 *   source_line は「記録した時点の位置」の覚え書きとして残っているだけだった。
 *
 *   ⇒ 測る側は「まだ入っていない節」を数えているつもりで、
 *     ★実際には 入っている節も未記入として数えていた。★
 *     実測: source_line で測ると 94,610 bytes。節で測ると別の数になる。
 *
 *   ★入れる側と測る側で割り方がずれると、測った数がそのまま嘘になる。★
 *   だから 割り方はここ 1 箇所に置き、両側から使う。
 */

/** 節の見出し。紙は ### HH:MM を境目に書かれる。 */
const SECTION_RE = /^### \d{1,2}:\d{2}.*$/gm;

/** CHECK 制約 65,536 に marker の余裕を見た上限。 */
export const CONTENT_HARD_CAP_BYTES = 60000;

export const TRUNCATE_MARKER = "\n\n[truncated by nenrin-dream]";

export type Section = {
  /** 節の中身 (上限を超えた場合は切って marker を付けたもの) */
  content: string;
  /** 記録した時点で紙のどこから始まっていたか。判定には使わない。 */
  at: number;
  /** 上限で切ったか */
  truncated: boolean;
  /** 切る前の byte 数 */
  rawBytes: number;
};

/**
 * 紙を節に割る。見出しが 1 つも無ければ、紙全体を 1 つの節として扱う。
 *
 * 上限を超えた節は切って marker を付ける。★切った分は次の走りでも入らない★
 * (節の指紋が変わらないため)。入れる側はこれを notes に残して人が割り直す形。
 */
export function splitSections(text: string): Section[] {
  const marks: number[] = [];
  for (const m of text.matchAll(SECTION_RE)) marks.push(m.index!);

  const raw: { body: string; at: number }[] = [];
  if (marks.length === 0) {
    raw.push({ body: text, at: 0 });
  } else {
    if (marks[0]! > 0) raw.push({ body: text.slice(0, marks[0]!), at: 0 });
    for (let i = 0; i < marks.length; i++) {
      const a = marks[i]!;
      const b = i + 1 < marks.length ? marks[i + 1]! : text.length;
      raw.push({ body: text.slice(a, b), at: a });
    }
  }

  const out: Section[] = [];
  for (const p of raw) {
    if (!p.body.trim()) continue;
    let content = p.body;
    const rawBytes = Buffer.byteLength(content, "utf8");
    let truncated = false;
    if (rawBytes > CONTENT_HARD_CAP_BYTES) {
      const budget = CONTENT_HARD_CAP_BYTES - Buffer.byteLength(TRUNCATE_MARKER, "utf8");
      let lo = 0;
      let hi = content.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi + 1) / 2);
        if (Buffer.byteLength(content.slice(0, mid), "utf8") <= budget) lo = mid;
        else hi = mid - 1;
      }
      content = content.slice(0, lo) + TRUNCATE_MARKER;
      truncated = true;
    }
    out.push({ content, at: p.at, truncated, rawBytes });
  }
  return out;
}
