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

## この doc の前提

- 実行環境は Claude Code の **月額プラン内** を想定する。API 従量課金は
  しない設計にする (Dreaming も hook から呼び出す)。 rate limit 内で
  収まるように 1 サイクルの LLM call 回数を絞る。
- **DB は project ローカル** (`.nenrin/nenrin.db`)。v1 で確立した
  「親ディレクトリを辿らない」規律を DB 層にも継承する。
  秘書 / boss / meer / boost / okaeri 等の別人格 / 別役割セッションが
  同じ物理マシンで走っていても、記憶は混ざらない。
- 分類の 1 サイクルは **1 日 = 1 LLM call が基本**。events を 1 件ずつ
  分類する設計は取らない (数年分の rebuild が現実的にならないため)。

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

---

## 3 層のアーキテクチャ (Event Sourcing + 日次 Dreaming)

```
[hooks]           [SQLite: events]        [Projection]         [MCP tools]
────────         ─────────────────       ──────────           ──────────
書く              残す (immutable)         組み直す               読む
(自動 / 即時)                              (1日 batch)

PreCompact  ─┐
UserPrompt  ─┼──▶  events (append-only)          ┌─▶ memories  ──▶ search
Stop        ─┘     evidence                      │   labels          recall_by_*
                          │                       │   memory_labels   recent
                          ▼                       │   entities        stats
                    inbox_snapshot ──▶  Dreaming ─┤   topics
                    (1日1回 md 生成)   (1日 batch) │
                                                  └─▶ inbox_projection
                                                      (人が読む用の md 出力)
```

**Event が生 data。Memory も INBOX も Projection**。

- `events` は append-only, immutable。書き足すだけで消さない
- **INBOX の md は Projection**。events から Dreaming が生成する
  (人が読める形として。SQL 側 が primary)
- `memories` は Dreaming が events を再解釈して作り直す
  (何度でも作り直せる)
- **過去のある時点の memory state を再構築できる**
  (「先週の時点で何を知っていた?」に答えられる)
- 分類スキーマの後の変更に強い (Dreaming を回し直せば新しい projection)

書き込みの流れ:

- **書くのは hooks** → events に append (壊せない生 data)
- **組み直すのは Dreaming** → events を **1 日 batch でまとめて** LLM に渡し、
  複数の memory を JSON 配列で返させて INSERT
- **読むのは MCP tools** → memories を RRF スコアで返す
- **証拠 (Evidence) は events と一緒に残す** → 後で「なぜそう判断した?」に辿れる

**events は消さない。memories は捨てて作り直す**。
これが Event Sourcing の骨。

### Dreaming の processing 単位 = 1 日

**event 1 件 = 1 LLM call の設計は取らない**。数年分の rebuild が
現実的にならず、月額プランの rate limit にも収まらない。

代わりに:

```
1 日の events (数百〜数千件) を 1 つの prompt にまとめて LLM に渡す
      ↓
LLM が「以下の memory JSON 配列」を返す (数十件〜数百件)
      ↓
Dreaming が transaction 1 発で SQL に INSERT
```

1 サイクル = 1 LLM call が原則。1 日の events が大きすぎる時だけ
chunk 分け (半日単位 等)。これで:

- 1 日 = 1 call、年 = ~365 call、月額プラン内で余裕
- rebuild = 過去日数分 call = 数年ぶんでも数千 call = 数時間で完走
- rate limit は 1 日 1 call ペースなら 100 台のプロジェクトを並列で回しても問題ない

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

   **昇格 (candidate → trunk) は Dreaming が自動でやらない**。
   candidate 候補提示のみ、trunk 化は `/nenrin-ring` の人手承認。
   夜間に人格が勝手に更新されると、翌朝ふるまいが変わる事故になる。

5. **有効期間 (時間軸)**
   - `valid_from` / `valid_to` — 期間
   - `supersedes` — 「これがこの記憶を上書きした」を明示

   > 例: 「毎朝6:00配信」→ 「毎日指定時刻」 の
   > 新記憶が `supersedes = 旧記憶の memory_uuid`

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
  "supersedes": "3f7c...",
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

## Memory の同一性 = 決定論的 hash

**memory の id を rebuild で保つには、id を保存するのでなく計算する**。

