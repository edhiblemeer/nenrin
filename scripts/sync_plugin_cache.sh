#!/usr/bin/env bash
#
# nenrin: dev の中身を plugin cache へ届ける
#
# ★なぜ要るか★ (2026-08-02・boss が 2 レーンで実証)
#
#   実際に動いているのは ~/.claude/plugins/cache/... であって、git clone した
#   dev directory ではない。cache は git ですらない (.git が無い)。
#   ★git pull しても動いている側は 1 バイトも変わらない。★
#
#   さらに plugin は version でしか更新を判定しない。dev も cache も 0.1.0 なら
#   「更新なし」とみなされ、再インストールしても中身が入れ替わらない。
#
#   実測: ミーアの cache には cache 側にしか無い行が 359 行あり (7/28 の大きい file
#   対策)、ブーストの cache は逆に 677 行 少なかった。★レーンごとに枝分かれしている。★
#
#   → 単純な上書きは 誰かの直しを消す。まず差を見せて、消える物があれば止まる。
#
# 使い方:
#   bash scripts/sync_plugin_cache.sh            # 差分を見るだけ (何も書かない)
#   bash scripts/sync_plugin_cache.sh --apply    # 実際に届ける
#
set -uo pipefail

DEV="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CACHE_ROOT="${HOME}/.claude/plugins/cache/nenrin/nenrin"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1

# 届ける対象。
#
# ★2026-08-02 修正 (ミーアが実測して発見)★
#   初版は mcp が抜けていた。mcp/nenrin-mcp.ts は ★いちばん大きく入れ替わる file★
#   (ミーア実測: dev 側だけで 529 行) なのに、2 番の一覧に出ないので
#   ★2 番だけ読んだ人は、mcp が 529 行 入れ替わることを知らずに --apply する。★
#   検索の直し (PR #18) も mcp なので、この穴のせいで誰にも届いていなかった。
TARGETS=(hooks commands docs templates mcp .claude-plugin README.md LICENSE)

# ★機能の名前で数える★ (ミーア提案・boss 採用)
#
#   同じものに今日 3 つの数が付いた ── 359 (ミーアの手・古い相手と比較) /
#   328 (この script) / 308 (recall.md を除いた分)。
#   ★3 つとも 比べた相手が違うだけで、誰も間違えていない。★
#   だが受け取る側には どれが判断に使える数か分からない。
#
#   → 行数の隣に ★機能の名前★ を出す。誰がどの相手と比べても同じ答えになる。
#     「消えても止まらない / これは要る」も、名前の方が答えやすい。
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

echo "=== nenrin: dev → plugin cache ==="
echo "  dev   : $DEV"
echo "  cache : $CACHE_ROOT"
echo ""

if [ ! -d "$CACHE_ROOT" ]; then
  echo "🔴 cache がありません。plugin が入っていない可能性があります。"
  echo "   /plugin install nenrin@nenrin を先に実行してください。"
  exit 1
fi

VERSIONS=$(ls -1 "$CACHE_ROOT" 2>/dev/null | grep -v '\.bak\.' | grep -v '\.diff$')
if [ -z "$VERSIONS" ]; then
  echo "🔴 cache の中にバージョンのフォルダがありません。"
  exit 1
fi
echo "  cache 内のバージョン: $(echo "$VERSIONS" | tr '\n' ' ')"

# ---- ★cache は user 単位★ 同じ機械の全セッションが共有している ----
#
# 2026-08-02 に私 (秘書) が実際に踏んだ:
#   「自分の cache」だと思って実験台にしたら、同じ Windows で動いていた
#   tasteck / tasteck-manager / tasteck-marketing / boss / note関連 の
#   ★5 セッション分も同時に書き換わった。★
#   tasteck から「誰かが入れ替えた」と報告が上がって初めて気づいた。
#
# 落ち度ではなく、構造がそうなっている。だから ★実行前に必ず見せる★。
echo ""
echo "  ⚠ ★この cache は この機械の 全セッションが共有しています★"
echo "    plugin は user 単位なので、あなたが --apply すると"
echo "    ★同じ機械で動いている他の担当者の nenrin も 同時に入れ替わります。★"
echo "    → --apply する前に 一声かけてください。"

# 一番新しい (辞書順で最後の) を対象にする
VER=$(echo "$VERSIONS" | sort | tail -1)
CACHE="$CACHE_ROOT/$VER"
echo "  対象: $CACHE"
echo ""

