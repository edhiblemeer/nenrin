#!/usr/bin/env bash
# nenrin — 箱の中身を記憶にする (分類・定期実行用)
#
# 使い方
#   nenrin_classify_run.sh <席の場所>
#     例: nenrin_classify_run.sh "D:/dev/secretary"
#
# ★なぜ要るか★ (2026-08-04 実測)
#   記憶になるまでには 2 つの段がある。
#     段1 紙 → 箱   機械が動かす            ← nenrin_dream_run.sh
#     段2 箱 → 記憶 ★AI が読んで分類する★  ← ここが止まっていた
#   8/2 実測: 段2 は fleet の 7 席すべてで止まっていた。
#   8/4 実測: meer では ★7 日間・12 箱・event 75 件★ が partial のまま残っていた。
#   本人の言葉「ミスが無いのではなく 今日 気づいただけ」。
#
#   ★飛ぶ原因は「忘れる」ではなく 表の仕事と同じ順番待ちに入るから★ (代表 2026-08-04)。
#   ⇒ 別のところで走らせれば、表の仕事と競合しない。
#
# ★質について 正直に書いておく★
#   ここで走る側は ★その日の文脈を持っていない★。
#   席の本人が刻む方が精度は高い (本人は「今日 何を破ったか」を知っているため)。
#   これは ★取りこぼしを拾う網★ であって、本人が刻むことの代わりではない。
#
# ★二重を作らないための約束★ (boss 実測 2026-08-04: 同じ箱に同じ中身が 2 本 入っていた)
#   UNIQUE では止まらない。だから プロンプトの中で
#     既にある記憶を読む → 重ならないものだけ足す → source_event_id を必ず入れる
#   を必ず守らせる。

set -uo pipefail

for p in "${HOME:-}/.bun/bin" "${HOME:-}/.local/bin" \
         "/c/Users/${USERNAME:-${USER:-yoshi}}/.local/bin" \
         "/c/Users/${USERNAME:-${USER:-yoshi}}/.bun/bin" "/usr/bin" "/bin"; do
  [ -n "$p" ] && [ -d "$p" ] && PATH="$p:$PATH"
done
export PATH

CWD="${1:-}"
if [ -z "$CWD" ]; then
  echo "usage: $0 <席の場所>" >&2
  exit 2
fi

STATE_DIR="$CWD/.nenrin"
LOG="$STATE_DIR/classify_run.log"
DB="$STATE_DIR/nenrin.db"
mkdir -p "$STATE_DIR" 2>/dev/null || true

now() { date '+%Y-%m-%d %H:%M:%S'; }
say() { echo "$(now) $*" >> "$LOG"; }

# ── python の在り処を1回だけ決める ────────────────────────────
# ★2026-08-05 00:20 boost 実測: この機には python が無く python3 だけだった。★
#   `python -c ...` が落ち、`|| echo "0 0"` が ★静かに 0 を返していた★。
#   ⇒ 「未処理0件なので見送り」が常に真 ＝ ★1度も走らない台本★。
#   ⇒ 走ったのに減っていない、ではなく ★走らないのに rc=0★。log も「見送り」で正常に見える。
#   ⇒ ★meer も同じだった（00:25 実測・command -v python が「無い」）。2席なら構造。★
# ★「読めない」と「無い」を分ける★
PY="$(command -v python3 2>/dev/null || command -v python 2>/dev/null || true)"
if [ -z "$PY" ]; then
  say "🔴 落ちた  python3 も python も見つかりません（PATH=$PATH）。走らせずに止めます"
  exit 3
fi

