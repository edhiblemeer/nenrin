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
      .all(batch.batch_date);

    return {
      batch,
      events,
      guidance:
        "各 event の content から、fact/episode/decision/rule として抽出できる記憶を JSON 配列で作り nenrin.dream_commit(batch_id, memories) に渡してください。1 event から複数 memory も可。抽出できるものが無ければ memories:[] で commit してください (batch は done になります)。importance_labels は permanent/decision/commitment/preference/identity/project_state/deadline/unresolved/correction/failure/transient から複数選択可。entities は表記ゆれを raw_name に、寄せ先を canonical_name に。",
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
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'dreaming', 0, ?, NULL, NULL, 0, ?, ?, NULL, ?, ?)`,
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

    // batch 単位のトランザクション
    db.exec("BEGIN");
    try {
      for (let i = 0; i < args.memories.length; i++) {
        const m = args.memories[i]!;
        const uuid = contentHash(
          `${batch.id}:${i}:${batch.classifier_version}:${batch.projection_version}`,
        );
        const occurred = m.occurred_at ?? batch.started_at;

        insertMemory.run(
          uuid,
          batch.id,
          i,
          batch.classifier_version,
          batch.projection_version,
          m.memory_type,
          m.content,
          m.importance_level,
          m.confidence ?? 1.0,
          occurred,
          m.supersedes ?? null,
          m.reasoning_trace ?? null,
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
