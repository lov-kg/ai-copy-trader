import type { CORS, Env } from "../../_lib/types";
import { fail, isAuthorized, ok, readJson, route, sqlNow, asNumber, firstString } from "../../_lib/http";
import { resolveSymbol, loadSettings } from "../../_lib/settings";

type ReportEvent = "OPEN" | "CLOSE";

interface ReportBody {
  event?: unknown;
  source?: unknown;
  master_ticket?: unknown;
  follower_ticket?: unknown;
  symbol?: unknown;
  action?: unknown;
  entry?: unknown;
  sl?: unknown;
  tp?: unknown;
  lot?: unknown;
  fill_price?: unknown;
  profit?: unknown;
  reason?: unknown;
}

function asAction(value: unknown): "BUY" | "SELL" | null {
  const v = String(value ?? "").trim().toUpperCase();
  return v === "BUY" || v === "SELL" ? v : null;
}

async function handleReport(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.WEBHOOK_SECRET))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid webhook bearer token");
  }

  const parsed = await readJson<unknown>(request);
  if (!parsed.ok) return fail(cors, 400, "INVALID_BODY", parsed.error);
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return fail(cors, 400, "INVALID_BODY", "Body must be a JSON object");
  }

  const body = parsed.data as ReportBody;
  const event = String(body.event ?? "").trim().toUpperCase() as ReportEvent;
  if (event !== "OPEN" && event !== "CLOSE") {
    return fail(cors, 400, "INVALID_EVENT", 'event must be "OPEN" or "CLOSED"');
  }

  const masterTicket = firstString(body.master_ticket);
  if (!masterTicket) {
    return fail(cors, 400, "MISSING_TICKET", "master_ticket is required");
  }

  const now = sqlNow();
  const followerTicket = firstString(body.follower_ticket);
  const fillPrice = asNumber(body.fill_price);
  const profit = asNumber(body.profit);

  if (event === "CLOSE") {
    const existing = await env.DB.prepare(
      `SELECT id, status FROM trades WHERE master_ticket = ? AND action IN ('BUY','SELL') ORDER BY id DESC LIMIT 1`,
    )
      .bind(masterTicket)
      .first<{ id: number; status: string }>();

    if (!existing) {
      return ok(cors, { accepted: false, reason: "trade_not_found", master_ticket: masterTicket });
    }

    await env.DB.prepare(
      `UPDATE trades
          SET status = 'CLOSED',
              follower_ticket = COALESCE(?, follower_ticket),
              fill_price = COALESCE(?, fill_price),
              profit = COALESCE(?, profit),
              updated_at = ?,
              closed_at = COALESCE(closed_at, ?)
        WHERE id = ?`,
    )
      .bind(followerTicket, fillPrice, profit, now, now, existing.id)
      .run();

    return ok(cors, { accepted: true, event: "CLOSED", trade_id: existing.id, master_ticket: masterTicket });
  }

  // OPEN
  const action = asAction(body.action);
  const symbolRaw = firstString(body.symbol);
  if (!action || !symbolRaw) {
    return fail(cors, 400, "INVALID_OPEN", "OPEN report requires action (BUY/SELL) and symbol");
  }

  const existing = await env.DB.prepare(
    `SELECT id FROM trades
      WHERE master_ticket = ? AND action IN ('BUY','SELL') AND status <> 'CLOSED'
      ORDER BY id DESC LIMIT 1`,
  )
    .bind(masterTicket)
    .first<{ id: number }>();

  if (existing) {
    await env.DB.prepare(
      `UPDATE trades
          SET follower_ticket = COALESCE(?, follower_ticket),
              fill_price = COALESCE(?, fill_price),
              entry_price = COALESCE(?, entry_price),
              sl = COALESCE(?, sl),
              tp = COALESCE(?, tp),
              lot = COALESCE(?, lot),
              status = 'OPEN',
              updated_at = ?
        WHERE id = ?`,
    )
      .bind(
        followerTicket,
        fillPrice,
        asNumber(body.entry),
        asNumber(body.sl),
        asNumber(body.tp),
        asNumber(body.lot),
        now,
        existing.id,
      )
      .run();

    return ok(cors, { accepted: true, event: "OPEN", trade_id: existing.id, duplicate: true });
  }

  const settings = await loadSettings(env);
  const resolved = resolveSymbol(symbolRaw, settings);
  const brokerSymbol = resolved.broker ?? symbolRaw;

  const source = firstString(body.source) ?? "pivot_auto";
  const reason = firstString(body.reason) ?? "Autonomous pivot trade";
  const rawText = `[${source.toUpperCase()}] ${action} ${resolved.base ?? symbolRaw} (${reason})`;
  const parsedJson = JSON.stringify({
    action,
    symbol: resolved.base ?? symbolRaw,
    entry: asNumber(body.entry),
    sl: asNumber(body.sl),
    tp: asNumber(body.tp),
    ticket: masterTicket,
    confidence: 100,
    approved: true,
    reason,
    source,
  });

  const signalRes = await env.DB.prepare(
    `INSERT INTO signals (raw_text, parsed_json, ai_approved, ai_reason, confidence_score, created_at)
     VALUES (?, ?, 1, ?, 100, ?)`,
  )
    .bind(rawText, parsedJson, reason.slice(0, 500), now)
    .run();
  const signalId = Number(signalRes.meta.last_row_id ?? 0);

  let tradeId = 0;
  try {
    const tradeRes = await env.DB.prepare(
      `INSERT INTO trades
        (signal_id, master_ticket, follower_ticket, symbol, action, entry_price, sl, tp, lot, status, fill_price, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`,
    )
      .bind(
        signalId,
        masterTicket,
        followerTicket,
        brokerSymbol,
        action,
        asNumber(body.entry),
        asNumber(body.sl),
        asNumber(body.tp),
        asNumber(body.lot),
        fillPrice,
        now,
        now,
      )
      .run();
    tradeId = Number(tradeRes.meta.last_row_id ?? 0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(message)) {
      const row = await env.DB.prepare(
        `SELECT id FROM trades WHERE master_ticket = ? AND action IN ('BUY','SELL') AND status <> 'CLOSED' ORDER BY id DESC LIMIT 1`,
      )
        .bind(masterTicket)
        .first<{ id: number }>();
      return ok(cors, { accepted: true, event: "OPEN", trade_id: row?.id ?? null, duplicate: true, master_ticket: masterTicket });
    }
    throw err;
  }

  return ok(cors, { accepted: true, event: "OPEN", trade_id: tradeId, signal_id: signalId, master_ticket: masterTicket }, 201);
}

export const onRequest = route("POST", handleReport);