```
memory_uuid = hash(
    source_batch_id       -- どの日の Dreaming batch から派生したか
  + within_batch_seq      -- その batch 内で何番目の memory か
  + classifier_version    -- 分類 prompt のバージョン
  + projection_version    -- 出力スキーマのバージョン
)
```

- 同じ (batch, seq, classifier, projection) の組は **常に同じ uuid**
- 既に生成済みの memory は **キャッシュ hit で LLM 呼ばない**
- `classifier_version` bump 時のみ再 classify
- `projection_version` だけ bump (新列追加) は default 値で埋めて uuid 更新

**edges や supersedes の FK は memory_uuid を使う** → rebuild で orphan にならない。

---

## スキーマ

### Event 層 (生 data・append-only)

```sql
-- 起きた出来事の生記録。Dreaming が読み直せるように残す。
-- ここに入るのは「入力」であって、解釈済みの記憶ではない。
CREATE TABLE events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,   -- 再利用しない
  session_id    TEXT,                                -- resume/compact で変わり得る
  transcript_path TEXT NOT NULL,                     -- session をまたぐ安定 key
  event_type    TEXT NOT NULL CHECK (event_type IN (
                  'user_utterance','model_utterance',
                  'compact_boundary','inbox_snapshot',
                  'tool_call','file_write','session_start'
                )),
  content       TEXT NOT NULL CHECK (length(content) < 65536),
  content_hash  TEXT NOT NULL,                       -- idempotency 用 (sha256:...)
  occurred_at   INTEGER NOT NULL,                    -- Unix ms
  created_at    INTEGER NOT NULL,
  source_path   TEXT,                                -- 出所ファイル
  source_line   INTEGER,
  UNIQUE (transcript_path, source_path, source_line, content_hash)
);

CREATE INDEX idx_ev_occurred ON events(occurred_at);
CREATE INDEX idx_ev_type     ON events(event_type);

-- append-only を DB 側で強制する
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only'); END;

-- Event の証拠 (Evidence)。1 event に複数の証拠が付くことがある。
-- 「その話、誰から聞いた?」 に答えられるようにする。
CREATE TABLE evidence (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       INTEGER NOT NULL REFERENCES events(id) ON DELETE RESTRICT,
  evidence_type  TEXT NOT NULL CHECK (evidence_type IN (
                   'message_id','tool_result','github_commit',
                   'calendar_event','mail_id','image_path','url'
                 )),
  reference      TEXT NOT NULL,
  captured_at    INTEGER NOT NULL
);

CREATE INDEX idx_evid_event ON evidence(event_id);

CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence
  WHEN old.event_id IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;

-- Dreaming が処理した batch の記録。
-- ここに 1 行入るごとに 1 日分の projection が固定される。
CREATE TABLE dreaming_batches (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_date           TEXT NOT NULL,                -- 'YYYY-MM-DD'
  started_at           INTEGER NOT NULL,
  ended_at             INTEGER,
  events_processed     INTEGER,
  memories_generated   INTEGER,
  classifier_version   TEXT NOT NULL,
  projection_version   TEXT NOT NULL,
  model_id             TEXT NOT NULL,
  prompt_hash          TEXT NOT NULL,
  input_tokens         INTEGER,
  output_tokens        INTEGER,
  status               TEXT NOT NULL CHECK (status IN (
                         'running','done','failed','partial'
                       )),
  notes                TEXT,
  UNIQUE (batch_date, classifier_version, projection_version)
);

CREATE INDEX idx_batch_date ON dreaming_batches(batch_date DESC);
```

### Projection 層 (Dreaming が作り直す)

