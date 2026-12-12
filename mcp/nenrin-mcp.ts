#!/usr/bin/env bun
/**
 * nenrin v3 — MCP server (stdio JSON-RPC)
 *
 * Claude Code の会話ターンからモデルが必要な時だけ叩く記憶検索 API。
 * 常時ロードしない ── これが v1/v2 (常時 anchor 再注入) と v3 の分岐点。
 *
 * SDK に依存せず stdio JSON-RPC を自前で書いている:
 *   - 追加パッケージ不要 = OSS 配布時 npm install が要らない
 *   - MCP protocol は line-delimited JSON-RPC 2.0 で単純
 *   - 実装 <500 行で機能全部
 *
 * DB は cwd (Claude Code が起動しているプロジェクト) から解決する。
 * MCP server は Claude Code の cwd を継承して起動される想定。
 * envvar NENRIN_CWD で明示上書きも可 (テスト用途)。
 *
 * この commit のスコープ:
 *   - MCP protocol 基本 (initialize / tools/list / tools/call)
 *   - Tool: nenrin.stats, nenrin.recent
 *   - 他の tool (search / recall_by_* / dream_*) は続く commit で追加
 */

import {
  openDB,
  kvGet,
  contentHash,
  CLASSIFIER_VERSION,
  PROJECTION_VERSION,
} from "../hooks/lib/db.ts";
import { measureUnwritten, unwrittenNotice } from "../hooks/lib/unwritten.ts";

// ---------- MCP protocol types (自前定義) ----------

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: unknown;
};
type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type ToolSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

// ---------- Tool 定義 ----------

const TOOL_SPECS: ToolSpec[] = [
  {
    name: "nenrin.selftest",
    description:
      "★検索が『語で選んでいるか』を自己診断する。★ 落ちる側と通る側の両方を 1 回で試す。" +
      "落ちる側 = 機械が乱数で作った語 (記録に存在しえない) で引いて 0 件になるか。" +
      "通る側 = 既にある記憶の見出しで引いて当たるか。" +
      "★この tool は記憶を 1 件も書きません。★ 何度呼んでも結果が変わりません。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "nenrin.stats",
    description:
      "この project の記憶 DB の観測情報を返す。total_memories / by_level / dreaming_batches / hook_give_ups など。呼びすぎ注意 (診断用途以外は控える)。",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "nenrin.recent",
    description:
      "最近の memory を occurred_at 降順で返す。memory_type で絞れる (fact/episode/decision/rule)。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        memory_type: {
          type: "string",
          enum: ["fact", "episode", "decision", "rule"],
        },
      },
    },
  },
  {
    name: "nenrin.search",
    description:
      "記憶を RRF (Reciprocal Rank Fusion) で検索する。intent で軸重みを調整 (current_state=現在の事実 / history=過去含む / why_changed=supersedes 連鎖). filter で entities/topics/labels/memory_type を絞れる。0 hit 時は緩めた fallback を別 field で返す (hits と混ぜない)。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 5 },
        intent: {
          type: "string",
          enum: ["current_state", "history", "why_changed"],
          default: "current_state",
        },
        filter: {
          type: "object",
          properties: {
            entities: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  type: { type: "string" },
                  name: { type: "string" },
                },
              },
            },
            topics: { type: "array", items: { type: "string" } },
            labels: { type: "array", items: { type: "string" } },
            memory_type: { type: "string" },
          },
        },
        verbose: {
          type: "boolean",
          default: false,
          description: "true で score_breakdown も返す (デバッグ用)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "nenrin.recall_by_entity",
    description:
      "canonical_name (と raw_name) が完全一致する memory を返す。人物や案件の履歴を一気に引く用途。0 hit 時は aliases_pending 候補を suggested_canonical に添える。",
    inputSchema: {
      type: "object",
      properties: {
        entity_type: {
          type: "string",
          enum: ["person", "customer", "project", "file", "url"],
        },
        name: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
      },
      required: ["entity_type", "name"],
    },
  },
  {
    name: "nenrin.recall_by_topic",
    description:
      "topic で絞る (前方一致許可、大小無視)。v4: memories.topic (inline 列) と topics 表 の両方を UNION 検索。「P/L」で「P/L 6月」も引ける。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        include_detail: {
          type: "boolean",
          default: false,
          description: "true で detail (無制限本文) も返す。default は summary のみ (context 節約)。",
        },
      },
      required: ["topic"],
    },
  },
  {
    name: "nenrin.recall_by_label",
    description:
      "importance_labels (decision / unresolved / failure 等) or 年輪 label (root/trunk/branch/leaf) or v4 サブ label (feedback:* / project:*) でフィルタ。labels[] + op ('AND'|'OR') で複合検索。label (単一 string) は backward compat。",
    inputSchema: {
      type: "object",
      properties: {
        label: {
          type: "string",
          description: "backward compat: 単一 label。labels[] を使う方が推奨。",
        },
        labels: {
          type: "array",
          items: { type: "string" },
          description: "複数指定可。op と併用。",
        },
        op: {
          type: "string",
          enum: ["AND", "OR"],
          default: "OR",
          description: "labels[] 複数時の AND/OR。",
        },
        category: { type: "string", enum: ["importance", "ring", "custom"] },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        include_detail: {
          type: "boolean",
          default: false,
          description: "true で detail (無制限本文) も返す。default は summary のみ。",
        },
      },
    },
  },
  {
    name: "nenrin.recall_by_frequency",
    description:
      "frequency_count 降順で memory を返す (よく参照される 判断基準・幹 layer 抽出用)。window で time 範囲を絞る (1d/7d/30d/all)。default は 7d top 10。frequency_count は dreaming 時に reasoning_trace 内 'references: <uuid>' で加算される。",
    inputSchema: {
      type: "object",
      properties: {
        top_n: { type: "integer", minimum: 1, maximum: 100, default: 10 },
        window: {
          type: "string",
          enum: ["1d", "7d", "30d", "all"],
          default: "7d",
          description: "occurred_at の時間窓。all は制限なし。",
        },
        include_detail: {
          type: "boolean",
          default: false,
          description: "true で detail (無制限本文) も返す。default は summary のみ。",
        },
      },
    },
  },
  {
    name: "nenrin.get_event_detail",
    description:
      "events 1 件の detail (無制限 content 本体) を返す。summary で拾った event の 全文取得用。inbox_snapshot / compact_boundary 等 巨大 event の on-demand 詳細取得に使う。",
    inputSchema: {
      type: "object",
      properties: {
        event_id: { type: "integer", minimum: 1 },
      },
      required: ["event_id"],
    },
  },
  {
    name: "nenrin.list_missing_topic",
    description:
      "★見出し (topic) が空の memory を返す。★ v3 以前に作られた memory は topic 列を持たないため、recall_by_topic / search が語で当たらず「重要度順に並べるだけ」の動きになる。この tool で対象を読み、あなたが 1 keyword (日本語) を決めて nenrin.backfill_topic で書き戻す。DB を手で書かせないための口。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
        include_detail: {
          type: "boolean",
          default: false,
          description: "true で detail (全文) も返す。判断に迷う時だけ使う (context を食う)。",
        },
      },
    },
  },
  {
    name: "nenrin.backfill_topic",
    description:
      "★見出し (topic) が空の memory に、後から topic を書き戻す。★ nenrin.list_missing_topic で読んだ内容から あなたが決めた 1 keyword (日本語) を渡す。既に topic がある memory は ★上書きしない★ (skipped に計上)。topics 表にも同時登録するので recall_by_topic で引けるようになる。",
    inputSchema: {
      type: "object",
      properties: {
        assignments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              memory_uuid: { type: "string" },
              topic: {
                type: "string",
                description: "1 keyword (日本語)。話題の主軸。既存 memory の topic と表記を揃えること。",
              },
            },
            required: ["memory_uuid", "topic"],
          },
        },
      },
      required: ["assignments"],
    },
  },
  {
    name: "nenrin.correct",
    description:
      "★訂正した記憶の古い方を退ける。★ 「逆だった」「もう違う」と分かった時に使う。新しい記憶を足すだけでは古い方が重要度の高いまま立ち上げの度に出続ける (2026-12-12 パチスロの席で実測)。memory_uuid に古い記憶の id (search などの結果の memory_uuid を省略せずに) を渡す。new_content を渡すと、古い記憶の種類・重要度・見出し・名前を引き継いだ新しい記憶を作り、古い方を置き換え済みにする。new_content を省くと古い方を退けるだけ。退けた記憶は消えず、search の intent=history / why_changed で辿れる。",
    inputSchema: {
      type: "object",
      properties: {
        memory_uuid: { type: "string", description: "退ける古い記憶の memory_uuid (完全な形)" },
        new_content: { type: "string", description: "正しい中身 (1 本に 1 つの決め・いつ誰の言葉かと理由を入れる)。省くと退けるだけ" },
        reason: { type: "string", description: "なぜ訂正するか (1 行)" },
      },
      required: ["memory_uuid", "reason"],
    },
  },
  {
    name: "nenrin.dream_open_batch",
    description:
      "今日の日付で、書き込み用の batch を1つ 開ける (status='partial')。" +
      "compact を待たずに『思いついたときに1件 刻む』ための口。" +
      "返った batch_id を nenrin.dream_commit に渡す。" +
      "⚠️ 開けたら必ず commit すること (開けたまま放置すると partial が残り続ける)。" +
      "⚠️ この batch に events は入っていない (inbox の取り込みではないため)。" +
      "note に「なぜ開けたか」を必ず書く。",
    inputSchema: {
      type: "object",
      properties: {
        note: {
          type: "string",
          description: "なぜこの batch を開けたか (記録に残る・後から理由が追える)",
        },
      },
      required: ["note"],
    },
  },
  {
    name: "nenrin.dream_partial_batches",
    description:
      "Dreaming の processing 待ち (status='partial') な batch 一覧。あなたが会話ターン内で classify → nenrin.dream_commit するのが next step。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "nenrin.dream_get_batch",
    description:
      "指定 batch の生 events (inbox_snapshot 等) を返す。あなたはこれを読み、memory 配列 (memory_type / importance_level / importance_labels / entities / topics / reasoning_trace 等) を作って nenrin.dream_commit に渡す。",
    inputSchema: {
      type: "object",
      properties: {
        batch_id: { type: "integer", minimum: 1 },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description:
            "★何件目から返すか。★event 数が多い batch は 1回で返しきれないので、返り値の next_offset を渡して続きを取る。",
        },
        limit: {
          type: "integer",
          minimum: 1,
          description:
            "★何件 返すか（省略時は 予算に収まる数を自動で決める）。★普通は省略してよい。",
        },
      },
      required: ["batch_id"],
    },
  },
  {
    name: "nenrin.dream_commit",
    description:
      "あなたが classify した memory 配列を DB に INSERT する。1 batch = 1 tx。成功後 batch は status='done' になる。memories の schema は nenrin.dream_get_batch のガイダンスに従うこと。",
    inputSchema: {
      type: "object",
      properties: {
        batch_id: { type: "integer", minimum: 1 },
        memories: {
          type: "array",
          items: {
            type: "object",
            properties: {
              memory_type: {
                type: "string",
                enum: ["fact", "episode", "decision", "rule"],
              },
              content: { type: "string" },
              summary: {
                type: "string",
                maxLength: 100,
                description: "v4: 100 字以内の 1 行要約。省略時は content の頭 100 字に fallback。",
              },
              detail: {
                type: "string",
                description: "v4: 無制限。省略時は content と同一に fallback。",
              },
              topic: {
                type: "string",
                description: "v4: 1 keyword (日本語)。話題の主軸。recall_by_topic の inline 検索対象。",
              },
              importance_level: {
                type: "string",
                enum: ["critical", "high", "normal", "low"],
              },
              importance_labels: {
                type: "array",
                items: { type: "string" },
              },
              ring_label: {
                type: "string",
                enum: ["root", "trunk", "branch", "leaf", "candidate", "archived"],
                default: "candidate",
              },
              entities: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    type: {
                      type: "string",
                      enum: ["person", "customer", "project", "file", "url"],
                    },
                    raw_name: { type: "string" },
                    canonical_name: { type: "string" },
                  },
                  required: ["type", "canonical_name"],
                },
              },
              topics: { type: "array", items: { type: "string" } },
              confidence: { type: "number", minimum: 0, maximum: 1 },
              occurred_at: {
                type: "integer",
                description: "Unix ms。省略時は batch の started_at",
              },
              supersedes: {
                type: "string",
                description: "上書き対象の memory_uuid (該当時のみ)",
              },
              reasoning_trace: {
                type: "string",
                description: "なぜこの分類にしたかの短い説明 (デバッグ性)",
              },
              source_event_id: {
                type: "integer",
                description:
                  "この記憶を取り出した event の id。★次に同じ batch を開いたとき、分類済みかどうかを機械で見分けるために使います（空だと見分けられません）。★",
              },
            },
            required: ["memory_type", "content", "importance_level"],
          },
        },
      },
      required: ["batch_id", "memories"],
    },
  },
];

