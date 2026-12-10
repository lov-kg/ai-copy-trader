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

/** Latest pivot levels reported by an MT5 chart (one row per symbol). */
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

/** Latest Exness/Trading-Central card levels captured by the browser watcher. */
export interface ExnessLevelsRow {
  symbol: string;
  direction: string | null;
  pivot: number | null;
  r1: number | null;
  r2: number | null;
  r3: number | null;
  s1: number | null;
  s2: number | null;
  s3: number | null;
  fingerprint: string | null;
  updated_at: string;
}

/** Live open position mirrored from the terminal. */
export interface TerminalPositionRow {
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
export interface TerminalOrderRow {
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
export interface TerminalHistoryRow {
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

export const SYMBOL_LEVELS_COLUMNS =
  "symbol, pivot_timeframe, pp, r1, r2, r3, s1, s2, s3, buffer, updated_at";

export const EXNESS_LEVELS_COLUMNS =
  "symbol, direction, pivot, r1, r2, r3, s1, s2, s3, fingerprint, updated_at";

export const POSITION_COLUMNS =
  "ticket, symbol, action, lot, entry, sl, tp, price_current, profit, swap, " +
  "master_ticket, comment, opened_at, updated_at";

export const ORDER_COLUMNS =
  "ticket, symbol, type, lot, price_open, sl, tp, comment, placed_at, updated_at";

export const HISTORY_COLUMNS =
  "deal_ticket, position_ticket, symbol, action, lot, price, profit, swap, " +
  "commission, comment, closed_at, updated_at";

export const MAX_TEXT_LENGTH = 2_000;
export const MAX_BODY_BYTES = 131_072;
export const GEMINI_TIMEOUT_MS = 12_000;
export const SYNC_BATCH_LIMIT = 100;
export const DASHBOARD_DEFAULT_LIMIT = 25;