```sql
CREATE TABLE memories (
  memory_uuid       TEXT PRIMARY KEY,          -- 決定論的 hash
  batch_id          INTEGER NOT NULL REFERENCES dreaming_batches(id),
  within_batch_seq  INTEGER NOT NULL,
  classifier_version TEXT NOT NULL,
  projection_version TEXT NOT NULL,

  memory_type       TEXT NOT NULL CHECK (memory_type IN (
                      'fact','episode','decision','rule'
                    )),
  content           TEXT NOT NULL,
  importance_level  TEXT NOT NULL CHECK (importance_level IN (
                      'critical','high','normal','low'
                    )),
  confidence        REAL NOT NULL DEFAULT 1.0 CHECK (confidence BETWEEN 0 AND 1),
  assigned_by       TEXT NOT NULL CHECK (assigned_by IN (
                      'user_explicit','model_inferred','rule_engine',
                      'dreaming','human_review'
                    )),
  locked            INTEGER NOT NULL DEFAULT 0, -- 1 = Dreaming が上書き禁止

  occurred_at       INTEGER NOT NULL,
  valid_from        INTEGER,
  valid_to          INTEGER,
  is_superseded     INTEGER NOT NULL DEFAULT 0, -- H17 materialize
  supersedes        TEXT REFERENCES memories(memory_uuid),

  -- Dreaming が「なぜこの分類にしたか」を残す (デバッグ性)
  reasoning_trace   TEXT,                       -- JSON

  source_event_id   INTEGER REFERENCES events(id),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE INDEX idx_mem_batch       ON memories(batch_id);
CREATE INDEX idx_mem_type        ON memories(memory_type);
CREATE INDEX idx_mem_level       ON memories(importance_level);
CREATE INDEX idx_mem_valid       ON memories(valid_to) WHERE valid_to IS NOT NULL;
CREATE INDEX idx_mem_active      ON memories(is_superseded, valid_to);
CREATE INDEX idx_mem_supersedes  ON memories(supersedes);
CREATE INDEX idx_mem_occurred    ON memories(occurred_at);

-- 全文検索 (日本語のため trigram)
CREATE VIRTUAL TABLE memories_fts USING fts5(
  content, content='memories', content_rowid='rowid',
  tokenize='trigram'
);

-- FTS5 external content mode は sync trigger を自分で書く必要がある
CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content)
    VALUES('delete', old.rowid, old.content);
END;
CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content)
    VALUES('delete', old.rowid, old.content);
  INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
END;

----------------------------------------------------------------------
-- ラベルの多対多
----------------------------------------------------------------------

CREATE TABLE labels (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  category     TEXT NOT NULL CHECK (category IN (
                 'importance','ring','custom'
               )),
  description  TEXT
);

CREATE TABLE memory_labels (
  memory_uuid  TEXT NOT NULL REFERENCES memories(memory_uuid) ON DELETE CASCADE,
  label_id     INTEGER NOT NULL REFERENCES labels(id),
  weight       REAL DEFAULT 1.0,
  assigned_by  TEXT NOT NULL,
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (memory_uuid, label_id)
);

CREATE INDEX idx_ml_label ON memory_labels(label_id);

----------------------------------------------------------------------
-- 対象 (誰・何の話か)
----------------------------------------------------------------------

CREATE TABLE entities (
  memory_uuid     TEXT NOT NULL REFERENCES memories(memory_uuid) ON DELETE CASCADE,
  entity_type     TEXT NOT NULL CHECK (entity_type IN (
                    'person','customer','project','file','url'
                  )),
  raw_name        TEXT NOT NULL,             -- 本文中の表記
  canonical_name  TEXT NOT NULL,             -- 寄せ先
  assigned_by     TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (memory_uuid, entity_type, canonical_name)
);

CREATE INDEX idx_ent_canonical ON entities(entity_type, canonical_name);
CREATE INDEX idx_ent_raw       ON entities(entity_type, raw_name);

----------------------------------------------------------------------
-- トピック (自由タグ)
----------------------------------------------------------------------

CREATE TABLE topics (
  memory_uuid  TEXT NOT NULL REFERENCES memories(memory_uuid) ON DELETE CASCADE,
  topic        TEXT NOT NULL,
  assigned_by  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (memory_uuid, topic)
);

CREATE INDEX idx_topic ON topics(topic COLLATE NOCASE);

----------------------------------------------------------------------
-- 名寄せの保留
----------------------------------------------------------------------

CREATE TABLE aliases_pending (
  entity_type   TEXT NOT NULL,
  raw_name      TEXT NOT NULL,
  candidate     TEXT NOT NULL,
  confidence    REAL NOT NULL,
  first_seen    INTEGER NOT NULL,
  PRIMARY KEY (entity_type, raw_name, candidate)
);

----------------------------------------------------------------------
-- state (v2 の nenrin-state.json を吸収)
-- 素朴 read-modify-write の lost update を避けるため DB 側に置く
----------------------------------------------------------------------

CREATE TABLE kv_state (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

----------------------------------------------------------------------
-- MCP tool の呼び出し記録
----------------------------------------------------------------------

CREATE TABLE tool_calls (
  called_at   INTEGER NOT NULL,
  tool        TEXT NOT NULL,
  query       TEXT,
  hits        INTEGER NOT NULL,
  session_id  TEXT
);
```