// ---------- Tool 実装 ----------

async function toolStats(cwd: string): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const total = (db.prepare("SELECT COUNT(*) as c FROM memories").get() as { c: number }).c;
    const byLevel = db
      .prepare(
        "SELECT importance_level, COUNT(*) as c FROM memories GROUP BY importance_level",
      )
      .all() as Array<{ importance_level: string; c: number }>;
    const byRing = db
      .prepare(
        `SELECT l.name as ring, COUNT(*) as c
         FROM memory_labels ml JOIN labels l ON ml.label_id = l.id
         WHERE l.category = 'ring'
         GROUP BY l.name`,
      )
      .all() as Array<{ ring: string; c: number }>;
    const batches = db
      .prepare(
        "SELECT status, COUNT(*) as c FROM dreaming_batches GROUP BY status",
      )
      .all() as Array<{ status: string; c: number }>;
    const lastBatch = db
      .prepare(
        "SELECT batch_date, started_at, ended_at, status FROM dreaming_batches ORDER BY started_at DESC LIMIT 1",
      )
      .get();
    const events = (db.prepare("SELECT COUNT(*) as c FROM events").get() as { c: number }).c;
    const aliasesPending = (
      db.prepare("SELECT COUNT(*) as c FROM aliases_pending").get() as { c: number }
    ).c;
    const toolCalls = db
      .prepare(
        "SELECT tool, COUNT(*) as c, SUM(hits) as h FROM tool_calls GROUP BY tool",
      )
      .all() as Array<{ tool: string; c: number; h: number }>;

    // giveUps は日ごとの kv を全部拾う
    const giveUpRows = db
      .prepare("SELECT key, value FROM kv_state WHERE key LIKE 'giveUps:%'")
      .all() as Array<{ key: string; value: string }>;
    const giveUps: Record<string, number> = {};
    for (const r of giveUpRows) {
      giveUps[r.key.slice("giveUps:".length)] = parseInt(r.value, 10);
    }
    const lastGiveUpReason = kvGet(db, "lastGiveUpReason");

    return {
      total_memories: total,
      total_events: events,
      by_level: Object.fromEntries(byLevel.map((r) => [r.importance_level, r.c])),
      by_ring_label: Object.fromEntries(byRing.map((r) => [r.ring, r.c])),
      dreaming_batches: Object.fromEntries(batches.map((r) => [r.status, r.c])),
      last_dreaming: lastBatch ?? null,
      aliases_pending_count: aliasesPending,
      hook_give_ups: giveUps,
      last_give_up_reason: lastGiveUpReason,
      tool_calls: Object.fromEntries(
        toolCalls.map((r) => [r.tool, { called: r.c, hits: r.h }]),
      ),
    };
  } finally {
    db.close();
  }
}

// ---------- RRF search ----------

const RRF_K = 60;
const IMPORTANCE_RANK: Record<string, number> = {
  critical: 1,
  high: 2,
  normal: 3,
  low: 4,
};

type SearchArgs = {
  query: string;
  limit?: number;
  intent?: "current_state" | "history" | "why_changed";
  filter?: {
    entities?: Array<{ type?: string; name: string }>;
    topics?: string[];
    labels?: string[];
    memory_type?: string;
  };
  verbose?: boolean;
};

function intentWeights(intent: "current_state" | "history" | "why_changed"): {
  semantic: number;
  recency: number;
  importance: number;
} {
  // MVP: 3 軸 (semantic / recency / importance)。entity/topic は filter として使う。
  // authority 軸は v3.1 で追加。
  switch (intent) {
    case "current_state":
      return { semantic: 1.0, recency: 1.5, importance: 1.0 };
    case "history":
      return { semantic: 1.0, recency: 0.5, importance: 1.0 };
    case "why_changed":
      return { semantic: 1.0, recency: 0.5, importance: 1.0 };
    default:
      return { semantic: 1.0, recency: 1.5, importance: 1.0 };
  }
}

/**
 * FTS5 の trigram 検索。query は必要に応じてエスケープ (`"..."` フレーズ検索)。
 * 短すぎる query (< 3 chars) は trigram の性質上 hit しないため空配列を返す。
 */
function ftsSearch(
  db: ReturnType<typeof openDB> extends Promise<infer T> ? T : never,
  query: string,
  limit: number,
): Array<{ rowid: number; memory_uuid: string }> {
  // ★2026-08-02 第 2 の修正★
  //
  //   旧: if (query.trim().length < 3) return [];
  //
  //   ★クエリ全体が 3 文字未満だと、下の LIKE 分岐に到達する前に return していた。★
  //   同じ日の前半で「2 文字語は LIKE で補う」を入れたのに、★入口だけ直し忘れた。★
  //
  //   実測 (秘書 DB):
  //     「広告」    (2 文字) → ★0 件★   ← 入口で弾かれる
  //     「広告 予算」(5 文字) →  5 件    ← 通る (中で「広告」も LIKE で当たる)
  //
  //   ★「広告」「営業」「予算」「顧客」— 日本語の基本的な 2 文字語が単独で引けなかった。★
  //   boss 経由の報告「tasteck (記憶 84 本・営業レーン) で『営業』→ 0 件」は これ。
  //   3 レーンが「topic で 0 件なら頻度で引き直す」で回避していたのも これ。
  //
  //   → 空の時だけ弾く。長さでは弾かない。
  if (!query.trim()) return [];

  // ★2026-08-02 修正 (meer + boost が別々に実測して発見)★
  //
  //   旧実装は クエリ全体を 1 つのフレーズにしていた:  `"${query}"`
  //   → 「残量 口 GraphQL」を ★その並びの文字列★ として探すので、当然 0 件。
  //     meer の「残量」の記憶に 残量 が何度も入っていても当たらない。
  //
  //   FTS5 が常に 0 件を返すと、search は recency と importance だけで
  //   候補を埋める。その 2 軸は ★語と無関係な順序★ なので、
  //   ★どんな語で引いても同じ順・同じ点数が返る。★
  //
  //   boost の実測:  「失敗 対策 誤り」/「試験 テスト 入るか」/
  //                「ラーメン 宇宙 自転車」→ ★すべて同じ 10 件・点数まで同じ★
  //   meer の実測:  返った 3 件の点数 0.0246 / 0.0242 / 0.0238 = ほぼ横並び
  //
  //   件数は返るので、返り値からは壊れていると分からない。4 レーンが 6 日 気づかなかった。
  //
  //   → ★空白で分割し、語ごとの OR にする。★
  //     日本語は分かち書きしないので AND だと厳しすぎる。OR で候補を取り、
  //     順位付けは bm25 に任せる (複数語が当たる記憶ほど上位に来る)。
  const raw = query
    .trim()
    .split(/[\s　]+/)
    .filter((t) => t.length > 0);
  if (!raw.length) return [];

  // ★2026-08-02 第 2 の発見★ trigram 索引は ★3 文字未満の語を検索できない。★
  //
  //   実測 (秘書 DB):
  //     MATCH '"広告"'       (2 文字) → ★0 件★
  //     MATCH '"インスタ広告"' (6 文字) →  4 件
  //   LIKE '%広告%' では 3 件以上ヒットするので、記憶自体は存在する。
  //
  //   日本語は 2 文字の語が非常に多い (広告 / 予算 / 停電 / 復旧 / 記憶 / 検索 …)。
  //   ★つまり日本語での検索がほぼ機能していなかった。★
  //   trigram は「3 文字の並び」で索引を作る仕様なので、これは実装の穴ではなく
  //   tokenizer の制約。回避はクエリ側でやる。
  //
  //   → 3 文字以上は FTS5 (速い・bm25 で順位が付く)、
  //     2 文字以下は LIKE で補い、両者を統合する。
  const ftsTerms = raw.filter((t) => t.length >= 3);
  const shortTerms = raw.filter((t) => t.length < 3);

  const out: Array<{ rowid: number; memory_uuid: string }> = [];
  const seen = new Set<string>();
  const push = (rows: Array<{ rowid: number; memory_uuid: string }>) => {
    for (const r of rows) {
      if (seen.has(r.memory_uuid)) continue;
      seen.add(r.memory_uuid);
      out.push(r);
    }
  };

  // 3 文字以上: FTS5 で OR 検索。bm25 順なので複数語が当たる記憶ほど上位に来る
  if (ftsTerms.length) {
    const q = ftsTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    try {
      push(
        db
          .prepare(
            `SELECT m.rowid, m.memory_uuid
             FROM memories_fts f JOIN memories m ON f.rowid = m.rowid
             WHERE memories_fts MATCH ?
             ORDER BY bm25(memories_fts)
             LIMIT ?`,
          )
          .all(q, limit) as Array<{ rowid: number; memory_uuid: string }>,
      );
    } catch {
      // FTS5 syntax error 等 → この軸は諦めて短語側に任せる
    }
  }

  // 2 文字以下: LIKE で補完。索引が効かないので遅いが、
  // memory は project ローカルで数百件規模なので実用上問題にならない。
  if (shortTerms.length && out.length < limit) {
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const targets = ["content", "summary", "detail", "topic"].filter((c) => cols.has(c));
    if (targets.length) {
      const per = shortTerms.map(
        () => `(${targets.map((c) => `${c} LIKE ?`).join(" OR ")})`,
      );
      const params: unknown[] = [];
      for (const t of shortTerms) {
        for (const _ of targets) params.push(`%${t}%`);
      }
      params.push(limit);
      try {
        push(
          db
            .prepare(
              `SELECT rowid, memory_uuid FROM memories
                WHERE ${per.join(" OR ")}
                ORDER BY occurred_at DESC LIMIT ?`,
            )
            .all(...params) as Array<{ rowid: number; memory_uuid: string }>,
        );
      } catch {
        // ここで落ちても呼び出し側は 0 件として扱えるので握りつぶす
      }
    }
  }

  return out.slice(0, limit);
}

/** filter に合致する memory_uuid の集合を返す (無ければ null = 全 memory OK) */
function applyFilter(
  db: ReturnType<typeof openDB> extends Promise<infer T> ? T : never,
  filter: SearchArgs["filter"] | undefined,
  intent: "current_state" | "history" | "why_changed",
): Set<string> | null {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (intent === "current_state") {
    clauses.push("m.is_superseded = 0");
    clauses.push("(m.valid_to IS NULL OR m.valid_to > ?)");
    params.push(Date.now());
  }

  const joins: string[] = [];

  if (filter?.memory_type) {
    clauses.push("m.memory_type = ?");
    params.push(filter.memory_type);
  }

  if (filter?.entities?.length) {
    joins.push("JOIN entities e ON e.memory_uuid = m.memory_uuid");
    const ors: string[] = [];
    for (const f of filter.entities) {
      if (f.type && f.name) {
        ors.push("(e.entity_type = ? AND (e.canonical_name = ? OR e.raw_name = ?))");
        params.push(f.type, f.name, f.name);
      } else if (f.name) {
        ors.push("(e.canonical_name = ? OR e.raw_name = ?)");
        params.push(f.name, f.name);
      }
    }
    if (ors.length) clauses.push("(" + ors.join(" OR ") + ")");
  }

  if (filter?.topics?.length) {
    joins.push("JOIN topics tp ON tp.memory_uuid = m.memory_uuid");
    const ors = filter.topics.map(() => "tp.topic LIKE ?").join(" OR ");
    clauses.push("(" + ors + ")");
    for (const t of filter.topics) params.push(`${t}%`);
  }

  if (filter?.labels?.length) {
    joins.push("JOIN memory_labels ml ON ml.memory_uuid = m.memory_uuid");
    joins.push("JOIN labels lb ON lb.id = ml.label_id");
    const ors = filter.labels.map(() => "lb.name = ?").join(" OR ");
    clauses.push("(" + ors + ")");
    for (const l of filter.labels) params.push(l);
  }

  const hasAny =
    intent === "current_state" ||
    !!filter?.memory_type ||
    !!filter?.entities?.length ||
    !!filter?.topics?.length ||
    !!filter?.labels?.length;
  if (!hasAny) return null; // 全 memory OK

  const sql = `
    SELECT DISTINCT m.memory_uuid
    FROM memories m
    ${joins.join(" ")}
    WHERE ${clauses.join(" AND ")}
  `;
  const rows = db.prepare(sql).all(...params) as Array<{ memory_uuid: string }>;
  return new Set(rows.map((r) => r.memory_uuid));
}

