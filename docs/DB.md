# 記憶の DB 化 (v3)

v1 は「判断基準が薄れる」、v2 は「圧縮で流れが消える」を解いた。
v3 は残りの一枚 — **事実そのものが失われていく** を解く。

事実は消えても本人が気づけるので (「あれ、何だっけ」と思う)、
薬は **常時ロードではなく検索** になる。ここが v1/v2 と分岐する。

---

## v1 / v2 / v3 の位置関係

| | 消えるもの | 気づけるか | 効く仕組み | 実装 |
|---|---|---|---|---|
| v1 | 判断基準 | **気づけない** | 常時ロード + カナリア | 済 |
| v2 | いま何の途中か | 半分気づける | checkpoint (INBOX) | 済 |
| v3 | 事実 | 気づける | 検索 (DB + MCP) | これ |

**v3 だけ「常時ロードしない」設計**。
気づける問題には、常時ロードは重すぎる。

---

## なぜ file ではなく DB か

v2 の INBOX は 1 日 1 ファイルの markdown。書きやすさ・読みやすさが取り柄。
ただし継続運用で溜まっていくと壁にぶつかる。

| 規模 | markdown | DB |
|---|---|---|
| ~10MB (~ 1 ヶ月) | 全読み込み OK | オーバースペック |
| ~100MB (~ 半年) | grep で秒 | 一瞬 |
| ~1GB (~ 数年) | **grep が数十秒。実用外** | インデックスで一瞬 |

**継続で何年も走らせる人にとってはここが分水嶺**。
古い記憶を捨てなくていい設計にできるかで、
「AI を長期の同僚として使えるか」が決まる。

## なぜ SQLite か

| | 良い点 | 悪い点 |
|---|---|---|
| **SQLite** | 1 ファイル / 依存ゼロ / FTS5 / OSS 配布容易 | 単一プロセス書き込み前提 |
| PostgreSQL | 強い / 拡張豊富 | サーバー常駐が必要 |
| DuckDB | 分析向け | 書き込み並列に弱い |
| Vector DB | 意味検索最強 | 別サーバー / 依存重い |

OSS プラグインとして配布するには **依存ゼロ / 1 ファイル / どの OS でも動く** が最優先。
SQLite + FTS5 で GB 単位までは実用速度。
ベクトル検索が要れば `sqlite-vss` を後段で追加。

書き込みは hook (自動) から。同時書き込みは WAL + 短いトランザクションで捌く
(書き手が同時に多くならない設計 — 1 プロセス 1 hook)。

---

## 3 層のアーキテクチャ (Event Sourcing)

```
[hooks]          [SQLite: events]        [Projection]         [MCP tools]
────────         ─────────────────       ──────────           ──────────
書く              残す (immutable)         組み直す               読む
(自動)                                      (Dreaming)

PreCompact  ─┐
UserPrompt  ─┼──▶  events (append-only) ──▶ memories  ──────▶  search
Dreaming    ─┘     evidence                labels               recall_by_*
                                           memory_labels        recent
                                           entities             stats
                                           topics
                                           edges (将来)
                                           ────────────
                                           tool_calls
                                           dreamings
```

**Event が生 data。Memory は Projection**。

- `events` は append-only, immutable。書き足すだけで消さない
- `memories` は Dreaming が events を再解釈して作り直す (**何度でも作り直せる**)
- `supersedes` / `valid_to` は Event の順序から復元できるので、
  projection 側にだけ持てば済む (events の schema は素直に保てる)
- **過去のある時点の memory state を再構築できる** (「先週の時点で何を知っていた?」に答えられる)
- 分類の付け直し・スキーマ変更に強い (Dreaming を回し直せば新しい projection ができる)

書き込みの流れ:

- **書くのは hooks** → events に append (壊せない生 data)
- **組み直すのは Dreaming** → events を読んで memories を作り直す
- **読むのは MCP tools** → memories を動的スコアで返す
- **証拠 (Evidence) は events と一緒に残す** → 後で「なぜそう判断した?」に辿れる

