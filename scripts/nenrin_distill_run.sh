#!/usr/bin/env bash
# nenrin — 溜まった判断基準を上位の原則に畳む (1 日 1 回・就寝時間)
#
# 使い方
#   nenrin_distill_run.sh <席の場所>
#     例: nenrin_distill_run.sh "D:/dev/secretary"
#
# ★これは索引を作る作業★ (代表 2026-08-05「ようはインデックス作業だもんな」)
#   ・個別は 1 件も消さない。上に索引を 1 枚 足すだけ
#   ・間違って畳んでも 次に畳み直せば直る = ★可逆★
#   ・だから ★承認が要らない★ (刻む/削るは不可逆なので承認が要る)
#   ⚠️ ただし ★「可逆」は「無害」ではない★ (boss 2026-08-05)
#     出来た原則は記憶の側に入り、引き出しで上に来る。
#     消せるが ★消すまでの間は 配られる★。だから最初の 1 週間は人が名前を読む。
#
# ★なぜ 1 日 1 回・就寝時間か★ (代表 2026-08-05)
#   取り込みと分類は「その日のうちに引けないと困る」ので 30 分ごと。
#   畳むは ★明日 引く時に効けばいい★ ので急がない。
#   昼に畳むと ★夕方に増える分を含められず★ 同じ日に 2 回 畳むことになる。
#   ⇒ その日の分が全部 揃った後 = 23:30
#
# 🔴 ★競合しない理由の訂正★ (boost 2026-08-05 00:51 指摘・boss 00:52 訂正)
#   ✕「23 時で取り込みが止まるから競合しない」── ★誤り★。
#     配っている時刻表は ★8-23 時★ なので 取り込みは ★23:05 / 23:35★ に動く。
#     23:30 は「止まった後」ではなく ★23:05 と 23:35 の間★。
#   ○ ★競合しない理由は「触る所が違うから」★
#     畳む   = 記憶を読んで ★原則を足す★
#     取り込み = 紙を読んで ★箱に出来事を足す★
#   ⚠️ ★*/30 で回している席は 23:30 ちょうどに重なる★ (同じ分に 2 つ立ち上がる)。
#     その席は ずらすこと (meer は 23:57 を選んだ)。これは「触る所」とは別の話。
#     ⇒ ★分類は timeout 900（15分）が硬い上限。23:40 開始なら 最悪 23:55 まで走る★
#
# ★なぜ要るか★ (2026-08-04 実測)
#   取り込みと分類を自動にしたので ★1 日 15〜20 本 増える★。
#   畳む側が手動だと差が開く一方。実測では 記憶 107 本に対し
#   ★畳んで出来た原則 0 本・上書き済み 1 本 (0.9%)★ だった。
#
#   実害: 同じ日に
#     「1 席で見たことを全席の話にしない」
#     「PID でなく道具が使えるかで確かめる」
#     「自分の実測を 相手の発言より下に置かない」
#   の 3 本を ★全部 踏んだ★。3 本とも根は「自分で確かめずに決める」で同じ。
#   ★別々の 3 本として持っていると、1 本引いても残り 2 本は出ない。★
#
# ★最初の 1 週間は 出た原則を人が読む★
#   畳むは索引だが、★変な原則が生まれるとそれが上に来る★。
#   log に原則の名前を残すので、毎朝 1 回 目を通すこと。
#
# 🔴 ★log の「原則 0→0」を信じない★ (boss / boost 2026-08-05 実測)
#   下の数え式は principle: の札を見るが、★モデルが札を付け忘れる★。
#   boss 4 本・boost 5 本 とも 札 0 で「畳めるものなし」と出た（実際は畳めている）。
#   ⇒ ★判定は memory_type='rule' の前後差 と 記憶の全体数の前後差で行う。★
#   ⇒ ★log と DB が食い違ったら DB を正とする（log は出力・DB は結果）。★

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
LOG="$STATE_DIR/distill_run.log"
DB="$STATE_DIR/nenrin.db"
mkdir -p "$STATE_DIR" 2>/dev/null || true

now() { date '+%Y-%m-%d %H:%M:%S'; }
say() { echo "$(now) $*" >> "$LOG"; }

# ── python の在り処を1回だけ決める ────────────────────────────
# ★boost 実測 (2026-08-05): python が無く python3 だけの機械があった。★
#   `python -c` が落ちて `|| echo 0` が静かに 0 を返し、★1 度も走らない台本★ になっていた。
PY="$(command -v python3 2>/dev/null || command -v python 2>/dev/null || true)"
if [ -z "$PY" ]; then
  say "🔴 落ちた  python3 も python も見つかりません（PATH=$PATH）。走らせずに止めます"
  exit 3
fi