**edges (Memory Graph) は v3.1+**。今は schema から外す。
入れておくと rebuild で毎回 orphan 化する純負債になるため。
v3.1 で入れる時は `from_uuid` / `to_uuid` で memory_uuid 参照する形にする。

---

## Retrieval Score = RRF (Reciprocal Rank Fusion)

**加算式は取らない**。理由は adversarial review の C12 で確認済み:
`bm25()` は負値 (-30〜-3)、`importance_level` は 1-4、`log(occurred_at)` は
数千日で ~3.5 と桁が違い、正規化せずに足すと **FTS の rank が単独で
全順位を決めてしまい、重みを弄っても意味が無い**。

代わりに RRF (Google 検索と同じ方式) を採る。**各軸で独立に順位を出し、
順位だけを統合する**。

```
各軸で top N を取り、それぞれ順位を返す:
  R_semantic   = FTS5 の rank 順位
  R_entity     = entity 一致件数の順位
  R_topic      = topic 一致件数の順位
  R_recency    = occurred_at 新しさ順位
  R_importance = importance_level の順位
  R_authority  = source_authority (下記) の順位

RRF スコア:
  score(m) = Σ_axis  w_axis / (k + R_axis(m))

  k = 60 (Google 論文の既定)
  w_axis = intent ごとの重み table (下記)
```

### source_authority に統合

adversarial review の H19 で指摘された「user_explicit が bonus + no_penalty +
evidence + importance で 3-4 重加点」を防ぐため、
**assigned_by / confidence / evidence を単一 `source_authority (0.0-1.0)` に統合**
してから使う。

```
source_authority(m) =
    assigned_by_weight[m.assigned_by]      -- user_explicit=1.0, dreaming=0.5, ...
  × m.confidence
  × evidence_bonus[max(m.evidence_types)]   -- github_commit>calendar>mail>tool>none
```

### intent ごとの重み table

MCP tool の `search(intent=...)` で切り替える。

| axis | current_state | history | why_changed |
|---|---|---|---|
| semantic   | 1.0 | 1.0 | 1.0 |
| entity     | 1.0 | 1.0 | 1.0 |
| topic      | 1.0 | 1.0 | 1.0 |
| recency    | 1.5 | 0.5 | 0.5 |
| importance | 1.0 | 1.0 | 1.0 |
| authority  | 1.0 | 1.0 | 1.0 |

- **current_state (default)**: 現在の事実を返す。`valid_to` を過ぎたものは除外。
  supersedes 対象になっている memory も除外。
- **history**: 過去の事実も返す。除外なし。
- **why_changed**: `supersedes` の連鎖を辿って旧記憶も一緒に返す。

### score_breakdown

MCP tool が `verbose=true` で返す形式。モデルが「なぜこれが top か」
を自分で読める形にする。

```json
{
  "score": 0.0234,
  "score_breakdown": {
    "components": {
      "semantic":   { "rank": 2, "weight": 1.0, "contribution": 0.0161 },
      "entity":     { "rank": 1, "weight": 1.0, "contribution": 0.0164 },
      "topic":      { "rank": 5, "weight": 1.0, "contribution": 0.0154 },
      "recency":    { "rank": 12, "weight": 1.5, "contribution": 0.0208 },
      "importance": { "rank": 3, "weight": 1.0, "contribution": 0.0159 },
      "authority":  { "rank": 1, "weight": 1.0, "contribution": 0.0164 }
    },
    "total": 0.0234,
    "notes": ["valid_to filtered (intent=current_state)"]
  }
}
```

---

## Dreaming (夜の処理)

**v3 の本体はここ**。DB は入れ物にすぎない。
1 日分の events を意味の塊に組み直し、SQL 上に カテゴリと分類 をつけていくのが仕事。

脳が睡眠中にやっていることに近い。日中に触れたものは
そのままでは断片で、寝ている間に束ねられて翌日に取り出せる形になる。

### 入力ソース

hook が既に events に append してくれているものを使う。

