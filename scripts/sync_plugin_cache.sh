#!/usr/bin/env bash
#
# nenrin: dev の中身を「実際に動いている場所」へ届ける
#
# ★なぜ要るか★ (2026-08-02・boss が 2 レーンで実証)
#
#   実際に動いているのは git clone した dev directory ではない。
#   plugin は別の場所にコピーされて動いており、そこは git ですらないことがある。
#   ★git pull しても動いている側は 1 バイトも変わらない。★
#
#   さらに plugin は version でしか更新を判定しない。dev も cache も 0.1.0 なら
#   「更新なし」とみなされ、再インストールしても中身が入れ替わらない。
#
# ★届け先は 1 箇所ではない★ (ミーアが実測して発見・2026-08-02)
#
#   初版は ~/.claude/plugins/cache/nenrin/nenrin ★1 箇所に決め打ち★していた。
#   ミーアの実物はそこではなかった:
#
#     "nenrin": { "args": ["~/.claude/plugins/marketplaces/nenrin/mcp/nenrin-mcp.ts"] }
#
#   ★dev でも cache でもなく marketplaces を指していた。★
#   だから .mcp.json が「在る」のに検索が旧版のままだった。
#
#   ★1 箇所を決め打ちする限り、また別の 4 つ目が出てくる。★
#   → 決め打ちをやめて「実在する届け先を全部探して、全部に届ける」形にした。
#
# 使い方:
#   bash scripts/sync_plugin_cache.sh            # 差分を見るだけ (何も書かない)
#   bash scripts/sync_plugin_cache.sh --apply    # 実際に届ける
#
# ★この script を走らせる前に、git が分かれていないか確かめてください★
#
#   git pull --ff-only
#
#   ★「git pull」ではなく必ず --ff-only を付けます。★
#   素の pull は、分かれていても merge commit を自動で作って通ってしまい、
#   ★分かれたことに気づけません★ (ミーアの指摘・2026-08-02)。
#   --ff-only なら分かれている時に止まります。★止まるのは正常な検知です。★
#
#   実例: ミーアの VPS は手元に 4 commit・手を入れた跡 5 file があり、
#   --ff-only で "fatal: Not possible to fast-forward" と止まりました。
#   止まらない席では、分かれたまま進みます。
#
set -uo pipefail

DEV="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

# 届ける対象。
#   ★mcp を忘れないこと★ (2026-08-02 ミーア発見)。mcp/nenrin-mcp.ts は
#   いちばん大きく入れ替わる file で、検索の直しもここに入る。
TARGETS=(hooks commands docs templates mcp .claude-plugin README.md LICENSE)

# ★機能の名前で数える★ (ミーア提案・boss 採用)
#   同じものに 359 / 328 / 308 と 3 つの数が付いた。比べた相手が違うだけで
#   誰も間違えていないが、受け取る側にはどれが判断に使える数か分からない。
#   → 行数の隣に機能の名前を出す。誰がどの相手と比べても同じ答えになる。
FEATURES=(
  "dream_open_batch:その日の記録を圧縮を待たずに記憶にする口"
  "READ_CHUNK_BYTES:大きい file を 4MB ずつ読む"
  "TRANSCRIPT_CHUNK_BYTES:transcript を末尾から遡って読む"
  "accumulateCharsRange:同上 (文字数の積み上げ)"
  "extractConversationLines:同上 (会話行の抽出)"
  "backfill_topic:見出しを後から入れる口"
  "list_missing_topic:見出しが空の記憶を読む口"
  "TURN_REMINDER_INTERVAL:N 往復ごとの促し"
  "nenrin.recall_by_frequency:よく参照される順に引く"
  "nenrin.get_event_detail:出来事の全文を取る"
)

# ---- 実在する届け先を全部探す ----
find_install_roots() {
  local base v
  for base in \
    "${HOME}/.claude/plugins/cache/nenrin/nenrin" \
    "${HOME}/.claude/plugins/marketplaces/nenrin" \
    "${HOME}/.claude/plugins/repos/nenrin" \
    "${HOME}/.claude/plugins/cache/nenrin" \
  ; do
    [ -d "$base" ] || continue
    if [ -f "$base/hooks/hooks.json" ] || [ -f "$base/mcp/nenrin-mcp.ts" ]; then
      echo "$base"
      continue
    fi
    while IFS= read -r v; do
      [ -d "$v" ] || continue
      case "$v" in *.bak.*) continue;; esac
      if [ -f "$v/hooks/hooks.json" ] || [ -f "$v/mcp/nenrin-mcp.ts" ]; then
        echo "$v"
      fi
    done < <(find "$base" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | sort)
  done
}

