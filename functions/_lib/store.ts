import type {
  Env,
  ExnessLevelsRow,
  Intent,
  Screening,
  SettingsRow,
  SymbolLevelsRow,
  TerminalHistoryRow,
  TerminalOrderRow,
  TerminalPositionRow,
  TradeAction,
  TradeRow,
} from "./types";
import { TRADE_COLUMNS } from "./types";
import { sqlNow } from "./http";
import { resolveSymbol, symbolAllowed } from "./settings";
import { computeRR, publicIntent } from "./parser";

export async function countLiveOrders(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM trades WHERE action IN ('BUY','SELL') AND status IN ('PENDING','OPEN')",
  ).first<{ total: number }>();
  return Number(row?.total ?? 0);
}

export async function findLiveTradeByTicket(env: Env, ticket: string): Promise<TradeRow | null> {
  return env.DB.prepare(
    `SELECT ${TRADE_COLUMNS} FROM trades
     WHERE master_ticket = ? AND action IN ('BUY','SELL') AND status <> 'CLOSED'
     ORDER BY id DESC LIMIT 1`,
  )
    .bind(ticket)
    .first<TradeRow>();
}

export async function getTradeById(env: Env, id: number): Promise<TradeRow | null> {
  return env.DB.prepare(`SELECT ${TRADE_COLUMNS} FROM trades WHERE id = ?`)
    .bind(id)
    .first<TradeRow>();
}

