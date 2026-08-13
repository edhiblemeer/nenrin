#!/usr/bin/env bash
# nenrin — 紙を箱に取り込む (定期実行用)
#
# 使い方
#   nenrin_dream_run.sh <席の場所> [--tamattara]
#     例: nenrin_dream_run.sh "D:/dev/secretary" --tamattara
#
#   --tamattara  紙が前回より一定量 伸びていた時だけ走る (既定 3,000 字)
#                伸びていなければ log に「見送り」を 1 行 書いて終わる
#
# ★置き先の制約★
#   この台本は ★自分の1つ上に hooks/ が在ること★ を前提にしている (下の HOOK 行)。
#   ⇒ 置き先は <nenrin_root>/scripts/ (hooks/ と兄弟)。
#   ⇒ プロジェクトの scripts/ に置くと HOOK が見つからず落ちる。
#   ※ 分類の台本 (nenrin_classify_run.sh) には この依存が無いので どこに置いてもよい。
#
# ★なぜ作ったか★ (2026-08-04 実測)
#   この Windows の dreaming は Task Scheduler に登録されていたが
#   ★前回の実行が「一度も無い」★ で、しかも中身は
#   ★pending の json を置くだけで 取り込みを実行していなかった★。
#   ⇒ 8/4 に紙から取り込まれた出来事は ★0 件★。
#   VPS の meer は cron が取り込みを直接 実行していて、同じ日に箱が 105 → 107 に増えていた。
#   ★同じ道具で 片方だけ動いていた。OS の差ではなく 実装の層の差。★
#
# ★ミーアが「真似るならここだけ」と線を引いた 4 点を全部 入れている★
#   一 log に 0 件でも 1 行         (「何もしなかった」と「走っていない」を分ける)
#   二 走る前と後の 箱の数を載せる  (結果を持たない通知は効かない)
#   三 落ちても 通知まで通す        (早い exit が通知を飛び越え 7/30 に 76 分 気づかなかった)
#   四 PATH と cwd を script の中で決める (定期実行の環境は手の環境と違う)
#
# ★1 本にした理由★
#   meer は「定時 4 回」と「30 分ごと」の 2 本立てで、:00 が両方に当たって
#   ★2 回 走った★ (8/2 21:00 実測)。ずらす (:05) で回避しているが、
#   ★そもそも紙が伸びていなければ取り込むものが無い★ ので定時は要らない。

set -uo pipefail

# ── 四 PATH は script の中で決める ────────────────────────────
# 定期実行の環境には手元の PATH が無い。bun が見つからずに落ちるのを防ぐ。
# ★USER も HOME も 定期実行の環境では空のことがある★ ので :- で守る。
# (手で走らせた時は通り、登録すると落ちる — がいちばん見つけにくい形)
for p in "${HOME:-}/.bun/bin" "/c/Users/${USERNAME:-${USER:-yoshi}}/.bun/bin" \
         "/c/Program Files/nodejs" "/usr/bin" "/bin"; do
  [ -n "$p" ] && [ -d "$p" ] && PATH="$p:$PATH"
done
export PATH

CWD="${1:-}"
MODE="${2:-}"
if [ -z "$CWD" ]; then
  echo "usage: $0 <席の場所> [--tamattara]" >&2
  exit 2
fi

# 紙がどれだけ伸びたら走るか
GROW_THRESHOLD="${NENRIN_DREAM_GROW_CHARS:-3000}"

NENRIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOOK="$NENRIN_DIR/hooks/nenrin-dream.ts"
STATE_DIR="$CWD/.nenrin"
LOG="$STATE_DIR/dream_run.log"
MARK="$STATE_DIR/.dream_last_paper_bytes"

mkdir -p "$STATE_DIR" 2>/dev/null || true

now() { date '+%Y-%m-%d %H:%M:%S'; }

# ── 一 log には 0 件でも必ず 1 行 ─────────────────────────────
# 「何もしなかった」と「そもそも走っていない」を分けるため。
say() { echo "$(now) $*" >> "$LOG"; }

# ── python の在り処を1回だけ決める ────────────────────────────
# ★2026-08-05 00:20 boost 実測: この機には python が無く python3 だけだった。★
#   `python -c ...` が「そんな命令は無い」で落ち、`|| echo "0 0"` が ★静かに 0 を返していた★。
#   ⇒ 「未処理0件なので見送り」が常に真になり ★1度も走らない台本★ になる。
#   ⇒ しかも log は「見送り」なので ★正常に見える★。
#   ⇒ ★meer も同じだった（00:25 実測・command -v python が「無い」）。2席なら構造。★
# ★「読めない」と「無い」を分ける★ — 数えられない時は 0 を返さず 止める。
PY="$(command -v python3 2>/dev/null || command -v python 2>/dev/null || true)"
if [ -z "$PY" ]; then
  say "🔴 落ちた  python3 も python も見つかりません（PATH=$PATH）。走らせずに止めます"
  exit 3
fi

