// dream_get_batch の 両方向 test（本物の MCP server を stdio で叩く）
// 一 大きい batch  ⇒ 切られて 返る（content_truncated: true・各 content ≤ 400字）
// 二 小さい batch  ⇒ ★今までと完全に同じ★（content_truncated: false・全文）
// ★合格/不合格を 終了コードで返す。表示だけの検査にしない。★
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const SANDBOX = process.argv[2];
if (!SANDBOX) { console.error("usage: bun test_dream_get_batch.ts <sandbox_cwd> [server_path]"); process.exit(2); }

// ★2026-08-04 修正（ミーアの指摘）★
//   ここに私の環境の path を直書きしていた。しかも私は配る時に
//   「bun の path に合わせてください」と書いた ── ★直書きしていたのは bun ではなくサーバの方。★
//   ⇒ 自分の台本の中身を 誤って説明した。★配る物は 配る前に 自分で1回 読む。★
//   既定は この台本から見た ../mcp/nenrin-mcp.ts。第2引数で上書きできる。
const SERVER = process.argv[3] ?? new URL("../mcp/nenrin-mcp.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const proc = spawn("bun", [SERVER], {
  env: { ...process.env, NENRIN_CWD: SANDBOX },
  stdio: ["pipe", "pipe", "pipe"],
});
let buf = "";
// ★2026-08-04 検査自身の直し★
//   d.toString() は chunk 境界で UTF-8 を割り、� を2つ作る（1文字が2文字に化ける）。
//   実測: event 149 の 177字目「は」が ?? になり、長さが 400 → 401 に見えて
//   「切れていない」という ★偽の FAIL★ を出した。検査側の欠陥であってサーバの欠陥ではない。
//   StringDecoder は割れた分を持ち越すので これが正しい読み方。
const decoder = new StringDecoder("utf8");
const pending = new Map<number, (v: any) => void>();
proc.stdout.on("data", (d) => {
  buf += decoder.write(d as Buffer);
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)!(msg); pending.delete(msg.id); }
    } catch { /* not json */ }
  }
});
proc.stderr.on("data", (d) => { const s = d.toString().trim(); if (s) console.error("[server]", s.slice(0, 300)); });

let nextId = 1;
function rpc(method: string, params: any): Promise<any> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), 30000);
    pending.set(id, (v) => { clearTimeout(t); resolve(v); });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function payloadOf(res: any): any {
  const text = res?.result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error("no text content: " + JSON.stringify(res).slice(0, 400));
  return JSON.parse(text);
}

const fails: string[] = [];
function check(name: string, ok: boolean, detail: string) {
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name} :: ${detail}`);
  if (!ok) fails.push(name);
}

await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } });
proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const partial = payloadOf(await rpc("tools/call", { name: "nenrin.dream_partial_batches", arguments: {} }));
const ids: number[] = (partial.partial_batches ?? []).map((b: any) => b.id);
console.log(`partial batches in sandbox: ${JSON.stringify(ids)}`);
if (ids.length < 2) { console.error("FATAL: sandbox に partial が2つ必要（大 / 小）"); proc.kill(); process.exit(2); }

const BUDGET = 60_000, HEAD = 400;
for (const id of ids) {
  const p = payloadOf(await rpc("tools/call", { name: "nenrin.dream_get_batch", arguments: { batch_id: id } }));
  if (p.error) { check(`batch ${id} 取得`, false, p.error); continue; }
  const evs = p.events ?? [];
  const total = p.total_content_chars;
  const big = total > BUDGET;
  console.log(`\nbatch ${id} (${p.batch?.batch_date}) events=${evs.length} total_content_chars=${total} big=${big}`);

  check(`batch ${id}: total_content_chars が出ている`, typeof total === "number", `= ${total}`);
  check(`batch ${id}: content_truncated が 合計と一致`, p.content_truncated === big, `flag=${p.content_truncated} / big=${big}`);

  if (big) {
    const over = evs.filter((e: any) => (e.content ?? "").length > HEAD);
    check(`batch ${id}: 全 event が ${HEAD}字以下`, over.length === 0, `超過 ${over.length}件`);
    const marked = evs.filter((e: any) => e.content_truncated === true);
    check(`batch ${id}: 切った event に印が付く`, marked.length > 0, `印あり ${marked.length}件`);
    // ★[].every() は 0件でも true。★「見た量」を添えないと 無検査と合格が同じ形になる。
    //   逆向き試験で 実際に この行だけ 0件のまま PASS した（2026-08-04 実測）。
    const hasFullChars = marked.length > 0 &&
      marked.every((e: any) => typeof e.content_full_chars === "number" && e.content_full_chars > HEAD);
    check(`batch ${id}: 切った event に元の字数`, hasFullChars, `${marked.length}件を見て 全件あり=${hasFullChars}`);
    check(`batch ${id}: 注意書きが出る`, typeof p.truncated_notice === "string" && p.truncated_notice.includes("get_event_detail"), `notice=${String(p.truncated_notice).slice(0, 40)}…`);
    // ★全文が本当に取り直せるか（切ったら終わり、では検査にならない）★
    // ★2026-08-04 修正（ブーストの指摘）★
    //   marked が0件のとき marked[0] は undefined で、ここが TypeError で落ちていた。
    //   2行上で [].every() の穴を塞ぎながら、★その2行下に同じ穴を残していた。★
    //   FAIL は既に記録済みなので rc は1のままだが、
    //   ★「落ちた」と「不合格」が同じ画面に出て 読み分けられない。★
    //   ⇒ 0件のときは 落とさずに FAIL として記録する（実行できていないことも書く）。
    const one = marked[0];
    if (!one) {
      check(`batch ${id}: get_event_detail で全文が戻る`, false,
        `切った event が 0件のため 取り直しを試せていません（この検査は未実行）`);
    } else {
      const d = payloadOf(await rpc("tools/call", { name: "nenrin.get_event_detail", arguments: { event_id: one.id } }));
      const detail = d?.detail ?? d?.content ?? d?.event?.content ?? "";
      check(`batch ${id}: get_event_detail で全文が戻る`, String(detail).length === one.content_full_chars,
        `detail=${String(detail).length}字 / 期待 ${one.content_full_chars}字`);
    }
  } else {
    const anyMark = evs.some((e: any) => e.content_truncated);
    check(`batch ${id}: 小さい日は 印が付かない`, !anyMark, `印あり=${anyMark}`);
    check(`batch ${id}: 注意書きは出ない`, p.truncated_notice === undefined, `notice=${p.truncated_notice}`);
    const sum = evs.reduce((n: number, e: any) => n + (e.content ?? "").length, 0);
    check(`batch ${id}: 全文がそのまま（合計一致）`, sum === total, `返った合計 ${sum} / 元 ${total}`);
  }
}

proc.kill();
console.log(`\n${fails.length === 0 ? "★全部 通りました★" : "🔴 落ちた検査: " + fails.join(" / ")}`);
process.exit(fails.length === 0 ? 0 : 1);
