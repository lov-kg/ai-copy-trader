import type { Intent, IntentAction, TradeAction } from "./types";
import { asNumber, escapeRegExp, firstString } from "./http";
import { SYMBOL_ALIASES } from "./settings";

const PRICE_PATTERN = String.raw`-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?`;

function extractPrice(text: string, labels: string[]): number | null {
  for (const label of labels) {
    const re = new RegExp(
      String.raw`\b${escapeRegExp(label)}\b\s*(?::|=|@|at)?\s*(${PRICE_PATTERN})`,
    );
    const m = re.exec(text);
    if (m) {
      const n = asNumber(m[1]);
      if (n !== null) return n;
    }
  }
  return null;
}

function extractAtPrice(text: string): number | null {
  const m = new RegExp(String.raw`(?:@|AT)\s*(${PRICE_PATTERN})`).exec(text);
  return m ? asNumber(m[1]) : null;
}

function detectSymbol(text: string): string | null {
  const tokens = text.split(/[^A-Z0-9]+/).filter((t) => t.length >= 2);

  for (const t of tokens) {
    if (SYMBOL_ALIASES[t]) return SYMBOL_ALIASES[t];
  }
  for (const t of tokens) {
    if (/^[A-Z]{6}$/.test(t)) return t; // EURUSD, XAUUSD, BTCUSD
    if (/^[A-Z]{3,5}(USD|EUR|JPY|GBP|AUD|NZD|CAD|CHF)$/.test(t)) return t; // USDJPY, USDCAD
    if (/^[A-Z]{2,4}\d{2,3}$/.test(t)) return t; // US30, NAS100, GER40
  }
  return null;
}

export function parseLooseText(text: string): Intent {
  const clean = text
    .replace(/[\u2018\u2019\u201B]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/[^\x20-\x7E\n\r]/g, " ")
    .toUpperCase();

  const actionMatch =
    /\b(CLOSE|CLOSING|EXIT|CANCEL|MODIFY|UPDATE|MOVE\s+SL|MOVE\s+STOP|BUY|LONG|SELL|SHORT)\b/.exec(
      clean,
    );

  let action: IntentAction = "NONE";
  if (actionMatch) {
    const token = actionMatch[1];
    if (/^(BUY|LONG)/.test(token)) action = "BUY";
    else if (/^(SELL|SHORT)/.test(token)) action = "SELL";
    else if (/^(CLOSE|EXIT|CANCEL)/.test(token)) action = "CLOSE";
    else action = "MODIFY";
  }

  const symbol = detectSymbol(clean);
  const entry =
    extractPrice(clean, ["ENTRY", "ENTRY PRICE", "PRICE"]) ?? extractAtPrice(clean);
  const sl = extractPrice(clean, ["SL", "STOP LOSS", "STOPLOSS", "STOP"]);
  const tp = extractPrice(clean, ["TP1", "TP", "TAKE PROFIT", "TAKEPROFIT", "TARGET"]);

  const ticketMatch = /\b(?:TICKET|ORDER|POSITION)\s*[:#]?\s*(\d{4,})/.exec(clean);
  const ticket = ticketMatch ? ticketMatch[1] : null;

  const actionable = action !== "NONE";
  const complete =
    actionable &&
    symbol !== null &&
    (action === "CLOSE" || action === "MODIFY" || sl !== null);

  return {
    action,
    symbol,
    entry,
    sl,
    tp,
    ticket,
    confidence: complete ? 60 : actionable ? 40 : 0,
    approved: actionable && (symbol !== null || ticket !== null),
    reason: "Parsed by the local deterministic parser (Gemini not used)",
    source: "regex",
  };
}

export function intentFromJson(payload: Record<string, unknown>): Intent {
  const rawAction = String(payload.action ?? "").trim().toUpperCase();
  const action: IntentAction = (["BUY", "SELL", "CLOSE", "MODIFY"] as string[]).includes(
    rawAction,
  )
    ? (rawAction as TradeAction)
    : "NONE";

  return {
    action,
    symbol: firstString(payload.symbol, payload.pair, payload.instrument),
    entry: asNumber(payload.entry ?? payload.price ?? payload.entry_price),
    sl: asNumber(payload.sl ?? payload.stop ?? payload.stop_loss),
    tp: asNumber(payload.tp ?? payload.target ?? payload.take_profit),
    ticket:
      payload.ticket !== undefined && payload.ticket !== null
        ? String(payload.ticket).trim()
        : null,
    confidence: asNumber(payload.confidence) ?? 100,
    approved: true, // a structured payload is trusted until the risk engine says otherwise
    reason: "Structured webhook payload",
    source: "json",
  };
}

/**
 * Structured payloads keep their explicit trade parameters (they came from the
 * master terminal), while the AI contributes the verdict/confidence/reason.
 * For free text the AI wins, falling back to the regex parser for null fields.
 */
export function mergeIntent(base: Intent, ai: Intent): Intent {
  const structured = base.source === "json";

  const choose = (a: number | null, b: number | null): number | null =>
    structured ? (a ?? b) : (b ?? a);

  let action: IntentAction;
  if (structured && base.action !== "NONE") action = base.action;
  else if (ai.action !== "NONE") action = ai.action;
  else action = base.action;

  return {
    action,
    symbol: structured ? (base.symbol ?? ai.symbol) : (ai.symbol ?? base.symbol),
    entry: choose(base.entry, ai.entry),
    sl: choose(base.sl, ai.sl),
    tp: choose(base.tp, ai.tp),
    ticket: base.ticket ?? ai.ticket,
    // Gemini's confidence is a real assessment; keep the payload/regex value only
    // when the model did not return a usable score.
    confidence: ai.confidence > 0 ? ai.confidence : base.confidence,
    approved: ai.approved,
    reason: ai.reason || base.reason,
    source: structured ? "json" : "gemini",
  };
}

export function computeRR(
  entry: number | null,
  sl: number | null,
  tp: number | null,
  action: IntentAction,
): number | null {
  if (entry === null || sl === null || tp === null) return null;
  if (action !== "BUY" && action !== "SELL") return null;
  const risk = Math.abs(entry - sl);
  const reward = Math.abs(tp - entry);
  if (risk <= 0 || reward <= 0) return null;
  return Math.round((reward / risk) * 100) / 100;
}

export function publicIntent(intent: Intent) {
  return {
    action: intent.action,
    symbol: intent.symbol,
    entry: intent.entry,
    sl: intent.sl,
    tp: intent.tp,
    ticket: intent.ticket,
    confidence: intent.confidence,
    approved: intent.approved,
    reason: intent.reason,
    source: intent.source,
  };
}
