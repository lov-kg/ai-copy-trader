import type { CORS, Env, SettingsRow } from "../_lib/types";
import {
  DASHBOARD_DEFAULT_LIMIT,
  SETTINGS_COLUMNS,
  SIGNAL_COLUMNS,
  TRADE_COLUMNS,
} from "../_lib/types";
import { asInt, clampInt, fail, isAuthorized, ok, route, sqlNow } from "../_lib/http";
import { DEFAULT_SETTINGS, publicSettings } from "../_lib/settings";

const STATS_SQL = `
  SELECT
    (SELECT COUNT(*) FROM signals)                                                        AS total_signals,
    (SELECT COUNT(*) FROM signals WHERE created_at >= datetime('now','-1 day'))           AS signals_24h,
    (SELECT COUNT(*) FROM signals WHERE ai_approved = 1)                                  AS approved_signals,
    (SELECT COUNT(*) FROM signals WHERE ai_approved = 0)                                  AS rejected_signals,
    (SELECT COUNT(*) FROM trades WHERE action IN ('BUY','SELL') AND status IN ('PENDING','OPEN')) AS open_trades,
    (SELECT COUNT(*) FROM trades WHERE action IN ('BUY','SELL') AND status = 'PENDING')   AS pending_orders,
    (SELECT COUNT(*) FROM trades WHERE action IN ('CLOSE','MODIFY') AND status = 'PENDING') AS pending_commands,
    (SELECT COUNT(*) FROM trades WHERE action IN ('BUY','SELL') AND profit > 0)             AS winning_trades,
    (SELECT COUNT(*) FROM trades WHERE action IN ('BUY','SELL') AND profit < 0)             AS losing_trades,
    (SELECT COALESCE(SUM(profit), 0) FROM trades WHERE action IN ('BUY','SELL'))            AS realized_profit,
    (SELECT MAX(created_at) FROM signals)                                                 AS last_signal_at
`;

interface StatsRow {
  total_signals: number;
  signals_24h: number;
  approved_signals: number;
  rejected_signals: number;
  open_trades: number;
  pending_orders: number;
  pending_commands: number;
  winning_trades: number;
  losing_trades: number;
  realized_profit: number;
  last_signal_at: string | null;
}

async function handleDashboard(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.DASHBOARD_PASSWORD))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid dashboard bearer token");
  }

  const url = new URL(request.url);
  const limit = clampInt(
    asInt(url.searchParams.get("limit")) ?? DASHBOARD_DEFAULT_LIMIT,
    1,
    200,
  );

  const [settingsRes, statsRes, signalsRes, tradesRes] = await env.DB.batch([
    env.DB.prepare(`SELECT ${SETTINGS_COLUMNS} FROM settings WHERE id = 1`),
    env.DB.prepare(STATS_SQL),
    env.DB.prepare(`SELECT ${SIGNAL_COLUMNS} FROM signals ORDER BY id DESC LIMIT ?`).bind(limit),
    env.DB.prepare(`SELECT ${TRADE_COLUMNS} FROM trades ORDER BY id DESC LIMIT ?`).bind(limit),
  ]);

  const settings =
    (settingsRes.results?.[0] as SettingsRow | undefined) ?? {
      ...DEFAULT_SETTINGS,
      updated_at: sqlNow(),
    };

  const stats =
    (statsRes.results?.[0] as StatsRow | undefined) ??
    ({
      total_signals: 0,
      signals_24h: 0,
      approved_signals: 0,
      rejected_signals: 0,
      open_trades: 0,
      pending_orders: 0,
      pending_commands: 0,
      winning_trades: 0,
      losing_trades: 0,
      realized_profit: 0,
      last_signal_at: null,
    } as StatsRow);

  const wins = Number(stats.winning_trades ?? 0);
  const losses = Number(stats.losing_trades ?? 0);

  return ok(cors, {
    server_time: new Date().toISOString(),
    settings: publicSettings(settings),
    stats: {
      ...stats,
      win_rate: wins + losses > 0 ? Math.round((wins / (wins + losses)) * 1000) / 10 : null,
    },
    signals: signalsRes.results ?? [],
    trades: tradesRes.results ?? [],
  });
}

export const onRequest = route("GET", handleDashboard);