**events は消さない。memories は捨てて作り直す**。
これが Event Sourcing の骨。

---

## 記憶モデル (ここが v3 の中心)

記憶は「重要度 = 数値ひとつ」では表せない。同じ重要度 7 でも、
「絶対に忘れてはいけない約束」と「なんとなく大事そう」は違う。
数値だけにすると **なぜ重要なのかが消える**。

そこで **重要度は 2 軸** で持ち、**呼び出し順位は保存時に決めない**
(問い合わせのたびに動的に計算する)。

### 6 つの軸

1. **memory_type** — その記憶が事実か体験か
   - `fact` — 世界の状態 ("Okaeri の配信は指定時刻")
   - `episode` — 起きたこと ("今日 藍さんに Q1 を投げた")
   - `decision` — 意思決定 ("v3 は SQLite で行く")
   - `rule` — 運用ルール ("秘書経由 relay 禁止")

2. **importance_level** — どれくらい強く扱うか
   - `critical` / `high` / `normal` / `low`

3. **importance_labels** — **なぜ重要なのか** (種類。複数可)

   | ラベル | 意味 |
   |---|---|
   | `permanent` | 長期的に有効 |
   | `decision` | 意思決定 |
   | `commitment` | 約束・確定事項 |
   | `preference` | 好み・価値観 |
   | `identity` | 人物・組織の基本属性 |
   | `project_state` | 案件の現在状態 |
   | `deadline` | 期限あり |
   | `unresolved` | 未解決 |
   | `correction` | 過去情報の訂正 |
   | `failure` | 失敗・再発防止 |
   | `transient` | 一時的 |

4. **年輪 label** — 木のどこに置いてあるか (nenrin 独自)
   - `root` — 絶対制約 (破らない)
   - `trunk` — 醸造された価値観・判断基準
   - `branch` — 役割ごとの判断傾向
   - `leaf` — リアルタイムの反応
   - `candidate` — 見習い (Dreaming で判定待ち)
   - `archived` — 剪定済み (返却順位を下げるが消さない)

   **importance_labels とは軸が違うので併存する**。
   importance_labels = 「なぜ重要か」/ 年輪 label = 「保存領域のどこか」。

5. **有効期間**
   - `valid_from` / `valid_to` — 期間
   - `supersedes` — 「これがこの記憶を上書きした」を明示

   > 例: 「毎朝6:00配信」→ 「毎日指定時刻」 の
   > 新記憶が `supersedes = 旧記憶の id`

6. **由来** — 誰が何と言ったか
   - `assigned_by` — `user_explicit` / `model_inferred` / `rule_engine` / `dreaming` / `human_review`
   - `confidence` — 0.0–1.0
   - `source` — 出所 (transcript / INBOX ファイル 等)

   **user_explicit と model_inferred を同列に扱わない**。
   ユーザーが明示したものは検索で優先されるべきで、
   AI が勝手に推定したものは慎重に扱う。

### 例

> Okaeri の配信は毎朝 6 時ではなく、毎日指定時刻に変更

```json
{
  "memory_type": "fact",
  "importance_level": "high",
  "importance_labels": ["project_state", "decision", "correction", "permanent"],
  "entities": [{"type": "project", "canonical": "okaeri"}],
  "topics": ["配信時刻"],
  "supersedes": 4213,
  "assigned_by": "user_explicit",
  "confidence": 1.0
}
```

> 今日の昼はパスタにした

```json
{
  "memory_type": "episode",
  "importance_level": "low",
  "importance_labels": ["transient"],
  "assigned_by": "model_inferred",
  "confidence": 0.6
}
```

---

## スキーマ

### Event 層 (生 data・append-only)

