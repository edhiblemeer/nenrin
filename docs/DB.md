# 記憶の DB 化 (v3)

v1 は「判断基準が薄れる」、v2 は「圧縮で流れが消える」を解いた。
v3 は残りの一枚 — **事実そのものが失われていく** を解く。

事実は消えても本人が気づけるので (「あれ、何だっけ」と思う)、
薬は **常時ロードではなく検索** になる。ここが v1/v2 と分岐する。

---

## なぜ file ではなく DB か

v2 の INBOX は 1日1ファイルの markdown で、書きやすさ・読みやすさが取り柄。
ただし継続運用で溜まっていくと、次の壁にぶつかる。

| 規模 | markdown での挙動 | DB での挙動 |
|---|---|---|
| ~10MB (~ 1ヶ月) | 全読み込み OK | オーバースペック |
| ~100MB (~ 半年) | grep で秒単位 | 一瞬 |
| ~1GB (~ 数年) | **grep が数十秒。実用外** | インデックス経由で一瞬 |

**継続的に何年も走らせる人にとっては、ここが分水嶺になる**。
古い記憶を捨てなくていい設計にできるかどうかで、
「AI を長期の同僚として使えるか」が決まる。

## なぜ SQLite か

| 選択肢 | 良い点 | 悪い点 |
|---|---|---|
| **SQLite** | 1 ファイル / 依存ゼロ / FTS5 で全文検索 / OSS 配布容易 | 単一プロセス書き込み前提 |
| PostgreSQL | 強い / 拡張豊富 | サーバー常駐が必要 |
| DuckDB | 分析向け | 書き込み並列に弱い |
| Vector DB (Qdrant等) | 意味検索最強 | 別サーバー / 依存重い |

OSS のプラグインとして配布するには **依存ゼロ / 1 ファイル / どの OS でも動く** が最優先。
SQLite + FTS5 で GB 単位までは実用速度が出る。ベクトル検索が要るなら
`sqlite-vss` を後段で追加できる。

書き込みは hook (自動発火) から。同時書き込みは
**WAL モード + 短いトランザクション** で捌ける (書き手が
同時に多くならない設計 — 1 プロセス 1 hook)。

---

## 3層のアーキテクチャ

```
[hooks]           [SQLite]           [MCP tools]
────────          ────────           ──────────
書く                残す                 読む
(自動)              (残す)               (モデルが必要な時)

PreCompact  ─┐
Stop        ─┼──▶  episodes           search
UserPrompt  ─┘      labels             recent
                    dreamings          by_label
                    inject_log         by_date
                                       stats

              (夜)  Dreaming
                    ↓
                    (要約 / ラベル付け /
                     関連付け / 昇格)
```

- **書く側は hooks** … 意識せずに溜まる。書き漏らしを人が気にしないでよい。
- **残す側は SQLite** … 索引が効く形で残す。剪定は義務ではない。
- **読む側は MCP tools** … モデルが自分から呼ぶ。常時ロードにしない。

「常時ロードしない」が v1/v2 との重要な違い。
事実は多いのでコンテキストに乗せ続けたら破綻する。
必要になった時に取りに行く。人間の記憶の使い方に近い。

---

## スキーマ

