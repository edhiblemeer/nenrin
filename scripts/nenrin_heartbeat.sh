#!/usr/bin/env bash
# 心拍 — 3 段が黙っていないかを、仕掛け自身に判定させる
#
# 使い方
#   nenrin_heartbeat.sh "<席の場所>"
#     例: nenrin_heartbeat.sh "D:/dev/secretary"
#
# ★なぜ要るか★ (2026-08-13 実測)
#   機械を再起動したら、外と繋ぐ 4 本が全部 落ちていた。
#   うち 2 本は「落ちたら 10 秒後に張り直す」仕掛けを持っていたが、
#   記録の最後の行はこうなっていた:
#
#     02:29:14  DOWN  切断  exit=1073807364  10 秒後に張り直します
#     (以降 なし)
#
#   ★張り直す側が、一緒に死んでいた。★
#   2 時間半 誰も気づかず、人が探して初めて分かった。
#
# ★「動いている」でなく「最後に成功した時刻」で見る★
#   走ってはいるが何もしていない状態を、前者は通してしまう。
#   だから各段の log から ★成功した行★ を拾い、その時刻からの経過で判定する。
#
# ★鳴らす先は、止まった経路の外に置く★
#   Discord が死んだ時に Discord へ鳴らしても届かない。
#   ⇒ 何があっても log には残す。外へ鳴らすのは その後。
#
# 返り値
#   0 = 全段 生きている
#   1 = 黙っている段が在る (鳴らした)
#   2 = 引数が足りない / 席が無い
#   3 = 判定できない (道具が無い) ★0 を返さない — 「読めない」と「無い」を分ける★

set -uo pipefail

# ── PATH は script の中で決める ──────────────────────────────
# 定期実行の環境には手元の PATH が無い。
# USER も HOME も空のことがあるので :- で守る。
for p in "${HOME:-}/.bun/bin" "/c/Users/${USERNAME:-${USER:-yoshi}}/.bun/bin" \
         "/c/Program Files/nodejs" "/usr/bin" "/bin"; do
  [ -n "$p" ] && [ -d "$p" ] && PATH="$p:$PATH"
done
export PATH

CWD="${1:-}"
if [ -z "$CWD" ]; then
  echo "usage: $0 <席の場所>" >&2
  exit 2
fi
[ -d "$CWD" ] || { echo "🔴 席が在りません: $CWD" >&2; exit 2; }

STATE_DIR="$CWD/.nenrin"
LOG="$STATE_DIR/heartbeat.log"
mkdir -p "$STATE_DIR" 2>/dev/null || true

now()   { date '+%Y-%m-%d %H:%M:%S'; }
epoch() { date '+%s'; }
# ── log には 0 件でも必ず 1 行 ────────────────────────────────
# 「全部 生きている」と「そもそも走っていない」を分けるため。
say()   { echo "$(now) $*" >> "$LOG"; }

# ── 黙ってよい上限 (分) ──────────────────────────────────────
# 既定の間隔の 3 倍。1 回の取りこぼしでは鳴らさず、続いたら鳴らす。
LIM_DREAM="${NENRIN_HB_DREAM_MIN:-90}"      # 取り込み 30 分ごと
LIM_CLASSIFY="${NENRIN_HB_CLASSIFY_MIN:-90}" # 分類     30 分ごと
LIM_DISTILL="${NENRIN_HB_DISTILL_MIN:-1800}" # 畳む     1 日 1 回 → 30 時間

# ── 各段の log と 上限 ───────────────────────────────────────
#
# ★何を「生きている」と数えるか★ (2026-08-13 に 1 度 間違えた)
#   最初は「取り込み N 件」のような ★仕事をした行★ だけを拾った。
#   すると 3 段とも「成功した行が 1 つも在りません」になった。
#   ⇒ 実際の log の 274 行は「見送り」だった。
#     ★紙が伸びていないので見送る = 正しく動いている★ のに、
#     測る側だけが「働いていない = 異常」と読んでいた。
#
#   ⇒ ★心拍が答える問いは「働いたか」ではなく「走ったか」★。
#     何もすることが無い時に何もしないのは、止まっていることとは違う。
#     働けているかは別の仕掛け (分類 log の「⚠️ 減っていない」) が見る。
#
#   だから印は ★時刻が付いた行なら型を問わない★。
#   そのうえで 🔴 / ⚠️ が直近に在れば、別に鳴らす。
#
#   段名 | log の名前 | 上限(分)
STAGES="
取り込み|dream_run.log|$LIM_DREAM
分類|classify_run.log|$LIM_CLASSIFY
畳む|distill_run.log|$LIM_DISTILL
"