# 未処理の箱と記憶の数を数える
counts() {
  "$PY" -c "
import sqlite3, sys, os
# ★まだ無い（初回）と 読めない（壊れている）を分ける★
if not os.path.exists(sys.argv[1]):
    print('0 0')            # まだ箱が無い = 正しい 0
    sys.exit(0)
try:
    c = sqlite3.connect(sys.argv[1])
    p = c.execute(\"SELECT COUNT(*) FROM dreaming_batches WHERE status='partial'\").fetchone()[0]
    m = c.execute('SELECT COUNT(*) FROM memories').fetchone()[0]
    c.close(); print(f'{p} {m}')
except Exception:
    print('-1 -1')          # 在るのに読めない = 止める
" "$DB" 2>/dev/null || echo "-1 -1"
}

read -r P0 M0 <<< "$(counts)"

# ★数えられなかった時は「0件」ではなく「読めない」として止める★
if [ "${P0:--1}" -lt 0 ]; then
  say "🔴 落ちた  未処理の箱を数えられません（$PY で sqlite が読めない）。走らせずに止めます"
  exit 4
fi

# ── 未処理が無ければ 走らせない ──────────────────────────────
# 走らせるだけで費用がかかる。仕事が無い時は log に 1 行 書いて終わる。
if [ "$P0" -eq 0 ]; then
  say "見送り  未処理の箱 0 件 (記憶 ${M0} 本)"
  exit 0
fi

say "開始  未処理 ${P0} 箱 / 記憶 ${M0} 本"

PROMPT='あなたは nenrin の分類係です。この席に溜まっている「未処理の箱」を記憶にしてください。

手順（この順でお願いします）
1. nenrin.dream_partial_batches で未処理の箱の番号を出す
2. 箱ごとに nenrin.dream_get_batch で中身を読む
   ★返り値に next_offset があれば null になるまで繰り返して全件 取る★
   （1 頁目だけ見ると、一部しか見ていないのに全部見たことになります）
3. ★足す前に、その箱に既に入っている記憶を読む★
   （UNIQUE では二重が止まりません。実測で同じ箱に同じ中身が 2 本 入っていた例があります）
4. ★重ならないものだけ★ を nenrin.dream_commit で足す
   ・source_event_id を必ず入れる（どの出来事から取ったかの印。空だと次に見分けられません）
   ・summary は 100 字以内 / detail は全文 / topic は日本語 1 語

★5. どの箱も 必ず commit して閉じてください（ここがいちばん飛びます）★
   ・重ならないものが 1 本も無かった場合も ★memories:[] で commit する★
   ・「足すものが無いので何もしない」で終わらせない
   ・★理由★: 閉じないと 次に走った時も 同じ箱を開いて 同じ結論を出します。
     実測 2026-08-04: 既に 17 本 入っている箱を開き、重複が無いので 0 本 足し、
     ★箱を閉じずに終わった★。次も同じことを繰り返す形でした。
   ・★「足すものが無い」と「箱を閉じない」は別のことです。★

守ってほしいこと
・★盛らない。紙に書いていないことを足さない★
・数値・固有名詞（会社名・商材・金額・場所）は そのまま残す
・「やり方」だけでなく ★「誰に・何を・いくらで」★ を必ず拾う

終わったら、★入れた本数★ と ★閉じた箱の番号★ を 1 行で報告してください。
（閉じられなかった箱があれば その番号と理由も）'

# ── 落ちても log と終了コードは必ず残す ───────────────────────
#
# ★MCP は nenrin だけに絞る★ (2026-08-22)
#   絞らないと、この claude が席と同じ MCP を全部 立ち上げる。
#   分類に要るのは nenrin だけなのに、peer の server.ts なども上がる。
#   そして ★timeout で親が消えても、MCP は残る★。
#   実測: 8/18〜8/21 の 4 日で ★孤児が 37 個・2,174MB★ 溜まっていた。
#   peer 一覧にも 42 席と出て、実際の 6 席が埋もれていた。
#
#   --strict-mcp-config … 指定した物「だけ」使う (他の設定を全部 無視)
# ★2026-12-12 直し★ NENRIN_DIR を決めずに使っていて、8/22 から 1 回も走っていなかった
#   (set -u で「unbound variable」→ 開始の 1 行だけ残して落ちる)。
#   設定は機械ごとの絶対パスを持たないよう、この場で作る。
NENRIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MCP_TS="$NENRIN_DIR/mcp/nenrin-mcp.ts"
command -v cygpath >/dev/null 2>&1 && MCP_TS="$(cygpath -m "$MCP_TS")"
MCP_CONF="$(mktemp 2>/dev/null || echo "$STATE_DIR/.mcp-only.json")"
CLAUDE_MCP_ARGS=()
if [ -f "$NENRIN_DIR/mcp/nenrin-mcp.ts" ] && \
   printf '{"mcpServers":{"nenrin":{"command":"bun","args":["%s"]}}}\n' "$MCP_TS" > "$MCP_CONF"; then
  CLAUDE_MCP_ARGS=(--strict-mcp-config --mcp-config "$MCP_CONF")
else
  say "⚠️ nenrin の MCP 設定を作れない。MCP を絞らずに走ります (孤児が残る形)"
fi

OUT="$(cd "$CWD" && timeout 900 claude "${CLAUDE_MCP_ARGS[@]}" -p "$PROMPT" 2>&1)"
RC=$?

# ── 走り終わった後の後片付け ──────────────────────────────────
#   ★timeout で殺した時、MCP は道連れにならない★ ので自分で落とす。
#   落とすのは ★親が既に居ない nenrin-mcp.ts の bun★ だけ。
#   (2026-12-12 直し: 元は bun 全部が対象で、親の無い peers の broker も落とす形だった)
#   実席の MCP は親 (席の claude) が生きているので触らない。
if command -v powershell >/dev/null 2>&1; then
  powershell -NoProfile -Command '
    $n=0
    Get-CimInstance Win32_Process -Filter "Name=''bun.exe''" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like ''*nenrin-mcp.ts*'' } | ForEach-Object {
      $par = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)" -ErrorAction SilentlyContinue
      if (-not $par) { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; $n++ } catch {} }
    }
    Write-Output $n' 2>/dev/null | tr -d '' | while read -r n; do
      [ -n "$n" ] && [ "$n" != "0" ] && say "後片付け  親を失った MCP を ${n} 個 落とした"
    done
fi

read -r P1 M1 <<< "$(counts)"
DELTA=$(( M1 - M0 ))
SUMMARY="未処理 ${P0}→${P1} / 記憶 ${M0}→${M1} (+${DELTA}) / rc=${RC}"

if [ "$RC" -ne 0 ]; then
  say "🔴 落ちた  $SUMMARY  :: ${OUT: -200}"
elif [ "$P1" -ge "$P0" ]; then
  # 走ったのに 未処理が減っていない = 静かに何もしていない
  say "⚠️ 減っていない  $SUMMARY  :: ${OUT:0:200}"
else
  say "実行  $SUMMARY  :: ${OUT:0:200}"
fi

exit "$RC"
