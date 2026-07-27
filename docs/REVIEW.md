# nenrin v3 敵対レビュー統合 — 実装 checklist

## この doc は何か

`docs/DB.md` (v3 設計) に対して、5 つの lens (DB / Hook / Dreaming / MCP / Retrieval) の
subagent が独立に破綻箇所を洗い出し、synthesis agent が重複統合したもの。

**注意**: レビュアーは全員 opus-4.7 (書き手と同じモデル)。**同モデル self-review は
同じ盲点を共有する**ので、この doc は「必要条件」であって「十分条件」ではない。
別モデル (GPT / Codex 等) の目を通した review は別途残す予定。

5 lens (DB / HOOK / DREAMING / MCP / RETRIEVAL) の finding を重複統合し、実装インパクト順に分類した。番号は統合後の通し ID。原 finding は括弧内に併記。

---

## 🔴 CRITICAL (実装開始前に決着必須・schema と物語の食い違い)

### C1. FTS5 external content sync が無い → search が永久 0 件
`memories_fts USING fts5(content='memories', ...)` は外部コンテンツ mode で、insert/update/delete が **自動伝播しない**。schema にトリガー 3 種が書かれていない。
- **原**: DB.1
- **反映**: `schema.sql` に AFTER INSERT/UPDATE/DELETE トリガーを追加、または `contentless` fts5 に切り替えて Dreaming が明示 rebuild。 → `docs/DB.md#projection層` に SQL 追記。

### C2. dream_seq の semantics 未定義 + hook 書き込み時の race
「発生時点で現在の seq」の解釈が Dreaming 実行中に破綻。hook が seq を採番すると並行 hook で衝突。
- **原**: DB.2 + HOOK.3 + DREAMING.7
- **反映**: dream_seq を events から削除。代わりに `dreamings.high_water_event_id` を持ち、次回は `WHERE events.id > last.high_water_event_id` で回収。dream_seq は memories 側だけに残す (Dreaming が採番)。

### C3. 単一 global DB `~/.claude/nenrin.db` が lane 越境の主犯
全 project / 全 session が 1 ファイル共有。write 衝突 + `search` の default が全 cwd で **他 lane の記憶が top hit** で返る (v1 「親を辿らない」思想と正面衝突)。加えて MCP server は自分の cwd を通常知れない。
- **原**: DB.3 + HOOK.19 + MCP.1 + HOOK.14 (cross-OS cwd)
- **反映**: DB を `.nenrin/nenrin.db` (project ローカル) に切る。MCP tool の cwd 引数は plugin 側 injection を仕様に明記。global DB を維持するなら `search.cwd` の default = 呼び出し元 cwd の必須 filter に。

### C4. 再 Dreaming で memory.id が再採番 → supersedes / edges / source_event_id が全 dangling
「回し直せば新しい projection」が売りだが、`INTEGER PRIMARY KEY` は rebuild で再採番。edges/supersedes の自己 FK が全部切れる。canonical rename の後方伝播も同じ根。
- **原**: DB.4 + DREAMING.6
- **反映**: `memories` に `stable_uuid TEXT UNIQUE` を持たせ、rebuild で `content_hash + source_event_id` で同一性判定して uuid 維持。edges/supersedes は uuid 参照に変更。または edges を「rebuild 対象外」の独立 layer に。

### C5. ingest 冪等性 key が無い → 再実行で events / memories が重複増殖
cron 二重 fire・Dreaming 中断再開・INBOX 追記型 md の差分未検出、で同一 event が 2〜3 行 append される。UNIQUE 制約なし。RETRIEVAL 側では top5 が同一 event の別解釈で埋まる。
- **原**: DB.5 + HOOK.9 + DREAMING.9 + RETRIEVAL.R8
- **反映**: events に `source_path TEXT + source_line INT + content_hash TEXT` + `UNIQUE(source_path, source_line, content_hash)`。INBOX 側は `ingest_cursor(source_path PK, last_byte)` を持って差分 ingest。再 Dreaming 時は「同じ source_event_id + assigned_by='dreaming' の旧行に valid_to を打つ」を 7 段 step 2 に明記。

