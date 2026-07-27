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

import { openDB, kvGet } from "../hooks/lib/db.ts";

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