# ---- .mcp.json がどこを指しているか調べる (二択でなく三択) ----
report_mcp_json() {
  echo "=== 0. あなたの .mcp.json はどこを指していますか ==="
  echo "  ★「在るか無いか」ではなく「どこを指しているか」を見ます★"
  echo "  (2026-08-02: 在るのに旧版だった実例が出ました)"
  echo ""
  local found=0 f p
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    p=$(grep -oE '"[^"]*nenrin-mcp\.ts"' "$f" 2>/dev/null | head -1 | tr -d '"')
    [ -n "$p" ] || continue
    found=1
    echo "  $f"
    echo "    → $p"
    case "$p" in
      *"/plugins/marketplaces/"*) echo "       ★marketplaces を指しています。git pull では直りません。--apply が要ります★" ;;
      *"/plugins/cache/"*)        echo "       ★cache を指しています。git pull では直りません。--apply が要ります★" ;;
      *"/plugins/repos/"*)        echo "       ★repos を指しています。git pull では直りません。--apply が要ります★" ;;
      *)                          echo "       開発フォルダを指しています。★検索は git pull だけで直ります★" ;;
    esac
  done < <(find "$HOME" -maxdepth 4 -name ".mcp.json" 2>/dev/null | head -20; \
           find "$(dirname "$DEV")" -maxdepth 3 -name ".mcp.json" 2>/dev/null | head -20)
  [ "$found" -eq 0 ] && echo "  .mcp.json が見つかりません (= plugin 経由で動いています)"
  echo ""
  echo "  ※ hook は .mcp.json と無関係に、常に上の「届け先」から読まれます。"
  echo "    ★検索が pull で直っても、hook は --apply + 再起動が要ります。★"
  echo ""
}