### C6. `PostCompact` hook は Claude Code に存在しない
CHECKPOINT.md の中核 mechanism が実在しない native hook を前提にしている。
- **原**: HOOK.1
- **反映**: `SessionStart(matcher='compact')` または次の `UserPromptSubmit` 内で境界検出、のどちらを取るか **v3 実装前に決定**。CHECKPOINT.md の hook table を書き直す。

### C7. hook が events に書くか / Dreaming が INBOX→events に落とすか、doc が両方書いている
doc L88 と L472 が矛盾。両方書くと dedup key 無しで同一入力から 2 行できる。
- **原**: HOOK.2
- **反映**: **hook は INBOX md にだけ書く、Dreaming が唯一の event writer** に一本化。これで C2 (dream_seq race) と C5 (冪等性) が同時に楽になる。DB.md L88 と L472 を書き直し。

### C8. corruption 検出が SQLITE_BUSY と区別できない → 1 事故で全記憶消失
「壊れていたら作り直す」safeguard が素朴実装だと、Dreaming の長 tx や別 hook の lock で SQLITE_BUSY を「壊れた」と誤判定 → **DB unlink + recreate → 過去 events 全消失**。安全弁が最大の凶器。
- **原**: HOOK.6 + HOOK.7
- **反映**: recreate は **SQLITE_CORRUPT のみ** に限定。それ以外は giveUp++ で戻る。recreate 時は flock で排他 + 破損 DB は `.nenrin.db.broken-<date>` にリネームだけして残す (README「壊れていたら消す」を訂正)。

### C9. `trunk 昇格` の宛先が二重定義で成立していない
DB label 側は `candidate → trunk` だが、trunk は PERSONA ANCHOR の CLAUDE.md ブロック。Dreaming が (a) CLAUDE.md を勝手に書き換えるなら人格が夜間に変わる事故、(b) DB label だけ更新なら次セッションのロードに反映されない = **nenrin の中核 metaphor が空回り**。
- **原**: DREAMING.1
- **反映**: v3 では **昇格を Dreaming が自動で行わない** ことを明記 (candidate 集計 → 朝に人間に提示 → `/nenrin-ring` で人手 commit)。DB.md の 7 段 step 6 の「昇格」を削除または「候補提示のみ」に変更。

### C10. Dreaming の二重起動 guard が無い
03:00 cron + 「20h 空いたら起動時」+ 手動起動が並行し得る。両プロセスが同じ未処理 events を classify → 重複 INSERT + Claude API 費用 2 倍。
- **原**: DREAMING.2
- **反映**: `dreamings` に `status='running'` 行 + `PRAGMA locking_mode=EXCLUSIVE` トランザクション、または pidfile + flock。Dreaming 開始時に既存 running を検出したら即 exit。

### C11. GB backlog rebuild + 長期停止からの再開が API 費用青天井
100 万 events を LLM 1 call/event で classify すると Sonnet で数万円 / 数日。「schema 変わったら回し直せばいい」が **現実には回せない cornerstone lie**。1 週間停止後の追いつきで 1 回 $200+ が突発発生し得る。
- **原**: DB.7 + DREAMING.4
- **反映**: (a) rebuild を **incremental のみ** に規定 (schema migration では既存を LLM に再問い合わせしない)。(b) batch classify (100 events / call) を仕様化。(c) 1 Dreaming の event 上限 (例 5000) を設定して超過分は次回。(d) `dreamings` に `input_tokens / cost_usd` 列を追加して観測。DB.md L484-489 と「これで防げるもの」表の該当行に **前提条件**を注記。