| 出所 | event_type | 頻度 |
|---|---|---|
| モデル発話・ユーザー発話 | `user_utterance` / `model_utterance` | 会話ごと |
| PreCompact 境界 | `compact_boundary` | 圧縮ごと |
| INBOX snapshot | `inbox_snapshot` | UserPromptSubmit で checkpoint 発火時 |
| SessionStart 復元 | `session_start` | セッション起動時 |

### いつ走らせるか

**Dreaming は Claude Code の hook 経由で回す**。外部 cron や独立プロセスは
使わない (月額プランで動かすには session 内から起動する必要があるため)。

```
既定: SessionStart hook で日付が変わっていたら前日分を Dreaming
     (前回 Dreaming の batch_date と比較)
     手動: /nenrin-dream で当日分を任意タイミングで
```

これで自動 cron の失敗・二重起動・端末電源オフの累積を全部避けられる。
「動いていない」は「今日 Claude Code を起動していない」と等しくなる。

### 中で何をするか (1 サイクル)

```
1. 未処理 batch 判定  dreaming_batches の最新 batch_date を見て、
                      それ以降で events が積まれている日付を列挙
2. batch ロック取得    dreaming_batches に status='running' を INSERT
                      (二重起動 guard、UNIQUE(batch_date,...) で衝突検出)
3. events 取得         対象日の events を occurred_at 昇順で読む
4. 1 LLM call         events 全部を 1 prompt に入れ、以下を JSON 配列で返させる:
                        - memory_type / importance_level / importance_labels
                        - entities (raw_name + canonical_name 候補)
                        - topics
                        - supersedes 候補 (過去 memory の uuid)
                        - reasoning_trace (なぜこの分類にしたか)
5. memory_uuid 計算   hash(batch_id + within_batch_seq +
                            classifier_version + projection_version)
6. INSERT              transaction 1 発で memories / memory_labels /
                      entities / topics に投入
7. 名寄せ              raw_name → canonical_name の候補が既存 canonical と
                      合わない時は aliases_pending に積む
8. supersedes 反映     LLM の supersedes 候補を検証 (同一 entity + 同一 topic
                      + 時期重複 が必要条件)、通れば旧 memory の
                      valid_to = 今、is_superseded = 1 を UPDATE
9. batch 完了記録      dreaming_batches に events_processed / memories_generated /
                      input_tokens / output_tokens / status='done'
```

**分類は Claude に events content をまとめて渡して 1 回で JSON 配列返しさせる**。
LLM は JSON mode で呼び、schema violation は 3 回まで retry。
それでも壊れた event は `classify_status='failed'` を events (別テーブル
`event_classify_status`) に記録して skip。次 Dreaming で再試行。

### 名寄せ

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

### rebuild

`classifier_version` を bump した時のみ、過去 batch を再 Dreaming する。
`projection_version` だけ bump (新列追加) なら、既存 memory は default 値で
埋めて `projection_version` UPDATE、LLM は呼ばない。

**削除はしない、valid_to を打つ / archived を追加するだけ**。
消したものは返せない。剪定は返却順位を下げる操作にする。

---

## MCP tool

hooks で溜めたものを、モデルが必要な時に呼ぶ。**常時ロードしない**。

```yaml
nenrin.search:
  args:
    query: string
    limit?: int (default 5)
    intent?: 'current_state' | 'history' | 'why_changed'   # default 'current_state'
    filter?:
      entities?: [{ type, name }]
      labels?:   [{ name, category }]
      topics?:   [string]
      memory_type?: string
    weights?: object       # RRF 軸ごとの重み一時上書き ([0, 10] clamp)
    verbose?: bool         # default false; true で score_breakdown を返す
  returns: {
    hits: [{ memory_uuid, memory_type, content, importance_level,
             labels: {...}, entities: [...], topics: [...],
             valid_from, valid_to, is_superseded,
             score, score_breakdown? }],
    fallback?: [...],                          # 0 件時のみ、hits と分離
    relaxed_conditions?: ["synonym: X→Y", ...] # fallback で緩めた条件
  }

nenrin.recall_by_entity:
  args: { entity_type, name, limit?: int (default 10) }
  behavior: |
    canonical_name + raw_name の両方に match (H13)。
    0 hit 時は aliases_pending 候補を suggested_canonical に添える。

nenrin.recall_by_topic:
  args: { topic, limit?: int (default 10) }
  behavior: 前方一致許可 (「P/L」で「P/L 6月」も引ける)。

nenrin.recall_by_label:
  args: { label, category?: 'importance'|'ring'|'custom', limit?: int }
  behavior: importance_labels / 年輪 label でフィルタ。

nenrin.recent:
  args: { limit?: int (default 10), memory_type?: string }
  behavior: occurred_at 降順で最新 N 件。

nenrin.stats:
  args: {}
  returns: {
    total_memories, by_level: {...}, by_ring_label: {...},
    dreaming_batches_run, last_dreaming_at,
    hook_give_ups, aliases_pending_count, tool_call_counts
  }
```