/**
 * ★2026-08-02 追加★ 検索が「語で選んでいるか」の自己診断。
 *
 * ★なぜ機械が語を作るか★ (ミーアが実測して発見・boss が構造を言語化):
 *
 *   私は検収の式を「/nenrin-recall ラーメン 宇宙 自転車 → 0 件なら新版」と配った。
 *   ミーアが引いたら ★1 件★ 返った。中身を開くと ★ミーア自身が 09:56 に刻んだ記憶★で、
 *   その中に合言葉が入っていた。★正しく動いているのに「まだ古い」に見える。★
 *
 *   構造: 「0 件なら新版」は ★合言葉が記録に入っていない★ ことを前提にしている。
 *        そして ★検収を実行した記録を刻むと、その前提が壊れる。★
 *        = ★検査が自分自身を壊す形。★
 *
 *   boss:「人が守る形は いつか破られます」
 *   → 「毎回 別の語を使う」「合言葉を記録に書かない」を人に守らせるのではなく、
 *     ★引く直前に機械が語を作る★ 形にする。作った語は返り値にしか出さない。
 *
 * 通る側の試験も同時にやる。落ちる側だけだと
 * 「そもそも索引が空で何も返らない」場合も 0 件になり、通過に見えてしまう。
 */
function randomNonsenseTerms(): string[] {
  // 記録に存在しえない語を作る。日本語の索引は trigram なので 3 文字以上にする。
  const kana = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン";
  const pick = (n: number) =>
    Array.from({ length: n }, () => kana[Math.floor(Math.random() * kana.length)]).join("");
  // 4〜5 文字 × 3 語。偶然 実在の語になる確率は無視できる
  return [pick(4), pick(5), pick(4)];
}

async function toolSelftest(cwd: string): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM memories`).get() as { n: number }).n;
    const ftsRows =
      (db.prepare(`SELECT COUNT(*) AS n FROM memories_fts`).get() as { n: number } | undefined)?.n ?? 0;

    // ---- 落ちる側: 機械が作った語で引いて 0 件になるか ----
    const terms = randomNonsenseTerms();
    const negHits = ftsSearch(db, terms.join(" "), 10);
    const negPass = negHits.length === 0;

    // ---- 通る側: 既にある記憶の見出しで引いて当たるか ----
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>).map((r) => r.name),
    );
    let posTerm: string | null = null;
    let posHits = 0;
    let posPass: boolean | null = null;
    if (cols.has("topic")) {
      const row = db
        .prepare(
          `SELECT topic FROM memories
            WHERE topic IS NOT NULL AND topic != '' AND length(topic) >= 3
            ORDER BY frequency_count DESC, occurred_at DESC LIMIT 1`,
        )
        .get() as { topic: string } | undefined;
      if (row?.topic) {
        posTerm = row.topic;
        posHits = ftsSearch(db, posTerm, 10).length;
        posPass = posHits > 0;
      }
    }

    const verdicts: string[] = [];
    if (total === 0) {
      verdicts.push("この project にはまだ記憶が 1 件もありません (dreaming が走っていない)");
    }
    if (ftsRows === 0 && total > 0) {
      verdicts.push("★検索用の索引が空です。★ 記憶はあるのに索引に入っていません (migration 未実行の疑い)");
    }
    if (!negPass) {
      verdicts.push(
        `🔴 ★落ちる側が通りません。★ 存在しない語 (${terms.join(" ")}) で ${negHits.length} 件 返りました。` +
          "検索が語を見ていない可能性があります",
      );
    }
    if (posPass === false) {
      verdicts.push(
        `🔴 ★通る側が通りません。★ 実在する見出し「${posTerm}」で 0 件でした。索引が壊れている可能性があります`,
      );
    }
    if (posPass === null && total > 0) {
      verdicts.push(
        "通る側は試せませんでした (3 文字以上の見出しを持つ記憶がありません)。" +
          "nenrin.list_missing_topic / nenrin.backfill_topic で見出しを入れると試せます",
      );
    }

    const pass = negPass && posPass !== false && !(ftsRows === 0 && total > 0);

    return {
      pass,
      negative: {
        // ★毎回 機械が作る。人が語を選ばないので、記録に混ざらない★
        terms_used: terms,
        hits: negHits.length,
        pass: negPass,
        meaning: "存在しない語で 0 件 = 検索が語で選んでいる",
      },
      positive: {
        term_used: posTerm,
        hits: posHits,
        pass: posPass,
        meaning: "実在する見出しで当たる = 索引が生きている",
      },
      diagnostics: { total_memories: total, fts_indexed_rows: ftsRows },
      notes: verdicts.length ? verdicts : ["両方通りました。検索は語で選んでいます"],
      guarantee:
        "★この tool は記憶を 1 件も書きません。★ 使った語は返り値にしか出ないので、" +
        "次に呼んだ時も同じ前提で試せます (合言葉が記録に混ざって検査が壊れることがありません)",
    };
  } finally {
    db.close();
  }
}

/** 0 件時の報告用に、実際に検索へ渡した語を分解して返す (利用者が誤字に気づける) */
function query_terms_for_report(query: string): string[] {
  return query
    .trim()
    .split(/[\s　]+/)
    .filter((t) => t.length > 0);
}

/**
 * ★2026-08-02 追加★ 引いた memory の frequency_count を +1 する。
 *
 * ★なぜ要るか★ (boss が実測して発見・秘書が全レーンで裏を取った):
 *
 *   旧実装は「dreaming の時に AI が reasoning_trace へ `references: <uuid>` と
 *   書いた場合だけ」+1 していた。★書き忘れると永久に 0 のまま。★
 *   私 (秘書) も 2026-08-01 の dreaming で書き忘れた。
 *
 *   実測 (2026-08-02 15:10・全レーン):
 *     boss             8 本中 7 本が 0 (88%)  最大 1
 *     秘書            56 本中 51 本が 0 (91%)  最大 5
 *     tasteck-manager 84 本中 76 本が 0 (90%)  最大 2
 *     _hub             6 本中 6 本が 0 (100%) 最大 0
 *
 *   ⇒ ★recall_by_frequency が「よく参照される順」でなく「実質 新しい順」だった。★
 *     boss:「frequency_count は 8本中7本が 0。よく参照される順になっていません」
 *
 * ★直し方: 引いたら +1 する。★
 *   人が書くのを待たず、道具が数える。使えば使うほど育つ。
 *   (今日ずっと出ている「人が守る形は いつか破られる」の適用)
 *
 * 副作用を避けるため:
 *   ・失敗しても本業を止めない
 *   ・selftest からは呼ばない (自己診断で数が動くと、診断が対象を変えてしまう)
 */
function bumpRecalled(
  db: ReturnType<typeof openDB> extends Promise<infer T> ? T : never,
  rows: unknown[],
): void {
  try {
    const uuids = rows
      .map((r) => (r as { memory_uuid?: string }).memory_uuid)
      .filter((x): x is string => typeof x === "string" && x.length > 0);
    if (!uuids.length) return;
    const stmt = db.prepare(
      `UPDATE memories SET frequency_count = frequency_count + 1 WHERE memory_uuid = ?`,
    );
    for (const u of uuids) stmt.run(u);
  } catch {
    // 数えられなくても引けた方が大事。黙って諦める
  }
}

/** 未記入がこの量を超えていたら、記憶を引くたびに一言 添える。 */
const UNWRITTEN_WARN_BYTES = parseInt(
  process.env.NENRIN_UNWRITTEN_WARN_BYTES ?? "8000",
  10,
);

/** 「記憶を引く」道具。ここに載っているものだけ 未記入の一言を添える。 */
const RECALL_TOOLS = new Set([
  "nenrin.search",
  "nenrin.recall_by_entity",
  "nenrin.recall_by_topic",
  "nenrin.recall_by_label",
  "nenrin.recall_by_frequency",
  "nenrin.recent",
]);

/**
 * 記憶を引いた結果に「未記入がこれだけ残っています」を添える。
 *
 * ★引いた瞬間に出すのが肝★: 「0 件でした」と「未記入が残っています」が
 * 同じ画面に並べば、なぜ 0 件なのかがその場で分かる。
 * 別の場所で警告しても、引いている人には届かない。
 *
 * ★測り方は hooks/lib/unwritten.ts に 1 箇所だけ置く★:
 *   同じ計算を hook 側と MCP 側に別々に書いたら、案の定 私は片方だけ古い
 *   持ち方 (紙の byte 位置) で書いてしまい、★94,610 bytes という嘘の数を出した★。
 *   正しくは 0 bytes だった (紙はもう取り込まれており、止まっていたのは次の段)。
 *
 * 溜まっていなければ何も足さない (静かにする)。
 * 数えられなくても、引けた結果は必ずそのまま返す。
 */
async function attachUnwritten(cwd: string, payload: unknown): Promise<unknown> {
  try {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
    const u = await measureUnwritten(cwd);
    const msg = unwrittenNotice(u, UNWRITTEN_WARN_BYTES);
    if (!msg || !u) return payload;
    return {
      ...(payload as Record<string, unknown>),
      unwritten_notice:
        msg +
        "\n   ※ 引いて見つからなかった事柄は、ここに埋もれている可能性があります。" +
        "「記録が無い」と決める前に、上を済ませてください。",
      unwritten_bytes: u.total,
      unwritten_pending_batches: u.pendingBatches,
    };
  } catch {
    return payload;
  }
}

async function toolSearch(cwd: string, args: SearchArgs): Promise<unknown> {
  const limit = Math.max(1, Math.min(50, args.limit ?? 5));
  const intent = args.intent ?? "current_state";
  const weights = intentWeights(intent);
  const db = await openDB(cwd);
  try {
    // filter set (null なら全 memory 対象)
    const allowed = applyFilter(db, args.filter, intent);

    // 3 軸で各 top K を取る (K は limit の 5 倍程度)
    const K = Math.min(200, limit * 5);

    // semantic: FTS5
    const semRows = ftsSearch(db, args.query, K);

    // recency: occurred_at DESC (filter 適用済み)
    // filter を SQL 側でも使う (allowed を IN で渡すのは重いので、
    // 大きい project は「allowed が空なら 0 hit」で早期 return)
    const buildRecencySql = (): { sql: string; params: unknown[] } => {
      let sql = `SELECT rowid, memory_uuid FROM memories`;
      const p: unknown[] = [];
      if (intent === "current_state") {
        sql += ` WHERE is_superseded = 0 AND (valid_to IS NULL OR valid_to > ?)`;
        p.push(Date.now());
      }
      sql += ` ORDER BY occurred_at DESC LIMIT ?`;
      p.push(K);
      return { sql, params: p };
    };
    const rec = buildRecencySql();
    const recRows = db.prepare(rec.sql).all(...rec.params) as Array<{
      rowid: number;
      memory_uuid: string;
    }>;

    // importance: level を rank に (critical=1 が top)
    const impSql = `
      SELECT rowid, memory_uuid, importance_level
      FROM memories
      ${intent === "current_state" ? "WHERE is_superseded = 0 AND (valid_to IS NULL OR valid_to > ?)" : ""}
      LIMIT ?
    `;
    const impParams: unknown[] =
      intent === "current_state" ? [Date.now(), K * 4] : [K * 4];
    const impRows = (db.prepare(impSql).all(...impParams) as Array<{
      rowid: number;
      memory_uuid: string;
      importance_level: string;
    }>)
      .sort((a, b) => (IMPORTANCE_RANK[a.importance_level] ?? 5) - (IMPORTANCE_RANK[b.importance_level] ?? 5))
      .slice(0, K);

    // rank を map に (1-indexed)
    const rankMap = (rows: Array<{ memory_uuid: string }>) => {
      const m = new Map<string, number>();
      rows.forEach((r, i) => m.set(r.memory_uuid, i + 1));
      return m;
    };
    const semRank = rankMap(semRows);
    const recRank = rankMap(recRows);
    const impRank = rankMap(impRows);

    // RRF 合算
    //
    // ★2026-08-02 修正★ 旧実装は 3 軸の ★和集合★ を候補にしていた。
    //   FTS5 が 0 件でも recency (新しい順 200 件) と importance (重要度順 200 件) が
    //   候補を埋めるので、★必ず何かが返り「記録に無い」と判定できなかった。★
    //
    //   meer の指摘がここを突いている:
    //     「引いて出てこなかった」を「記録が無い」と読むと間違えます
    //      ⇒ 同じ形で「無い」と判断している所が他にもあるかもしれません
    //
    //   search は ★語で探す道具★ なので、語で当たったものを候補の必須条件にする。
    //   recency / importance は「その中での順位付け」に使う (候補は増やさない)。
    //   語で 0 件なら hits: [] を返し、fallback に最近のものを別枠で載せる。
    //   → 呼び出し側が「hits が空 = その語では記録に無い」と判定できるようになる。
    const candidates = new Set<string>(semRank.keys());

    type Scored = {
      memory_uuid: string;
      score: number;
      breakdown: Record<string, { rank: number | null; weight: number; contribution: number }>;
    };
    const scored: Scored[] = [];
    for (const uuid of candidates) {
      if (allowed && !allowed.has(uuid)) continue;
      const contrib = (rank: number | undefined, weight: number) =>
        rank ? weight / (RRF_K + rank) : 0;
      const s = contrib(semRank.get(uuid), weights.semantic);
      const r = contrib(recRank.get(uuid), weights.recency);
      const i = contrib(impRank.get(uuid), weights.importance);
      scored.push({
        memory_uuid: uuid,
        score: s + r + i,
        breakdown: {
          semantic: {
            rank: semRank.get(uuid) ?? null,
            weight: weights.semantic,
            contribution: s,
          },
          recency: {
            rank: recRank.get(uuid) ?? null,
            weight: weights.recency,
            contribution: r,
          },
          importance: {
            rank: impRank.get(uuid) ?? null,
            weight: weights.importance,
            contribution: i,
          },
        },
      });
    }
    scored.sort((a, b) => b.score - a.score);
    const topScored = scored.slice(0, limit);

    if (!topScored.length) {
      // 0 hit fallback: filter 外で recency 順に返す
      const fbRows = db
        .prepare(
          `SELECT memory_uuid, memory_type, content, importance_level, occurred_at
           FROM memories ORDER BY occurred_at DESC LIMIT ?`,
        )
        .all(limit);

      // ★2026-08-02 追加★ 「なぜ 0 件だったか」を切り分けられる材料を返す。
      //   meer の指摘:「引いて出てこなかった」を「記録が無い」と読むと間違える。
      //   0 件には少なくとも 3 つの原因があり、返り値から区別できないと誤判定する。
      const total = (db.prepare(`SELECT COUNT(*) AS n FROM memories`).get() as { n: number }).n;
      const ftsRows = (
        db.prepare(`SELECT COUNT(*) AS n FROM memories_fts`).get() as { n: number } | undefined
      )?.n ?? 0;
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      const missingTopic = cols.has("topic")
        ? (
            db
              .prepare(
                `SELECT COUNT(*) AS n FROM memories WHERE (topic IS NULL OR topic = '') AND is_superseded = 0`,
              )
              .get() as { n: number }
          ).n
        : null;

      // ★2026-08-02 追加 (boss が実物で踏んで発見)★
      //
      //   旧: 「その語では記録に無い、と判定して構いません」と ★断言していた。★
      //
      //   boss の実測: nenrin.search("事業") が 0 件を返し、この断言を出した。
      //   ★同じ返り値の fallback の中に「事業」を 2 回含む記憶が表示されていた。★
      //     「memory 39本が全部『仕事のやり方』で『何の★事業★か』が1本も無かった。
      //       ★事業★構造を6回 間違えた」
      //
      //   ★道具が自分の矛盾を表示しながら断言していた。★
      //
      //   boss:「0件が返る → 直せば済む。
      //         0件を『記録が無い』と断言する → ★使う側が それ以上 探さなくなる★」
      //
      //   → 断言をやめる。そして ★言う前に自分で検算する★:
      //     本文を LIKE で数えて、在るのに 0 件なら「在ります」と出す。
      //     人に「確かめてください」と頼むのではなく、道具が確かめる。
      const terms = query_terms_for_report(args.query);
      let likeHits = 0;
      const likeTerms: string[] = [];
      if (terms.length && total > 0) {
        const cols2 = new Set(
          (db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>).map(
            (r) => r.name,
          ),
        );
        const targets = ["content", "summary", "detail", "topic"].filter((x) => cols2.has(x));
        for (const t of terms) {
          const cnt = (
            db
              .prepare(
                `SELECT COUNT(*) AS n FROM memories WHERE ${targets
                  .map((c) => `${c} LIKE ?`)
                  .join(" OR ")}`,
              )
              .get(...targets.map(() => `%${t}%`)) as { n: number }
          ).n;
          if (cnt > 0) {
            likeHits += cnt;
            likeTerms.push(`${t} (${cnt} 件)`);
          }
        }
      }

      let why: string;
      if (total === 0) {
        why = "この project にはまだ memory が 1 件もありません (dreaming が走っていない可能性)";
      } else if (ftsRows === 0) {
        why =
          "★検索用の索引が空です。★ memory はあるのに索引に入っていません。schema migration が通っていない可能性があります (git pull して 1 度 hook を発火させてください)";
      } else if (likeHits > 0) {
        // ★道具が自分で矛盾を見つけた場合★ — ここは断言してはいけない
        why =
          `🔴 ★本文には在ります (${likeTerms.join(" / ")})。検索の側で拾えていません。★ ` +
          "「記録が無い」と読まないでください。以下を試してください: " +
          "(1) 別の言い回しでもう一度 (2) nenrin.recall_by_frequency で頻度順に見る " +
          "(3) それでも出なければ 秘書レーンへ報告 (検索の不具合の可能性があります)";
      } else if (args.filter && Object.keys(args.filter).length > 0) {
        why =
          "この語では当たりませんでした。filter を外して もう一度試すと当たる場合があります";
      } else {
        why =
          "この語では当たりませんでした。本文を直接 数えても 0 件です。" +
          "ただし ★言い回しが違うだけの可能性は残ります★ (例:「広告」で 0 でも「宣伝」で在るかもしれません)。" +
          "別の言い回しで 1 回 試してから「記録が無い」と判断してください。";
      }

      return {
        hits: [],
        searched_terms: query_terms_for_report(args.query),
        why_zero: why,
        diagnostics: {
          total_memories: total,
          fts_indexed_rows: ftsRows,
          memories_missing_topic: missingTopic,
        },
        fallback: fbRows,
        fallback_note:
          "★fallback は「語で当たったもの」ではありません。★ 単に新しい順の一覧です。hits が空なら その語では見つからなかった、と読んでください",
        relaxed_conditions: ["all filters removed, ordered by recency"],
      };
    }

    // memory 本体を取ってきて結果整形
    const getMemory = db.prepare(
      `SELECT memory_uuid, memory_type, content, importance_level,
              assigned_by, confidence, occurred_at, valid_from, valid_to, is_superseded
       FROM memories WHERE memory_uuid = ?`,
    );
    const hits = topScored.map((s) => {
      const mem = getMemory.get(s.memory_uuid) as Record<string, unknown> | undefined;
      const out: Record<string, unknown> = { ...(mem ?? {}), score: s.score };
      if (args.verbose) {
        out.score_breakdown = {
          components: s.breakdown,
          total: s.score,
        };
      }
      return out;
    });

    bumpRecalled(db, hits);   // ★引いたら数える★
    return { hits };
  } finally {
    db.close();
  }
}

// ---------- recall_by_* ----------

async function toolRecallByEntity(
  cwd: string,
  args: { entity_type: string; name: string; limit?: number },
): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, args.limit ?? 10));
  const db = await openDB(cwd);
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT m.memory_uuid, m.memory_type, m.content, m.importance_level,
                m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded
         FROM memories m
         JOIN entities e ON e.memory_uuid = m.memory_uuid
         WHERE e.entity_type = ?
           AND (e.canonical_name = ? OR e.raw_name = ?)
         ORDER BY m.occurred_at DESC
         LIMIT ?`,
      )
      .all(args.entity_type, args.name, args.name, limit);
    if (!rows.length) {
      const suggested = db
        .prepare(
          `SELECT candidate, confidence FROM aliases_pending
           WHERE entity_type = ? AND raw_name = ?
           ORDER BY confidence DESC LIMIT 5`,
        )
        .all(args.entity_type, args.name);
      return { hits: [], suggested_canonical: suggested };
    }
    bumpRecalled(db, rows);   // ★引いたら数える★
    return { hits: rows };
  } finally {
    db.close();
  }
}

