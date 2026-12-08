import type { CORS, D1PreparedStatement, Env, TradeRow } from "../../_lib/types";
import { SYNC_BATCH_LIMIT, TRADE_COLUMNS } from "../../_lib/types";
import {
  asInt,
  asNumber,
  fail,
  isAuthorized,
  readJson,
  route,
  sendJson,
  sqlNow,
} from "../../_lib/http";
import { getTradeById } from "../../_lib/store";

interface AckItem {
  id?: unknown;
  trade_id?: unknown;
  master_ticket?: unknown;
  status?: unknown;
  follower_ticket?: unknown;
  fill_price?: unknown;
  profit?: unknown;
  note?: unknown;
}

async function applyAck(
  env: Env,
  item: AckItem,
): Promise<{ ok: boolean; id?: number; status?: string; error?: string }> {
  const status = String(item.status ?? "").trim().toUpperCase();
  if (status !== "OPEN" && status !== "CLOSED") {
    return { ok: false, error: 'status must be "OPEN" or "CLOSED"' };
  }

  const id = asInt(item.id ?? item.trade_id);
  const ticket =
    item.master_ticket !== undefined && item.master_ticket !== null
      ? String(item.master_ticket).trim()
      : null;

  let row: TradeRow | null = null;
  if (id !== null) {
    row = await getTradeById(env, id);
  } else if (ticket) {
    row = await env.DB.prepare(
      `SELECT ${TRADE_COLUMNS} FROM trades
       WHERE master_ticket = ? AND status = 'PENDING'
       ORDER BY id ASC LIMIT 1`,
    )
      .bind(ticket)
      .first<TradeRow>();
  }

  if (!row) return { ok: false, error: 'Trade not found (send "id" or a pending "master_ticket")' };

  const now = sqlNow();
  const sets: string[] = ["status = ?", "updated_at = ?"];
  const values: Array<string | number | null> = [status, now];

  if (item.follower_ticket !== undefined && item.follower_ticket !== null) {
    sets.push("follower_ticket = ?");
    values.push(String(item.follower_ticket).trim());
  }

  const fillPrice = asNumber(item.fill_price);
  if (fillPrice !== null) {
    sets.push("fill_price = ?");
    values.push(fillPrice);
  }

  const profit = asNumber(item.profit);
  // P/L belongs to the position, never to a CLOSE/MODIFY command row.
  if (profit !== null && (row.action === "BUY" || row.action === "SELL")) {
    sets.push("profit = ?");
    values.push(profit);
  }

  if (status === "CLOSED") {
    sets.push("closed_at = COALESCE(closed_at, ?)");
    values.push(now);
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(`UPDATE trades SET ${sets.join(", ")} WHERE id = ?`).bind(...values, row.id),
  ];

  // Acknowledged CLOSE command => also close the position row it targets.
  if (row.action === "CLOSE" && status === "CLOSED" && row.master_ticket) {
    statements.push(
      env.DB.prepare(
        `UPDATE trades
            SET status = 'CLOSED',
                updated_at = ?,
                closed_at = COALESCE(closed_at, ?),
                profit = COALESCE(?, profit)
          WHERE master_ticket = ?
            AND action IN ('BUY','SELL')
            AND status <> 'CLOSED'`,
      ).bind(now, now, profit, row.master_ticket),
    );
  }

  await env.DB.batch(statements);

  console.log(JSON.stringify({ event: "ack_applied", trade_id: row.id, status, action: row.action }));
  return { ok: true, id: row.id, status };
}

async function handleAck(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.WEBHOOK_SECRET))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid webhook bearer token");
  }

  const parsed = await readJson<unknown>(request);
  if (!parsed.ok) return fail(cors, 400, "INVALID_BODY", parsed.error);

  const items = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
  if (items.length === 0) return fail(cors, 400, "INVALID_BODY", "No acknowledgements provided");
  if (items.length > SYNC_BATCH_LIMIT) {
    return fail(cors, 413, "BATCH_TOO_LARGE", `At most ${SYNC_BATCH_LIMIT} acks per request`);
  }

  const results: Array<{ ok: boolean; id?: number; status?: string; error?: string }> = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      results.push({ ok: false, error: "Each ack must be a JSON object" });
      continue;
    }
    results.push(await applyAck(env, item as AckItem));
  }

  const allOk = results.every((r) => r.ok);
  return sendJson(cors, { ok: allOk, results }, allOk ? 200 : 207);
}

export const onRequest = route("POST", handleAck);
