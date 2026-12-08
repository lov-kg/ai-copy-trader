import type { Env, SettingsRow } from "./types";
import { SETTINGS_COLUMNS } from "./types";
import { sqlNow } from "./http";

export const DEFAULT_SETTINGS: Omit<SettingsRow, "updated_at"> = {
  id: 1,
  is_paused: 0,
  risk_mode: "FIXED",
  fixed_lot: 0.01,
  risk_percent: 1,
  max_open_trades: 5,
  ai_filter_enabled: 1,
  min_rr_ratio: 1.5,
  allowed_symbols:
    "XAUUSD,EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,BTCUSD,ETHUSD,US30,NAS100",
  symbol_suffix: "",
};

export async function loadSettings(env: Env): Promise<SettingsRow> {
  const row = await env.DB.prepare(
    `SELECT ${SETTINGS_COLUMNS} FROM settings WHERE id = 1`,
  ).first<SettingsRow>();
  if (row) return row;
  // Self-healing: if the bootstrap row was deleted, recreate it on the fly.
  await env.DB.prepare("INSERT OR IGNORE INTO settings (id) VALUES (1)").run();
  return { ...DEFAULT_SETTINGS, updated_at: sqlNow() };
}

export function allowedSymbols(settings: SettingsRow): string[] {
  return settings.allowed_symbols
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

export function publicSettings(settings: SettingsRow) {
  return {
    is_paused: settings.is_paused === 1,
    risk_mode: settings.risk_mode,
    fixed_lot: settings.fixed_lot,
    risk_percent: settings.risk_percent,
    max_open_trades: settings.max_open_trades,
    ai_filter_enabled: settings.ai_filter_enabled === 1,
    min_rr_ratio: settings.min_rr_ratio,
    allowed_symbols: allowedSymbols(settings),
    symbol_suffix: settings.symbol_suffix,
    updated_at: settings.updated_at,
  };
}

/** The subset the MT5 EA needs on every poll (kept intentionally small). */
export function syncSettings(settings: SettingsRow) {
  return {
    is_paused: settings.is_paused === 1,
    risk_mode: settings.risk_mode,
    fixed_lot: settings.fixed_lot,
    risk_percent: settings.risk_percent,
    max_open_trades: settings.max_open_trades,
    min_rr_ratio: settings.min_rr_ratio,
    symbol_suffix: settings.symbol_suffix,
  };
}

/** Common broker / Telegram aliases -> canonical base ticker. */
export const SYMBOL_ALIASES: Record<string, string> = {
  GOLD: "XAUUSD",
  XAU: "XAUUSD",
  XAUUSDT: "XAUUSD",
  SILVER: "XAGUSD",
  XAG: "XAGUSD",
  XAGUSDT: "XAGUSD",
  BITCOIN: "BTCUSD",
  BTC: "BTCUSD",
  BTCUSDT: "BTCUSD",
  XBTUSD: "BTCUSD",
  ETHEREUM: "ETHUSD",
  ETH: "ETHUSD",
  ETHUSDT: "ETHUSD",
  SOLANA: "SOLUSD",
  SOL: "SOLUSD",
  SOLUSDT: "SOLUSD",
  DOW: "US30",
  DOWJONES: "US30",
  DJI: "US30",
  YM: "US30",
  NASDAQ: "NAS100",
  NDX: "NAS100",
  US100: "NAS100",
  USTEC: "NAS100",
  SP500: "US500",
  SPX: "US500",
  ES: "US500",
  DAX: "GER40",
  GER30: "GER40",
  DE40: "GER40",
  FTSE: "UK100",
  NIKKEI: "JP225",
  JPN225: "JP225",
  WTI: "USOIL",
  CRUDE: "USOIL",
  OIL: "USOIL",
  BRENT: "UKOIL",
  NATGAS: "NATGAS",
};

export function normalizeToken(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * Resolve any user-provided instrument into:
 *   base   -> canonical symbol used for the allowed_symbols check / dashboard
 *   broker -> what the MT5 EA must trade (base + configured symbol_suffix)
 */
export function resolveSymbol(
  raw: string,
  settings: SettingsRow,
): { base: string | null; broker: string | null } {
  const token = normalizeToken(raw);
  if (!token) return { base: null, broker: null };

  const suffix = normalizeToken(settings.symbol_suffix);
  let base: string | null = SYMBOL_ALIASES[token] ?? null;

  // "XAUUSD.m" came in with the broker suffix already attached.
  if (!base && suffix && token.endsWith(suffix) && token.length > suffix.length) {
    const stripped = token.slice(0, -suffix.length);
    base = SYMBOL_ALIASES[stripped] ?? stripped;
  }

  if (!base) base = token;

  // Broker suffix that was not configured (e.g. "EURUSDm" with suffix = "").
  const allowed = allowedSymbols(settings);
  if (allowed.length > 0 && !allowed.includes(base)) {
    const match = allowed.find((s) => token.startsWith(s) && token.length - s.length <= 3);
    if (match) base = match;
  }

  return { base, broker: base + settings.symbol_suffix };
}

export function symbolAllowed(base: string, settings: SettingsRow): boolean {
  const allowed = allowedSymbols(settings);
  return allowed.length === 0 || allowed.includes(base);
}
