---
description: nenrin の記憶を引き出す（話題・頻度・失敗・直近など軸を選べる）
argument-hint: [話題キーワード] または --frequency / --failure / --recent / --label <名前> / --why <話題>
---

nenrin の記憶を引き出してください。

引数: `$ARGUMENTS`

## 引数の読み方

| 引数 | 使うツール | 意図 |
|---|---|---|
| （空） | 会話から話題を自分で抽出して `nenrin.recall_by_topic` | 今の話題に関係する記憶 |
| 任意の語 | `nenrin.recall_by_topic(topic=その語)` | 話題から引く（前方一致するので「P/L」で「P/L 6月」も拾える） |
| `--frequency` | `nenrin.recall_by_frequency(top_n=10, window='30d')` | よく参照される＝自分の判断の芯 |
| `--failure` | `nenrin.recall_by_label(labels=['failure'])` | 過去の失敗と対策。同じ轍を踏んでいないか |
| `--recent` | `nenrin.recent(limit=10)` | 直近に決まったこと |
| `--label <名前>` | `nenrin.recall_by_label(labels=[名前])` | ラベル指定（permanent / decision / unresolved / commitment など） |
| `--why <話題>` | `nenrin.search(query=話題, intent='why_changed')` | なぜそう決まったか。supersedes 連鎖を辿る |
| `--all <話題>` | topic + label + frequency を順に引いて統合 | 取りこぼしたくない時 |

複合指定（例: `--failure 広告`）なら、ラベルで絞ったうえで話題で二次抽出する。

## 手順

1. **引数から軸を決める**。空なら直前 5〜10 ターンの話題から名詞を 1〜2 個抜き、それを topic にする。何の話題か判断できない場合は `--frequency` に倒す。

2. **引く**。既定は `include_detail=false`（summary のみ）。**まず summary で当たりを付ける**こと。

3. **0 件だったら、そこで止めない**。「なぜ 0 件か」を確かめる:
   - 表記ゆれの可能性 → 別の語で引き直す（例:「広告」→「インスタ」「Meta」）
   - そもそも記録されていない可能性 → `nenrin.stats` で総件数を見る。0 件なら dreaming が走っていない
   - **「0 件でした」だけの報告はしない**。どちらなのかまで見る

4. **全文が要るものだけ** `include_detail=true` で引き直すか、`nenrin.get_event_detail(event_id)` を使う。**全部に detail を付けない**（文脈を無駄に食う）。

5. **報告する**。以下を含める:
   - 引いた軸と件数
   - 各記憶の summary（1 行ずつ）
   - **今の話題に効くもの**があれば、それを名指しして「これは今の判断に関係します」と言う
   - 引いた結果、**自分の認識と食い違うもの**があれば必ず指摘する。これが recall の最大の価値

6. 引いた記憶を根拠に判断を変えた場合は、**変えたことを明示する**。黙って方針転換しない。

## 注意

- **既定は summary（100 字）しか返らない**。detail が要る時だけ明示する
- 同じ記憶を何度引いても DB アクセスは 1 回（hook 側でキャッシュ）。呼びすぎを恐れなくてよい
- **`--failure` は定期的に引く価値がある**。同じ型の失敗は繰り返しやすい
- 記憶が空の場合、それは「そういう判断をしたことがない」のか「dreaming が走っていない」のか区別すること
