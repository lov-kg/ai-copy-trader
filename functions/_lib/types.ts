// Shared types for the Pages Functions backend.
// D1 is described structurally so the whole project type-checks with the
// regular Next.js tsconfig (no extra global type packages required).

export interface D1Result<T = unknown> {
  results?: T[];
  success?: boolean;
  meta: { last_row_id?: number; changes?: number; [key: string]: unknown };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(colName?: string): Promise<T | null>;
  run(): Promise<D1Result>;
  all<T = unknown>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface Env {
  /** D1 binding (Pages → Settings → Functions → D1 database bindings, name "DB"). */
  DB: D1Database;
  /** Bearer token for /api/webhook, /api/sync and /api/sync/ack. */
  WEBHOOK_SECRET?: string;
  /** Bearer token for /api/dashboard and /api/settings. */
  DASHBOARD_PASSWORD?: string;
  /** Google AI Studio key for the Gemini REST API. */
  GEMINI_API_KEY?: string;
  /** Defaults to gemini-3.5-flash-lite. */
  GEMINI_MODEL?: string;
  /** Optional override of the Gemini API origin (proxy/gateway/testing). */
  GEMINI_BASE_URL?: string;
  /** Comma separated allowed browser origins, or "*". */
  ALLOWED_ORIGINS?: string;
  ENVIRONMENT?: string;
}

export type RiskMode = "FIXED" | "PERCENT";
export type TradeAction = "BUY" | "SELL" | "CLOSE" | "MODIFY";
export type TradeStatus = "PENDING" | "OPEN" | "CLOSED";
export type IntentAction = TradeAction | "NONE";

export interface SettingsRow {
  id: number;
  is_paused: number;
  risk_mode: RiskMode;
  fixed_lot: number;
  risk_percent: number;
  max_open_trades: number;
  ai_filter_enabled: number;
  min_rr_ratio: number;
  allowed_symbols: string;
  symbol_suffix: string;
  updated_at: string;
}

export interface TradeRow {
  id: number;
  signal_id: number | null;
  master_ticket: string | null;
  follower_ticket: string | null;
  symbol: string;
  action: TradeAction;
  entry_price: number | null;
  sl: number | null;
  tp: number | null;
  lot: number | null;
  status: TradeStatus;
  fill_price: number | null;
  profit: number | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface SignalRow {
  id: number;
  raw_text: string | null;
  parsed_json: string | null;
  ai_approved: number | null;
  ai_reason: string | null;
  confidence_score: number | null;
  created_at: string;
}

/** A normalised trading instruction, before DB persistence. */
export interface Intent {
  action: IntentAction;
  symbol: string | null;
  entry: number | null;
  sl: number | null;
  tp: number | null;
  ticket: string | null;
  /** 0..100 */
  confidence: number;
  approved: boolean;
  reason: string;
  source: "json" | "gemini" | "regex";
}

export interface Screening {
  approved: boolean;
  failures: string[];
  warnings: string[];
  rr: number | null;
  base_symbol: string | null;
  broker_symbol: string | null;
  duplicate_trade_id: number | null;
}

export type CORS = Record<string, string>;

/** Minimal Pages Functions context shape (enough for our handlers). */
export interface PagesContext<E = Env> {
  request: Request;
  env: E;
  params: Record<string, string | string[]>;
  data: Record<string, unknown>;
  next(): Promise<Response>;
  waitUntil(promise: Promise<unknown>): void;
}

export const SETTINGS_COLUMNS =
  "id, is_paused, risk_mode, fixed_lot, risk_percent, max_open_trades, ai_filter_enabled, " +
  "min_rr_ratio, allowed_symbols, symbol_suffix, updated_at";

export const TRADE_COLUMNS =
  "id, signal_id, master_ticket, follower_ticket, symbol, action, entry_price, sl, tp, lot, " +
  "status, fill_price, profit, created_at, updated_at, closed_at";

export const SIGNAL_COLUMNS =
  "id, raw_text, parsed_json, ai_approved, ai_reason, confidence_score, created_at";

export const MAX_TEXT_LENGTH = 2_000;
export const MAX_BODY_BYTES = 32_768;
export const GEMINI_TIMEOUT_MS = 12_000;
export const SYNC_BATCH_LIMIT = 100;
export const DASHBOARD_DEFAULT_LIMIT = 25;