export async function insertSignal(
  env: Env,
  params: {
    rawText: string | null;
    intent: Intent;
    approved: boolean;
    reason: string;
    confidence: number;
  },
): Promise<number> {
  const parsedJson = JSON.stringify({
    ...publicIntent(params.intent),
    rr: computeRR(params.intent.entry, params.intent.sl, params.intent.tp, params.intent.action),
  });

  const result = await env.DB.prepare(
    `INSERT INTO signals (raw_text, parsed_json, ai_approved, ai_reason, confidence_score, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      params.rawText,
      parsedJson,
      params.approved ? 1 : 0,
      params.reason.slice(0, 500),
      params.confidence,
      sqlNow(),
    )
    .run();

  return Number(result.meta.last_row_id ?? 0);
}

export async function insertTrade(
  env: Env,
  params: {
    signalId: number;
    masterTicket: string | null;
    symbol: string;
    action: TradeAction;
    entry: number | null;
    sl: number | null;
    tp: number | null;
    lot: number | null;
  },
): Promise<number> {
  const now = sqlNow();
  const result = await env.DB.prepare(
    `INSERT INTO trades
       (signal_id, master_ticket, symbol, action, entry_price, sl, tp, lot, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`,
  )
    .bind(
      params.signalId,
      params.masterTicket,
      params.symbol,
      params.action,
      params.entry,
      params.sl,
      params.tp,
      params.lot,
      now,
      now,
    )
    .run();

  return Number(result.meta.last_row_id ?? 0);
}

export async function screenIntent(
  env: Env,
  settings: SettingsRow,
  intent: Intent,
): Promise<Screening> {
  const failures: string[] = [];
  const warnings: string[] = [];

  if (settings.is_paused === 1) failures.push("Master switch is ON (bot paused)");
  if (intent.action === "NONE") failures.push("No actionable trade instruction detected");
  if (!intent.approved) failures.push(intent.reason || "Rejected by the AI filter");

  const isOrder = intent.action === "BUY" || intent.action === "SELL";

  let base: string | null = null;
  let broker: string | null = null;

  if (intent.symbol) {
    const resolved = resolveSymbol(intent.symbol, settings);
    base = resolved.base;
    broker = resolved.broker;
    if (!base) failures.push(`Unrecognised instrument "${intent.symbol}"`);
    else if (!symbolAllowed(base, settings)) failures.push(`${base} is not in allowed_symbols`);
  } else if (isOrder) {
    failures.push("No instrument detected in the signal");
  }

  // CLOSE / MODIFY must point at a position that actually exists, and must reuse
  // the exact broker symbol the position was opened with (suffix included).
  if (intent.action === "CLOSE" || intent.action === "MODIFY") {
    if (intent.ticket) {
      const target = await findLiveTradeByTicket(env, intent.ticket);
      if (target) {
        broker = target.symbol;
        base = resolveSymbol(target.symbol, settings).base ?? base;
      } else {
        failures.push(`No live position found for ticket ${intent.ticket}`);
      }
    } else if (intent.symbol) {
      warnings.push("Command without a ticket: the EA will apply it to every position on this symbol");
    } else {
      failures.push("CLOSE/MODIFY requires a ticket or an instrument");
    }
  }

  let rr: number | null = null;

  if (isOrder) {
    const { entry, sl, tp, action } = intent;

    if (sl === null) failures.push("Stop loss is required");
    if (entry !== null && sl !== null) {
      if (action === "BUY" && sl >= entry) failures.push("BUY stop loss must be below entry");
      if (action === "SELL" && sl <= entry) failures.push("SELL stop loss must be above entry");
    }
    if (entry !== null && tp !== null) {
      if (action === "BUY" && tp <= entry) failures.push("BUY take profit must be above entry");
      if (action === "SELL" && tp >= entry) failures.push("SELL take profit must be below entry");
    }

    if (entry === null) warnings.push("No entry price: treated as a market order");
    if (tp === null) warnings.push("No take profit provided");

    rr = computeRR(entry, sl, tp, action);
    if (rr !== null) {
      if (rr < settings.min_rr_ratio) {
        failures.push(`R:R ${rr.toFixed(2)} is below the minimum ${settings.min_rr_ratio}`);
      }
    } else if (entry !== null && sl !== null && tp !== null) {
      failures.push("Invalid levels: risk or reward is zero");
    } else if (entry !== null && sl !== null && tp === null) {
      warnings.push("R:R not verified because take profit is missing");
    }

    const live = await countLiveOrders(env);
    if (live >= settings.max_open_trades) {
      failures.push(`Max open trades reached (${live}/${settings.max_open_trades})`);
    }
  }

  let duplicate: number | null = null;
  if (intent.ticket && isOrder) {
    const existing = await findLiveTradeByTicket(env, intent.ticket);
    if (existing) {
      duplicate = existing.id;
      failures.push(`Duplicate master ticket ${intent.ticket} (trade #${existing.id} is live)`);
    }
  }

  if (isOrder && intent.confidence <= 0) failures.push("Confidence is zero");

  return {
    approved: failures.length === 0,
    failures,
    warnings,
    rr,
    base_symbol: base,
    broker_symbol: broker,
    duplicate_trade_id: duplicate,
  };
}

//+------------------------------------------------------------------+
//| Live terminal telemetry (mirror of the MT5 terminal state)       |
//+------------------------------------------------------------------+

export async function saveSymbolLevels(
  env: Env,
  row: Omit<SymbolLevelsRow, "updated_at">,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO symbol_levels
       (symbol, pivot_timeframe, pp, r1, r2, r3, s1, s2, s3, buffer, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(symbol) DO UPDATE SET
       pivot_timeframe = excluded.pivot_timeframe,
       pp = excluded.pp, r1 = excluded.r1, r2 = excluded.r2, r3 = excluded.r3,
       s1 = excluded.s1, s2 = excluded.s2, s3 = excluded.s3,
       buffer = excluded.buffer, updated_at = excluded.updated_at`,
  )
    .bind(
      row.symbol,
      row.pivot_timeframe,
      row.pp,
      row.r1,
      row.r2,
      row.r3,
      row.s1,
      row.s2,
      row.s3,
      row.buffer,
      sqlNow(),
    )
    .run();
}

/**
 * Replace the entire mirrored open-position set. The EA sends a complete
 * account-wide snapshot (all MagicNumber positions), so a full replace keeps
 * D1 exactly in sync — closed positions simply disappear.
 */
export async function replaceOpenPositions(
  env: Env,
  rows: Array<Omit<TerminalPositionRow, "updated_at">>,
): Promise<void> {
  const now = sqlNow();
  const statements = [env.DB.prepare("DELETE FROM terminal_positions")];
  for (const r of rows) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO terminal_positions
           (ticket, symbol, action, lot, entry, sl, tp, price_current, profit, swap,
            master_ticket, comment, opened_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        r.ticket,
        r.symbol,
        r.action,
        r.lot,
        r.entry,
        r.sl,
        r.tp,
        r.price_current,
        r.profit,
        r.swap,
        r.master_ticket,
        r.comment,
        r.opened_at,
        now,
      ),
    );
  }
  await env.DB.batch(statements);
}

/** Replace the entire mirrored pending-order set (same snapshot semantics). */
export async function replacePendingOrders(
  env: Env,
  rows: Array<Omit<TerminalOrderRow, "updated_at">>,
): Promise<void> {
  const now = sqlNow();
  const statements = [env.DB.prepare("DELETE FROM terminal_orders")];
  for (const r of rows) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO terminal_orders
           (ticket, symbol, type, lot, price_open, sl, tp, comment, placed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        r.ticket,
        r.symbol,
        r.type,
        r.lot,
        r.price_open,
        r.sl,
        r.tp,
        r.comment,
        r.placed_at,
        now,
      ),
    );
  }
  await env.DB.batch(statements);
}

/** Upsert recently closed deals by ticket and prune entries older than 60 days. */
export async function upsertClosedDeals(
  env: Env,
  rows: Array<Omit<TerminalHistoryRow, "updated_at">>,
): Promise<void> {
  const now = sqlNow();
  const statements = rows.map((r) =>
    env.DB.prepare(
      `INSERT INTO terminal_history
         (deal_ticket, position_ticket, symbol, action, lot, price, profit, swap,
          commission, comment, closed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(deal_ticket) DO UPDATE SET
         position_ticket = excluded.position_ticket,
         symbol = excluded.symbol, action = excluded.action, lot = excluded.lot,
         price = excluded.price, profit = excluded.profit, swap = excluded.swap,
         commission = excluded.commission, comment = excluded.comment,
         closed_at = excluded.closed_at, updated_at = excluded.updated_at`,
    ).bind(
      r.deal_ticket,
      r.position_ticket,
      r.symbol,
      r.action,
      r.lot,
      r.price,
      r.profit,
      r.swap,
      r.commission,
      r.comment,
      r.closed_at,
      now,
    ),
  );
  if (statements.length > 0) await env.DB.batch(statements);
  await env.DB.prepare(
    "DELETE FROM terminal_history WHERE closed_at < datetime('now','-60 day')",
  ).run();
}

//+------------------------------------------------------------------+
//| Exness browser-watcher signals                                   |
//+------------------------------------------------------------------+

/** Upsert the newest Exness/Trading-Central card levels for a symbol. */
export async function saveExnessLevels(
  env: Env,
  row: Omit<ExnessLevelsRow, "updated_at">,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO exness_levels
       (symbol, direction, pivot, r1, r2, r3, s1, s2, s3, fingerprint, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(symbol) DO UPDATE SET
       direction = excluded.direction,
       pivot = excluded.pivot,
       r1 = excluded.r1, r2 = excluded.r2, r3 = excluded.r3,
       s1 = excluded.s1, s2 = excluded.s2, s3 = excluded.s3,
       fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
  )
    .bind(
      row.symbol,
      row.direction,
      row.pivot,
      row.r1,
      row.r2,
      row.r3,
      row.s1,
      row.s2,
      row.s3,
      row.fingerprint,
      sqlNow(),
    )
    .run();
}

/** True when this signal-card fingerprint has already been queued. */
export async function exnessFingerprintSeen(env: Env, fingerprint: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS seen FROM exness_seen WHERE fingerprint = ? LIMIT 1",
  )
    .bind(fingerprint)
    .first<{ seen: number }>();
  return Boolean(row?.seen);
}

/** Permanently remember a card fingerprint so it is never queued twice. */
export async function rememberExnessFingerprint(
  env: Env,
  fingerprint: string,
  symbol: string | null,
): Promise<void> {
  await env.DB.prepare(
    "INSERT OR IGNORE INTO exness_seen (fingerprint, symbol, created_at) VALUES (?, ?, ?)",
  )
    .bind(fingerprint, symbol, sqlNow())
    .run();
}
