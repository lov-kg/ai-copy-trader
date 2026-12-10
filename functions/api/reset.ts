import type { CORS, Env } from "../_lib/types";
import { fail, isAuthorized, ok, readJson, route, sqlNow } from "../_lib/http";
import { DEFAULT_SETTINGS, loadSettings, publicSettings } from "../_lib/settings";

/**
 * Full dashboard reset. Requires the dashboard password plus an explicit
 * `{ "confirm": "RESET" }` body so a stray request cannot wipe the database.
 *
 * Deletes every signal and trade (including pending commands) and, unless
 * `reset_settings` is false, returns the settings row to its defaults with the
 * master switch forced to PAUSED (the safe state after a reset).
 */

interface ResetBody {
  confirm?: unknown;
  reset_settings?: unknown;
}

const CONFIRM_WORD = "RESET";

async function handleReset(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.DASHBOARD_PASSWORD))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid dashboard bearer token");
  }

  const parsed = await readJson<unknown>(request);
  if (!parsed.ok) return fail(cors, 400, "INVALID_BODY", parsed.error);
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return fail(cors, 400, "INVALID_BODY", "Body must be a JSON object");
  }

  const body = parsed.data as ResetBody;
  const confirm = String(body.confirm ?? "").trim().toUpperCase();
  if (confirm !== CONFIRM_WORD) {
    return fail(
      cors,
      400,
      "CONFIRM_REQUIRED",
      `Send {"confirm":"${CONFIRM_WORD}"} to erase the database`,
    );
  }

  const resetSettings = body.reset_settings !== false;

  const before = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM signals)            AS signals,
       (SELECT COUNT(*) FROM trades)             AS trades,
       (SELECT COUNT(*) FROM terminal_positions) AS positions,
       (SELECT COUNT(*) FROM terminal_orders)    AS orders,
       (SELECT COUNT(*) FROM terminal_history)   AS history,
       (SELECT COUNT(*) FROM symbol_levels)      AS levels,
       (SELECT COUNT(*) FROM exness_levels)      AS exness`,
  ).first<{
    signals: number;
    trades: number;
    positions: number;
    orders: number;
    history: number;
    levels: number;
    exness: number;
  }>();

  const statements = [
    env.DB.prepare("DELETE FROM trades"),
    env.DB.prepare("DELETE FROM signals"),
    // Mirror tables are fully wiped too, so the dashboard returns to a clean state.
    env.DB.prepare("DELETE FROM terminal_positions"),
    env.DB.prepare("DELETE FROM terminal_orders"),
    env.DB.prepare("DELETE FROM terminal_history"),
    env.DB.prepare("DELETE FROM symbol_levels"),
    // Exness card cache + fingerprint ledger (lets the watcher queue again).
    env.DB.prepare("DELETE FROM exness_levels"),
    env.DB.prepare("DELETE FROM exness_seen"),
  ];

  if (resetSettings) {
    // Defaults, but leave the bot paused so a wipe can never silently re-enable
    // live copy-trading.
    statements.push(
      env.DB.prepare(
        `UPDATE settings
            SET is_paused = 1,
                risk_mode = ?,
                fixed_lot = ?,
                risk_percent = ?,
                max_open_trades = ?,
                ai_filter_enabled = ?,
                min_rr_ratio = ?,
                allowed_symbols = ?,
                symbol_suffix = ?,
                updated_at = ?
          WHERE id = 1`,
      ).bind(
        DEFAULT_SETTINGS.risk_mode,
        DEFAULT_SETTINGS.fixed_lot,
        DEFAULT_SETTINGS.risk_percent,
        DEFAULT_SETTINGS.max_open_trades,
        DEFAULT_SETTINGS.ai_filter_enabled,
        DEFAULT_SETTINGS.min_rr_ratio,
        DEFAULT_SETTINGS.allowed_symbols,
        DEFAULT_SETTINGS.symbol_suffix,
        sqlNow(),
      ),
    );
  }

  await env.DB.batch(statements);

  // Best effort: restart AUTOINCREMENT counters so a "clean" database really
  // starts from id 1 again. Some D1 configurations forbid sqlite_sequence
  // writes; that must not fail the reset itself.
  try {
    await env.DB.prepare(
      "DELETE FROM sqlite_sequence WHERE name IN ('signals','trades')",
    ).run();
  } catch {
    // ignore
  }

  // Self-heal the singleton settings row if it was somehow missing.
  await env.DB.prepare("INSERT OR IGNORE INTO settings (id) VALUES (1)").run();

  const settings = await loadSettings(env);
  console.log(
    JSON.stringify({
      event: "dashboard_reset",
      signals: before?.signals ?? 0,
      trades: before?.trades ?? 0,
      settings_reset: resetSettings,
    }),
  );

  return ok(cors, {
    cleared: {
      signals: Number(before?.signals ?? 0),
      trades: Number(before?.trades ?? 0),
      positions: Number(before?.positions ?? 0),
      orders: Number(before?.orders ?? 0),
      history: Number(before?.history ?? 0),
      levels: Number(before?.levels ?? 0),
      exness: Number(before?.exness ?? 0),
    },
    settings_reset: resetSettings,
    settings: publicSettings(settings),
    server_time: new Date().toISOString(),
  });
}

export const onRequest = route("POST", handleReset);