### 0 件問題を search 側で解く

hook で「書け」と止めない。書かせたい範囲を hook が正しく判断できないため。

代わりに **search が「見つからなかった → 条件を緩めた結果」も一緒に返す**。
ただし **hits と fallback を別 field で返す** (H10)。
モデルが fallback を「事実」として誤引用しないため。

### 呼ばれない tool は消す

`tool_calls` を数え、**1 ヶ月呼ばれない tool は次のバージョンで消す**。
「便利そう」で足した tool は残っても呼ばれない。呼ばれないなら要らない。

---

## Hook

### 発火と責務

| Event | 誰が | やること |
|---|---|---|
| `UserPromptSubmit` | モデル | 一定トークンごとに現在地を INBOX (md) に書く (v2 継承) |
| `PreCompact` | 機械 | 境界を events に append (`event_type='compact_boundary'`) |
| `SessionStart` | 機械 | 現在地の md を復元 + 前日分の Dreaming を回す |
| `Stop` | 機械 | (追加検討) turn 完了時に events snapshot |

**Claude Code に `PostCompact` hook は無い**ため、圧縮直後の復元は
`SessionStart(matcher='compact')` で行う。CHECKPOINT.md の該当箇所も
これに合わせて訂正する。

### hook は events に何を書くか

- **hook は events を書く** (GPT 提案採用)
- INBOX の md は **hook が書き、Dreaming も再生成する両建て**
  - hook 側の md 書きは「その瞬間にモデルが自分の言葉で残す」ためのもの (v2 の checkpoint)
  - Dreaming 側の md 生成は「1 日分の projection として整える」もの
  - 素朴には別ファイル (`inbox/YYYY-MM-DD.md` vs `inbox/YYYY-MM-DD.dream.md`) にする

### 冪等性

hook が書き込む前に content_hash を計算し、events の UNIQUE 制約
`(transcript_path, source_path, source_line, content_hash)` で
重複 append を DB 側で弾く。cron の二重起動・Dreaming 中断再開でも
events が水増しされない。

---

## 安全弁 (v1 / v2 から踏襲 + v3 で強化)

### 破損検出は SQLITE_CORRUPT のみ

v3 で最も危ない失敗モードは、「DB が壊れていたら作り直す」safeguard が
Dreaming の長 tx や別 hook の `SQLITE_BUSY` を「壊れた」と誤判定し、
**DB を unlink → 全記憶消失** することだった (adversarial C8)。

- 再作成は **SQLITE_CORRUPT のみ** に限定する
- それ以外 (`SQLITE_BUSY`, timeout, permission) は `giveUp++` で戻る
- 再作成する時も **unlink せず** `nenrin.db.broken-YYYY-MM-DD-HHMM` にリネーム
- 破損時にファイル名で残しておけば、後で SQLite recovery tool で救える

### WAL checkpoint 戦略

- Dreaming の transaction は **1 batch = 短い tx に分割**
  (batch commit ごとに `PRAGMA wal_checkpoint(PASSIVE)`)
- Dreaming 開始前に `wal_checkpoint(TRUNCATE)` 強制
- hook の timeout は 5 秒。5 秒で書けなければ `giveUp` として INBOX 側の
  md には残す (H2 = Event Sourcing の看板が実質嘘にならないように)

### state は SQLite に統合

v2 の `~/.claude/nenrin-state.json` の read-modify-write lost update を避けるため、
state は `kv_state` テーブルに移す。同一 tx で giveUp カウントも加算。

### Dreaming 二重起動 guard

