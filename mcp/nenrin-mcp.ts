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
      "topic で絞る (前方一致許可、大小無視)。「P/L」で「P/L 6月」も引ける。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
      },
      required: ["topic"],
    },
  },
  {
    name: "nenrin.recall_by_label",
    description:
      "importance_labels (decision / unresolved / failure 等) or 年輪 label (root/trunk/branch/leaf) でフィルタ。category を指定すれば同名の別種は除外できる。",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string" },
        category: { type: "string", enum: ["importance", "ring", "custom"] },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 10 },
      },
      required: ["label"],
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
  if (query.trim().length < 3) return [];
  // FTS5 特殊文字を quotes で escape (シンプルに全体をフレーズ化)
  const q = `"${query.replace(/"/g, '""')}"`;
  try {
    return db
      .prepare(
        `SELECT m.rowid, m.memory_uuid
         FROM memories_fts f JOIN memories m ON f.rowid = m.rowid
         WHERE memories_fts MATCH ?
         ORDER BY bm25(memories_fts)
         LIMIT ?`,
      )
      .all(q, limit) as Array<{ rowid: number; memory_uuid: string }>;
  } catch {
    // FTS5 syntax error 等 → 空で返して他軸に任せる
    return [];
  }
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
    const candidates = new Set<string>([
      ...semRank.keys(),
      ...recRank.keys(),
      ...impRank.keys(),
    ]);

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
      return {
        hits: [],
        fallback: fbRows,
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
    return { hits: rows };
  } finally {
    db.close();
  }
}

async function toolRecallByTopic(
  cwd: string,
  args: { topic: string; limit?: number },
): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, args.limit ?? 10));
  const db = await openDB(cwd);
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT m.memory_uuid, m.memory_type, m.content, m.importance_level,
                m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded, tp.topic
         FROM memories m
         JOIN topics tp ON tp.memory_uuid = m.memory_uuid
         WHERE tp.topic LIKE ? COLLATE NOCASE
         ORDER BY m.occurred_at DESC
         LIMIT ?`,
      )
      .all(`${args.topic}%`, limit);
    return { hits: rows };
  } finally {
    db.close();
  }
}

async function toolRecallByLabel(
  cwd: string,
  args: { label: string; category?: string; limit?: number },
): Promise<unknown> {
  const limit = Math.max(1, Math.min(100, args.limit ?? 10));
  const db = await openDB(cwd);
  try {
    const sql = args.category
      ? `SELECT DISTINCT m.memory_uuid, m.memory_type, m.content, m.importance_level,
                m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded
         FROM memories m
         JOIN memory_labels ml ON ml.memory_uuid = m.memory_uuid
         JOIN labels l ON l.id = ml.label_id
         WHERE l.name = ? AND l.category = ?
         ORDER BY m.occurred_at DESC LIMIT ?`
      : `SELECT DISTINCT m.memory_uuid, m.memory_type, m.content, m.importance_level,
                m.assigned_by, m.confidence, m.occurred_at, m.valid_to, m.is_superseded
         FROM memories m
         JOIN memory_labels ml ON ml.memory_uuid = m.memory_uuid
         JOIN labels l ON l.id = ml.label_id
         WHERE l.name = ?
         ORDER BY m.occurred_at DESC LIMIT ?`;
    const stmt = db.prepare(sql);
    const rows = args.category
      ? stmt.all(args.label, args.category, limit)
      : stmt.all(args.label, limit);
    return { hits: rows };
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
  args: { batch_id: number },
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
    const events = db
      .prepare(
        `SELECT id, event_type, content, occurred_at, source_path
         FROM events
         WHERE date(occurred_at/1000, 'unixepoch', 'localtime') = ?
           AND event_type IN ('inbox_snapshot', 'compact_boundary')
         ORDER BY occurred_at`,
      )
      .all(batch.batch_date) as Array<{ id: number }>;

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
    const eventsMarked = events.map((e) => ({
      ...e,
      already_classified: linkedIds.has(e.id),
    }));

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
      warning,
      guidance:
        "各 event の content から、fact/episode/decision/rule として抽出できる記憶を JSON 配列で作り nenrin.dream_commit(batch_id, memories) に渡してください。1 event から複数 memory も可。★どの event から取ったかを source_event_id に入れてください（次に開いたとき、分類済みかどうかが機械で分かるようになります）。★ 抽出できるものが無ければ memories:[] で commit してください (batch は done になります)。importance_labels は permanent/decision/commitment/preference/identity/project_state/deadline/unresolved/correction/failure/transient から複数選択可。entities は表記ゆれを raw_name に、寄せ先を canonical_name に。",
    };
  } finally {
    db.close();
  }
}

type DreamMemoryInput = {
  memory_type: "fact" | "episode" | "decision" | "rule";
  content: string;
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
         memory_type, content, importance_level, confidence, assigned_by, locked,
         occurred_at, valid_from, valid_to, is_superseded, supersedes,
         reasoning_trace, source_event_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dreaming', 0, ?, NULL, NULL, 0, ?, ?, ?, ?, ?)`,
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
    const finishBatch = db.prepare(
      `UPDATE dreaming_batches SET status = 'done', ended_at = ?, memories_generated = ? WHERE id = ?`,
    );

    const now = Date.now();
    let inserted = 0;
    let skipped_missing_label = 0;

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

        insertMemory.run(
          uuid,
          batch.id,
          seq,
          batch.classifier_version,
          batch.projection_version,
          m.memory_type,
          m.content,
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
          const lab = labelByName.get(nm);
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
      }

      finishBatch.run(now, inserted, batch.id);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }

    return { inserted, skipped_missing_label, batch_status: "done" };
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
            payload = await toolRecallByTopic(cwd, args as { topic: string; limit?: number });
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.recall_by_label":
            payload = await toolRecallByLabel(
              cwd,
              args as { label: string; category?: string; limit?: number },
            );
            hits = Array.isArray((payload as { hits?: unknown[] }).hits)
              ? (payload as { hits: unknown[] }).hits.length
              : 0;
            break;
          case "nenrin.dream_partial_batches":
            payload = await toolDreamPartialBatches(cwd);
            hits = Array.isArray((payload as { partial_batches?: unknown[] }).partial_batches)
              ? (payload as { partial_batches: unknown[] }).partial_batches.length
              : 0;
            break;
          case "nenrin.dream_get_batch":
            payload = await toolDreamGetBatch(cwd, args as { batch_id: number });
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