```sql
-- 起きた出来事の生記録。Dreaming が読み直せるように残す。
-- ここに入るのは「入力」であって、解釈済みの記憶ではない。
CREATE TABLE events (
  id           INTEGER PRIMARY KEY,
  session_id   TEXT NOT NULL,
  cwd          TEXT NOT NULL,
  event_type   TEXT NOT NULL,          -- 'user_utterance'|'model_utterance'|
                                       -- 'compact_boundary'|'inbox_snapshot'|
                                       -- 'tool_call'|'file_write'|...
  content      TEXT NOT NULL,          -- 生テキスト or JSON
  occurred_at  INTEGER NOT NULL,
  dream_seq    INTEGER NOT NULL,       -- 発生時点で「まだ処理していない」= 現在の seq
  created_at   INTEGER NOT NULL
);

CREATE INDEX idx_ev_seq    ON events(dream_seq);
CREATE INDEX idx_ev_type   ON events(event_type);
CREATE INDEX idx_ev_cwd    ON events(cwd, dream_seq);

-- Event の証拠 (Evidence)。1 event に複数の証拠が付くことがある。
-- 「その話、誰から聞いた?」 に答えられるようにする。
CREATE TABLE evidence (
  id             INTEGER PRIMARY KEY,
  event_id       INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  evidence_type  TEXT NOT NULL,        -- 'message_id'|'tool_result'|'github_commit'|
                                       -- 'calendar_event'|'mail_id'|'image_path'|'url'
  reference      TEXT NOT NULL,        -- id / URL / path
  captured_at    INTEGER NOT NULL
);

CREATE INDEX idx_evid_event ON evidence(event_id);
CREATE INDEX idx_evid_type  ON evidence(evidence_type);
```

### Projection 層 (Dreaming が作り直す)