### C12. Retrieval Score の加算式が桁不揃い → FTS5 rank が単独で全順位を決める
`bm25()` は負値 (~-30〜-3)、`importance_level` は 1〜4、`log(dream_seq)` は数千 dreaming で ~3.5。**未正規化のまま加算するので、重みを弄っても意味が無い**。critical + user_explicit + unresolved の本命 memory が雑談 memory に負ける。
- **原**: RETRIEVAL.R1
- **反映**: 各項を `[0,1]` に正規化してから重み和にする、を仕様に明記。default 実装は **Reciprocal Rank Fusion (RRF: `1/(k+rank_pos)`)** を推奨。DB.md「Retrieval Score」節を書き直し、各項の変換関数と既定 weight table を埋め込む (H11 と結合)。

---

## 🟡 HIGH (release / OSS 配布前に潰す)

### H1. append-only が DB 側で強制されていない
CHECK/TRIGGER 無しで `DELETE FROM events` が文法上通る。数ヶ月後に気付いた時には遅い。
- **原**: DB.6
- **反映**: `CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, ...); END;` + UPDATE trigger。evidence にも同じ。

### H2. WAL checkpoint 戦略なし + Dreaming の busy_timeout で events 欠損
`-wal` が本体を超えて膨張 → 電源断で破損 → 全消失。かつ Dreaming 長 tx 中の hook write 失敗が giveUp で **silent に events ロスト** → Event Sourcing の看板が実質嘘に。hook timeout も VACUUM 時間より短い。
- **原**: DB.8 + HOOK.10 + DREAMING.8
- **反映**: Dreaming を短 tx に分割 (batch commit + `wal_checkpoint(PASSIVE)`)。hook は timeout 5s で即 giveUp。**giveUp が発火した event は INBOX md 側に必ず残す** (Dreaming が救えるように C7 と結合)。

### H3. `~/.claude/nenrin-state.json` の lost update で観測系が壊れる
v3 では giveUps / 圧縮周期実測 / Dreaming 完了 mark が全部 state.json に乗る想定。素朴 read-modify-write で **giveUp 統計自体が clobber** → 安全弁の観測点が silent 停止。Windows atomic rename 失敗も。
- **原**: HOOK.4 + HOOK.17
- **反映**: state を SQLite 側 (`kv_state(key PK, value, updated_at)`) に移す。giveUp も同じ DB 内トランザクションで加算。または OS 別 lockfile を仕様化。

### H4. Windows `~/.claude/` は OneDrive 同期対象 = database is locked + プライバシー事故
DB / WAL / INBOX が勝手にクラウド upload される。OneDrive が `-wal` を掴む。
- **原**: HOOK.5
- **反映**: `.nenrin/nenrin.db` (project local) 採用時は自動回避 (C3 と結合)。global 継続なら README に「OneDrive 除外設定」の OS 別手順を明示。

### H5. session_id は resume / compact で変わる → group by session が分断
- **原**: HOOK.8
- **反映**: events の `session_id NOT NULL` を `session_id NULLABLE` + `transcript_path TEXT NOT NULL` に変更。group は transcript_path で。

### H6. classifier version / prompt hash / model id が memories に残らない
Event Sourcing の time-travel が非決定に。v3.0 と v3.1 の memory が混在した DB で「先週の時点で何を知っていた?」が replay 実行時刻依存になる。
- **原**: DREAMING.3
- **反映**: memories に `classifier_version TEXT + prompt_hash TEXT + model_id TEXT` 列追加。dreamings 側にも同じを記録。

### H7. supersedes 判定 algorithm が未定義 → 誤 supersedes で「現在」が破綻
「6月 P/L double count」と「7月 P/L double count」は別事実だが LLM 判定次第で誤 supersedes。失効判定は search 全体を壊す critical path。
- **原**: DREAMING.5
- **反映**: 判定を Claude API 任せにする / rule engine / embedding 類似度、のどれかを仕様に明記。**同一 entity + 同一 topic + 時期重複**を必要条件にする等の rule を追加。または supersedes は user_explicit 由来のみ許可 (Dreaming は候補提示のみ) に絞る保守案。