NOW="$(epoch)"
ng=0; ok=0; unknown=0
lines=""

while IFS='|' read -r name logname lim; do
  [ -z "${name:-}" ] && continue
  f="$STATE_DIR/$logname"

  if [ ! -f "$f" ]; then
    lines="${lines}  ❓ ${name}: log が在りません (${logname}) — まだ 1 度も走っていません
"
    unknown=$((unknown+1)); continue
  fi

  # 時刻が付いた行のうち いちばん新しいもの (型は問わない)
  last="$(grep -oE '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}' "$f" 2>/dev/null | tail -1 || true)"
  if [ -z "$last" ]; then
    lines="${lines}  ❓ ${name}: log は在りますが 時刻の付いた行が 1 つも在りません
"
    unknown=$((unknown+1)); continue
  fi

  t="$(date -d "$last" '+%s' 2>/dev/null || true)"
  if [ -z "$t" ]; then
    # ★時刻が読めない時は 0 分経過として通さない★
    lines="${lines}  ❓ ${name}: 時刻が読めません (${last})
"
    unknown=$((unknown+1)); continue
  fi

  mins=$(( (NOW - t) / 60 ))

  # 🔴 / ⚠️ が出ていないか (走ってはいるが 効いていない形)
  #
  # ★窓で切る★ (2026-08-13 に 1 度 間違えた)
  #   最初は tail -40 で拾ったので、★2 日前の「明日 目で読んでください」★ という
  #   ただの案内まで拾って鳴らした。
  #   ⇒ ★古い訴えを拾い続けると、鳴りっぱなしになって 誰も見なくなる。★
  #   だから ★上限の窓の中に入っている訴えだけ★ を見る。
  since="$(date -d "@$(( NOW - lim * 60 ))" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || true)"
  if [ -n "$since" ]; then
    warn="$(tail -200 "$f" 2>/dev/null \
      | grep -E '🔴|⚠️' \
      | awk -v s="$since" '{ ts = substr($0,1,19); if (ts >= s) print }' \
      | tail -1 | cut -c1-90 || true)"
  else
    warn=""
  fi

  if [ "$mins" -gt "$lim" ]; then
    lines="${lines}  🔴 ${name}: ${mins} 分 黙っています (上限 ${lim} 分・最後 ${last})
"
    ng=$((ng+1))
  elif [ -n "$warn" ]; then
    lines="${lines}  ⚠️ ${name}: ${mins} 分前に走っていますが 訴えが出ています → ${warn}
"
    ng=$((ng+1))
  else
    lines="${lines}  ✅ ${name}: ${mins} 分前 (上限 ${lim} 分)
"
    ok=$((ok+1))
  fi
done <<< "$STAGES"

# ── 何があっても log には残す ────────────────────────────────
say "点検  生きている ${ok} / 黙っている ${ng} / 判定できない ${unknown}   席=${CWD}"
printf '%s' "$lines" >> "$LOG"

printf '心拍 %s\n' "$CWD"
printf '%s' "$lines"

# ── 鳴らす ───────────────────────────────────────────────────
# ★止まった経路の外に鳴らす★ — 外への口は環境変数で渡す。
#   無ければ log だけで終える (log は既に書いてある)。
if [ "$ng" -gt 0 ] || [ "$unknown" -gt 0 ]; then
  msg="🌳 nenrin 心拍: ${CWD}
黙っている ${ng} 件 / 判定できない ${unknown} 件
${lines}"
  if [ -n "${NENRIN_HB_NOTIFY_CMD:-}" ]; then
    # 落ちても通知まで通す (早い exit が通知を飛び越えるのを防ぐ)
    printf '%s' "$msg" | sh -c "$NENRIN_HB_NOTIFY_CMD" >/dev/null 2>&1 \
      && say "鳴らしました" \
      || say "⚠️ 鳴らせませんでした (NENRIN_HB_NOTIFY_CMD が失敗)"
  else
    say "鳴らし先が未設定 (NENRIN_HB_NOTIFY_CMD)。log にのみ残しました"
  fi
  exit 1
fi

exit 0