```sql
CREATE TABLE memories (
  id                INTEGER PRIMARY KEY,
  session_id        TEXT NOT NULL,
  cwd               TEXT NOT NULL,
  memory_type       TEXT NOT NULL,       -- 'fact'|'episode'|'decision'|'rule'
  content           TEXT NOT NULL,       -- 原文 or 要約
  importance_level  TEXT NOT NULL,       -- 'critical'|'high'|'normal'|'low'
  confidence        REAL DEFAULT 1.0,
  assigned_by       TEXT NOT NULL,       -- 'user_explicit'|'model_inferred'|'dreaming'|...

  occurred_at       INTEGER NOT NULL,    -- Unix 秒 (人が読む用)
  dream_seq         INTEGER NOT NULL,    -- Dreaming 回数 (内部時間)
  valid_from        INTEGER,
  valid_to          INTEGER,
  supersedes        INTEGER REFERENCES memories(id),

  source_path       TEXT,
  source_event_id   INTEGER REFERENCES events(id),  -- どの event から派生した projection か
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX idx_mem_dream_seq   ON memories(dream_seq);
CREATE INDEX idx_mem_source_ev   ON memories(source_event_id);
CREATE INDEX idx_mem_cwd         ON memories(cwd, dream_seq);
CREATE INDEX idx_mem_supersedes  ON memories(supersedes);
CREATE INDEX idx_mem_valid       ON memories(valid_to);
CREATE INDEX idx_mem_level       ON memories(importance_level);

-- 全文検索 (日本語のために trigram)
CREATE VIRTUAL TABLE memories_fts USING fts5(
  content, content='memories', content_rowid='id',
  tokenize='trigram'
);

----------------------------------------------------------------------
-- ラベルの多対多
-- (JSON 配列にしない。後の検索・集計で必要になるため分離する)
----------------------------------------------------------------------

CREATE TABLE labels (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  category     TEXT NOT NULL,   -- 'importance' | 'ring' | 'topic' | 'custom'
  description  TEXT
);

CREATE TABLE memory_labels (
  memory_id    INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  label_id     INTEGER NOT NULL REFERENCES labels(id),
  weight       REAL DEFAULT 1.0,        -- そのラベルがどれだけ強く効くか
  assigned_by  TEXT NOT NULL,
  reason       TEXT,                    -- なぜこのラベルを付けたか
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (memory_id, label_id)
);

CREATE INDEX idx_ml_label ON memory_labels(label_id);

----------------------------------------------------------------------
-- 対象 (誰・何の話か)
-- Dreaming の「名寄せ」の結果を canonical_name に置く
----------------------------------------------------------------------

CREATE TABLE entities (
  memory_id       INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  entity_type     TEXT NOT NULL,       -- 'person'|'customer'|'project'|'file'|'url'
  raw_name        TEXT NOT NULL,       -- 本文中の表記 (「藍」「Ai さん」)
  canonical_name  TEXT NOT NULL,       -- 寄せ先 (「藍さん」)
  assigned_by     TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (memory_id, entity_type, canonical_name)
);

CREATE INDEX idx_ent_canonical ON entities(entity_type, canonical_name);

----------------------------------------------------------------------
-- トピック (自由タグ)
----------------------------------------------------------------------

CREATE TABLE topics (
  memory_id    INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  topic        TEXT NOT NULL,          -- 'LINE broadcast' / 'P/L 6月' 等
  assigned_by  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (memory_id, topic)
);

CREATE INDEX idx_topic ON topics(topic);

----------------------------------------------------------------------
-- Dreaming の記録
----------------------------------------------------------------------

CREATE TABLE dreamings (
  seq         INTEGER PRIMARY KEY,
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  ingested    INTEGER,          -- 取り込んだ memories 数
  classified  INTEGER,          -- 分類し直した数
  merged      INTEGER,          -- 名寄せで統合した数
  promoted    INTEGER,          -- 昇格
  archived    INTEGER,          -- 剪定 (削除ではない)
  notes       TEXT
);

----------------------------------------------------------------------
-- Memory Graph (edges) — 将来拡張の余地。今は書き込むだけ、読みは v3.1+
-- 「Okaeri → LINE → 通知 → 朝配信 → 指定時刻」のような関係チェーンを辿るため。
-- SQLite の WITH RECURSIVE で辿れる。後段で Kuzu 等に export も可能。
----------------------------------------------------------------------

CREATE TABLE edges (
  id             INTEGER PRIMARY KEY,
  from_memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  to_memory_id   INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  relation_type  TEXT NOT NULL,        -- 'supersedes'|'caused_by'|'refers_to'|'part_of'|'contradicts'
  weight         REAL DEFAULT 1.0,
  assigned_by    TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);

CREATE INDEX idx_edges_from  ON edges(from_memory_id, relation_type);
CREATE INDEX idx_edges_to    ON edges(to_memory_id, relation_type);

----------------------------------------------------------------------
-- 名寄せの保留
----------------------------------------------------------------------

CREATE TABLE aliases_pending (
  entity_type   TEXT NOT NULL,
  raw_name      TEXT NOT NULL,
  candidate     TEXT NOT NULL,          -- 寄せ先候補
  confidence    REAL NOT NULL,
  first_seen    INTEGER NOT NULL,
  PRIMARY KEY (entity_type, raw_name, candidate)
);

----------------------------------------------------------------------
-- MCP tool の呼び出し記録
-- (呼ばれない tool は次のバージョンで消す判断のため)
----------------------------------------------------------------------

CREATE TABLE tool_calls (
  called_at   INTEGER NOT NULL,
  tool        TEXT NOT NULL,
  query       TEXT,
  hits        INTEGER NOT NULL,         -- 0 も残す
  session_id  TEXT
);
```

### 内部時間は Dreaming 回数

`occurred_at` は人が読む用に置くだけ。**時間的な並びは `dream_seq` を使う**。
壁時計は環境で桁でぶれる (1 週間まったく動かない環境と、1 日 20 時間走る環境)。
Dreaming は cron で確実に走らせるので、そこを時間の単位にする。

---

## Retrieval Score (動的スコアリング)

**呼び出し順位は保存時に決めない**。問い合わせのたびに計算する。
「今この場面でどれだけ呼び出しやすいか」は、質問と一緒に決まるから。

同じ記憶でも、

- 「現在の Okaeri の仕様は?」 → `project_state`, `decision`, `correction` を強評価
- 「なぜ変更した?」 → 過去の `decision` と `supersedes` された旧記憶も呼び出す
- 「藍さんの件」 → `entities.person=藍さん` を強評価