/**
 * v4 column detect helper: memories 表に v4 追加列 (summary / topic / frequency_count)
 * があるかを PRAGMA table_info で確認。P2 migration 未走行 DB (v3 混在) との backward compat 用。
 */
function memoriesHasV4(
  db: ReturnType<typeof openDB> extends Promise<infer T> ? T : never,
): { summary: boolean; topic: boolean; frequency: boolean } {
  const cols = db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>;
  const names = new Set(cols.map((c) => c.name));
  return {
    summary: names.has("summary"),
    topic: names.has("topic"),
    frequency: names.has("frequency_count"),
  };
}

function eventsHasV4Detail(
  db: ReturnType<typeof openDB> extends Promise<infer T> ? T : never,
): boolean {
  const cols = db.prepare(`PRAGMA table_info(events)`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === "detail");
}

async function toolRecallByTopic(
  cwd: string,
  args: { topic: string; limit?: number; include_detail?: boolean },
): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, args.limit ?? 10));
  const includeDetail = args.include_detail ?? false;
  const db = await openDB(cwd);
  try {
    const v4 = memoriesHasV4(db);
    const pattern = `${args.topic}%`;

    // v4 追加列があるかで SELECT 列と WHERE 句を切り替え (backward compat)
    const baseCols = `m.memory_uuid, m.memory_type, m.content, m.importance_level,
                      m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded`;
    const v4Cols =
      (v4.summary ? ", m.summary" : "") +
      (v4.topic ? ", m.topic" : "") +
      (v4.frequency ? ", m.frequency_count" : "") +
      (includeDetail && v4.summary ? ", m.detail" : "");

    let rows: unknown[];
    if (v4.topic) {
      // v4: inline topic 列 と topics 表 の両方で match (UNION 相当を 1 query で)
      rows = db
        .prepare(
          `SELECT DISTINCT ${baseCols}${v4Cols}
           FROM memories m
           WHERE m.topic LIKE ? COLLATE NOCASE
              OR m.memory_uuid IN (
                   SELECT memory_uuid FROM topics WHERE topic LIKE ? COLLATE NOCASE
                 )
           ORDER BY m.occurred_at DESC
           LIMIT ?`,
        )
        .all(pattern, pattern, limit);
    } else {
      // v3 fallback: topics 表のみ
      rows = db
        .prepare(
          `SELECT DISTINCT ${baseCols}${v4Cols}, tp.topic
           FROM memories m
           JOIN topics tp ON tp.memory_uuid = m.memory_uuid
           WHERE tp.topic LIKE ? COLLATE NOCASE
           ORDER BY m.occurred_at DESC
           LIMIT ?`,
        )
        .all(pattern, limit);
    }
    bumpRecalled(db, rows);   // ★引いたら数える★
    return { hits: rows };
  } finally {
    db.close();
  }
}