```sql
-- 何が起きたか。1 会話・1 決定・1 出来事 = 1 行
CREATE TABLE episodes (
  id             INTEGER PRIMARY KEY,
  session_id     TEXT NOT NULL,          -- どのセッションで起きたか
  cwd            TEXT NOT NULL,          -- どのプロジェクトで
  occurred_at    INTEGER NOT NULL,       -- Unix 秒 (人が読む用)
  dream_seq      INTEGER NOT NULL,       -- Dreaming 回数 (内部時間の単位)
  kind           TEXT NOT NULL,          -- 'checkpoint' | 'decision' | 'incident' | 'note'
  body           TEXT NOT NULL,          -- 原文 (INBOX の1エントリ等)
  source_path    TEXT,                   -- 出所 (transcript / INBOX ファイル 等)
  verified_at    INTEGER,                -- 最後にモデルが本人確認した Unix 秒
  importance     INTEGER DEFAULT 0       -- 0=通常 / 1=重要 / 2=critical
);

CREATE INDEX idx_episodes_dream_seq   ON episodes(dream_seq);
CREATE INDEX idx_episodes_cwd_seq     ON episodes(cwd, dream_seq);
CREATE INDEX idx_episodes_verified_at ON episodes(verified_at);

-- 全文検索 (FTS5)
CREATE VIRTUAL TABLE episodes_fts USING fts5(
  body, content='episodes', content_rowid='id',
  tokenize='trigram'   -- 日本語も引ける (unicode61 だと弱い)
);

-- 年輪ラベル (root/trunk/branch/leaf/candidate/archived)
CREATE TABLE labels (
  episode_id  INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  set_by      TEXT NOT NULL,             -- 'dreaming' | 'user' | 'auto'
  set_at      INTEGER NOT NULL,
  PRIMARY KEY (episode_id, label)
);

CREATE INDEX idx_labels_label ON labels(label);

-- 対象 (誰・何の話か)。Dreaming の「名寄せ」の結果を canonical_name に置く。
-- 別名で書かれた episodes を、canonical で引き寄せる。
CREATE TABLE entities (
  episode_id      INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  entity_type     TEXT NOT NULL,         -- 'person' | 'customer' | 'project' | 'file' | 'url'
  raw_name        TEXT NOT NULL,         -- 本文中に現れた表記 (「藍」「Ai さん」)
  canonical_name  TEXT NOT NULL,         -- 寄せ先 (「藍さん」)
  extracted_by    TEXT NOT NULL,         -- 'dreaming' | 'user'
  extracted_at    INTEGER NOT NULL,
  PRIMARY KEY (episode_id, entity_type, canonical_name)
);

CREATE INDEX idx_entities_canonical ON entities(entity_type, canonical_name);

-- トピック (何の件か)。自由タグ。1 episode に複数許す。
CREATE TABLE topics (
  episode_id    INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  topic         TEXT NOT NULL,           -- 'LINE broadcast' / 'P/L 6月' / '検疫所' 等
  extracted_by  TEXT NOT NULL,
  extracted_at  INTEGER NOT NULL,
  PRIMARY KEY (episode_id, topic)
);

CREATE INDEX idx_topics_topic ON topics(topic);

-- 名寄せの保留 (Dreaming が確信を持てなかった候補)
CREATE TABLE aliases_pending (
  entity_type   TEXT NOT NULL,
  raw_name      TEXT NOT NULL,
  candidate     TEXT NOT NULL,           -- 寄せ先候補
  confidence    REAL NOT NULL,
  first_seen    INTEGER NOT NULL,
  PRIMARY KEY (entity_type, raw_name, candidate)
);

-- Dreaming の記録 (何を、いつ、いくつ処理したか)
CREATE TABLE dreamings (
  seq         INTEGER PRIMARY KEY,       -- 通算 Dreaming 回数
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  processed   INTEGER,                   -- この Dreaming で触った episodes 数
  promoted    INTEGER,                   -- 昇格させた数 (candidate → trunk 等)
  pruned      INTEGER,                   -- 剪定した数
  notes       TEXT
);

-- MCP tool が hit した記録 (「実際に呼ばれたか」の観測用)
-- 呼ばれない tool は要らない tool
CREATE TABLE tool_calls (
  called_at   INTEGER NOT NULL,
  tool        TEXT NOT NULL,             -- 'search' | 'recent' | ...
  query       TEXT,
  hits        INTEGER NOT NULL,          -- 0 も残す (0件は「調べたい欲求はあったが該当なし」の記録)
  session_id  TEXT
);
```

### 内部時間は Dreaming 回数

`occurred_at` は人が読む用に置いてあるだけで、
**時間的な並びの判断は `dream_seq` を使う**。

理由は HBidea の議論で決まったとおり — 「月」「週」といった外の時間は
セッションの走り方によってぶれる。1 週間まったく動かない環境と、
1 日で何十時間も走る環境で「1週間」の意味が桁で変わる。
Dreaming は cron で確実に走らせるので、そこを時間の単位にする。

`occurred_at` はログ表示・人間の質問 (「先週の…」) の解釈にだけ使う。

### 2軸配置 (HBidea 起源)

読み出しは 2 つの軸で絞る。

```
importance ×   verified_at
──────────    ─────────────
0 通常   ┐   最近 verify (直近)      → 常に上位
1 重要   ┤   ちょい前                → importance で拾う
2 critical┘   古い verify              → 圧縮対象 / 削除候補
```

同じ内容でも `verified_at` が新しい方を優先して返す。
古い記憶は消さないが、返却の順位を下げる。

---

## Dreaming (夜の処理)

**v3 の本体はここ**。DB は入れ物にすぎない。
断片を意味の塊に組み直し、SQL 上に **カテゴリと分類** をつけていくのが
Dreaming の仕事になる。

