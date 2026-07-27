# 🌳 nenrin

**Give your AI growth rings.**

A persona layer for AI coding agents (Claude Code) that survives long, always-on sessions — judgment criteria that *grow like tree rings*, kept separate from retrievable memory.

> 概念の詳細（なぜ人格と記憶を分けるのか）は元記事を参照:
> 📖 [AIのペルソナとメモリの分離](https://zenn.dev/edhiblemeer/articles/ai-persona-memory-separation)

---

## The problem

長期・常時起動のセッションでは、最初に決めた判断基準（人格）がだんだん抜ける。

- **Context Rot**: 入力トークンが増えるほど出力品質が連続的に劣化（~100Kで顕著）。1M context は「天井」であって作業領域ではない。
- **compactの偏り**: 会話を要約する時、**事実は残るのに判断基準が抜ける**。「人格が消える」。
- 業界の主流（RAG / Mem0 / Zep / Letta）は「検索可能な事実」に寄っていて、**常時ロードの判断基準レイヤー**を明示設計していない。

## The idea: separate persona from memory

| | 🌳 Persona (nenrin) | 📚 Memory |
|---|---|---|
| 中身 | 判断基準・制約・価値観・役割 | 事実・事例・数値・履歴 |
| 置き場 | CLAUDE.md 先頭（常時ロード） | ファイル/検索（オンデマンド） |
| 量 | 小さく保つ | いくらでも |
| 消えると | 判断を誤る（致命的） | 調べ直せる（軽傷） |

**仕分けの判断軸**:
> 「消えたら**判断を間違える**？」→ Persona
> 「消えても**調べ直せばいい**？」→ Memory

## The tree

```
根 (root)    … 絶対制約（破らない）          ← 動かない
幹 (trunk)   … 醸造された価値観・判断基準     ← 年輪が積もる
枝 (branch)  … 役割ごとの判断傾向
葉 (leaf)    … リアルタイムの反応            ← 流動的
```

時間とともに、エピソードから判断基準が**醸造(brew)**され、幹に**年輪(growth ring)**として積もる。古い年輪は**剪定(prune)**する。

## How nenrin works (3 layers)

1. **PERSONA ANCHOR** — `CLAUDE.md` 先頭に置く判断基準ブロック（[根]/[幹]/[役割]）。compact後に自動再読込される位置。
2. **Canary** — 各セッションが自分を表すアイコンを応答冒頭に毎回付ける。消えたら＝人格が薄れたサイン＝即読み直し。出力で観測するので自己申告より信頼できる。
3. **Auto re-inject hook** — 一定トークン経過で PERSONA ANCHOR を context に再注入。薄れる前に予防。
4. **Checkpoint at compact** — compact＝節目。圧縮が来る前に「いま何の途中か」を自分の言葉で書き、圧縮の直後に読み直す。→ [docs/CHECKPOINT.md](docs/CHECKPOINT.md)
5. **(将来) Brewing** — 節目で今季の判断を年輪として追記、たまに剪定。

### 何を解いているか

人格が薄れる（1〜3）と、**いま何の途中かを見失う**（4）は別の問題で、薬が違う。

| | 消えるもの | 本人が気づけるか | 効く仕組み |
|---|---|---|---|
| A | 事実 | 気づける（思い出そうとする） | 検索（nenrin の外） |
| B | 判断基準 | **気づけない** | 常時ロード + カナリア |
| C | いま何の途中か | 半分気づける | checkpoint |

B が検索で解けないのは、**薄れている本人が「今これを思い出すべきだ」と判断できない**ため。
だから常時ロードとカナリアが要る。C は逆に、圧縮という**明確な断絶の瞬間**があるので、
そこで書いて・そこで戻せばよい。

## Install

Claude Code から、GitHubリポジトリをマーケットプレイスとして追加してインストール：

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

醸造（ring）×剪定（prune）は **MemGPT の self-editing core memory** から借りた発想を、ゼロインフラ＋git管理で落としたもの。年輪を git commit すれば「いつ・なぜその判断基準が生まれたか」が `git blame` で追え、`git revert` で人格をロールバックできる。

## Configuration

| env | default | 意味 |
|---|---|---|
| `NENRIN_REINJECT_TOKENS` | `60000` | 再注入フックの発火閾値。前回注入からこのトークン数（推定）経過で PERSONA ANCHOR を再注入する。短いセッション主体なら下げる。|
| `NENRIN_CHECKPOINTS_PER_CYCLE` | `3` | 圧縮1周期あたり何回「いま何の途中か」を書かせるか。間隔は**実際の圧縮周期を観測して自動で合わせる**（1M と 200K では周期が桁で違うため、固定値にしない）。→ [docs/CHECKPOINT.md](docs/CHECKPOINT.md) |
| `NENRIN_CHECKPOINT_TOKENS` | `250000` | 実測が貯まるまでの暫定間隔。指定すると実測より優先される。|

- 閾値判定は**絶対量でなく「前回注入からの増分」**。起動直後に現在量をベースライン記録し、そこから閾値分が経過すると発火する。
- フック（UserPromptSubmit）は**セッション起動時にロード**される。インストール直後の既存セッションに効かせるには再起動が要る（コマンドは `/reload-plugins` で即有効）。
- アンカーの探索は**プロジェクトローカルのみ**（`cwd/CLAUDE.md` と `cwd/.claude/CLAUDE.md`）。親ディレクトリ（`../`）は辿らない — 親に別目的の CLAUDE.md（モノレポ親やハブ）があると、その人格を誤継承してしまう（人格の越境汚染）ため。人格は自分のプロジェクト内に置く。
- PERSONA ANCHOR 未設置のプロジェクトでは**何もしない**（no-op）。アンカー有りのプロジェクトだけが対象。
- 現在地（checkpoint）の置き場は `<プロジェクト>/.nenrin/inbox/YYYY-MM-DD.md`。会話の断片が入るので、**既定では git に含めないことを推奨**（`.nenrin/` を .gitignore へ）。
- hook が黙って諦めた回数は `~/.claude/nenrin-state.json` の `giveUps` に日付ごとに記録される。安全弁が自分の失敗まで隠すと、効いていないことに気づけないため。

## Status

🚧 Early / rough by design. MVP scope = anchor + canary + re-inject + 手動の醸造/剪定。完全**自動**の醸造×剪定（生きた木）はサービス級なので、記事で「未解決問題」として提示している。

**Known limitations**:
- 状態ファイル `~/.claude/nenrin-state.json` は全セッション共有。複数セッションが同一ミリ秒でプロンプト送信すると read-modify-write のlost updateが起こり得るが、**最悪「1回の再注入を取りこぼす/余分に出る」だけでクラッシュしない**。セッションIDでキー分離済み。
- コマンド説明文中のパスが `.../nenrin//templates` のように二重スラッシュになることがある（`CLAUDE_PLUGIN_ROOT` 末尾スラッシュ由来のharness表示）。パス解決には影響しない。

## License

MIT
