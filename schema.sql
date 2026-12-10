-- ============================================================================
--  AI Copy-Trading Bot — Cloudflare D1 schema (Part 1)
--  ---------------------------------------------------------------------------
--  Apply with:
--    npx wrangler d1 execute ai-copy-trader-db --remote --file=./schema.sql
--    npx wrangler d1 execute ai-copy-trader-db --local  --file=./schema.sql
--
--  The script is idempotent (IF NOT EXISTS + INSERT OR IGNORE) so it is safe to
--  re-run on every deploy / CI step.
--
--  Conventions
--    * Booleans are stored as INTEGER 0/1 (SQLite has no native BOOLEAN).
--    * Timestamps are UTC text in "YYYY-MM-DD HH:MM:SS" so they compare
--      correctly with SQLite's datetime() and stay sortable / indexable.
--    * Every balance/lot decision lives in `settings`; the MT5 EA computes the
--      final lot from risk_mode + fixed_lot / risk_percent + account balance.
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ----------------------------------------------------------------------------
--  settings — singleton row (id = 1) holding the bot's global configuration
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  id                INTEGER PRIMARY KEY CHECK (id = 1),
  is_paused         INTEGER NOT NULL DEFAULT 0 CHECK (is_paused IN (0, 1)),
  risk_mode         TEXT    NOT NULL DEFAULT 'FIXED'
                            CHECK (risk_mode IN ('FIXED', 'PERCENT')),
  fixed_lot         REAL    NOT NULL DEFAULT 0.01 CHECK (fixed_lot >= 0),
  risk_percent      REAL    NOT NULL DEFAULT 1.0  CHECK (risk_percent >= 0),
  max_open_trades   INTEGER NOT NULL DEFAULT 5    CHECK (max_open_trades >= 0),
  ai_filter_enabled INTEGER NOT NULL DEFAULT 1    CHECK (ai_filter_enabled IN (0, 1)),
  min_rr_ratio      REAL    NOT NULL DEFAULT 1.5  CHECK (min_rr_ratio >= 0),
  -- Comma separated list of BASE symbols (no broker suffix), e.g.
  --   "XAUUSD,EURUSD,GBPUSD,BTCUSD". Empty string = allow every symbol.
  allowed_symbols   TEXT    NOT NULL DEFAULT 'XAUUSD,EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,BTCUSD,ETHUSD,US30,NAS100',
  -- Broker-specific suffix appended when the trade is written for the EA,
  -- e.g. "" (none), ".m", "m", ".raw", ".pro".
  symbol_suffix     TEXT    NOT NULL DEFAULT '',
  updated_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- First-boot bootstrap: the app is usable immediately, no manual seeding.
INSERT OR IGNORE INTO settings (id) VALUES (1);