脳が睡眠中にやっていることに近い。日中に触れたものは
そのままでは断片で、寝ている間に「これはあの件」「これはあの人」と
束ねられて、翌日に取り出せる形になる。ここも同じ姿勢で作る。

### 入力ソース (2つだけ)

Dreaming が読むのは 2 つ。**hook が既に書いてくれているもの**を使う。
新たに保存を追加しない。

| 出所 | 中身 | 頻度 |
|---|---|---|
| `.nenrin/inbox/YYYY-MM-DD.md` | 現在地・ログ (モデルが自分の言葉で残した記録) | 1 日分 |
| `episodes` の `kind='compact_boundary'` 行 | PreCompact 時の境界メモ (どこで切れたか) | 圧縮ごと |

INBOX の md は Dreaming の前段で `episodes` に**取り込み**、
以後は SQL 経由で扱う。md 本体は残す (人が読める形は消さない)。

### いつ走らせるか

外部 cron。**セッション内から動かさない**。
セッションが忙しいときに走らせると、Dreaming がモデルの手を止める。

```
既定:  毎日 03:00 (端末が起きているとき)
      + マシン起動時 (前回から 20 時間以上空いたら)
```

**cron を止めれば Dreaming は走らない**。それだけの話にしておく。
「動いていない」は環境の状態であって、hook が判断すべきことではない。

### 中で何をするか (5 段)

```
1. 取り込み   INBOX の md と PreCompact の記録を episodes に入れる
2. 分類      各 episode に「対象 / トピック / 重要度 / プロジェクト」を付ける
3. 名寄せ    同じ人・同じ件を1つにまとめる (「藍さん」「藍」「Ai さん」等)
4. 昇格      何度も参照される candidate を trunk へ引き上げる
5. 剪定      verified_at が古く importance=0 のものを archived にする
             (削除ではなく順位を下げる)
```

各 episode に **4 つの軸** を付ける。読み出しはこの軸で絞る。

| 軸 | 目的 | 例 |
|---|---|---|
| **対象 (entity)** | 誰・何の話か | `person:藍さん` / `customer:市川儀和` / `project:tasteck` |
| **トピック (topic)** | 何の件か | `LINE broadcast` / `P/L 6月` / `検疫所` |
| **重要度 (importance)** | 返却順位に効く | 0 / 1 / 2 |
| **年輪 (label)** | 幹か葉か | root / trunk / branch / leaf / candidate / archived |

- **対象** と **トピック** は Dreaming が本文から抽出する。人手で決めない。
  (自由タグにしないと、想定していない話題を落とすため)
- **重要度** の初期値は 0。参照回数や importance の伝播で上がる。
- **年輪** の初期値は candidate。何度か引かれると trunk へ昇格。

### 「きれいに分類する」の中身

「なんとなく分ける」でなく、次の 2 つを Dreaming が毎回チェックする。

1. **同じ対象が別名になっていないか** (名寄せ)
   - 「藍さん」「藍」「Ai さん」→ すべて `person:藍さん` に寄せる
   - Dreaming が候補を作り、conflict が残るものは `stats.aliases_pending` に積む
2. **1 つの episode が複数の分類にまたがっていないか** (分解)
   - 「6月 P/L で藍さんの給料が double count」 は
     - `person:藍さん` + `topic:P/L 6月` + `topic:給料 double count`
   - 1 episode 複数タグを許す。片方だけで引いても両方から辿れる

**削除はしない、ラベルを変えるだけ**。
消したものは返せない。剪定は返却順位を下げるだけの操作にする。

---

## MCP tool

hooks で溜めたものを、モデルが必要な時に呼ぶ。**常時ロードしない**。