### H8. Dreaming の JSON schema violation handling 未定義
1-3% は形式崩れる。35,000 events で 350-1050 件 skip → 次 Dreaming で再試行? 永久 skip? どの event か個別に追えない。
- **原**: DREAMING.10
- **反映**: events に `classify_status TEXT + classify_attempts INT + last_classify_error TEXT` 列。JSON mode 強制 + 3 回まで retry、超過は `status='failed'` で projection せず。dreamings.notes に失敗 event id を列挙。

### H9. `events.content` にサイズ上限なし → tool_call スナップショットで MB → FTS が爆発
- **原**: DB.15
- **反映**: `CHECK (length(content) < 65536)` で hard cap。超過は evidence 側にファイルパスで逃がす rule を doc 化。

### H10. `search` fallback が hits と同 shape → model が fallback を「事実」として誤引用
「見つからなかった → 条件緩めた結果」が同じ配列で返るため、model は区別できない。cwd 制約を silent に外して他 lane 記憶が top に来ると C3 と直結して事故。
- **原**: MCP.2 + RETRIEVAL.R13
- **反映**: returns を `{ hits: [...], fallback: [...], relaxed_conditions: ["cwd_removed", "synonym: X→Y"] }` の 3 分離に。

### H11. `weights` / `score_breakdown` の schema と validation が空欄
legal key 列挙なし・model の typo で silent ignore・raw/normalized/weight/contribution 分離なしで model の自己補正不能。
- **原**: MCP.3 + MCP.6 + RETRIEVAL.R4 + RETRIEVAL.R10
- **反映**: weights key を enum 化 + 未知 key は reject + `[0, 10]` clamp。score_breakdown は `{components: {name: {raw, normalized, weight, contribution}}, total, notes}` shape で仕様化。verbose flag で opt-in 化。

### H12. `intent` が 3 値のみ + 各値の default weight table が仕様に無い
`history` の重み未定義。未指定時の挙動 + 不明値の挙動も未定義。実装者ごとに真逆の挙動が出る。
- **原**: MCP.4 + RETRIEVAL.R12
- **反映**: intent → 各項の重み係数 table を DB.md に埋め込む (current_state / history / why_changed の 3 値を最低限具体化)。未指定 default = current_state。不明値 = error。

### H13. `recall_by_entity` が canonical 完全一致必須で model は canonical を知らない
raw name (「藍」) で 0 hit → 「記録なし」誤答。50 件ある。
- **原**: MCP.5
- **反映**: `entities.raw_name` 側も match 対象にする。0 hit 時は aliases_pending 候補を response に添える (`suggested_canonical: [...]`)。

### H14. label 名 / ring 名 / assigned_by / entity_type が enum 制約なし
DB 側の CHECK も MCP schema の enum も無い。typo で 2 系統に silent 分裂・0 hit。
- **原**: DB.11 + MCP.7
- **反映**: (a) DB 側は `labels_catalog(name PK)` テーブル + FK 化。(b) MCP tool schema の label 引数を `enum` にして LLM tool_use validator を活かす。

### H15. axes 横断 AND filter が無い → model が 2 tool 呼び + 手交差 → context 爆発
「entity=藍さん AND label=unresolved」を 1 発で引けない。
- **原**: MCP.8
- **反映**: `search` に `filter: {entities:[{type,name}], labels:[{name,category}], topics:[], memory_type:...}` を追加。semantic + hard filter の hybrid に。

### H16. FTS5 syntax / short query / normalize が spec に無い
2 文字 query = 0 hit / `AND` `-` が予約構文 / `PL` `Ｐ／Ｌ` `P/L` が別 trigram。model が query をどう書くべきか schema description に無い。
- **原**: MCP.9 + DB.13 + RETRIEVAL.R9
- **反映**: tool description に「natural language を渡せ (FTS5 syntax 不要)。実装側で escape + NFKC + 全半角統一する」を明記。実装側で `fts5_escape` + `Intl.Segmenter` (or ICU) normalize。BM25 は正規化必須。