async function toolRecallByLabel(
  cwd: string,
  args: {
    label?: string;
    labels?: string[];
    op?: "AND" | "OR";
    category?: string;
    limit?: number;
    include_detail?: boolean;
  },
): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, args.limit ?? 10));
  const includeDetail = args.include_detail ?? false;
  const op = args.op ?? "OR";
  // backward compat: label (single) と labels[] 両方受ける
  const labelList: string[] =
    args.labels && args.labels.length > 0
      ? args.labels
      : args.label
        ? [args.label]
        : [];
  if (labelList.length === 0) {
    return { error: "either 'label' or 'labels' must be provided" };
  }

  const db = await openDB(cwd);
  try {
    const v4 = memoriesHasV4(db);
    const baseCols = `m.memory_uuid, m.memory_type, m.content, m.importance_level,
                      m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded`;
    const v4Cols =
      (v4.summary ? ", m.summary" : "") +
      (v4.topic ? ", m.topic" : "") +
      (v4.frequency ? ", m.frequency_count" : "") +
      (includeDetail && v4.summary ? ", m.detail" : "");

    const placeholders = labelList.map(() => "?").join(",");
    const categoryClause = args.category ? " AND l.category = ?" : "";
    const params: unknown[] = [...labelList];
    if (args.category) params.push(args.category);

    let sql: string;
    if (op === "AND" && labelList.length > 1) {
      // AND: HAVING COUNT(DISTINCT l.name) = labels.length で全 label に hit した memory のみ
      sql = `SELECT ${baseCols}${v4Cols}
             FROM memories m
             JOIN memory_labels ml ON ml.memory_uuid = m.memory_uuid
             JOIN labels l ON l.id = ml.label_id
             WHERE l.name IN (${placeholders})${categoryClause}
             GROUP BY m.memory_uuid
             HAVING COUNT(DISTINCT l.name) = ?
             ORDER BY m.occurred_at DESC
             LIMIT ?`;
      params.push(labelList.length, limit);
    } else {
      // OR (or single label): DISTINCT
      sql = `SELECT DISTINCT ${baseCols}${v4Cols}
             FROM memories m
             JOIN memory_labels ml ON ml.memory_uuid = m.memory_uuid
             JOIN labels l ON l.id = ml.label_id
             WHERE l.name IN (${placeholders})${categoryClause}
             ORDER BY m.occurred_at DESC
             LIMIT ?`;
      params.push(limit);
    }
    const rows = db.prepare(sql).all(...params) as Array<{ memory_uuid: string }>;

    // ★2026-08-02 追加 (boss が実測して発見)★
    //
    //   ★critical / high / normal / low は `importance_level` という「列」の値で、
    //     labels 表には 1 行も入っていない。★
    //   fact / episode / decision / rule も `memory_type` という「列」の値。
    //
    //   この tool は labels 表を JOIN するので、それらを渡すと ★構造上 必ず 0 件★ になる。
    //   バグではなく、口を用意していなかっただけ。
    //
    //   boss の実測 (秘書 DB で再現):
    //     label=critical → recall 0 件 / labels 表 0 件 / ★importance_level 列 4 件★
    //     一方 nenrin.stats は列を数えるので「critical 4 件」と出る。
    //     ⇒ ★同じ語で違う場所を見ていた。★
    //
    //   ★いちばん危なかったのは decision が当たったこと。★
    //     decision は importance_labels にも memory_type にも在る。
    //     1 つ当たると「口は生きている」と読むが、たまたま両方に在っただけだった。
    //
    //   → 列も見る。呼ぶ側は何も変えなくてよい
    //     (「使う側が構造を知っている」前提の設計にしない)。
    const LEVELS = new Set(["critical", "high", "normal", "low"]);
    const TYPES = new Set(["fact", "episode", "decision", "rule"]);
    const asLevels = labelList.filter((x) => LEVELS.has(x));
    const asTypes = labelList.filter((x) => TYPES.has(x));

    const seen = new Set(rows.map((r) => r.memory_uuid));
    const extra: unknown[] = [];
    const matchedAsColumn: string[] = [];

    if ((asLevels.length || asTypes.length) && rows.length < limit) {
      const cond: string[] = [];
      const p2: unknown[] = [];
      if (asLevels.length) {
        cond.push(`m.importance_level IN (${asLevels.map(() => "?").join(",")})`);
        p2.push(...asLevels);
      }
      if (asTypes.length) {
        cond.push(`m.memory_type IN (${asTypes.map(() => "?").join(",")})`);
        p2.push(...asTypes);
      }
      // AND 指定でも 列は「どれかに該当」で拾う。
      // (importance_level と memory_type を AND で満たす指定は稀で、
      //  0 件で返すより 拾って返す方が使う側の役に立つ)
      p2.push(limit);
      const colRows = db
        .prepare(
          `SELECT ${baseCols}${v4Cols} FROM memories m
            WHERE ${cond.join(" OR ")}
            ORDER BY m.occurred_at DESC LIMIT ?`,
        )
        .all(...p2) as Array<{ memory_uuid: string }>;
      for (const r of colRows) {
        if (seen.has(r.memory_uuid)) continue;
        seen.add(r.memory_uuid);
        extra.push(r);
      }
      if (extra.length) matchedAsColumn.push(...asLevels, ...asTypes);
    }

    const hits = [...rows, ...extra].slice(0, limit);
    bumpRecalled(db, hits);   // ★引いたら数える★
    const out: Record<string, unknown> = { hits };
    if (matchedAsColumn.length) {
      out.matched_as_column = matchedAsColumn;
      out.note =
        `★${matchedAsColumn.join(" / ")} は ラベルではなく 列の値です。★ ` +
        "importance_level (critical/high/normal/low) と memory_type (fact/episode/decision/rule) は " +
        "labels 表に入っていないため、列の側から拾いました。" +
        "nenrin.stats が数えているのも この列です。";
    }
    return out;
  } finally {
    db.close();
  }
}

async function toolRecallByFrequency(
  cwd: string,
  args: {
    top_n?: number;
    window?: "1d" | "7d" | "30d" | "all";
    include_detail?: boolean;
  },
): Promise<unknown> {
  const topN = Math.max(1, Math.min(100, args.top_n ?? 10));
  const window = args.window ?? "7d";
  const includeDetail = args.include_detail ?? false;
  const db = await openDB(cwd);
  try {
    const v4 = memoriesHasV4(db);
    // v3 fallback: frequency_count が無ければ 0 fallback で occurred_at 順に返るだけ
    const freqExpr = v4.frequency ? "m.frequency_count" : "0";
    const baseCols = `m.memory_uuid, m.memory_type, m.content, m.importance_level,
                      m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded`;
    const v4Cols =
      (v4.summary ? ", m.summary" : "") +
      (v4.topic ? ", m.topic" : "") +
      `, ${freqExpr} as frequency_count` +
      (includeDetail && v4.summary ? ", m.detail" : "");

    const params: unknown[] = [];
    let windowClause = "";
    if (window !== "all") {
      const days = window === "1d" ? 1 : window === "7d" ? 7 : 30;
      windowClause = "WHERE m.occurred_at >= ?";
      params.push(Date.now() - days * 86400_000);
    }
    params.push(topN);

    const rows = db
      .prepare(
        `SELECT ${baseCols}${v4Cols}
         FROM memories m
         ${windowClause}
         ORDER BY ${freqExpr} DESC, m.occurred_at DESC
         LIMIT ?`,
      )
      .all(...params);
    bumpRecalled(db, rows);   // ★引いたら数える★
    return { hits: rows, window, top_n: topN };
  } finally {
    db.close();
  }
}

async function toolGetEventDetail(
  cwd: string,
  args: { event_id: number },
): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const hasDetail = eventsHasV4Detail(db);
    const sql = hasDetail
      ? `SELECT id, event_type, content, summary, detail, topic,
                occurred_at, source_path, source_line, transcript_path
         FROM events WHERE id = ?`
      : `SELECT id, event_type, content,
                occurred_at, source_path, source_line, transcript_path
         FROM events WHERE id = ?`;
    const row = db.prepare(sql).get(args.event_id);
    if (!row) return { error: `event_id ${args.event_id} not found` };
    return { event: row };
  } finally {
    db.close();
  }
}

/**
 * ★2026-08-02 追加★ 見出し (topic) が空の memory を読む口。
 *
 * ★なぜ要るか★ (boss 経由・boost の実測で発覚):
 *   v3 以前に作られた memory は topic 列を持たない。実測 boost VPS = 51 件中 14 件しか
 *   topic が入っておらず、残り 37 件は ★どんな語で引いても当たらない★。
 *   その結果 search は「重要度順に並べる道具」に退化し、
 *   ★「失敗 対策 誤り」でも「ラーメン 宇宙 自転車」でも同じ 10 件が同じ点数で返った。★
 *
 *   壊れていること自体は返り値からは分からない (件数は返るので)。
 *   4 レーンが 6 日 気づかなかった。★静かに壊れる★ 典型。
 *
 * ★なぜ DB 直書きでなく tool にするか★:
 *   各レーンには「DB を手で書かない」を規律として課している (boss が課した)。
 *   規律を守らせたいなら ★道具の側に口を用意する★ のが筋で、
 *   「例外的に手で書いていい」を作ると規律が崩れる。
 */