```yaml
nenrin.search:
  args: { query: string, limit?: int (default 5), cwd?: string }
  returns: [{ id, occurred_at, dream_seq, kind, body, importance, labels }]
  behavior: |
    FTS5 で全文検索。importance × verified_at で並べ替え。
    hits=0 なら「見つからなかった + 条件を緩めた結果」を返す。
    (0件で黙って空を返すと、モデルが「無いんだな」と結論して次に進む。
     「もう少し広げた結果」を一緒に添えると、判断の材料になる)

nenrin.recent:
  args: { limit?: int (default 10), cwd?: string, kind?: string }
  returns: [...]
  behavior: dream_seq 降順で最新 N 件

nenrin.by_label:
  args: { label: string, limit?: int (default 10) }
  returns: [...]
  behavior: root / trunk / branch / leaf 等でフィルタ

nenrin.by_entity:
  args: { entity_type: string, name: string, limit?: int (default 10) }
  returns: [...]
  behavior: |
    canonical_name で完全一致。人名や顧客名で一気に履歴を引ける。
    例: entity_type='person', name='藍さん'

nenrin.by_topic:
  args: { topic: string, limit?: int (default 10) }
  returns: [...]
  behavior: |
    トピックで絞る。前方一致も許す (「P/L」で「P/L 6月」も引ける)。

nenrin.stats:
  args: {}
  returns: {
    total_episodes, by_label: {...}, dreamings_run,
    last_dreaming_at, hook_give_ups
  }
  behavior: |
    観測用。「そもそも溜まっているか」「Dreaming 走っているか」
    「hook が黙って諦めていないか」を見る。
```

### 0件問題を search 側で解く

hook で「書け」と止める設計は要らない。
書かせたい範囲を hook が正しく判断できるとは限らないため。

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

`tool_calls` を数え、**1ヶ月呼ばれない tool は次のバージョンで消す**。
「便利そう」で足した tool は残るが呼ばれない。
呼ばれないなら要らない。

---

## v2 の INBOX との関係

**INBOX は残す**。移し替えない。

- 人が開いて読める形が別レイヤーとして要る (「今何の途中か」を人が確認するとき)
- markdown は git diff にも乗る。DB の中身は git で追えない。
- Dreaming の入力ソースの 1 つとして INBOX を読む

流れ:

```
hooks が INBOX と episodes の両方に書く
      ↓
Dreaming が episodes を整理する
      ↓
MCP tools が episodes を返す

INBOX は残る (人が読む用 + 冗長化)
```

INBOX と episodes が二重で持つのは無駄に見えるが、
**役割が違うので二重で正しい**。
人が読むためのものと、機械が引くためのものを兼用させると、
どちらの要件も中途半端になる。

---

## 安全弁 (v1/v2 から踏襲)

- DB ファイル `~/.claude/nenrin.db` が壊れていたら **その場で作り直す**。
  中身は復旧しない (再生成できるのは新しい記憶だけ)。
  hook は黙って正常終了する。
- 書き込み例外は `giveUps` を1増やして黙る。
- MCP tool が呼ばれて DB が無ければ、空を返す + `stats.db_missing=true` を返す。
- Dreaming が走っている間、hook は書き込み側で並列にできる (WAL)。
  ただし Dreaming が長時間ロックを取る操作 (`VACUUM` 等) をするときは
  `PRAGMA busy_timeout` で待つ。

---

## OSS 配布上のこと

- SQLite ファイル `~/.claude/nenrin.db` は **プラグイン利用者ごとにローカル**。
  記憶は端末を越えない (プライバシー / 混線防止の両方の意味で)。
- スキーマは `hooks/lib/schema.sql` を初回に流す。
- マイグレーションは `PRAGMA user_version` で管理。
  v3 の 0.1 → 0.2 で列が増えても、既存 DB は自動で追随する。
- **今の INBOX 利用者が v3 に上げても壊れない** ようにする
  (INBOX は残す、初回起動で空の DB が作られるだけ)。

---

## これで防げるもの / 防げないもの

| | 防げるか |
|---|---|
| 事実そのものが失われる (1年前の顧客名等) | **防げる** |
| 圧縮で流れを見失う | v2 で防いだ |
| 判断基準が薄れる | v1 で防いだ |
| 記憶を GB 単位で残す | **防げる** (継続運用者に効く) |
| 相手の言葉の読み違い | 防げない |
| 古い事実を「今も真」と誤解する | `verified_at` で順位を下げるが、根絶しない |

**「思い出せる」が到達点で「間違えない」ではない**。
思い出せるようにする仕組みが、v1/v2/v3 で一通り揃うことになる。

---

## v1 / v2 / v3 の位置関係 (再掲)

| | 消えるもの | 気づけるか | 効く仕組み | 実装 |
|---|---|---|---|---|
| v1 | 判断基準 | **気づけない** | 常時ロード + カナリア | 済 |
| v2 | いま何の途中か | 半分気づける | checkpoint (INBOX) | 済 |
| v3 | 事実 | 気づける | 検索 (DB + MCP) | これ |

v3 だけ「常時ロードしない」設計。
気づける問題には、常時ロードは重すぎる。
