import type { CORS, Env, Intent, TradeAction } from "../_lib/types";
import { MAX_TEXT_LENGTH } from "../_lib/types";
import { fail, isAuthorized, ok, readJson, route, firstString } from "../_lib/http";
import { loadSettings, resolveSymbol } from "../_lib/settings";
import {
  exnessFingerprint,
  exnessTradeLevels,
  intentFromJson,
  mergeIntent,
  parseExnessLevels,
  parseLooseText,
  publicIntent,
} from "../_lib/parser";
import { geminiInterpret } from "../_lib/gemini";
import {
  exnessFingerprintSeen,
  insertSignal,
  insertTrade,
  rememberExnessFingerprint,
  saveExnessLevels,
  screenIntent,
} from "../_lib/store";

/** Command dedupe key for an Exness card (also detected by the EA via "EXNESS:"). */
function exnessMasterKey(fingerprint: string): string {
  const clean = fingerprint.trim().replace(/\s+/g, "").slice(0, 72);
  return `EXNESS:${clean}`;
}

/**
 * Browser-watcher signals bypass Gemini and the free-text parser: the card is
 * already structured, so we can queue it with zero AI latency and only the
 * deterministic risk checks + fingerprint dedupe in between.
 */
async function handleExnessSignal(
  flat: Record<string, unknown>,
  env: Env,
  cors: CORS,
): Promise<Response> {
  const settings = await loadSettings(env);
  const levels = parseExnessLevels(flat);

  const symbolRaw = firstString(flat.symbol, flat.pair, flat.instrument);
  if (!symbolRaw) return fail(cors, 400, "MISSING_SYMBOL", "symbol is required");
  if (!levels.direction) {
    return fail(cors, 400, "MISSING_DIRECTION", "direction must be BUY or SELL");
  }

  const resolved = resolveSymbol(symbolRaw, settings);
  if (!resolved.base) {
    return fail(cors, 400, "UNRESOLVED_SYMBOL", `Unrecognised instrument "${symbolRaw}"`);
  }
  const base = resolved.base;
  const direction = levels.direction;
  const fingerprint = exnessFingerprint(levels, base);

  // Always refresh the newest card levels for the EA, even on duplicates.
  await saveExnessLevels(env, {
    symbol: base,
    direction,
    pivot: levels.pivot,
    r1: levels.r1,
    r2: levels.r2,
    r3: levels.r3,
    s1: levels.s1,
    s2: levels.s2,
    s3: levels.s3,
    fingerprint,
  });

  if (await exnessFingerprintSeen(env, fingerprint)) {
    return ok(cors, {
      accepted: false,
      decision: "duplicate",
      fingerprint,
      symbol: base,
      reason: "This Exness signal card was already queued",
      levels,
    });
  }

  const tradeLevels = exnessTradeLevels(levels);
  const intent: Intent = {
    action: direction,
    symbol: base,
    entry: null,
    sl: tradeLevels.sl,
    tp: tradeLevels.tp,
    ticket: null,
    confidence: 90,
    approved: true,
    reason: "Exness browser signal (Pivot=SL, R1/S1=TP)",
    source: "json",
  };

  const screening = await screenIntent(env, settings, intent);
  const reason = screening.approved
    ? "Approved: Exness browser signal"
    : screening.failures.join(" | ");

  const signalId = await insertSignal(env, {
    rawText: null,
    intent,
    approved: screening.approved,
    reason,
    confidence: intent.confidence,
  });

  if (!screening.approved) {
    await rememberExnessFingerprint(env, fingerprint, base);
    return ok(cors, {
      accepted: false,
      decision: screening.duplicate_trade_id !== null ? "duplicate" : "rejected",
      signal_id: signalId,
      fingerprint,
      symbol: base,
      reason,
      duplicate_of: screening.duplicate_trade_id,
      checks_failed: screening.failures,
      warnings: screening.warnings,
      intent: publicIntent(intent),
      levels,
    });
  }

  const brokerSymbol = screening.broker_symbol;
  if (!brokerSymbol) {
    return fail(cors, 400, "UNRESOLVED_SYMBOL", "Cannot resolve the broker instrument");
  }

  const lot = settings.risk_mode === "FIXED" ? settings.fixed_lot : null;

  let tradeId: number;
  try {
    tradeId = await insertTrade(env, {
      signalId,
      masterTicket: exnessMasterKey(fingerprint),
      symbol: brokerSymbol,
      action: intent.action as TradeAction,
      entry: null,
      sl: intent.sl,
      tp: intent.tp,
      lot,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(message)) {
      await rememberExnessFingerprint(env, fingerprint, base);
      return ok(cors, {
        accepted: false,
        decision: "duplicate",
        signal_id: signalId,
        fingerprint,
        symbol: base,
        reason: "Signal is already live in the command queue",
        intent: publicIntent(intent),
        levels,
      });
    }
    throw err;
  }

  await rememberExnessFingerprint(env, fingerprint, base);

  console.log(
    JSON.stringify({
      event: "exness_trade_queued",
      trade_id: tradeId,
      signal_id: signalId,
      action: intent.action,
      symbol: brokerSymbol,
      fingerprint,
    }),
  );

  return ok(
    cors,
    {
      accepted: true,
      decision: "queued",
      signal_id: signalId,
      trade_id: tradeId,
      fingerprint,
      symbol: base,
      rr: screening.rr,
      warnings: screening.warnings,
      intent: publicIntent(intent),
      levels,
    },
    201,
  );
}

async function handleWebhook(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.WEBHOOK_SECRET))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid webhook bearer token");
  }

  const parsed = await readJson<unknown>(request);
  if (!parsed.ok) return fail(cors, 400, "INVALID_BODY", parsed.error);

  const payload = parsed.data;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return fail(cors, 400, "INVALID_BODY", "Body must be a JSON object");
  }

  // Accept both flat payloads and { "signal": { ... } } envelopes.
  const root = payload as Record<string, unknown>;
  const flat: Record<string, unknown> =
    root.signal && typeof root.signal === "object" && !Array.isArray(root.signal)
      ? {
          ...(root.signal as Record<string, unknown>),
          text: root.text,
          message: root.message,
        }
      : root;

  const rawText = firstString(flat.text, flat.message, flat.raw_text);
  const hasStructured = flat.action !== undefined || flat.symbol !== undefined;

  // Exness browser-watcher payloads are handled on a zero-AI, fingerprint-
  // deduped path so a new card is queued the moment the page renders it.
  const source = (firstString(flat.source, root.source) ?? "").toLowerCase();
  const isExness =
    source === "exness_browser" ||
    (flat.pivot !== undefined &&
      (flat.direction !== undefined || flat.fingerprint !== undefined));
  if (isExness) return handleExnessSignal(flat, env, cors);

  if (!rawText && !hasStructured) {
    return fail(
      cors,
      400,
      "INVALID_BODY",
      "Provide { text } or { action, symbol, entry, sl, tp, ticket }",
    );
  }
  if (rawText && rawText.length > MAX_TEXT_LENGTH) {
    return fail(cors, 413, "TEXT_TOO_LONG", `Signal text exceeds ${MAX_TEXT_LENGTH} characters`);
  }

  const settings = await loadSettings(env);

  let intent: Intent = hasStructured ? intentFromJson(flat) : parseLooseText(rawText ?? "");
  const isOrder = intent.action === "BUY" || intent.action === "SELL";

  // Gemini is needed to parse free text, and to screen every order when the AI filter is on.
  // While paused we skip the API call entirely: the signal is logged but can never trade,
  // so there is no reason to spend free-tier Gemini quota on it.
  const shouldRunAi =
    settings.is_paused === 0 &&
    (Boolean(rawText) || (settings.ai_filter_enabled === 1 && isOrder));
  const warnings: string[] = [];
  let aiFailure: string | null = null;

  if (shouldRunAi) {
    const ai = await geminiInterpret(env, {
      text: rawText ?? undefined,
      structured: hasStructured ? flat : undefined,
      settings,
    });

    if (ai.intent) {
      intent = mergeIntent(intent, ai.intent);
    } else {
      aiFailure = ai.error ?? "Gemini unavailable";
      warnings.push(aiFailure);
    }
  }

  // Fail closed: if the AI filter is enabled for orders but Gemini is down, do not trade.
  if (aiFailure && settings.ai_filter_enabled === 1 && isOrder) {
    intent.approved = false;
    intent.reason = `AI filter unavailable (${aiFailure})`;
  }

  const screening = await screenIntent(env, settings, intent);
  screening.warnings.unshift(...warnings);

  // Echo the canonical ticker (GOLD -> XAUUSD) in the audit log and the API reply.
  if (screening.base_symbol) intent.symbol = screening.base_symbol;

  const reason = screening.approved
    ? screening.warnings.length
      ? `Approved with notes: ${screening.warnings.join("; ")}`
      : "Approved: all risk checks passed"
    : screening.failures.join(" | ");

  const signalId = await insertSignal(env, {
    rawText,
    intent,
    approved: screening.approved,
    reason,
    confidence: intent.confidence,
  });

  if (!screening.approved) {
    return ok(cors, {
      accepted: false,
      decision: screening.duplicate_trade_id !== null ? "duplicate" : "rejected",
      signal_id: signalId,
      reason,
      duplicate_of: screening.duplicate_trade_id,
      checks_failed: screening.failures,
      warnings: screening.warnings,
      intent: publicIntent(intent),
    });
  }

  // screening already resolved (and verified) the exact broker symbol,
  // including the live-position lookup for CLOSE / MODIFY commands.
  const brokerSymbol = screening.broker_symbol;
  if (!brokerSymbol) {
    return fail(
      cors,
      400,
      "UNRESOLVED_SYMBOL",
      "Cannot resolve the instrument for this command. Send a symbol or a known ticket.",
    );
  }

  const lot = settings.risk_mode === "FIXED" ? settings.fixed_lot : null;

  let tradeId: number;
  try {
    tradeId = await insertTrade(env, {
      signalId,
      masterTicket: intent.ticket,
      symbol: brokerSymbol,
      action: intent.action as TradeAction,
      entry: intent.entry,
      sl: intent.sl,
      tp: intent.tp,
      lot,
    });
  } catch (err) {
    // Unique partial index = concurrent duplicate webhook delivery.
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(message)) {
      return ok(cors, {
        accepted: false,
        decision: "duplicate",
        signal_id: signalId,
        reason: `Trade with master ticket ${intent.ticket} is already live`,
      });
    }
    throw err;
  }

  console.log(
    JSON.stringify({
      event: "trade_queued",
      trade_id: tradeId,
      signal_id: signalId,
      action: intent.action,
      symbol: brokerSymbol,
      rr: screening.rr,
      confidence: intent.confidence,
    }),
  );

  return ok(
    cors,
    {
      accepted: true,
      decision: "queued",
      signal_id: signalId,
      trade_id: tradeId,
      rr: screening.rr,
      warnings: screening.warnings,
      intent: publicIntent(intent),
    },
    201,
  );
}

export const onRequest = route("POST", handleWebhook);