### H17. supersedes 逆引きが hot path の anti-join + `intent=why_changed` で OFF 化未定義
検索候補 N 件で毎回 EXISTS 走査。かつ why_changed intent でもペナルティ ON のままなら旧記憶が下位に沈む。
- **原**: RETRIEVAL.R7
- **反映**: memories に `is_superseded BOOL` を materialize (Dreaming 6 段目で更新)。`intent='why_changed'` では失効ペナルティ = 0 を仕様に明記。

### H18. 案件+人物+topic+FTS の 4 重加点で Dreaming 済 memory が構造的独占
- **原**: RETRIEVAL.R5
- **反映**: 同一 memory 内のマッチ数は max 集約 (加算しない)。案件・人物・topic を「対象一致」1 ファセットで束ねる。

### H19. `user_explicit` が bonus + no_penalty + evidence + importance で 3-4 重加点
critical + user_explicit の 1 回打った雑談発話が以後 top 固定。
- **原**: RETRIEVAL.R6 + MCP.14
- **反映**: assigned_by / confidence / evidence を **単一 `source_authority` (0.0-1.0)** に統合してから加点。3 項独立加点廃止。

### H20. `log(dream_seq)` の semantics 2 通り読める + どちらも壊れる
A=絶対値なら 1 年後に飽和で recency 死ぬ。B=減衰なら current_seq を SQL parameter で渡す必要 (未指定)。
- **原**: RETRIEVAL.R3
- **反映**: `newness = exp(-(current_seq - dream_seq) / half_life_seq)` を default に。current_seq は search 実行時に `SELECT MAX(seq) FROM dreamings` で SQL 内で解決。半減期は intent 別に (current_state=短、history=無効化)。

### H21. `search` と `recall_by_*` で score の意味が別物 → mix で事故
- **原**: RETRIEVAL.R2
- **反映**: recall 系にも同じ score 関数を通す (FTS 項は 0 と規定)。または score を返さず `dream_seq DESC` 固定を明示。

---

## 🟢 NORMAL (実装中〜配布前に潰す)

- **N1** migration DSL 導入 (dbmate / goose 等)・列型変更/UNIQUE 後付けは dual-write cutover pattern を doc 化 [DB.9]
- **N2** `edges` は v3.1 まで schema.sql から外し migration で足す (rebuild 毎に消える純負債) [DB.10]
- **N3** cwd 正規化 (Windows drive lowercase + POSIX 統一 + symlink 実体化) を hook lib に持ち、`cwd_canonical` 生成列で index [DB.12 + HOOK.14]
- **N4** FTS5 trigram noisy → entities/topics 完全一致を主 rank source、trigram は 3rd rank に (H16 と結合) [DB.13 + RETRIEVAL.R9]
- **N5** `dreamings.seq INTEGER PRIMARY KEY AUTOINCREMENT` 変更 (rowid 再利用防止) [DB.14]
- **N6** UserPromptSubmit の slash command (`/nenrin-*` 等) を event 化しない filter 仕様を明記 [HOOK.11]
- **N7** Stop hook で transcript.jsonl は「1 turn 前まで」しか信用しない旨仕様化 [HOOK.12]
- **N8** schema init を flock で serialize (WAL 初期化 race 対策) [HOOK.13]
- **N9** subagent SessionStart / SubagentStop の親子関係を events に持たせる (`parent_session_id` 列) [HOOK.15]
- **N10** PreCompact write と compact 進行の order 依存を doc 化・`occurred_at` の ms 精度 + 挿入順 (id) の両方で並べ替え規則を明示 [HOOK.16]
- **N11** Dreaming 実行 session 用に UserPromptSubmit hook 抑制の env flag (`NENRIN_DREAMING=1`) を仕様化 [HOOK.20]
- **N12** `aliases_pending` の TTL + confirmation trigger (どの hook で「user 言及」を検知するか) を仕様化 [DREAMING.11]
- **N13** entity 抽出の domain 曖昧例 (「藍」「boost」姓名分離) を Dreaming prompt の例示に組み込む・enum を拡張可に [DREAMING.12]
- **N14** `nenrin.stats` を admin scope (別 tool namespace) に隔離・description で「debug 用途以外呼ぶな」明記 [MCP.10]
- **N15** `tool_calls` を別 DB or 非同期キューに (read tool の write blocking 回避) [MCP.11]
- **N16** search / recall_by_* 全てに `only_active?: bool = true` を追加 (client-side is_active 計算廃止) [MCP.12]
- **N17** `recall_by_topic` に prefix 用 index (`topic COLLATE NOCASE`) or topics_fts [MCP.13 + RETRIEVAL.R11]
- **N18** `human_review` / user_explicit を Dreaming が上書きしない lock flag (`locked BOOL`) [MCP.14]
- **N19** 「呼ばれない tool 消す」判定は「invocation ゼロ vs hits=0 多い」で分岐 (設計不良 vs 用途不要を区別) [MCP.15]
- **N20** `content` return に `preview?: int (chars)` / `full?: bool` を追加・default は preview [MCP.17]