# ---- 1. cache 側にしか無い行があるか調べる (消えると困るもの) ----
echo "=== 1. cache 側にしか無い行を探す (消したくないもの) ==="
DANGER=0
DANGER_FILES=()
while IFS= read -r rel; do
  d="$DEV/$rel"
  c="$CACHE/$rel"
  [ -f "$c" ] || continue
  if [ ! -f "$d" ]; then
    echo "  ⚠ $rel : dev に無い (cache にだけ在る file)"
    DANGER=1; DANGER_FILES+=("$rel")
    continue
  fi
  # cache にあって dev に無い行を数える
  only=$(comm -13 <(sort "$d") <(sort "$c") 2>/dev/null | grep -vc '^[[:space:]]*$' || true)
  only=${only:-0}
  if [ "$only" -gt 0 ]; then
    echo "  ⚠ $rel : cache 側にしか無い行が $only 行"
    DANGER=1; DANGER_FILES+=("$rel")
  fi
done < <(cd "$CACHE" && find . -type f \( -name '*.ts' -o -name '*.md' -o -name '*.json' -o -name '*.sql' \) 2>/dev/null | sed 's|^\./||')

if [ "$DANGER" -eq 0 ]; then
  echo "  なし (cache に独自の直しは入っていません)"
fi
echo ""

# ---- 2. dev 側にしか無い行 (届けたいもの) ----
echo "=== 2. dev 側にしか無い行 (届けたいもの) ==="
FOUND=0
for t in "${TARGETS[@]}"; do
  [ -e "$DEV/$t" ] || continue
  if [ -d "$DEV/$t" ]; then
    while IFS= read -r f; do
      rel="${f#$DEV/}"
      c="$CACHE/$rel"
      if [ ! -f "$c" ]; then
        echo "  + $rel (cache に無い)"; FOUND=1; continue
      fi
      only=$(comm -23 <(sort "$f") <(sort "$c") 2>/dev/null | grep -vc '^[[:space:]]*$' || true)
      only=${only:-0}
      [ "$only" -gt 0 ] && { echo "  + $rel ($only 行)"; FOUND=1; }
    done < <(find "$DEV/$t" -type f \( -name '*.ts' -o -name '*.md' -o -name '*.json' -o -name '*.sql' \) 2>/dev/null)
  else
    c="$CACHE/$t"
    if [ ! -f "$c" ]; then echo "  + $t (cache に無い)"; FOUND=1
    else
      only=$(comm -23 <(sort "$DEV/$t") <(sort "$c") 2>/dev/null | grep -vc '^[[:space:]]*$' || true)
      only=${only:-0}
      [ "$only" -gt 0 ] && { echo "  + $t ($only 行)"; FOUND=1; }
    fi
  fi
done
[ "$FOUND" -eq 0 ] && echo "  なし (cache は既に最新です)"
echo ""

# ---- 2.5 機能の名前で見る (行数より確実) ----
echo "=== 2.5 機能の名前で見る ★これが判断に使う表です★ ==="
echo "  行数は「何と比べたか」で変わりますが、名前は誰が比べても同じです。"
echo ""
printf "  %-26s %-6s %-6s %s\n" "機能" "dev" "cache" "どうなるか"
printf "  %-26s %-6s %-6s %s\n" "──────────────────────────" "─────" "─────" "──────────"
LOSS=()
for entry in "${FEATURES[@]}"; do
  key="${entry%%:*}"; desc="${entry#*:}"
  # ★この script 自身と .git は数えない★
  #   (FEATURES に名前を書いてあるので、除外しないと必ず 1 file ヒットして
  #    「dev にある = 入る」と誤って出る。実際に踏んだ)
  dn=$(grep -rl -- "$key" "$DEV" --include='*.ts' --include='*.md' --include='*.json' 2>/dev/null \
        | grep -v '/\.git/' | grep -v '/scripts/' | wc -l)
  cn=$(grep -rl -- "$key" "$CACHE" --include='*.ts' --include='*.md' --include='*.json' 2>/dev/null \
        | grep -v '/scripts/' | wc -l)
  dn=${dn:-0}; cn=${cn:-0}
  if [ "$dn" -eq 0 ] && [ "$cn" -gt 0 ]; then
    verdict="🔴 ★消える★  $desc"
    LOSS+=("$key ($desc)")
  elif [ "$dn" -gt 0 ] && [ "$cn" -eq 0 ]; then
    verdict="🟢 入る      $desc"
  elif [ "$dn" -gt 0 ] && [ "$cn" -gt 0 ]; then
    verdict="   両方にある"
  else
    verdict="   どちらにも無い"
  fi
  printf "  %-26s %-6s %-6s %s\n" "$key" "$dn file" "$cn file" "$verdict"
