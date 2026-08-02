# 🌳 nenrin

**Give your AI growth rings — and give it a memory.**

A memory + persona layer for AI coding agents (Claude Code) that survives long,
always-on sessions. Judgment criteria that *grow like tree rings* stay loaded,
and retrievable facts live in a project-local SQLite that a nightly
**Dreaming** organizes.

> 概念の詳細（なぜ人格と記憶を分けるのか）は元記事を参照:
> 📖 [AIのペルソナとメモリの分離](https://zenn.dev/edhiblemeer/articles/ai-persona-memory-separation)

---

## The problem

長期・常時起動のセッションでは、時間が経つほど 3 つのものが失われる。

| 失われるもの | 本人が気づけるか | 効く仕組み |
|---|---|---|
| **判断基準** | 気づけない | 常時ロード + カナリア (v1) |
| **いま何の途中か** | 半分気づける | Checkpoint at compact (v2) |
| **事実** | 気づける | 検索 (v3 / DB + MCP) |

- **Context Rot**: 入力トークンが増えるほど出力品質が連続的に劣化。1M context は「天井」であって作業領域ではない。
- **compact の偏り**: 圧縮のたびに条件・但し書き・出どころが落ち、断定だけが残る。
- 業界の主流（RAG / Mem0 / Zep / Letta）は「検索可能な事実」寄りで、
  **常時ロードの判断基準レイヤーと、夜間に整理する記憶レイヤーを分けた設計**が薄い。

## The idea: three separate layers

| | 🌳 Persona (root/trunk) | 📓 Working (INBOX) | 📚 Memory (SQLite) |
|---|---|---|---|
| 中身 | 判断基準・制約・価値観 | いま何の途中か | 事実・事例・数値・履歴 |
| 置き場 | CLAUDE.md 先頭 (常時) | `.nenrin/inbox/*.md` (人が読む) | `.nenrin/nenrin.db` (機械が引く) |
| 量 | 小さく保つ | 1 日 1 ファイル | いくらでも |
| 消えると | 判断を誤る (致命的) | 流れを見失う (中傷) | 調べ直せる (軽傷) |
| いつ触れる | 毎ターン | 圧縮の節目 | 質問された時だけ |

**仕分けの判断軸**:
> 「消えたら**判断を間違える**？」→ Persona
> 「圧縮で**流れを見失う**？」→ Working
> 「消えても**調べ直せばいい**？」→ Memory

## The tree

```
根 (root)    … 絶対制約（破らない）          ← 動かない
幹 (trunk)   … 醸造された価値観・判断基準     ← 年輪が積もる
枝 (branch)  … 役割ごとの判断傾向
葉 (leaf)    … リアルタイムの反応            ← 流動的
```

時間とともに、エピソードから判断基準が **醸造(brew)** され、幹に **年輪(growth ring)** として積もる。古い年輪は **剪定(prune)** する。

## How nenrin works (6 layers)

1. **PERSONA ANCHOR** — `CLAUDE.md` 先頭に置く判断基準ブロック（[根]/[幹]/[役割]）。compact 後に自動再読込される位置。
2. **Canary** — 各セッションが自分を表すアイコンを応答冒頭に毎回付ける。消えたら＝人格が薄れたサイン＝即読み直し。出力で観測するので自己申告より信頼できる。
3. **Auto re-inject hook** — 一定トークン経過で PERSONA ANCHOR を context に再注入。薄れる前に予防。
4. **Checkpoint at compact** — compact ＝節目。圧縮が来る前に「いま何の途中か」を自分の言葉で書き、圧縮の直後に読み直す。→ [docs/CHECKPOINT.md](docs/CHECKPOINT.md)
5. **Memory DB + Dreaming** *(v3)* — 1 日 1 回 (SessionStart hook) の Dreaming が、INBOX md と圧縮境界を SQLite `.nenrin/nenrin.db` に取り込み、翌日以降 MCP tool で検索できる形にする。→ [docs/DB.md](docs/DB.md)
6. **(将来) Brewing** — 節目で今季の判断を年輪として追記、たまに剪定。

### v1 / v2 / v3 の役割分担

| | 消えるもの | 気づけるか | 効く仕組み | 実装 |
|---|---|---|---|---|
| v1 | 判断基準 | **気づけない** | 常時ロード + カナリア | released |
| v2 | いま何の途中か | 半分気づける | INBOX checkpoint | released |
| v3 | 事実 | 気づける | SQLite + Dreaming + MCP | in development |

v3 だけ「常時ロードしない」設計。事実は多いのでコンテキストに乗せ続けたら破綻する。
必要になった時に取りに行く — 人間の記憶の使い方に近い。

## Install

Claude Code から、GitHub リポジトリをマーケットプレイスとして追加してインストール：

```
/plugin marketplace add edhiblemeer/nenrin
/plugin install nenrin@nenrin
```

インストール後、各プロジェクトで `/nenrin-init` を実行して PERSONA ANCHOR を設置する。
（`<owner>/nenrin` の部分は実際の公開先に合わせて読み替え）

## Commands

| command | 何をする |
|---|---|
| `/nenrin-init` | このプロジェクトに PERSONA ANCHOR を設置（人格レイヤー初期化）|
| `/nenrin-ring` | 今の会話から判断基準を「年輪」として1本刻む（醸造 / 手動）|
| `/nenrin-prune` | 溜まった年輪を剪定（良いものは[幹]へ昇格・古いものは削除）|
| `/nenrin-recall` | 記憶を引き出す（話題・頻度・失敗・経緯など軸を選べる）*(v4)* |
| `/nenrin-distill` | 溜まった個別ルールを上位の原則に畳む（承認不要・個別は消さない）*(v4)* |

醸造（ring）× 剪定（prune）は **MemGPT の self-editing core memory** から借りた発想を、ゼロインフラ + git 管理で落としたもの。年輪を git commit すれば「いつ・なぜその判断基準が生まれたか」が `git blame` で追え、`git revert` で人格をロールバックできる。

### `/nenrin-recall` の軸

```
/nenrin-recall                    会話から話題を抽出して引く
/nenrin-recall <話題>             話題から引く（前方一致：「P/L」で「P/L 6月」も拾う）
/nenrin-recall --frequency        よく参照される＝判断の芯
/nenrin-recall --failure          過去の失敗と対策
/nenrin-recall --recent           直近に決まったこと
/nenrin-recall --label <名前>     ラベル指定（permanent / decision / unresolved …）
/nenrin-recall --why <話題>       なぜそう決まったか（supersedes 連鎖を辿る）
/nenrin-recall --all <話題>       topic + label + frequency を統合
```

複合指定（`--failure 広告`）はラベルで絞ってから話題で二次抽出する。

v4 の M3（N turn ごとの促し）は **AI 宛て**のメッセージで、受け取った AI が自分で判断して引く。`/nenrin-recall` は **人が引かせる口**で、AI が引き忘れた時に強制できる。

コマンドの手順には「0 件で止めず、表記ゆれか未記録かを `nenrin.stats` で切り分ける」「引いた記憶が自分の認識と食い違ったら必ず指摘する」を規律として埋めてある。

### 引き出し方の手引き

記憶を引く口は 4 つあり、**どれを選ぶかで同じ記憶が出たり出なかったりします**。
`recall_by_topic` は見出しの**前方一致**、`search` は本文、`recall_by_frequency` は語を見ません。

2026-08-02 に 4 レーンが同じ日に別々の場所で詰まりました
（「営業」が入口で弾かれる／「LINE」が見出しに無い／`critical` はラベルでなく列 …）。
使い分けと落とし穴を 1 枚にまとめてあります → [docs/RECALL_GUIDE.md](docs/RECALL_GUIDE.md)

`nenrin.selftest`（引数なし）で、検索が語で選んでいるかを自分で確かめられます。
機械が乱数で語を作るので、合言葉が記録に混ざって検査が壊れることがありません。

### `/nenrin-distill` — 溜まったら畳む

判断基準は増え続ける。**40 件を超えると、毎回全部を思い出すことは実際にはできない。**

人間は個別ルールを暗記しているのではなく、溜まったら統合して広い原則にし、その原則だけを持ち歩く。細部は必要になった時に思い出す。`/nenrin-distill` は同じことをする。

実測（秘書レーン・43 件）:

| 畳んだ原則 | 下に入った件数 |
|---|---|
| 伝聞を事実として扱わない。自分で確かめる | 5 |
| 越権しない。レーンの自律を尊重する | 5 |
| 代表の認知負荷を下げる書き方 | 6 |
| 止めずに前へ進める | 6 |
| 承認の線引き | 3 |

残り 18 件は**畳まない**。道具の使い方（あるツールのフラグ、あるサイトの操作手順）は原則化しても意味がなく、必要な場面で引けばよい知識だから。**半分畳めれば十分**で、全部畳もうとすると原則が薄まって効かなくなる。

**この操作に承認は要らない。**

| 操作 | 何をするか | 可逆か | 承認 |
|---|---|---|---|
| `/nenrin-ring` | **新しい**規範を作る | 不可逆（人格が変わる） | 要る |
| `/nenrin-prune` | 古いものを**消す** | 不可逆（失われる） | 要る |
| `/nenrin-distill` | 既にあるものを**まとめる** | **可逆** | **要らない** |

畳むのは索引を作る操作で、**個別は 1 件も消さない**。間違って畳んでも次に畳み直せば直る。人が介在するのは「新しく作る」「捨てる」の 2 つだけでよく、整理は自分でやる。

結果は DB に直接書かず inbox に落とす。次の Dreaming が原則を memory として記録し、`principle:<名前>` ラベルが付く。以後 `recall_by_label(['principle:xxx'])` で原則ごとに引ける。

## Configuration

| env | default | 意味 |
|---|---|---|
| `NENRIN_REINJECT_TOKENS` | `60000` | v1 の再注入フック発火閾値。前回注入からこのトークン数（推定）経過で PERSONA ANCHOR を再注入する。|
| `NENRIN_CHECKPOINTS_PER_CYCLE` | `3` | v2 の checkpoint 発火頻度。圧縮1周期あたり何回「いま何の途中か」を書かせるか。実際の圧縮周期を観測して自動調整する。→ [docs/CHECKPOINT.md](docs/CHECKPOINT.md) |
| `NENRIN_CHECKPOINT_TOKENS` | `250000` | 実測が貯まるまでの暫定間隔。指定すると実測より優先される。|
| `NENRIN_DREAM_LOOKBACK` | `7` | v3 の Dreaming が見に行く INBOX の過去日数。既定 7 日で、それ以前は「もう Dreaming 済」とみなして touch しない。|

- 閾値判定はいずれも **絶対量でなく「前回からの増分」**。
- hook（UserPromptSubmit / PreCompact / SessionStart）は **セッション起動時にロード**される。インストール直後は再起動が要る（コマンドは `/reload-plugins` で即有効）。
- アンカー探索は **プロジェクトローカルのみ**（`cwd/CLAUDE.md` と `cwd/.claude/CLAUDE.md`）。親ディレクトリ（`../`）は辿らない。**v3 の DB `.nenrin/nenrin.db` も同じ規律で project ローカル** — 別 lane の記憶が混ざらない。
- PERSONA ANCHOR 未設置のプロジェクトでは v1/v2 は no-op、v3 は空 DB を用意するだけで実害なし。
- 現在地（checkpoint）は `.nenrin/inbox/YYYY-MM-DD.md`、記憶 DB は `.nenrin/nenrin.db`。**`.nenrin/` を .gitignore へ**入れることを推奨（会話の断片と検索用 index が入るため）。
- v2 の `~/.claude/nenrin-state.json` は v3 で SQLite 内の `kv_state` テーブルへ吸収されつつある（v2 との後方互換のため両方書く）。
- hook が黙って諦めた回数は `nenrin.stats.hook_give_ups` (v3) と `~/.claude/nenrin-state.json` の `giveUps` (v2) の双方に記録される。安全弁が自分の失敗まで隠さないため。

## Status

🚧 Early / rough by design.

- **v1** (persona anchor + canary + re-inject) — released
- **v2** (INBOX + PreCompact hook + adaptive interval) — released, 秘書環境で運用中
- **v3** (SQLite + Event Sourcing + Dreaming + MCP tools) — **in development** (`feat/v3-db` branch)

**v3 の MVP scope** = 1 日 batch × project ローカル DB × RRF retrieval × 月額プラン内で完結。
完全自動の醸造 × 剪定（生きた木）は依然として未解決問題として置いている。

**Known limitations**:
- v3 は **Bun runtime 依存** (`bun:sqlite`)。Node.js での better-sqlite3 fallback は v3.1。
- コマンド説明文中のパスが `.../nenrin//templates` のように二重スラッシュになることがある（`CLAUDE_PLUGIN_ROOT` 末尾スラッシュ由来）。パス解決には影響しない。
- v3 の Memory Graph (edges) は v3.1+。今回は書き込み path も入れていない (rebuild で orphan 化する負債を避けるため)。

## License

MIT
