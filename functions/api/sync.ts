import type { CORS, Env, SettingsRow, TradeRow } from "../_lib/types";
import { SYNC_BATCH_LIMIT, SETTINGS_COLUMNS, TRADE_COLUMNS } from "../_lib/types";
import { fail, isAuthorized, ok, route } from "../_lib/http";
import { loadSettings, syncSettings } from "../_lib/settings";

function toCommand(row: TradeRow) {
  return {
    id: row.id,
    signal_id: row.signal_id,
    action: row.action,
    symbol: row.symbol,
    master_ticket: row.master_ticket,
    entry: row.entry_price,
    sl: row.sl,
    tp: row.tp,
    lot: row.lot,
    created_at: row.created_at,
  };
}

async function handleSync(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.WEBHOOK_SECRET))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid webhook bearer token");
  }

  // One D1 round trip: settings row + pending queue (index-only scan via idx_trades_status_id).
  const [settingsRes, pendingRes] = await env.DB.batch([
    env.DB.prepare(`SELECT ${SETTINGS_COLUMNS} FROM settings WHERE id = 1`),
    env.DB.prepare(
      `SELECT ${TRADE_COLUMNS} FROM trades
       WHERE status = 'PENDING'
       ORDER BY id ASC
       LIMIT ${SYNC_BATCH_LIMIT}`,
    ),
  ]);

  let settings = settingsRes.results?.[0] as SettingsRow | undefined;
  if (!settings) settings = await loadSettings(env); // self-heal a missing bootstrap row

  const commands = ((pendingRes.results ?? []) as TradeRow[]).map(toCommand);

  return ok(cors, {
    server_time: new Date().toISOString(),
    poll_after_ms: 5000,
    paused: settings.is_paused === 1,
    settings: syncSettings(settings),
    count: commands.length,
    commands,
  });
}

export const onRequest = route("GET", handleSync);