呼び出し方が変わる。

```
Retrieval Score =
    意味的関連度        (FTS5 の rank、後段でベクトル追加可)
  + ラベル適合度        (質問文脈から推定した importance_labels との一致)
  + 案件一致             (entities.type='project' の canonical 一致)
  + 人物一致             (entities.type='person' の canonical 一致)
  + 新しさ               (dream_seq が新しいほど高い、log scale)
  + 明示重要度           (importance_level を数値化: critical=4/high=3/normal=2/low=1)
  + 未解決性             (labels に 'unresolved' があれば加点)
  + 明示由来ボーナス     (assigned_by='user_explicit' に加点)
  + 証拠強度             (evidence の種類で重みづけ:
                          github_commit / calendar_event > mail_id > tool_result > model_inferred)
  - 失効ペナルティ       (valid_to を過ぎている / supersedes 対象になっている場合に減点)
  - 低信頼ペナルティ     (confidence が低い場合に減点)
```

各項の重みは MCP tool の `search` が既定値を持ち、
呼び出し側 (モデル) が `weights` パラメータで一時的に上書きできる。

### なぜ検索時に動的か

DB 側に単一スコアを固定保存すると:
- 質問が変わっても同じ順位で返す (「なぜ?」 で失効記憶が出ない)
- 新しい記憶が入るたびに全件再スコアリングが要る
- 「あの人物の件」で引きたいときに人物軸で並べ替えられない

動的計算にすれば、質問の性格 (現在/過去/人物/案件) を Score 計算に混ぜられる。

---

## Dreaming (夜の処理)

**v3 の本体はここ**。DB は入れ物にすぎない。
断片を意味の塊に組み直し、SQL 上に **カテゴリと分類** をつけていくのが仕事。

脳が睡眠中にやっていることに近い。日中に触れたものは
そのままでは断片で、寝ている間に束ねられて翌日に取り出せる形になる。

### 入力ソース (2 つだけ)

hook が既に書いてくれているものを使う。新規保存の path は増やさない。

| 出所 | 中身 | 頻度 |
|---|---|---|
| `.nenrin/inbox/YYYY-MM-DD.md` | 現在地・ログ (モデルが自分の言葉で残した記録) | 1 日分 |
| `memories` の `memory_type='compact_boundary'` 行 | PreCompact 時の境界メモ | 圧縮ごと |

INBOX の md は Dreaming の前段で `memories` に取り込む。
以後は SQL 経由で扱う。md 本体は残す (人が読める形は消さない)。

### いつ走らせるか

外部 cron。**セッション内から動かさない**。

```
既定:  毎日 03:00 (端末が起きているとき)
      + マシン起動時 (前回から 20 時間以上空いたら)
```

**cron を止めれば Dreaming は走らない**。それだけ。
「動いていない」は環境の状態であって、hook が判断すべきことではない。

### 中で何をするか (7 段)

```
1. Event 取り込み   INBOX と PreCompact の記録を events に append
                    (INBOX の 1 エントリ = 1 event、evidence にファイルpath を残す)
2. Projection 再構築 前回 Dreaming 以降の events を読み、memories に落とし直す
3. 分類            memory_type / importance_level / importance_labels を付ける
4. 対象抽出         entities (人物・案件・顧客) を抜き出す
5. 名寄せ           「藍」「Ai さん」→ canonical `藍さん` に寄せる
6. 関係付け         supersedes / caused_by / refers_to を edges に書く
                    昇格 (何度も参照される candidate → trunk)
                    失効 (新しい記憶が supersedes する旧記憶に valid_to)
7. 剪定             importance=low + valid_to 過ぎ を archived に
                    (削除ではなく順位を下げる)
```

分類は Claude に本文 (event の content) を渡して JSON で返させる。
返ってきた JSON の shape を `assigned_by='dreaming'` として保存する。