async function toolListMissingTopic(
  cwd: string,
  args: { limit?: number; include_detail?: boolean },
): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    if (!cols.has("topic")) {
      return {
        error:
          "この DB は topic 列を持っていません (v3 以前)。先に nenrin を最新にして 1 度 hook を発火させ、schema migration を通してください。",
        hint: "cd <あなたの nenrin> && git pull",
      };
    }

    const limit = Math.min(Math.max(args.limit ?? 30, 1), 100);
    const detail = args.include_detail === true;
    const sel = detail
      ? `memory_uuid, memory_type, content, summary, detail, importance_level, occurred_at, batch_id`
      : `memory_uuid, memory_type, content, summary, importance_level, occurred_at, batch_id`;

    const rows = db
      .prepare(
        `SELECT ${sel} FROM memories
          WHERE (topic IS NULL OR topic = '')
            AND is_superseded = 0
          ORDER BY importance_level = 'critical' DESC,
                   importance_level = 'high' DESC,
                   occurred_at DESC
          LIMIT ?`,
      )
      .all(limit);

    const total = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM memories WHERE (topic IS NULL OR topic = '') AND is_superseded = 0`,
        )
        .get() as { n: number }
    ).n;

    // 既に使われている topic の一覧。表記を揃えるために出す
    // (「広告」と「meer広告」が混ざると、どちらでも当たらなくなる)
    const existing = (
      db
        .prepare(
          `SELECT topic, COUNT(*) AS n FROM memories
            WHERE topic IS NOT NULL AND topic != ''
            GROUP BY topic ORDER BY n DESC LIMIT 30`,
        )
        .all() as Array<{ topic: string; n: number }>
    ).map((r) => `${r.topic} (${r.n})`);

    return {
      missing_total: total,
      returned: rows.length,
      memories: rows,
      existing_topics: existing,
      guidance:
        "各 memory の content / summary を読み、1 keyword (日本語) の見出しを決めて " +
        "nenrin.backfill_topic({assignments:[{memory_uuid, topic}, ...]}) に渡してください。\n" +
        "★existing_topics に近い話題があれば、その表記に合わせること。★ " +
        "「広告」と「meer広告」のように揺れると、どちらの語でも引けなくなります。\n" +
        "見出しは「あとで自分がこの記憶を探す時に打つ語」を選んでください。分類名ではありません。",
    };
  } finally {
    db.close();
  }
}

/**
 * ★2026-08-02 追加★ 決めた見出しを書き戻す口。
 *
 * 既に topic がある memory は ★上書きしない★。
 * 後から入れるのは「空を埋める」操作であって「決め直す」操作ではないため。
 * (決め直したいなら dreaming で作り直す方が、経緯が残って正しい)
 */
/**
 * nenrin.correct (2026-12-13): 訂正した記憶の古い方を退ける。
 * 足すだけでは古い記憶が is_superseded=0 のまま残り、立ち上げ・名前引きの度に出続けた。
 * 消さずに is_superseded=1 / valid_to=now にする (履歴は search の history で辿れる)。
 */
async function toolCorrect(
  cwd: string,
  args: { memory_uuid: string; new_content?: string; reason: string },
): Promise<unknown> {
  const uuid = String(args?.memory_uuid ?? "").trim();
  const reason = String(args?.reason ?? "").trim();
  const next = String(args?.new_content ?? "").trim();
  if (!uuid) return { error: "memory_uuid が空です" };
  if (!reason) return { error: "reason が空です (なぜ訂正するかを 1 行)" };
  const db = await openDB(cwd);
  try {
    const old = db
      .prepare(`SELECT * FROM memories WHERE memory_uuid = ?`)
      .get(uuid) as Record<string, any> | undefined;
    if (!old) {
      return { error: `memory_uuid ${uuid} が見つかりません。一覧で短く切った id を渡していないか確かめてください。` };
    }
    if (old.is_superseded) {
      return { error: "この記憶は既に置き換え済みです", memory_uuid: uuid };
    }
    const now = Date.now();
    let newUuid: string | null = null;
    db.exec("BEGIN");
    try {
      if (next) {
        newUuid = crypto.randomUUID();
        const seq = (db
          .prepare(`SELECT COALESCE(MAX(within_batch_seq), 0) + 1 AS n FROM memories WHERE batch_id = ?`)
          .get(old.batch_id) as { n: number }).n;
        db.prepare(
          `INSERT INTO memories (
             memory_uuid, batch_id, within_batch_seq, classifier_version, projection_version,
             memory_type, content, summary, detail, topic, frequency_count,
             importance_level, confidence, assigned_by, locked,
             occurred_at, valid_from, valid_to, is_superseded, supersedes,
             reasoning_trace, source_event_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, 1.0, 'user_explicit', 0, ?, ?, NULL, 0, ?, ?, NULL, ?, ?)`,
        ).run(
          newUuid, old.batch_id, seq, old.classifier_version, old.projection_version,
          old.memory_type, next, next, old.topic ?? null,
          old.importance_level, now, now, uuid, `訂正: ${reason}`, now, now,
        );
        db.prepare(
          `INSERT OR IGNORE INTO entities (memory_uuid, entity_type, raw_name, canonical_name, assigned_by, created_at)
           SELECT ?, entity_type, raw_name, canonical_name, 'user_explicit', ? FROM entities WHERE memory_uuid = ?`,
        ).run(newUuid, now, uuid);
        db.prepare(
          `INSERT OR IGNORE INTO topics (memory_uuid, topic, assigned_by, created_at)
           SELECT ?, topic, 'user_explicit', ? FROM topics WHERE memory_uuid = ?`,
        ).run(newUuid, now, uuid);
        db.prepare(
          `INSERT OR IGNORE INTO memory_labels (memory_uuid, label_id, weight, assigned_by, reason, created_at)
           SELECT ?, label_id, weight, 'user_explicit', NULL, ? FROM memory_labels WHERE memory_uuid = ?`,
        ).run(newUuid, now, uuid);
      }
      db.prepare(
        `UPDATE memories SET is_superseded = 1, valid_to = ?, updated_at = ? WHERE memory_uuid = ?`,
      ).run(now, now, uuid);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return {
      retired: uuid,
      retired_content: old.content,
      new_memory_uuid: newUuid,
      note: newUuid
        ? "古い記憶を退け、新しい記憶に置き換えました。立ち上げ・名前引きには新しい方だけが出ます。"
        : "古い記憶を退けました。立ち上げ・名前引きには出なくなります。",
    };
  } finally {
    db.close();
  }
}

async function toolBackfillTopic(
  cwd: string,
  args: { assignments: Array<{ memory_uuid: string; topic: string }> },
): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const cols = new Set(
      (db.prepare(`PRAGMA table_info(memories)`).all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    if (!cols.has("topic")) {
      return {
        error: "この DB は topic 列を持っていません (v3 以前)。先に git pull して migration を通してください。",
      };
    }

    const list = Array.isArray(args.assignments) ? args.assignments : [];
    if (!list.length) return { error: "assignments が空です" };

    const now = Date.now();
    const upd = db.prepare(
      `UPDATE memories SET topic = ?, updated_at = ?
        WHERE memory_uuid = ? AND (topic IS NULL OR topic = '')`,
    );
    const insTopic = db.prepare(
      `INSERT OR IGNORE INTO topics (memory_uuid, topic, assigned_by, created_at)
       VALUES (?, ?, 'backfill', ?)`,
    );
    const exists = db.prepare(`SELECT topic FROM memories WHERE memory_uuid = ?`);

    let updated = 0;
    const skipped: Array<{ memory_uuid: string; reason: string }> = [];

    db.exec("BEGIN");
    try {
      for (const a of list) {
        const uuid = String(a?.memory_uuid ?? "").trim();
        const topic = String(a?.topic ?? "").trim();
        if (!uuid || !topic) {
          skipped.push({ memory_uuid: uuid || "(空)", reason: "memory_uuid か topic が空" });
          continue;
        }
        const row = exists.get(uuid) as { topic: string | null } | undefined;
        if (!row) {
          // ★実際に踏んだ★: 一覧を人が読む時に uuid を短く切って表示することがあり、
          //   その切った形をそのまま渡すと 当然 見つからない。
          //   「存在しません」だけだと ★記憶が消えたのかと誤解する★ ので、原因を書く。
          const partial = db
            .prepare(`SELECT COUNT(*) AS n FROM memories WHERE memory_uuid LIKE ?`)
            .get(`${uuid}%`) as { n: number };
          skipped.push({
            memory_uuid: uuid,
            reason:
              partial.n > 0
                ? `その uuid で始まる memory が ${partial.n} 件あります。★uuid が短縮されています。★ list_missing_topic が返した memory_uuid を そのまま (省略せず) 渡してください`
                : "その memory_uuid は存在しません",
          });
          continue;
        }
        if (row.topic && row.topic.trim()) {
          skipped.push({ memory_uuid: uuid, reason: `既に見出しがあります (${row.topic})` });
          continue;
        }
        upd.run(topic, now, uuid);
        insTopic.run(uuid, topic, now);
        updated += 1;
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }

    const remaining = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM memories WHERE (topic IS NULL OR topic = '') AND is_superseded = 0`,
        )
        .get() as { n: number }
    ).n;

    return {
      updated,
      skipped_count: skipped.length,
      skipped,
      missing_remaining: remaining,
      next:
        remaining > 0
          ? `まだ ${remaining} 件 残っています。nenrin.list_missing_topic をもう一度呼んでください。`
          : "★全部 埋まりました。★ nenrin.recall_by_topic で語から引けるようになっています。無関係な語で 0 件が返るか確かめてください。",
    };
  } finally {
    db.close();
  }
}

async function toolDreamOpenBatch(
  cwd: string,
  args: { note: string },
): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const now = Date.now();
    const jst = new Date(now + 9 * 3600 * 1000);
    const ymd = jst.toISOString().slice(0, 10);
    const hm =
      String(jst.getUTCHours()).padStart(2, "0") +
      String(jst.getUTCMinutes()).padStart(2, "0");
    const batchDate = `${ymd}/manual-${hm}`;
    const promptHash = contentHash(`nenrin-open-batch:${batchDate}:${args.note}`);

    const existing = db
      .prepare(
        `SELECT id, status FROM dreaming_batches
         WHERE batch_date = ? AND classifier_version = ? AND projection_version = ?`,
      )
      .get(batchDate, CLASSIFIER_VERSION, PROJECTION_VERSION) as
      | { id: number; status: string }
      | undefined;
    if (existing) {
      return {
        batch_id: existing.id,
        batch_date: batchDate,
        status: existing.status,
        reused: true,
        note: "同じ分に既に開けてあります。status が partial ならそのまま commit できます",
      };
    }

    const info = db
      .prepare(
        `INSERT INTO dreaming_batches
           (batch_date, started_at, ended_at, events_processed, memories_generated,
            classifier_version, projection_version, model_id, prompt_hash,
            input_tokens, output_tokens, status, notes)
         VALUES (?, ?, NULL, 0, 0, ?, ?, 'manual-open', ?, NULL, NULL, 'partial', ?)`,
      )
      .run(
        batchDate,
        now,
        CLASSIFIER_VERSION,
        PROJECTION_VERSION,
        promptHash,
        args.note,
      );

    return {
      batch_id: Number(info.lastInsertRowid),
      batch_date: batchDate,
      status: "partial",
      reused: false,
      warning:
        "開けたまま放置すると partial が残り続けます。この会話のうちに commit してください",
    };
  } finally {
    db.close();
  }
}

async function toolDreamPartialBatches(cwd: string): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const rows = db
      .prepare(
        `SELECT id, batch_date, started_at, events_processed, status,
                classifier_version, projection_version, notes
         FROM dreaming_batches
         WHERE status = 'partial'
         ORDER BY batch_date`,
      )
      .all();
    return { partial_batches: rows };
  } finally {
    db.close();
  }
}

