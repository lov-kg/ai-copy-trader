import type { CORS, Env } from "../../_lib/types";
import {
  asNumber,
  fail,
  firstString,
  isAuthorized,
  ok,
  readJson,
  route,
} from "../../_lib/http";
import {
  replaceOpenPositions,
  replacePendingOrders,
  saveSymbolLevels,
  upsertClosedDeals,
} from "../../_lib/store";

/**
 * Live terminal telemetry — POST /api/sync/telemetry
 *
 * Auth: Bearer WEBHOOK_SECRET (same as /api/sync and /api/sync/report).
 *
 * The MT5 EA posts a complete snapshot every few seconds:
 *   {
 *     symbol, pivot_timeframe,
 *     levels: { pp, r1, r2, r3, s1, s2, s3, buffer },
 *     open_positions:   [ { ticket, symbol, action, lot, entry, sl, tp,
 *                           price_current, profit, swap, master_ticket,
 *                           comment, opened_at } ],
 *     closed_positions: [ { deal_ticket, position_ticket, symbol, action, lot,
 *                           price, profit, swap, commission, comment,
 *                           closed_at } ],
 *     pending_orders:   [ { ticket, symbol, type, lot, price_open, sl, tp,
 *                           comment, placed_at } ]
 *   }
 *
 * Open positions / pending orders are mirrored with full-replace semantics
 * (the snapshot is account-wide); closed deals are upserted by ticket.
 */

type Row = Record<string, unknown>;

function obj(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : {};
}

function arr(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(obj) : [];
}

function str(value: unknown): string | null {
  return firstString(value);
}

function num(value: unknown): number | null {
  return asNumber(value);
}

function ticket(value: unknown): string | null {
  const n = asNumber(value);
  if (n !== null) return String(Math.trunc(n));
  return firstString(value);
}

/** Accept epoch seconds/ms or an already-formatted "YYYY-MM-DD HH:MM:SS". */
function toSqlTime(value: unknown): string | null {
  const n = asNumber(value);
  if (n !== null && n > 0) {
    const ms = n > 1e12 ? n : n * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString().replace("T", " ").slice(0, 19);
    }
  }
  return firstString(value);
}

async function handleTelemetry(
  request: Request,
  env: Env,
  cors: CORS,
): Promise<Response> {
  if (!(await isAuthorized(request, env.WEBHOOK_SECRET))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid webhook bearer token");
  }

  const parsed = await readJson<unknown>(request);
  if (!parsed.ok) return fail(cors, 400, "INVALID_BODY", parsed.error);
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return fail(cors, 400, "INVALID_BODY", "Body must be a JSON object");
  }

  const body = parsed.data as Row;
  const symbol = str(body.symbol);
  if (!symbol) {
    return fail(cors, 400, "MISSING_SYMBOL", "symbol is required");
  }

  const levels = obj(body.levels);
  const level = (key: string): number | null => num(levels[key] ?? body[key]);

  const hasPositions = Array.isArray(body.open_positions);
  const hasOrders = Array.isArray(body.pending_orders);
  const hasClosed = Array.isArray(body.closed_positions);

  const positions = arr(body.open_positions)
    .map((r) => ({
      ticket: ticket(r.ticket) ?? "",
      symbol: str(r.symbol) ?? symbol,
      action: (str(r.action) ?? "").toUpperCase() || null,
      lot: num(r.lot),
      entry: num(r.entry),
      sl: num(r.sl),
      tp: num(r.tp),
      price_current: num(r.price_current ?? r.current),
      profit: num(r.profit),
      swap: num(r.swap),
      master_ticket: str(r.master_ticket),
      comment: str(r.comment),
      opened_at: toSqlTime(r.opened_at ?? r.time),
    }))
    .filter((p) => p.ticket !== "");

  const orders = arr(body.pending_orders)
    .map((r) => ({
      ticket: ticket(r.ticket) ?? "",
      symbol: str(r.symbol) ?? symbol,
      type: str(r.type),
      lot: num(r.lot),
      price_open: num(r.price_open ?? r.price),
      sl: num(r.sl),
      tp: num(r.tp),
      comment: str(r.comment),
      placed_at: toSqlTime(r.placed_at ?? r.time),
    }))
    .filter((o) => o.ticket !== "");

  const closed = arr(body.closed_positions)
    .map((r) => ({
      deal_ticket: ticket(r.deal_ticket ?? r.ticket) ?? "",
      position_ticket: ticket(r.position_ticket) ?? null,
      symbol: str(r.symbol) ?? symbol,
      action: (str(r.action) ?? "").toUpperCase() || null,
      lot: num(r.lot),
      price: num(r.price),
      profit: num(r.profit),
      swap: num(r.swap),
      commission: num(r.commission),
      comment: str(r.comment),
      closed_at: toSqlTime(r.closed_at ?? r.time),
    }))
    .filter((d) => d.deal_ticket !== "");

  const tasks: Array<Promise<unknown>> = [
    saveSymbolLevels(env, {
      symbol,
      pivot_timeframe: str(body.pivot_timeframe) ?? str(body.timeframe),
      pp: level("pp"),
      r1: level("r1"),
      r2: level("r2"),
      r3: level("r3"),
      s1: level("s1"),
      s2: level("s2"),
      s3: level("s3"),
      buffer: level("buffer"),
    }),
  ];
  if (hasPositions) tasks.push(replaceOpenPositions(env, positions));
  if (hasOrders) tasks.push(replacePendingOrders(env, orders));
  if (hasClosed) tasks.push(upsertClosedDeals(env, closed));

  await Promise.all(tasks);

  return ok(cors, {
    accepted: true,
    symbol,
    counts: {
      levels: 1,
      positions: hasPositions ? positions.length : null,
      orders: hasOrders ? orders.length : null,
      closed: hasClosed ? closed.length : null,
    },
    server_time: new Date().toISOString(),
  });
}

export const onRequest = route("POST", handleTelemetry);
