// Client for the Pages Functions backend that lives in functions/api/*.
// Every call is same-origin: the dashboard is served by the same Pages project.

export type RiskMode = "FIXED" | "PERCENT";

export interface Settings {
  is_paused: boolean;
  risk_mode: RiskMode;
  fixed_lot: number;
  risk_percent: number;
  max_open_trades: number;
  ai_filter_enabled: boolean;
  min_rr_ratio: number;
  allowed_symbols: string[];
  symbol_suffix: string;
  updated_at: string;
}

export interface Stats {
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
  win_rate: number | null;
}

/** Row shape returned by GET /api/dashboard (matches schema.sql / signals table). */
export interface SignalRow {
  id: number;
  raw_text: string | null;
  parsed_json: string | null;
  ai_approved: number | null;
  ai_reason: string | null;
  confidence_score: number | null;
  created_at: string;
}

export interface TradeRow {
  id: number;
  signal_id: number | null;
  master_ticket: string | null;
  follower_ticket: string | null;
  symbol: string;
  action: "BUY" | "SELL" | "CLOSE" | "MODIFY" | string;
  entry_price: number | null;
  sl: number | null;
  tp: number | null;
  lot: number | null;
  status: "PENDING" | "OPEN" | "CLOSED" | "REJECTED" | "ERROR" | string;
  fill_price: number | null;
  profit: number | null;
  created_at: string;
  closed_at: string | null;
  updated_at: string;
}

export interface DashboardPayload {
  ok: boolean;
  server_time: string;
  settings: Settings;
  stats: Stats;
  signals: SignalRow[];
  trades: TradeRow[];
  levels: SymbolLevelsRow[];
  positions: PositionRow[];
  orders: OrderRow[];
  history: HistoryRow[];
}

/** Latest pivot levels reported by an MT5 chart. */
export interface SymbolLevelsRow {
  symbol: string;
  pivot_timeframe: string | null;
  pp: number | null;
  r1: number | null;
  r2: number | null;
  r3: number | null;
  s1: number | null;
  s2: number | null;
  s3: number | null;
  buffer: number | null;
  updated_at: string;
}

/** Live open position mirrored from the terminal. */
export interface PositionRow {
  ticket: string;
  symbol: string;
  action: string | null;
  lot: number | null;
  entry: number | null;
  sl: number | null;
  tp: number | null;
  price_current: number | null;
  profit: number | null;
  swap: number | null;
  master_ticket: string | null;
  comment: string | null;
  opened_at: string | null;
  updated_at: string;
}

/** Pending order mirrored from the terminal. */
export interface OrderRow {
  ticket: string;
  symbol: string;
  type: string | null;
  lot: number | null;
  price_open: number | null;
  sl: number | null;
  tp: number | null;
  comment: string | null;
  placed_at: string | null;
  updated_at: string;
}

/** Recently closed deal mirrored from the terminal. */
export interface HistoryRow {
  deal_ticket: string;
  position_ticket: string | null;
  symbol: string;
  action: string | null;
  lot: number | null;
  price: number | null;
  profit: number | null;
  swap: number | null;
  commission: number | null;
  comment: string | null;
  closed_at: string | null;
  updated_at: string;
}

export interface SettingsPatch {
  is_paused?: boolean;
  risk_mode?: RiskMode;
  fixed_lot?: number;
  risk_percent?: number;
  max_open_trades?: number;
  ai_filter_enabled?: boolean;
  min_rr_ratio?: number;
  allowed_symbols?: string[] | string;
  symbol_suffix?: string;
}

export interface WebhookResult {
  ok: boolean;
  accepted?: boolean;
  decision?: string;
  reason?: string;
  signal_id?: number;
  trade_id?: number;
  error?: string;
  message?: string;
  [k: string]: unknown;
}

export interface HealthResult {
  ok: boolean;
  status: string;
  d1_connected: boolean;
  d1_error: string | null;
  gemini_configured: boolean;
  server_time: string;
}

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function request<T>(
  path: string,
  init: RequestInit & { bearer?: string } = {},
): Promise<T> {
  const headers = new Headers(init.headers || {});
  headers.set("Accept", "application/json");
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (init.bearer) headers.set("Authorization", `Bearer ${init.bearer}`);

  let res: Response;
  try {
    res = await fetch(path, { ...init, headers, cache: "no-store" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApiError(`Network error: ${msg}`, 0, null);
  }

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    // Backend error envelope: { ok:false, error:{ code, message, details } }
    const d = data as
      | { error?: { message?: string; code?: string } | string; message?: string }
      | null;
    const nested = d && typeof d.error === "object" ? d.error : null;
    const message =
      nested?.message ||
      (typeof d?.error === "string" ? d.error : "");
    throw new ApiError(
      message || `Request failed (${res.status})`,
      res.status,
      data,
    );
  }
  return data as T;
}

export async function getDashboard(
  dashboardPassword: string,
  limit = 50,
): Promise<DashboardPayload> {
  return request<DashboardPayload>(`/api/dashboard?limit=${limit}`, {
    method: "GET",
    bearer: dashboardPassword,
  });
}

export async function postSettings(
  dashboardPassword: string,
  patch: SettingsPatch,
): Promise<{ ok: boolean; settings: Settings; updated_fields: string[] }> {
  return request("/api/settings", {
    method: "POST",
    bearer: dashboardPassword,
    body: JSON.stringify(patch),
  });
}

export interface ResetResult {
  ok: boolean;
  cleared: {
    signals: number;
    trades: number;
    positions?: number;
    orders?: number;
    history?: number;
    levels?: number;
    exness?: number;
  };
  settings_reset: boolean;
  settings: Settings;
  server_time: string;
}

/**
 * Erase every signal/trade and (optionally) return settings to defaults.
 * The backend requires the literal confirmation word "RESET".
 */
export async function postReset(
  dashboardPassword: string,
  resetSettings: boolean,
): Promise<ResetResult> {
  return request<ResetResult>("/api/reset", {
    method: "POST",
    bearer: dashboardPassword,
    body: JSON.stringify({ confirm: "RESET", reset_settings: resetSettings }),
  });
}

export async function postTestWebhook(
  webhookSecret: string,
  text: string,
): Promise<WebhookResult> {
  return request<WebhookResult>("/api/webhook", {
    method: "POST",
    bearer: webhookSecret,
    body: JSON.stringify({ text, source: "dashboard-simulator" }),
  });
}

export async function getHealth(): Promise<HealthResult> {
  return request<HealthResult>("/api/health", { method: "GET" });
}