async function toolDreamGetBatch(
  cwd: string,
  args: { batch_id: number; offset?: number; limit?: number },
): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const batch = db
      .prepare(
        `SELECT id, batch_date, started_at, events_processed,
                classifier_version, projection_version, model_id, status, notes
         FROM dreaming_batches WHERE id = ?`,
      )
      .get(args.batch_id) as {
      id: number;
      batch_date: string;
      started_at: number;
      status: string;
    } | undefined;
    if (!batch) {
      return { error: `batch_id ${args.batch_id} not found` };
    }
    if (batch.status !== "partial") {
      return { error: `batch_id ${args.batch_id} is not 'partial' (status=${batch.status})` };
    }
    // 対象日の inbox_snapshot event を取る (Dreaming が append したもの)
    // 実運用では compact_boundary / user_utterance も混ぜて 1 batch にする余地があるが、
    // MVP は inbox_snapshot だけを content として渡す。
    // ★2026-08-02 修正 (issue #9・ミーアの実損)★
    //
    //   batch_date は ★日付とは限らない。★ 実際に使われている形:
    //     "2026-08-02"                 1 日 1 回の取り込み
    //     "2026-08-02#2"               同じ日に複数回 (7/30 の「伸びた分だけ」対応)
    //     "2026-08-02/manual-0948"     手で開けた分 (dream_open_batch・PR #22)
    //
    //   旧実装は date(occurred_at) = batch_date で比べていたので、
    //   ★接尾辞が付いた瞬間 events が 0 件になった。★
    //   events_processed は 1 と出るのに events が空、という形で現れる。
    //   ミーア:「箱の中身を読めない」= これ。
    //
    //   → ★先頭 10 文字 (YYYY-MM-DD) だけを取り出して比べる。★
    //     接尾辞が何であっても、同じ日の events を拾える。
    const batchDay = String(batch.batch_date).slice(0, 10);
    const events = db
      .prepare(
        `SELECT id, event_type, content, occurred_at, source_path
         FROM events
         WHERE date(occurred_at/1000, 'unixepoch', 'localtime') = ?
           AND event_type IN ('inbox_snapshot', 'compact_boundary')
         ORDER BY occurred_at`,
      )
      .all(batchDay) as Array<{
        id: number;
        event_type: string;
        content: string;
        occurred_at: number;
        source_path: string | null;
      }>;

    // ★2026-07-30 追加: この batch に「既に入っている記憶」を必ず申告する★
    //
    //   実測でこうなりました。batch 1 は status='partial' でしたが、
    //   ★既に記憶12件が入っていました。★ 紙が書き替わって再取り込みされ、
    //   一度 classify 済みの batch が partial に戻ったためです。
    //   そして dream_get_batch は ★分類済みの event も含めて全部★ 返していました。
    //   結果、私は同じ event をもう一度 classify し、同じ中身を12件 足しかけました。
    //
    //   ★止めたのは uuid の UNIQUE 制約だけです。★
    //   そして同じ日に私が入れた「連番を続きから振る」直しは、
    //   ★まさにその UNIQUE 衝突を無くすもの★ なので、
    //   単独で有効にすると ★二重の記憶が黙って入ります。★
    //   （今朝の取り込みの直しと同じ形です。1つ直すと隣に穴が開く）
    //
    //   → 隠さず出す。source_event_id で紐付いていれば event 単位で印を付け、
    //     紐付いていない古い行は ★「どの event から来たか記録が無い」と明記する。★
    //     推測で除外しません（今朝それをやって二重取り込みを起こしました）。
    const memCount = (
      db
        .query(`SELECT COUNT(*) AS n FROM memories WHERE batch_id = ?`)
        .get(batch.id) as { n: number } | undefined
    )?.n ?? 0;
    const linkedIds = new Set(
      (
        db
          .query(
            `SELECT DISTINCT source_event_id AS eid FROM memories
              WHERE batch_id = ? AND source_event_id IS NOT NULL`,
          )
          .all(batch.id) as Array<{ eid: number }>
      ).map((r) => r.eid),
    );
    const unlinked = memCount - linkedIds.size;

    // ★2026-08-04 修正 (boss 実測)★
    //
    //   この tool は ★全 event の content を全文★ 返していました。
    //   実測: 2026-08-04 の batch = 67 event / ★206,325 字★
    //         1 event で 15,925 字のものが在り、道具が「大きすぎる」と拒否しました。
    //   ⇒ 箱が開けない ⇒ partial のまま残る ⇒ 「鳴っているが閉じていない」。
    //
    //   ★設計は既に「一覧は軽く・中身は要求時だけ」でした。★
    //   nenrin.get_event_detail の説明にこう書いてあります:
    //     「summary で拾った event の 全文取得用。巨大 event の on-demand 詳細取得に使う」
    //   ⇒ 入口が詰まっていたのではなく、★実装が設計どおり動いていなかった。★
    //
    //   直し方は ★後方互換★ にしてあります (他レーンが同じ道具を使っているため):
    //     ・合計が予算内なら ★今までと完全に同じ★ (全文を返す)
    //     ・予算を超えた時だけ 頭 HEAD_CHARS 字に切り、
    //       content_truncated / content_full_chars を付けて
    //       ★nenrin.get_event_detail(event_id) で取り直せ★ と明示する。
    //   ⇒ 小さい日は挙動が変わりません。大きい日だけ「拒否」が「一覧」に変わります。
    // ★2026-08-04 22:4x 追加（本番で初めて動かして分かった第2の壁）★
    //
    //   頭400字に切っても ★1 event あたり 656字の「枠」が付く★
    //   （id / event_type / occurred_at / source_path / already_classified /
    //     content_truncated / content_full_chars の JSON）
    //   ⇒ 213 event の箱で 実測 ★payload 138,118字（うち content は 81,385字・枠が 56,733字）★
    //   ⇒ ★中身を減らしても 件数を分けないと 越える。★
    //   ⇒ 私は「中身」だけ数えて「枠」を数えていなかった。
    //      （tasteck 2026-08-04「紙の大きさから 箱の大きさは見積もれない」と同型）
    //
    //   直し ── ★1回に返す件数を 予算で決める。続きは next_offset で取る。★
    //   小さい箱は 1回で全部 返るので 今までと同じ。
    const PAGE_BUDGET_CHARS = 40_000;
    const PER_EVENT_OVERHEAD = 300; // 枠のおおよそ（id/種類/時刻/path/印）
    const TOTAL_BUDGET_CHARS = 60_000;
    const HEAD_CHARS = 400;
    const totalChars = events.reduce(
      (n, e) => n + (e.content ? String(e.content).length : 0),
      0,
    );
    const truncating = totalChars > TOTAL_BUDGET_CHARS;

    const totalEvents = events.length;
    const offset = Math.max(0, Math.min(args.offset ?? 0, totalEvents));
    let take = 0;
    let acc = 0;
    for (let i = offset; i < totalEvents; i++) {
      const raw = events[i].content == null ? "" : String(events[i].content);
      const size = (truncating ? Math.min(raw.length, HEAD_CHARS) : raw.length) +
        PER_EVENT_OVERHEAD;
      if (take > 0 && acc + size > PAGE_BUDGET_CHARS) break;
      acc += size;
      take++;
      if (args.limit && take >= args.limit) break;
    }
    const pageEvents = events.slice(offset, offset + take);
    const nextOffset = offset + take < totalEvents ? offset + take : null;

    const eventsMarked = pageEvents.map((e) => {
      const full = e.content == null ? "" : String(e.content);
      const marked: Record<string, unknown> = {
        ...e,
        already_classified: linkedIds.has(e.id),
      };
      if (truncating && full.length > HEAD_CHARS) {
        marked.content = full.slice(0, HEAD_CHARS);
        marked.content_truncated = true;
        marked.content_full_chars = full.length;
      }
      return marked;
    });
    const truncated_notice = truncating
      ? `★この batch は合計 ${totalChars.toLocaleString()} 字あり、予算 ${TOTAL_BUDGET_CHARS.toLocaleString()} 字を超えています。` +
        `content は頭 ${HEAD_CHARS} 字だけ返しました（content_truncated: true の event）。` +
        `★全文が要る event は nenrin.get_event_detail(event_id) で1件ずつ取ってください。★` +
        `頭 ${HEAD_CHARS} 字で判断できる event は そのまま classify して構いません。` +
        `★切られていることを黙って無視して「中身が薄い」と結論しないでください。★`
      : undefined;

    let warning: string | undefined;
    if (memCount > 0) {
      warning =
        `★この batch には既に記憶が ${memCount} 件 入っています。` +
        (linkedIds.size > 0
          ? `うち ${linkedIds.size} 件は event と紐付いており、該当 event には already_classified: true が付いています。`
          : "") +
        (unlinked > 0
          ? `★${unlinked} 件は どの event から来たかが記録されていません（source_event_id が空）。` +
            `よって already_classified が false でも「まだ分類していない」保証はありません。` +
            `commit の前に、既にある記憶を nenrin.recent などで読み、同じ中身を足していないか ★自分の目で★ 確かめてください。★`
          : "") +
        `新しく足す分だけを渡してください。連番は既にある分の続きから振られるので、★二重に渡すと二重に入ります（UNIQUE では止まりません）。★`;
    }

    return {
      batch,
      events: eventsMarked,
      memories_already_committed: memCount,
      memories_without_event_link: unlinked,
      total_content_chars: totalChars,
      content_truncated: truncating,
      truncated_notice,
      // ★件数の分割（2026-08-04 追加）★
      total_events: totalEvents,
      offset,
      returned: eventsMarked.length,
      next_offset: nextOffset,
      paging_notice: nextOffset !== null
        ? `★この batch は event が ${totalEvents} 件あり、1回で返しきれません。` +
          `いま ${offset} 件目から ${eventsMarked.length} 件 返しました。` +
          `★続きは nenrin.dream_get_batch(batch_id, offset: ${nextOffset}) で取ってください。★` +
          `★「これで全部」と読まないでください。残り ${totalEvents - (offset + eventsMarked.length)} 件あります。★`
        : (offset > 0
          ? `★これが最後の頁です（${totalEvents} 件中 ${offset + eventsMarked.length} 件目まで）。★`
          : undefined),
      warning,
      guidance:
        "各 event の content から、fact/episode/decision/rule として抽出できる記憶を JSON 配列で作り nenrin.dream_commit(batch_id, memories) に渡してください。1 event から複数 memory も可。\n" +
        "\n" +
        "★ mandate (7 個):\n" +
        "1. summary (100字 max) / detail (無制限) / topic (1 keyword 日本語) を必ず分離する。content は 従来互換で summary と同じでよい。summary は 1 行要約、detail は 全文、topic は 1 keyword 主軸。\n" +
        "2. サブ label は feedback:<name> / project:<name> prefix で細分化 (importance_labels に含めれば未登録でも custom category で自動 register される)。例: 'feedback:no-idle-secretary' / 'project:pr-permanent-approval'。\n" +
        "3. 既存 memory を参照する場合は reasoning_trace 内に 'references: <memory_uuid>' と書くと参照先 memory の frequency_count が +1 される (recall_by_frequency の 幹 layer 抽出に効く)。複数参照可。\n" +
        "4. 1 turn = 1 memory を基本に turn 単位で分割する。inbox_snapshot を丸ごと 1 memory にせず turn 単位に切ってください。\n" +
        "5. 抽出できない turn は skip (memories 配列に含めない)。全 turn 抽出不能なら memories:[] で commit → batch は done になります。\n" +
        "6. ★どの event から取ったかを source_event_id に必ず入れてください。★ 空だと、次に同じ batch を開いたとき「分類済みかどうか」を機械で見分けられません。紙が書き替わって再取り込みされると done の batch が partial に戻るため、印が無いと同じ event をもう一度 classify して二重の記憶を作ります。\n" +
        "7. ★「誰に・何を・いくらで」を含む turn は 必ず memory にしてください。★ 会社名 / 商材 / 金額 / 場所 は entities に入れ、topic にも その語を使う。\n" +
        "   理由: 記録は放っておくと「やり方」ばかりになります (やり方は毎日 失敗するので書かれ、対象は失敗しないので書かれない)。実測 2026-08-02: boss 8本中「事業」0本 / 秘書 56本中「顧客」「売上」0本 / tasteck 84本中「軽貨物」0本 — その日 20通とも軽貨物の会社に送っているのに。8本でも84本でも同じ穴で、本数の問題ではありません。\n" +
        "   実害: boss が tasteck に軽貨物 44 社を集めさせ、代表に止められました (軽貨物は boost の担当)。そして boss の 8 本のうち唯一「対象」が入っている 1 本が『会社境界を認識していなかった』で、その通りに間違えています。\n" +
        "\n" +
        "従来通り: importance_labels は permanent/decision/commitment/preference/identity/project_state/deadline/unresolved/correction/failure/transient から複数選択可 (サブ label 併記可)。entities は表記ゆれを raw_name に、寄せ先を canonical_name に。",
    };
  } finally {
    db.close();
  }
}

type DreamMemoryInput = {
  memory_type: "fact" | "episode" | "decision" | "rule";
  content: string;
  summary?: string;
  detail?: string;
  topic?: string;
  importance_level: "critical" | "high" | "normal" | "low";
  importance_labels?: string[];
  ring_label?: "root" | "trunk" | "branch" | "leaf" | "candidate" | "archived";
  entities?: Array<{
    type: "person" | "customer" | "project" | "file" | "url";
    raw_name?: string;
    canonical_name: string;
  }>;
  topics?: string[];
  confidence?: number;
  occurred_at?: number;
  supersedes?: string;
  reasoning_trace?: string;
  source_event_id?: number;
};