# 記憶の数と 畳んで出来た原則の数を数える
counts() {
  "$PY" -c "
import sqlite3, sys, os
if not os.path.exists(sys.argv[1]):
    print('0 0'); sys.exit(0)
try:
    c = sqlite3.connect(sys.argv[1])
    m = c.execute('SELECT COUNT(*) FROM memories').fetchone()[0]
    pr = c.execute('''SELECT COUNT(*) FROM memories
        WHERE EXISTS (SELECT 1 FROM memory_labels ml JOIN labels l ON l.id=ml.label_id
                      WHERE ml.memory_uuid = memories.memory_uuid AND l.name LIKE 'principle%')''').fetchone()[0]
    c.close(); print(f'{m} {pr}')
except Exception:
    print('-1 -1')
" "$DB" 2>/dev/null || echo "-1 -1"
}

read -r M0 PR0 <<< "$(counts)"

# ★数えられなかった時は 0 ではなく「読めない」として止める★
if [ "${M0:--1}" -lt 0 ]; then
  say "🔴 落ちた  記憶を数えられません（$PY で sqlite が読めない）。走らせずに止めます"
  exit 4
fi

# ── 記憶が少ないうちは畳まない ────────────────────────────────
# 畳むのは「多すぎて思い出せない」ことへの対処。少ないうちは害の方が大きい。
MIN_TO_DISTILL="${NENRIN_DISTILL_MIN:-30}"
if [ "$M0" -lt "$MIN_TO_DISTILL" ]; then
  say "見送り  記憶 ${M0} 本 < ${MIN_TO_DISTILL} 本 (まだ畳む段ではありません)"
  exit 0
fi

say "開始  記憶 ${M0} 本 / 原則 ${PR0} 本"

PROMPT='あなたは nenrin の索引係です。溜まった判断基準を見渡して、似た系統を上位の原則に畳んでください。

★これは索引を作る作業です。個別は 1 件も消さないでください。★
間違って畳んでも次に畳み直せば直ります。だから承認は要りません。
ただし「消す」のは別の操作です。ここでは絶対に消さないでください。

手順
1. 見渡す（★1 つの軸だけで引かない★）
   nenrin.recall_by_frequency(top_n=30)
   nenrin.recall_by_label(["failure"])
   nenrin.recall_by_label(["permanent"])
   ⇒ 頻度順だけでは失敗系が漏れます。複数の軸で引いてください。

2. 束ねる
   ★3 本以上が同じ根から出ているもの★ を探す。2 本では畳みません。
   例（実測）: 「1 席で見たことを全席の話にしない」「PID でなく道具が使えるかで確かめる」
   「自分の実測を相手の発言より下に置かない」── 3 本とも根は「自分で確かめずに決める」。

3. 原則を書く
   ・原則は ★下位を導ける★ こと。導けないなら束ね方が違います
   ・importance_labels に ★"principle:<英小文字とハイフンの名前>"★ を必ず入れる
     ⇒ ★2026-08-05 実測: ここを忘れた回が 2 席で 2 回。忘れると log が「畳めるものなし」と嘘をつきます★
   ・detail に ★畳んだ個別の summary を全部 列挙する★（後から辿れるように）
   ・memory_type は "rule"、importance_level は下位の最大に合わせる

4. nenrin.dream_open_batch で箱を開け、原則を dream_commit して閉じる
   ★note には「畳み: <原則の名前>」と書く★

守ってほしいこと
・★盛らない。無理に畳まない。★ 束ねられるものが無ければ 何も作らず memories:[] で閉じてよい
・★2 本しかないものは畳まない★（偶然 似ているだけのことがあります）
・★既に principle: が付いている原則と重ならないか★ を先に確認する

終わったら、★作った原則の名前★ と ★それぞれ何本を畳んだか★ を 1 行で報告してください。
何も畳まなかった場合は「畳めるものなし」とだけ報告してください。'

# ★MCP は nenrin だけに絞る★ (2026-08-22・classify と同じ理由)
#   絞らないと席と同じ MCP が全部 上がり、timeout で親が消えても残る。
#   8/18〜8/21 の 4 日で 孤児 37 個・2,174MB が溜まった実測がある。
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

read -r M1 PR1 <<< "$(counts)"
DELTA_PR=$(( PR1 - PR0 ))
SUMMARY="記憶 ${M0}→${M1} / 原則 ${PR0}→${PR1} (+${DELTA_PR}) / rc=${RC}"

if [ "$RC" -ne 0 ]; then
  say "🔴 落ちた  $SUMMARY  :: ${OUT: -200}"
elif [ "$DELTA_PR" -eq 0 ]; then
  # 畳めるものが無いのは正常。ただし「走ったが何も出なかった」と分けて書く
  # ⚠️ 札の付け忘れでも ここに来る。★記憶の全体数が増えていたら 畳んでいる★
  say "畳めるものなし  $SUMMARY  :: ${OUT:0:200}"
else
  say "実行  $SUMMARY  :: ${OUT:0:250}"
  say "   ⚠️ ★出来た原則を 明日 目で読んでください★ (最初の 1 週間)"
fi

exit "$RC"