# ---- 1 つの届け先を処理する ----
sync_one() {
  local CACHE="$1"
  echo ""
  echo "══════════════════════════════════════════════════════"
  echo " 届け先: $CACHE"
  echo "══════════════════════════════════════════════════════"

  # --- 消えるものを探す ---
  local DANGER=0
  local DANGER_FILES=()
  local rel d c only
  while IFS= read -r rel; do
    d="$DEV/$rel"; c="$CACHE/$rel"
    [ -f "$c" ] || continue
    if [ ! -f "$d" ]; then
      echo "  ⚠ $rel : dev に無い (この届け先にだけ在る file)"
      DANGER=1; DANGER_FILES+=("$rel"); continue
    fi
    only=$(comm -13 <(sort "$d") <(sort "$c") 2>/dev/null | grep -vc '^[[:space:]]*$' || true)
    only=${only:-0}
    if [ "$only" -gt 0 ]; then
      echo "  ⚠ $rel : ここにしか無い行が $only 行"
      DANGER=1; DANGER_FILES+=("$rel")
    fi
  done < <(cd "$CACHE" && find . -type f \( -name '*.ts' -o -name '*.md' -o -name '*.json' -o -name '*.sql' \) 2>/dev/null | sed 's|^\./||')
  [ "$DANGER" -eq 0 ] && echo "  ここにしか無い行: なし"

  # --- 機能の名前で見る ---
  echo ""
  echo "  ── 機能の名前で見る ★これが判断に使う表です★"
  printf "     %-26s %-7s %-7s %s\n" "機能" "dev" "届け先" "どうなるか"
  local LOSS=() entry key desc dn cn verdict
  for entry in "${FEATURES[@]}"; do
    key="${entry%%:*}"; desc="${entry#*:}"
    dn=$(grep -rl -- "$key" "$DEV" --include='*.ts' --include='*.md' --include='*.json' 2>/dev/null \
          | grep -v '/\.git/' | grep -v '/scripts/' | wc -l)
    cn=$(grep -rl -- "$key" "$CACHE" --include='*.ts' --include='*.md' --include='*.json' 2>/dev/null \
          | grep -v '/scripts/' | wc -l)
    dn=${dn:-0}; cn=${cn:-0}
    if [ "$dn" -eq 0 ] && [ "$cn" -gt 0 ]; then
      verdict="🔴 ★消える★  $desc"; LOSS+=("$key ($desc)")
    elif [ "$dn" -gt 0 ] && [ "$cn" -eq 0 ]; then
      verdict="🟢 入る      $desc"
    elif [ "$dn" -gt 0 ] && [ "$cn" -gt 0 ]; then
      verdict="   両方にある"
    else
      verdict="   どちらにも無い"
    fi
    printf "     %-26s %-7s %-7s %s\n" "$key" "$dn file" "$cn file" "$verdict"
  done

  if [ ${#LOSS[@]} -gt 0 ]; then
    echo ""
    echo "  🔴 ★この届け先では 機能が ${#LOSS[@]} 件 消えます★"
    for l in "${LOSS[@]}"; do echo "     - $l"; done
    echo "     今その機能を使っているなら ★消えた瞬間に止まります。★"
    echo "     先に dev 側へ取り込んで (PR を merge して) から --apply してください。"
    LOSS_TOTAL=$((LOSS_TOTAL + ${#LOSS[@]}))
  fi

  # --- 届けるものがあるか ---
  local FOUND=0 t f
  for t in "${TARGETS[@]}"; do
    [ -e "$DEV/$t" ] || continue
    if [ -d "$DEV/$t" ]; then
      while IFS= read -r f; do
        rel="${f#$DEV/}"; c="$CACHE/$rel"
        if [ ! -f "$c" ]; then FOUND=1; continue; fi
        only=$(comm -23 <(sort "$f") <(sort "$c") 2>/dev/null | grep -vc '^[[:space:]]*$' || true)
        [ "${only:-0}" -gt 0 ] && FOUND=1
      done < <(find "$DEV/$t" -type f \( -name '*.ts' -o -name '*.md' -o -name '*.json' -o -name '*.sql' \) 2>/dev/null)
    else
      [ -f "$CACHE/$t" ] || { FOUND=1; continue; }
      only=$(comm -23 <(sort "$DEV/$t") <(sort "$CACHE/$t") 2>/dev/null | grep -vc '^[[:space:]]*$' || true)
      [ "${only:-0}" -gt 0 ] && FOUND=1
    fi
  done

  if [ "$FOUND" -eq 0 ] && [ "$DANGER" -eq 0 ]; then
    echo ""
    echo "  ✅ この届け先は既に最新です。"
    return 0
  fi

  if [ "$APPLY" -eq 0 ]; then
    echo ""
    echo "  ℹ️  見るだけです。届けるには --apply を付けてください。"
    if [ "$DANGER" -eq 1 ]; then
      echo "     ★上の ⚠ の行は上書きされます。★"
      echo "     退避と差分は必ず作るので ★失われはしません★。"
      echo "     ただし ★失われない と 止まらない は別です★ (boost の指摘):"
      echo "       「消えた瞬間に、いま動いている何かが止まる可能性がある。"
      echo "         止まってから拾うと、止まった理由を探す時間が要る」"
      echo "     中身を出すには:"
      for f in "${DANGER_FILES[@]}"; do echo "       diff \"$CACHE/$f\" \"$DEV/$f\" | grep '^<'"; done
    fi
    return 0
  fi

  # --- 実行 ---
  echo ""
  echo "  ── 届けます"
  local STAMP BAK DIFFOUT
  STAMP=$(date +%Y%m%d-%H%M%S)
  BAK="${CACHE}.bak.${STAMP}"
  cp -r "$CACHE" "$BAK" 2>/dev/null && echo "     退避: $BAK"

  # ★2026-08-02 追加★ 古い退避を掃除する。
  #   merge のたびに --apply すると退避が溜まる (実測: 1 日で 7 個)。
  #   消すのは「新しい 3 個より古いもの」だけ。直近は残す
  #   (戻したい時に要るのは直近であって、1 週間前ではない)。
  local keep=3 old_bak
  while IFS= read -r old_bak; do
    [ -d "$old_bak" ] || continue
    rm -rf "$old_bak" && echo "     古い退避を削除: $(basename "$old_bak")"
  done < <(ls -1dt "${CACHE}".bak.* 2>/dev/null | tail -n +$((keep + 1)))
  # 差分 file も同じ数だけ残す
  while IFS= read -r old_bak; do
    [ -f "$old_bak" ] || continue
    rm -f "$old_bak"
  done < <(ls -1t "$(dirname "$CACHE")"/cache-only-lines.*.diff 2>/dev/null | tail -n +$((keep + 1)))

  DIFFOUT=""
  if [ "$DANGER" -eq 1 ]; then
    DIFFOUT="$(dirname "$CACHE")/cache-only-lines.${STAMP}.diff"
    {
      echo "# nenrin: 上書き前に ここにしか無かった行"
      echo "# 生成 $STAMP / 届け先=$CACHE"
      echo "# '<' がこの届け先の側 (これから消える行)、'>' が dev 側。"
      echo ""
      for f in "${DANGER_FILES[@]}"; do
        echo "════════ $f ════════"
        if [ -f "$DEV/$f" ]; then diff "$CACHE/$f" "$DEV/$f" 2>/dev/null || true
        else echo "(dev 側にこの file はありません。全文を残します)"; cat "$CACHE/$f" 2>/dev/null || true; fi
        echo ""
      done
    } > "$DIFFOUT" 2>/dev/null
    echo "     差分を保存: $DIFFOUT"
  fi

  for t in "${TARGETS[@]}"; do
    [ -e "$DEV/$t" ] || continue
    if [ -d "$DEV/$t" ]; then
      mkdir -p "$CACHE/$t"; cp -r "$DEV/$t/." "$CACHE/$t/" && echo "     → $t/"
    else
      cp "$DEV/$t" "$CACHE/$t" && echo "     → $t"
    fi
  done
  echo "     ✅ 届きました"
  [ -n "$DIFFOUT" ] && echo "     ★上書きされた行があります: $DIFFOUT★"
  APPLIED=$((APPLIED + 1))
}

# ══════════════ 本体 ══════════════
echo "=== nenrin: dev → 実際に動いている場所 ==="
echo "  dev: $DEV"
echo ""
echo "  ⚠ ★届け先は この機械の 全セッションが共有しています★"
echo "    plugin は user 単位なので、--apply すると"
echo "    ★同じ機械で動いている他の担当者の nenrin も 同時に入れ替わります。★"
echo "    → 一声かけてから実行してください。"
echo ""

report_mcp_json

ROOTS=$(find_install_roots)
if [ -z "$ROOTS" ]; then
  echo "🔴 届け先が見つかりません。plugin が入っていない可能性があります。"
  echo "   /plugin install nenrin@nenrin を先に実行してください。"
  exit 1
fi

echo "=== 見つかった届け先 ==="
echo "$ROOTS" | sed 's/^/  /'

LOSS_TOTAL=0
APPLIED=0
while IFS= read -r r; do
  [ -n "$r" ] && sync_one "$r"
done <<< "$ROOTS"

echo ""
echo "══════════════════════════════════════════════════════"
if [ "$LOSS_TOTAL" -gt 0 ] && [ "$APPLY" -eq 0 ]; then
  echo " 🔴 ★消える機能が 合計 ${LOSS_TOTAL} 件あります。--apply する前に確認してください。★"
fi
if [ "$APPLY" -eq 1 ] && [ "$APPLIED" -gt 0 ]; then
  echo " ✅ ${APPLIED} 箇所に届けました。"
  echo ""
  echo " ★次にやること★"
  echo "   1. セッションを再起動してください (hook は起動時に読まれます)"
  echo "   2. ★MCP版検収★  /nenrin-recall ラーメン 宇宙 自転車 → ★0 件★なら検索は新版"
  echo "   3. ★hook版検収★  再起動後に 1 往復してから"
  echo "      ~/.claude/nenrin-state.json の自分の session に"
  echo "      ★turnCount / firstPromptDone★ のキーがあるか見る → あれば hook も新版"
  echo ""
  echo "   ※ 2 と 3 は ★別々の検収★ です。片方が通っても もう片方は分かりません。"
fi
echo "══════════════════════════════════════════════════════"