---

## 🔵 LOW (実装中に触るが致命的でない)

- **L1** `supersedes ON DELETE SET NULL` / `source_event_id ON DELETE RESTRICT` を明記 [DB.16]
- **L2** FTS5 trigram の最低 SQLite version (3.34+) を README に + fallback (unicode61) 戦略 [HOOK.18]

---

## ★ 実装前に必ず決着させる BLOCKER 5 選

これらは全て「後から直すと migration が痛い」または「実装分岐がここに依存する」箇所。

1. **BLOCKER-1 : hook が events を書くか、Dreaming だけが書くか** (C7)
   → 「hook は INBOX md のみ、Dreaming が唯一の event writer」で一本化を推奨。これが決まると C2 (dream_seq race) と C5 (冪等性) が同時に楽になる。

2. **BLOCKER-2 : DB を global (`~/.claude/`) にするか project ローカル (`.nenrin/`) にするか** (C3)
   → nenrin v1 「親を辿らない」思想を継承するなら project ローカル一択。global 継続なら cwd 必須 filter + OneDrive 除外手順が要る。この決定で schema (cwd 列の default 値) と MCP tool の cwd 引数扱いが変わる。

3. **BLOCKER-3 : memory の identity を id (再採番) にするか stable_uuid にするか** (C4)
   → 「回し直せる」を本気で維持するなら stable_uuid 必須。edges/supersedes/source_event_id が全部これに依存。schema 確定時に決めないと後で全 FK 書き換え。

4. **BLOCKER-4 : Retrieval Score の正規化方式 (RRF vs min-max vs raw)** (C12 + H11)
   → 実装 default を RRF に固定 + score_breakdown shape を `{raw, normalized, weight, contribution}` で仕様化。決めないと「なぜこれが top か説明できない検索」が出て、MCP tool 自体が信頼失って呼ばれなくなる (自滅ループ)。

5. **BLOCKER-5 : `trunk` 昇格の宛先 (CLAUDE.md 書換 vs DB label のみ vs 人手承認)** (C9)
   → v3 では「Dreaming は candidate 提示のみ、trunk 化は `/nenrin-ring` の人手承認」に絞るのを推奨。夜間の自動人格改変を封じる。この決定で Dreaming 7 段の step 6 と PERSONA ANCHOR update path の設計が変わる。

---

## 参考: 分類判断ノート

- **CRITICAL 昇格基準**: schema と物語の食い違い / 実装分岐が根本から変わる / 1 事故で全記憶消失し得る
- **HIGH 昇格基準**: OSS 配布前に必ず踏む・観測系が silent に壊れる・検索結果の再現性を失う
- **NORMAL**: 実装中に気付いて直せる程度・遅延源として長期に効く
- **LOW**: 実装で必ず触るが致命的でない

RETRIEVAL lens の R1 (加算式の桁不揃い) は本来 CRITICAL の中でも最上位。実装 default が RRF でないなら他の retrieval finding (H11-H21) を全て潰しても search の質は改善しない。