# 箱の数を数える (走る前と後で比べる)
count_batches() {
  "$PY" -c "
import sqlite3, sys, os
# ★まだ無い（初回）と 読めない（壊れている）を分ける★
#   前は どちらも 0 を返していたので、壊れていても「箱 0→0」と書いて通っていた。
if not os.path.exists(sys.argv[1]):
    print('0 0 0')          # まだ箱が無い = 正しい 0
    sys.exit(0)
try:
    c = sqlite3.connect(sys.argv[1])
    n = c.execute('SELECT COUNT(*) FROM dreaming_batches').fetchone()[0]
    p = c.execute(\"SELECT COUNT(*) FROM dreaming_batches WHERE status='partial'\").fetchone()[0]
    e = c.execute('SELECT COUNT(*) FROM events').fetchone()[0]
    c.close()
    print(f'{n} {p} {e}')
except Exception:
    print('-1 -1 -1')       # 在るのに読めない = 止める
" "$STATE_DIR/nenrin.db" 2>/dev/null || echo "-1 -1 -1"
}

# ★数えられなかった時は「0件」ではなく「読めない」として止める★
guard_counts() {
  if [ "${1:--1}" -lt 0 ]; then
    say "🔴 落ちた  箱を数えられません（$PY で sqlite が読めない）。走らせずに止めます"
    exit 4
  fi
}

# 今日の紙の大きさ
paper_bytes() {
  local f="$STATE_DIR/inbox/$(date '+%Y-%m-%d').md"
  [ -f "$f" ] && wc -c < "$f" | tr -d ' ' || echo 0
}

# ── --tamattara: 紙が伸びていなければ 見送る ───────────────────
PAPER_NOW="$(paper_bytes)"
if [ "$MODE" = "--tamattara" ]; then
  # ★日付が変わったら 基準は0（前日の紙と比べない）★
  #   2026-08-05 06:0x 実測: 印は 95,660（8/4の最終）／今日の紙 18,053（8/5）
  #   ⇒ GREW = -77,607 で 門を越えず ★紙が18,053字あるのに 見送り★になっていた。
  #   ⇒ 印に ★日付★ を持たせ、日が変われば 0 から数え直す。
  #   ⇒ 古い形式（数字だけ）の印は「別の日」と読む＝0 から。後方互換。
  PAPER_PREV=0
  TODAY_YMD="$(date '+%Y-%m-%d')"
  if [ -f "$MARK" ]; then
    MARK_DAY="$(cut -d' ' -f1 "$MARK" 2>/dev/null)"
    MARK_VAL="$(cut -d' ' -f2 "$MARK" 2>/dev/null)"
    if [ "$MARK_DAY" = "$TODAY_YMD" ] && [ -n "$MARK_VAL" ]; then
      PAPER_PREV="$MARK_VAL"
    fi
  fi
  GREW=$(( PAPER_NOW - PAPER_PREV ))
  if [ "$GREW" -lt "$GROW_THRESHOLD" ]; then
    say "見送り  紙 ${PAPER_NOW}B (前回 ${PAPER_PREV}B・伸び ${GREW}B < ${GROW_THRESHOLD}B)"
    exit 0
  fi
fi

# ── 二 走る前の箱の数 ────────────────────────────────────────
read -r B0 P0 E0 <<< "$(count_batches)"
guard_counts "$B0"

say "開始  箱 ${B0} (未処理 ${P0}) / 出来事 ${E0} / 紙 ${PAPER_NOW}B"

# ── 三 落ちても 通知まで通す ──────────────────────────────────
# ここで exit すると 通知が飛ぶ。rc を持って必ず最後まで行く。
CWD_FWD="${CWD//\\//}"
OUT="$(printf '{"cwd":"%s","hook_event_name":"SessionStart","source":"scheduled-dream"}' "$CWD_FWD" \
       | bun "$HOOK" 2>&1)"
RC=$?

read -r B1 P1 E1 <<< "$(count_batches)"

DELTA_E=$(( E1 - E0 ))
SUMMARY="箱 ${B0}→${B1} (未処理 ${P0}→${P1}) / 出来事 ${E0}→${E1} (+${DELTA_E}) / rc=${RC}"

if [ "$RC" -ne 0 ]; then
  say "🔴 落ちた  $SUMMARY  :: ${OUT:0:200}"
else
  say "実行  $SUMMARY"
fi

# 次回の比較のために 今の紙の大きさを覚える (走った時だけ更新)
# ★日付つきで書く（読む側が「別の日」を見分けられるように）★
echo "$(date '+%Y-%m-%d') $PAPER_NOW" > "$MARK" 2>/dev/null || true

# ★未処理の箱が溜まっていたら log に出す★
# 取り込みは飛ばないが 分類は飛ぶ。meer 側では 7 日間 12 箱が partial のまま残っていた。
if [ "$P1" -ge 3 ]; then
  say "⚠️ 未処理の箱が ${P1} 件 溜まっています (取り込みは動いているが 記憶になっていない)"
fi

exit "$RC"