- `dreaming_batches` の `UNIQUE (batch_date, classifier_version, projection_version)`
  で INSERT 衝突 = 二重起動検出
- 加えて OS-level lockfile (`.nenrin/dreaming.lock`) を flock で取る
- 既に走っていたら即 exit

### giveUps

黙って諦めた回数を数えるのは v2 から踏襲。v3 では `kv_state` に置く。
`nenrin.stats.hook_give_ups` で観測できる。

---

## OSS 配布上のこと

- SQLite ファイル `.nenrin/nenrin.db` は **project ローカル**。
  秘書 / boss / meer / boost / okaeri 等の別役割セッションが同じ
  物理マシンで走っても、記憶は混ざらない。v1 で確立した
  「親 CLAUDE.md を辿らない」規律を継承。
- スキーマは `hooks/lib/schema.sql` を初回に流す。
- マイグレーションは `PRAGMA user_version` で管理。
  列型変更や UNIQUE 後付けは dual-write cutover pattern を使う
  (migration DSL の導入は v3.1 候補)。
- **今の INBOX (v2) 利用者が v3 に上げても壊れない**
  (INBOX は残る、初回起動で空の DB が作られるだけ、Dreaming が動くまで
  MCP は空を返す)。
- **OneDrive / Dropbox 同期回避** は project ローカル DB 採用で
  基本的に自然解消 (project ディレクトリを同期対象から外していれば済む)。
  global path (`~/.claude/`) は Windows OneDrive で `.db-wal` が
  掴まれる事故が起こるが、v3 は project ローカルなのでこれを踏まない。

---

## これで防げるもの / 防げないもの

| | 防げるか |
|---|---|
| 事実そのものが失われる (1 年前の顧客名等) | **防げる** |
| なぜ重要だったかが消える | **防げる** (importance_labels) |
| 訂正した記憶が古い形で残り続ける | **防げる** (supersedes / valid_to) |
| AI が勝手に推定した内容がユーザー発話に混ざる | **防げる** (assigned_by 分離 + source_authority) |
| 質問の性格に応じて呼び出しが変わる | **防げる** (RRF + intent) |
| 「その話、誰から聞いた?」に答えられない | **防げる** (evidence) |
| 分類スキーマの後の変更で古い記憶が使えなくなる | **防げる** (Event Sourcing + classifier_version) |
| 「先週の時点で何を知っていた?」が再現できない | **防げる** (events の順序で time travel) |
| 圧縮で流れを見失う | v2 で防いだ |
| 判断基準が薄れる | v1 で防いだ |
| GB 単位の記憶を残す | **防げる** (継続運用者に効く) |
| API 費用の青天井 | **防げる** (月額プラン内 + 1 日 batch 単位) |
| 別 lane の記憶が混ざる (人格の越境汚染) | **防げる** (project ローカル DB) |
| Dreaming が「なぜその分類をしたか」が追えない | **防げる** (reasoning_trace) |
| **記憶同士の関係を辿る (「なぜこうなった?」の連鎖)** | v3.1+ (edges は今は入れない) |
| 相手の言葉の読み違い | 防げない |
| 名寄せの初回誤判定 | `aliases_pending` で緩和 (根絶しない) |

**「思い出せる」が到達点で「間違えない」ではない**。
思い出せるようにする仕組みが、v1 / v2 / v3 で一通り揃うことになる。

---

## この先 (v3.1+ の余地、実装しない)

将来のために枠だけ残す。

- **Memory Graph の走査** — `edges` 表を追加、`recall_related` MCP tool。
  from_uuid / to_uuid で memory_uuid 参照する形にする (rebuild で orphan にしない)。
- **ベクトル検索** — `sqlite-vss` で embedding 列を追加。
  RRF の semantic 軸を FTS + ベクトルの併用に。既存 API を壊さない。
- **他 LLM 対応** — DB は Claude 専用ではない。GPT / Gemini / Qwen / Codex /
  Cursor が同じ SQLite を読み書きできる。MCP tool の interface が共通なら、
  それぞれの hook 実装があればよい。**記憶レイヤーだけ共有される**姿。
  (この位置づけは README 側に書く。仕様は変えない)
- **Global 集約 tool** — 各 project の `.nenrin/nenrin.db` を後付けで集めて
  横断分析する外部 tool。base 設計は隔離のまま、必要になったら import。
