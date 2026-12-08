import type { CORS, Env } from "../_lib/types";
import {
  asBool,
  asNumber,
  fail,
  isAuthorized,
  ok,
  readJson,
  route,
  sqlNow,
} from "../_lib/http";
import { loadSettings, publicSettings } from "../_lib/settings";

function validateSettingsPatch(body: Record<string, unknown>): {
  patch: Record<string, string | number>;
  errors: string[];
} {
  const patch: Record<string, string | number> = {};
  const errors: string[] = [];

  const bool = (key: string) => {
    if (!(key in body)) return;
    const v = asBool(body[key]);
    if (v === null) errors.push(`${key} must be a boolean`);
    else patch[key] = v ? 1 : 0;
  };

  const num = (key: string, min: number, max: number) => {
    if (!(key in body)) return;
    const v = asNumber(body[key]);
    if (v === null || v < min || v > max) {
      errors.push(`${key} must be a number between ${min} and ${max}`);
    } else {
      patch[key] = v;
    }
  };

  const int = (key: string, min: number, max: number) => {
    if (!(key in body)) return;
    const v = asNumber(body[key]);
    if (v === null || !Number.isInteger(v) || v < min || v > max) {
      errors.push(`${key} must be an integer between ${min} and ${max}`);
    } else {
      patch[key] = v;
    }
  };

  bool("is_paused");
  bool("ai_filter_enabled");
  num("fixed_lot", 0.01, 100);
  num("risk_percent", 0.1, 10);
  num("min_rr_ratio", 0, 20);
  int("max_open_trades", 1, 50);

  if ("risk_mode" in body) {
    const mode = String(body.risk_mode ?? "").trim().toUpperCase();
    if (mode === "FIXED" || mode === "PERCENT") patch.risk_mode = mode;
    else errors.push('risk_mode must be "FIXED" or "PERCENT"');
  }

  if ("allowed_symbols" in body) {
    const raw = body.allowed_symbols;
    const list = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(",");
    const cleaned = list
      .map((s) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""))
      .filter(Boolean);
    patch.allowed_symbols = Array.from(new Set(cleaned)).join(",");
  }

  if ("symbol_suffix" in body) {
    const suffix = String(body.symbol_suffix ?? "").trim();
    if (suffix.length > 12) errors.push("symbol_suffix must be at most 12 characters");
    else patch.symbol_suffix = suffix;
  }

  return { patch, errors };
}

async function handleUpdateSettings(request: Request, env: Env, cors: CORS): Promise<Response> {
  if (!(await isAuthorized(request, env.DASHBOARD_PASSWORD))) {
    return fail(cors, 401, "UNAUTHORIZED", "Missing or invalid dashboard bearer token");
  }

  const parsed = await readJson<unknown>(request);
  if (!parsed.ok) return fail(cors, 400, "INVALID_BODY", parsed.error);
  if (!parsed.data || typeof parsed.data !== "object" || Array.isArray(parsed.data)) {
    return fail(cors, 400, "INVALID_BODY", "Body must be a JSON object");
  }

  const { patch, errors } = validateSettingsPatch(parsed.data as Record<string, unknown>);
  if (errors.length > 0) return fail(cors, 400, "VALIDATION_ERROR", errors.join("; "), errors);

  const columns = Object.keys(patch);
  if (columns.length === 0) {
    return fail(cors, 400, "VALIDATION_ERROR", "No updatable fields were provided");
  }

  // Column names come from a fixed whitelist above, so interpolation is safe.
  await env.DB.prepare(
    `UPDATE settings SET ${columns.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = 1`,
  )
    .bind(...columns.map((c) => patch[c]), sqlNow())
    .run();

  const settings = await loadSettings(env);
  console.log(JSON.stringify({ event: "settings_updated", fields: columns }));

  return ok(cors, { settings: publicSettings(settings), updated_fields: columns });
}

export const onRequest = route("POST", handleUpdateSettings);