-- ----------------------------------------------------------------------------
--  signals — immutable audit log of every inbound signal (raw + parsed + AI)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS signals (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_text         TEXT,                 -- original Telegram text (NULL for JSON payloads)
  parsed_json      TEXT,                 -- JSON blob: normalised intent + checks + rr
  ai_approved      INTEGER,              -- 1 = passed all filters, 0 = rejected
  ai_reason        TEXT,                 -- human readable explanation (AI or validator)
  confidence_score REAL,                 -- 0..100
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_signals_created_at ON signals (created_at DESC);

-- ----------------------------------------------------------------------------
--  trades — command queue + position ledger consumed by the MT5 follower
--  ---------------------------------------------------------------------------
--  action semantics
--    BUY / SELL   -> entry order. master_ticket is the signal's dedupe key.
--                    status: PENDING (not filled yet) -> OPEN -> CLOSED
--    CLOSE        -> command to close the position whose master_ticket matches.
--    MODIFY       -> command to move SL/TP of the position whose master_ticket
--                    matches (new values in sl / tp).
--    For CLOSE / MODIFY rows, status PENDING means "EA has not executed it yet";
--    once acknowledged the row becomes CLOSED (i.e. command done).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS trades (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  signal_id       INTEGER REFERENCES signals (id) ON DELETE SET NULL,
  master_ticket   TEXT,                  -- ticket on the MASTER account (dedupe key)
  follower_ticket TEXT,                  -- ticket opened on the FOLLOWER account (EA ack)
  symbol          TEXT    NOT NULL,      -- broker-ready symbol (base + symbol_suffix)
  action          TEXT    NOT NULL CHECK (action IN ('BUY', 'SELL', 'CLOSE', 'MODIFY')),
  entry_price     REAL,
  sl              REAL,
  tp              REAL,
  lot             REAL,                  -- resolved for FIXED mode; NULL => EA sizes by risk %
  status          TEXT    NOT NULL DEFAULT 'PENDING'
                          CHECK (status IN ('PENDING', 'OPEN', 'CLOSED')),
  fill_price      REAL,                  -- actual fill reported by the EA
  profit          REAL,                  -- realised P/L in account currency (EA ack)
  created_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT    NOT NULL DEFAULT (datetime('now')),
  closed_at       TEXT
);

-- Hot path for GET /api/sync: "give me the pending queue".
CREATE INDEX IF NOT EXISTS idx_trades_status_id ON trades (status, id);

-- Dashboard: recent history per instrument.
CREATE INDEX IF NOT EXISTS idx_trades_symbol_created ON trades (symbol, created_at DESC);

-- Dashboard: newest rows first.
CREATE INDEX IF NOT EXISTS idx_trades_created_at ON trades (created_at DESC);

-- Idempotency guard: one live entry per master ticket. Duplicate webhook
-- deliveries (Telegram retries, MT5 re-sends) cannot open a second position.
-- Partial index => CLOSE/MODIFY rows and already-closed trades are exempt.
CREATE UNIQUE INDEX IF NOT EXISTS idx_trades_master_ticket_live
  ON trades (master_ticket)
  WHERE master_ticket IS NOT NULL
    AND action IN ('BUY', 'SELL')
    AND status <> 'CLOSED';

-- ----------------------------------------------------------------------------
--  Live terminal telemetry — reported by the MT5 EA every few seconds via
--  POST /api/sync/telemetry. These tables are a mirror of the terminal state
--  (not the command queue) and are surfaced read-only on the dashboard.
-- ----------------------------------------------------------------------------

-- Latest pivot / buffer snapshot per symbol (one row per attached chart).
CREATE TABLE IF NOT EXISTS symbol_levels (
  symbol           TEXT PRIMARY KEY,   -- broker symbol (e.g. XAUUSDm)
  pivot_timeframe  TEXT,               -- "H4", "D1", ...
  pp               REAL,
  r1               REAL,
  r2               REAL,
  r3               REAL,
  s1               REAL,
  s2               REAL,
  s3               REAL,
  buffer           REAL,               -- ATR-derived trigger buffer
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Live open positions mirrored from the terminal (account-wide snapshot).
CREATE TABLE IF NOT EXISTS terminal_positions (
  ticket         TEXT PRIMARY KEY,     -- follower position ticket
  symbol         TEXT NOT NULL,
  action         TEXT,                 -- BUY / SELL
  lot            REAL,
  entry          REAL,
  sl             REAL,
  tp             REAL,
  price_current  REAL,
  profit         REAL,
  swap           REAL,
  master_ticket  TEXT,
  comment        TEXT,
  opened_at      TEXT,                 -- terminal position open time
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_terminal_positions_symbol ON terminal_positions (symbol);

-- Pending orders sitting on the terminal (limit/stop orders).
CREATE TABLE IF NOT EXISTS terminal_orders (
  ticket      TEXT PRIMARY KEY,
  symbol      TEXT NOT NULL,
  type        TEXT,                    -- BUY_LIMIT / SELL_STOP / ...
  lot         REAL,
  price_open  REAL,
  sl          REAL,
  tp          REAL,
  comment     TEXT,
  placed_at   TEXT,                    -- terminal order setup time
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_terminal_orders_symbol ON terminal_orders (symbol);

-- Recent closed deals (position history) mirrored from the terminal.
CREATE TABLE IF NOT EXISTS terminal_history (
  deal_ticket      TEXT PRIMARY KEY,   -- closing deal ticket
  position_ticket  TEXT,
  symbol           TEXT NOT NULL,
  action           TEXT,               -- position side (BUY / SELL)
  lot              REAL,
  price            REAL,
  profit           REAL,
  swap             REAL,
  commission       REAL,
  comment          TEXT,
  closed_at        TEXT,               -- deal time
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_terminal_history_symbol_time
  ON terminal_history (symbol, closed_at DESC);

-- ----------------------------------------------------------------------------
--  Exness browser-watcher signals — the userscript / screen watcher posts the
--  latest Trading-Central card levels to POST /api/webhook. We keep the newest
--  card per symbol (returned by GET /api/sync so the EA can draw the lines) and
--  a permanent fingerprint ledger so the same card is never queued twice.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS exness_levels (
  symbol       TEXT PRIMARY KEY,   -- canonical base symbol (e.g. XAUUSD)
  direction    TEXT,               -- BUY / SELL
  pivot        REAL,
  r1           REAL,
  r2           REAL,
  r3           REAL,
  s1           REAL,
  s2           REAL,
  s3           REAL,
  fingerprint  TEXT,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS exness_seen (
  fingerprint  TEXT PRIMARY KEY,   -- stable card hash from the watcher
  symbol       TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_exness_seen_created ON exness_seen (created_at DESC);