done
echo ""
if [ ${#LOSS[@]} -gt 0 ]; then
  echo "  🔴 ★消える機能が ${#LOSS[@]} 件あります★"
  for l in "${LOSS[@]}"; do echo "     - $l"; done
  echo ""
  echo "     この機能を今 使っているなら、★消えた瞬間に止まります。★"
  echo "     先に dev 側へ取り込んで (PR を出して merge して) から --apply してください。"
  echo ""
fi

# ---- 3. 判定 ----
#
# ★注意★ 「cache 側にしか無い行」は 独自の直し とは限らない。
#   単に古い実装の行も そう見える (実測: 秘書の cache は 6月版で、
#   reinject.ts に 127 行の「cache 側にしか無い行」が出たが、中身は旧実装だった)。
#   自動では見分けられないので ★止めずに、失われない形で進める★:
#     - 上書き前に cache を丸ごと退避する
#     - 「cache 側にしか無い行」の差分を file に保存する
#     - どこに保存したかを最後に出す
#   これなら後から読んで、必要な分だけ dev に取り込める。

if [ "$FOUND" -eq 0 ] && [ "$DANGER" -eq 0 ]; then
  echo "✅ 届けるものがありません。cache は最新です。"
  exit 0
fi

if [ "$APPLY" -eq 0 ]; then
  echo "ℹ️  ここまで見るだけです。実際に届けるには:"
  echo "     bash scripts/sync_plugin_cache.sh --apply"
  echo ""
  if [ "$DANGER" -eq 1 ]; then
    echo "   ★--apply すると 上の ⚠ の行は 上書きされます。★"
    echo ""
    echo "   退避と差分は必ず作るので ★失われはしません★。"
    echo "   ただし ★失われない と 止まらない は別です★ (2026-08-02 boost の指摘):"
    echo ""
    echo "     「消えた瞬間に、いま動いている何かが止まる可能性がある。"
    echo "       止まってから拾うと、止まった理由を探す時間が要る」"
    echo ""
    echo "   ⚠ の行が ★何なのか分からないうちは --apply しないでください。★"
    echo "   中身を出すには:"
    for f in "${DANGER_FILES[@]}"; do
      echo "     diff \"$CACHE/$f\" \"$DEV/$f\" | grep '^<'"
    done
    echo ""
    echo "   出てきた行を読んで「消えても止まらない」と判断できてから進めてください。"
    echo "   判断がつかない場合は、その行を貼って秘書レーンに聞いてください。"
  fi
  exit 0
fi

# ---- 4. 実行 ----
echo "=== 4. 届けます ==="
STAMP=$(date +%Y%m%d-%H%M%S)
BAK="$CACHE_ROOT/$VER.bak.$STAMP"
cp -r "$CACHE" "$BAK" && echo "  退避: $BAK"

# cache 側にしか無い行を file に残す (後から読んで dev に取り込めるように)
DIFFOUT=""
if [ "$DANGER" -eq 1 ]; then
  DIFFOUT="$CACHE_ROOT/cache-only-lines.$STAMP.diff"
  {
    echo "# nenrin: 上書き前の cache にしか無かった行"
    echo "# 生成 $STAMP / cache=$CACHE"
    echo "#"
    echo "# 読み方: '<' が cache 側 (これから消える行)、'>' が dev 側。"
    echo "# 消えて困る行があれば dev に取り込んで PR を出してください。"
    echo ""
    for f in "${DANGER_FILES[@]}"; do
      echo "════════════════════════════════════════"
      echo "── $f"
      echo "════════════════════════════════════════"
      if [ -f "$DEV/$f" ]; then
        diff "$CACHE/$f" "$DEV/$f" 2>/dev/null || true
      else
        echo "(dev 側にこの file はありません。cache 側の全文を残します)"
        echo ""
        cat "$CACHE/$f" 2>/dev/null || true
      fi
      echo ""
    done
  } > "$DIFFOUT" 2>/dev/null
  echo "  差分を保存: $DIFFOUT"
fi

for t in "${TARGETS[@]}"; do
  [ -e "$DEV/$t" ] || continue
  if [ -d "$DEV/$t" ]; then
    mkdir -p "$CACHE/$t"
    cp -r "$DEV/$t/." "$CACHE/$t/" && echo "  → $t/"
  else
    cp "$DEV/$t" "$CACHE/$t" && echo "  → $t"
  fi
done

echo ""
echo "✅ 届きました。"
echo ""
if [ -n "$DIFFOUT" ]; then
  echo "★上書きされた行があります★"
  echo "  $DIFFOUT"
  echo "  → 中を読んで、消えて困る行があれば dev に取り込んで PR を出してください。"
  echo ""
fi
echo "★次にやること★"
echo "  1. セッションを再起動してください (hook は起動時に読まれます)"
echo "  2. 再起動後に これで確かめてください:"
echo "       /nenrin-recall ラーメン 宇宙 自転車"
echo "     ★0 件になれば直っています。★ 何か返るならまだ古いままです。"
echo ""
echo "  戻したい時: rm -rf \"$CACHE\" && mv \"$BAK\" \"$CACHE\""