**分類スキーマが後で変わっても、events は生きているので、
Dreaming を回し直せば新しい projection ができる**。これが Event Sourcing の効き所。

### 「きれいに分類する」の中身

Dreaming が毎回チェックする 2 つ:

1. **同じ対象が別名になっていないか** (名寄せ)
   - 「藍さん」「藍」「Ai さん」→ すべて `person:藍さん` に寄せる
   - 確信を持てないものは `aliases_pending` に積んで、
     次に user が言及したときに正解候補として出す
2. **1 つの記憶が複数の分類にまたがっていないか** (分解)
   - 「6 月 P/L で藍さんの給料が double count」 は
     - `entities: [{project: freee}, {person: 藍さん}]`
     - `topics: [P/L 6月, 給料 double count]`
     - `importance_labels: [correction, unresolved]`
   - 1 記憶 複数タグを許す。片方だけで引いても両方から辿れる

**削除はしない、ラベルを変える / valid_to を打つ / archived を追加するだけ**。
消したものは返せない。剪定は返却順位を下げる操作にする。

---

## MCP tool

hooks で溜めたものを、モデルが必要な時に呼ぶ。**常時ロードしない**。

```yaml
nenrin.search:
  args:
    query: string
    limit?: int (default 5)
    cwd?: string
    weights?: object       # Retrieval Score 各項の一時上書き
    intent?: string        # 'current_state'|'history'|'why_changed'
  returns: [{ id, dream_seq, memory_type, content, importance_level,
              labels: {...}, entities: [...], topics: [...],
              valid_from, valid_to, supersedes,
              score, score_breakdown }]
  behavior: |
    Retrieval Score で並べ替え。intent があれば各項の既定重みを調整する
    (例: intent='current_state' なら失効ペナルティを重く、
      intent='why_changed' なら supersedes 元も含めて返す)。
    hits=0 なら「見つからなかった + 条件を緩めた結果」を返す。

nenrin.recall_by_entity:
  args: { entity_type: string, name: string, limit?: int (default 10) }
  behavior: |
    canonical_name で完全一致。人物や案件の履歴を一気に引く。

nenrin.recall_by_topic:
  args: { topic: string, limit?: int (default 10) }
  behavior: |
    トピックで絞る。前方一致も許す (「P/L」で「P/L 6月」も引ける)。

nenrin.recall_by_label:
  args: { label: string, category?: string, limit?: int (default 10) }
  behavior: |
    importance_labels (decision / unresolved / failure 等) or
    年輪 label (root / trunk / branch / leaf) でフィルタ。

nenrin.recent:
  args: { limit?: int (default 10), cwd?: string, memory_type?: string }
  behavior: dream_seq 降順で最新 N 件

nenrin.stats:
  args: {}
  returns: {
    total_memories, by_level: {...}, by_ring_label: {...},
    dreamings_run, last_dreaming_at,
    hook_give_ups, aliases_pending_count, tool_call_counts
  }
```

### 0 件問題を search 側で解く

hook で「書け」と止めない。書かせたい範囲を hook が正しく判断できないため。

代わりに **search が「見つからなかった → 条件を緩めた結果」も一緒に返す**。
0 件で空を返すと、モデルは「無い」と結論して次に進んでしまう。
「近いものならこれ」を添えれば、判断のもう一段が働く。

```
query="6月給料 double count"
→ hits=0
  fallback (cwd 制約を外し、synonym で再検索):
    [ #142  6月 P/L 赤字 -¥398,060  (dream_seq=8)
      #144  給料手当 4名 削除判定    (dream_seq=8) ]
```

### 呼ばれない tool は消す

`tool_calls` を数え、**1 ヶ月呼ばれない tool は次のバージョンで消す**。
「便利そう」で足した tool は残っても呼ばれない。呼ばれないなら要らない。

---

## v2 の INBOX との関係

**INBOX は残す**。移し替えない。

- 人が開いて読める形が別レイヤーとして要る (人が確認したい時)
- markdown は git diff にも乗る。DB の中身は git で追えない
- Dreaming の入力ソースの 1 つとして INBOX を読む