async function toolDreamCommit(
  cwd: string,
  args: { batch_id: number; memories: DreamMemoryInput[] },
): Promise<unknown> {
  const db = await openDB(cwd);
  try {
    const batch = db
      .prepare(
        `SELECT id, batch_date, started_at, status, classifier_version, projection_version
         FROM dreaming_batches WHERE id = ?`,
      )
      .get(args.batch_id) as {
      id: number;
      batch_date: string;
      started_at: number;
      status: string;
      classifier_version: string;
      projection_version: string;
    } | undefined;
    if (!batch) return { error: `batch_id ${args.batch_id} not found` };
    if (batch.status !== "partial") {
      return { error: `batch already ${batch.status}` };
    }

    // label 名 → id lookup (importance + ring)
    const labelRows = db.prepare("SELECT id, name, category FROM labels").all() as Array<{
      id: number;
      name: string;
      category: string;
    }>;
    const labelByName = new Map<string, { id: number; category: string }>();
    for (const l of labelRows) labelByName.set(l.name, { id: l.id, category: l.category });

    const insertMemory = db.prepare(
      `INSERT INTO memories (
         memory_uuid, batch_id, within_batch_seq, classifier_version, projection_version,
         memory_type, content, summary, detail, topic, frequency_count,
         importance_level, confidence, assigned_by, locked,
         occurred_at, valid_from, valid_to, is_superseded, supersedes,
         reasoning_trace, source_event_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'dreaming', 0, ?, NULL, NULL, 0, ?, ?, ?, ?, ?)`,
    );
    const insertMemLabel = db.prepare(
      `INSERT OR IGNORE INTO memory_labels (memory_uuid, label_id, weight, assigned_by, reason, created_at)
       VALUES (?, ?, 1.0, 'dreaming', NULL, ?)`,
    );
    const insertEntity = db.prepare(
      `INSERT OR IGNORE INTO entities (memory_uuid, entity_type, raw_name, canonical_name, assigned_by, created_at)
       VALUES (?, ?, ?, ?, 'dreaming', ?)`,
    );
    const insertTopic = db.prepare(
      `INSERT OR IGNORE INTO topics (memory_uuid, topic, assigned_by, created_at)
       VALUES (?, ?, 'dreaming', ?)`,
    );
    const markSuperseded = db.prepare(
      `UPDATE memories SET is_superseded = 1, valid_to = ?, updated_at = ?
       WHERE memory_uuid = ?`,
    );
    // 2026-08-02 修正 (boss 経由で boost が発見):
    //   旧実装は `memories_generated = ?` に「この呼び出しで挿入した件数」を渡していた。
    //   1 batch に対して dream_commit を複数回呼ぶと (紙が書き替わって partial に戻った時に起きる)、
    //   ★最後の呼び出しの件数で上書きされる★。実測 boost 束1: 申告 1 / 実数 13。
    //   累積 (+= ?) でも、途中で ROLLBACK した回があるとズレる。
    //   → ★実数を数えて入れる★。これなら何回呼んでも、失敗が挟まっても、必ず実態と一致する。
    const finishBatch = db.prepare(
      `UPDATE dreaming_batches
          SET status = 'done',
              ended_at = ?,
              memories_generated = (SELECT COUNT(*) FROM memories WHERE batch_id = ?)
        WHERE id = ?`,
    );
    // v4: サブ label 自動 INSERT (feedback:* / project:* prefix ある未知 label 用)
    const insertSubLabel = db.prepare(
      `INSERT OR IGNORE INTO labels (name, category, description) VALUES (?, 'custom', ?)`,
    );
    const lookupLabelByName = db.prepare(
      `SELECT id, category FROM labels WHERE name = ?`,
    );
    // v4: references: <uuid> parse で参照先 memory の frequency_count++
    const bumpFrequency = db.prepare(
      `UPDATE memories SET frequency_count = frequency_count + 1 WHERE memory_uuid = ?`,
    );

    const now = Date.now();
    let inserted = 0;
    let skipped_missing_label = 0;
    let auto_registered_sublabels = 0;
    let frequency_bumps = 0;

    // ★2026-07-30 追加: 連番を 既にある分の続きから振る★
    //
    //   uuid = hash(batch_id : 連番 : classifier : projection) なので、
    //   連番を毎回 0 から振ると ★同じ batch へ二度 commit できません。★
    //   実測 2026-07-30: 一度 classify した batch（記憶12件）へ足そうとして
    //   UNIQUE constraint failed: memories.memory_uuid で ★12件 全部 落ちました。★
    //
    //   ★これは「増えた分だけ取り込む」直しと正面から衝突します。★
    //   紙が伸びて batch が partial に戻ると、その日はもう記憶を足せません。
    //   ＝ 取り込みは直ったのに ★記憶には入らない★ という形になります。
    //   そして落ち方が全件なので、★1件でも重なると その日の分が丸ごと入りません。★
    //
    //   → 既にある最大の連番の ★続きから★ 振る。過去の行には触りません。
    const seqRow = db
      .query(
        `SELECT COALESCE(MAX(within_batch_seq), -1) AS mx FROM memories WHERE batch_id = ?`,
      )
      .get(batch.id) as { mx: number } | undefined;
    const seqBase = (seqRow?.mx ?? -1) + 1;

    // batch 単位のトランザクション
    db.exec("BEGIN");
    try {
      for (let i = 0; i < args.memories.length; i++) {
        const m = args.memories[i]!;
        const seq = seqBase + i;
        const uuid = contentHash(
          `${batch.id}:${seq}:${batch.classifier_version}:${batch.projection_version}`,
        );
        const occurred = m.occurred_at ?? batch.started_at;

        // v4: summary / detail / topic は 未指定なら content から fallback 生成
        const summary = m.summary ?? m.content.slice(0, 100);
        const detail = m.detail ?? m.content;
        const topic = m.topic ?? null;

        insertMemory.run(
          uuid,
          batch.id,
          seq,
          batch.classifier_version,
          batch.projection_version,
          m.memory_type,
          m.content,
          summary,
          detail,
          topic,
          m.importance_level,
          m.confidence ?? 1.0,
          occurred,
          m.supersedes ?? null,
          m.reasoning_trace ?? null,
          // ★2026-07-30 追加: どの event から取ったかを残す★
          //   これが空だと、次に同じ batch を開いたとき
          //   ★分類済みかどうかを機械で見分けられません（実測 35件すべて空でした）。★
          m.source_event_id ?? null,
          now,
          now,
        );

        // importance_labels + ring_label をまとめて memory_labels に
        const wantLabels: string[] = [
          ...(m.importance_labels ?? []),
          m.ring_label ?? "candidate",
        ];
        for (const nm of wantLabels) {
          let lab = labelByName.get(nm);
          // v4: 未知 label が feedback:* / project:* prefix ある場合、
          // custom category で auto register (name-spacing で label 表 汚染を制限)
          if (!lab && /^(feedback|project):.+/.test(nm)) {
            insertSubLabel.run(nm, "v4 auto sub-label");
            const newRow = lookupLabelByName.get(nm) as
              | { id: number; category: string }
              | undefined;
            if (newRow) {
              lab = { id: newRow.id, category: newRow.category };
              labelByName.set(nm, lab);
              auto_registered_sublabels += 1;
            }
          }
          if (!lab) {
            skipped_missing_label += 1;
            continue;
          }
          insertMemLabel.run(uuid, lab.id, now);
        }

        for (const ent of m.entities ?? []) {
          insertEntity.run(
            uuid,
            ent.type,
            ent.raw_name ?? ent.canonical_name,
            ent.canonical_name,
            now,
          );
        }
        for (const t of m.topics ?? []) {
          insertTopic.run(uuid, t, now);
        }

        if (m.supersedes) {
          markSuperseded.run(now, now, m.supersedes);
        }

        inserted += 1;

        // v4: reasoning_trace 内の `references: <uuid>` を parse して
        // 参照先 memory の frequency_count を +1 (幹 layer の recall_by_frequency 効かせ)
        if (m.reasoning_trace) {
          const refPattern = /references:\s*([a-f0-9]{8,64})/gi;
          const seen = new Set<string>();
          let match: RegExpExecArray | null;
          while ((match = refPattern.exec(m.reasoning_trace)) !== null) {
            const refUuid = match[1];
            if (refUuid && !seen.has(refUuid)) {
              seen.add(refUuid);
              const info = bumpFrequency.run(refUuid);
              if ((info?.changes ?? 0) > 0) {
                frequency_bumps += 1;
              }
            }
          }
        }
      }

      finishBatch.run(now, batch.id, batch.id);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }

    return {
      inserted,
      skipped_missing_label,
      auto_registered_sublabels,
      frequency_bumps,
      batch_status: "done",
    };
  } finally {
    db.close();
  }
}

async function toolRecent(
  cwd: string,
  args: { limit?: number; memory_type?: string },
): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, args.limit ?? 10));
  const db = await openDB(cwd);
  try {
    const sql = args.memory_type
      ? `SELECT memory_uuid, memory_type, content, importance_level,
                assigned_by, confidence, occurred_at, valid_from, valid_to, is_superseded
         FROM memories
         WHERE memory_type = ?
         ORDER BY occurred_at DESC
         LIMIT ?`
      : `SELECT memory_uuid, memory_type, content, importance_level,
                assigned_by, confidence, occurred_at, valid_from, valid_to, is_superseded
         FROM memories
         ORDER BY occurred_at DESC
         LIMIT ?`;
    const stmt = db.prepare(sql);
    const rows = args.memory_type
      ? stmt.all(args.memory_type, limit)
      : stmt.all(limit);
    bumpRecalled(db, rows);   // ★引いたら数える★
    return { hits: rows };
  } finally {
    db.close();
  }
}

// ---------- 呼び出し記録 ----------

async function recordToolCall(
  cwd: string,
  tool: string,
  query: string | null,
  hits: number,
): Promise<void> {
  try {
    const db = await openDB(cwd);
    try {
      db.prepare(
        "INSERT INTO tool_calls (called_at, tool, query, hits) VALUES (?, ?, ?, ?)",
      ).run(Date.now(), tool, query, hits);
    } finally {
      db.close();
    }
  } catch {
    /* 観測系が hot path を止めない */
  }
}

// ---------- MCP handler ----------

function resolveCwd(): string {
  return process.env.NENRIN_CWD ?? process.cwd();
}

async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  switch (req.method) {
    case "initialize": {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "nenrin", version: "0.1.0" },
        },
      };
    }

    case "notifications/initialized":
    case "initialized": {
      // notification は返信しない
      return null;
    }

    case "tools/list": {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: TOOL_SPECS },
      };
    }

    case "tools/call": {
      const params = (req.params ?? {}) as {
        name?: string;
        arguments?: Record<string, unknown>;
      };
      const name = params.name;
      const args = params.arguments ?? {};
      const cwd = resolveCwd();

      try {
        let payload: unknown;
        let hits = 0;
        switch (name) {
          case "nenrin.selftest":
            payload = await toolSelftest(cwd);
            hits = (payload as { pass?: boolean }).pass ? 1 : 0;
            break;
          case "nenrin.stats":
            payload = await toolStats(cwd);
            hits = 1;
            break;
          case "nenrin.recent":
            payload = await toolRecent(cwd, args as { limit?: number; memory_type?: string });
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.search":
            payload = await toolSearch(cwd, args as SearchArgs);
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.recall_by_entity":
            payload = await toolRecallByEntity(
              cwd,
              args as { entity_type: string; name: string; limit?: number },
            );
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.recall_by_topic":
            payload = await toolRecallByTopic(
              cwd,
              args as { topic: string; limit?: number; include_detail?: boolean },
            );
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.recall_by_label":
            payload = await toolRecallByLabel(
              cwd,
              args as {
                label?: string;
                labels?: string[];
                op?: "AND" | "OR";
                category?: string;
                limit?: number;
                include_detail?: boolean;
              },
            );
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.recall_by_frequency":
            payload = await toolRecallByFrequency(
              cwd,
              args as {
                top_n?: number;
                window?: "1d" | "7d" | "30d" | "all";
                include_detail?: boolean;
              },
            );
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.get_event_detail":
            payload = await toolGetEventDetail(cwd, args as { event_id: number });
            hits = (payload as { event?: unknown }).event ? 1 : 0;
            break;
          case "nenrin.list_missing_topic":
            payload = await toolListMissingTopic(
              cwd,
              args as { limit?: number; include_detail?: boolean },
            );
            hits = Array.isArray((payload as { memories?: unknown[] }).memories)
              ? (payload as { memories: unknown[] }).memories.length
              : 0;
            break;
          case "nenrin.backfill_topic":
            payload = await toolBackfillTopic(
              cwd,
              args as { assignments: Array<{ memory_uuid: string; topic: string }> },
            );
            hits = typeof (payload as { updated?: number }).updated === "number"
              ? (payload as { updated: number }).updated
              : 0;
            break;
          case "nenrin.correct":
            payload = await toolCorrect(
              cwd,
              args as { memory_uuid: string; new_content?: string; reason: string },
            );
            hits = (payload as { retired?: string }).retired ? 1 : 0;
            break;
          case "nenrin.dream_open_batch":
            payload = await toolDreamOpenBatch(cwd, args as { note: string });
            hits = (payload as { batch_id?: number }).batch_id ? 1 : 0;
            break;
          case "nenrin.dream_partial_batches":
            payload = await toolDreamPartialBatches(cwd);
            hits = Array.isArray((payload as { partial_batches?: unknown[] }).partial_batches)
              ? (payload as { partial_batches: unknown[] }).partial_batches.length
              : 0;
            break;
          case "nenrin.dream_get_batch":
            payload = await toolDreamGetBatch(cwd, args as { batch_id: number; offset?: number; limit?: number });
            hits = Array.isArray((payload as { events?: unknown[] }).events)
              ? (payload as { events: unknown[] }).events.length
              : 0;
            break;
          case "nenrin.dream_commit":
            payload = await toolDreamCommit(
              cwd,
              args as { batch_id: number; memories: DreamMemoryInput[] },
            );
            hits = (payload as { inserted?: number }).inserted ?? 0;
            break;
          default:
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `unknown tool: ${name}` },
            };
        }

        // ★記憶を引く道具にだけ「未記入がこれだけ残っています」を添える★
        //
        // ★なぜ引く側に出すか★ (代表 2026-08-02 20:15「記憶DB呼び出し時に」):
        //   引いた結果と未記入の量が同じ画面に並ぶと、なぜ見つからないかがその場で分かる。
        //   起動時に出しても、引いている最中の人には届かない。
        //
        // selftest には付けない (検査の出力を余計な文で汚さない)。
        // dream_* にも付けない (記憶にする道具なので、直後に鳴ると煩いだけ)。
        if (RECALL_TOOLS.has(name!)) {
          payload = await attachUnwritten(cwd, payload);
        }

        // 記録は best-effort (失敗しても hot path を止めない)
        void recordToolCall(cwd, name!, JSON.stringify(args), hits);

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(payload, null, 2),
              },
            ],
          },
        };
      } catch (e) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: `tool ${name} failed: ${(e as Error).message}`,
          },
        };
      }
    }

    default: {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `unknown method: ${req.method}` },
      };
    }
  }
}

// ---------- stdio loop (line-delimited JSON) ----------

async function main() {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", async (chunk) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const req = JSON.parse(line) as JsonRpcRequest;
        const res = await handleRequest(req);
        if (res) {
          process.stdout.write(JSON.stringify(res) + "\n");
        }
      } catch (e) {
        // JSON parse error は id 不明なので null で返す
        const err: JsonRpcResponse = {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `parse error: ${(e as Error).message}` },
        };
        process.stdout.write(JSON.stringify(err) + "\n");
      }
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

main();