```
hooks が INBOX と memories の両方に書く
      ↓
Dreaming が memories を整理する
      ↓
MCP tools が memories を返す

INBOX は残る (人が読む用 + 冗長化)
```

役割が違うので二重で正しい。
人が読むためのものと、機械が引くためのものを兼用させると、
どちらの要件も中途半端になる。

---

## 安全弁 (v1 / v2 から踏襲)

- DB ファイル `~/.claude/nenrin.db` が壊れていたら **その場で作り直す**。
  中身は復旧しない (再生成できるのは新しい記憶だけ)。
  hook は黙って正常終了する。
- 書き込み例外は `giveUps` を 1 増やして黙る。
- MCP tool が呼ばれて DB が無ければ、空 + `stats.db_missing=true` を返す。
- Dreaming が走っている間、hook は WAL で並列に書き込める。
  Dreaming が長時間ロックを取る操作 (`VACUUM` 等) をするときは
  `PRAGMA busy_timeout` で待つ。

**assigned_by の由来分離** も安全弁の 1 種として効く。
`user_explicit` は勝手に上書きしない。
`model_inferred` は次の user 発話で否定されたら
`supersedes` で無効化される。

---

## OSS 配布上のこと

- SQLite ファイル `~/.claude/nenrin.db` は **利用者ごとにローカル**。
  記憶は端末を越えない (プライバシー / 混線防止)。
- スキーマは `hooks/lib/schema.sql` を初回に流す。
- マイグレーションは `PRAGMA user_version` で管理。
  列が増えても既存 DB は自動で追随する。
- **今の INBOX (v2) 利用者が v3 に上げても壊れない**
  (INBOX は残す、初回起動で空の DB が作られるだけ)。

---

## これで防げるもの / 防げないもの

| | 防げるか |
|---|---|
| 事実そのものが失われる (1 年前の顧客名等) | **防げる** |
| なぜ重要だったかが消える | **防げる** (importance_labels) |
| 訂正した記憶が古い形で残り続ける | **防げる** (supersedes / valid_to) |
| AI が勝手に推定した内容がユーザー発話に混ざる | **防げる** (assigned_by 分離) |
| 質問の性格に応じて呼び出しが変わる | **防げる** (Retrieval Score 動的) |
| **「その話、誰から聞いた?」に答えられない** | **防げる** (evidence) |
| **分類スキーマの後の変更で古い記憶が使えなくなる** | **防げる** (Event Sourcing、Dreaming 回し直し) |
| **「先週の時点で何を知っていた?」が再現できない** | **防げる** (events の順序で time travel) |
| 圧縮で流れを見失う | v2 で防いだ |
| 判断基準が薄れる | v1 で防いだ |
| GB 単位の記憶を残す | **防げる** (継続運用者に効く) |
| **記憶同士の関係を辿る (「なぜこうなった?」の連鎖)** | v3.1+ (edges 表は用意、辿る MCP は後で) |
| 相手の言葉の読み違い | 防げない |
| 名寄せの初回誤判定 | `aliases_pending` で緩和 (根絶しない) |

**「思い出せる」が到達点で「間違えない」ではない**。
思い出せるようにする仕組みが、v1 / v2 / v3 で一通り揃うことになる。

---

## この先 (v3.1+ の余地、実装しない)

将来のために形だけ入れておく。

- **Memory Graph の走査** — `edges` 表は今から入れる。読む MCP tool
  (`recall_related`) は使い方が固まってから。
- **ベクトル検索** — `sqlite-vss` で embedding 列を追加。
  FTS5 の rank と加算するだけ。既存 API を壊さない。
- **他 LLM 対応** — DB は Claude 専用ではない。GPT / Gemini / Qwen / Codex /
  Cursor が同じ SQLite を読み書きできる。MCP tool の interface が共通なら、
  それぞれの hook 実装があればよい。**記憶レイヤーだけ共有される**姿。
  (この位置づけは README 側に書く。仕様は変えない)
