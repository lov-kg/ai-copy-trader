import type { CORS, Env, PagesContext } from "./types";
import { MAX_BODY_BYTES } from "./types";

const BASE_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/** UTC timestamp in SQLite's canonical "YYYY-MM-DD HH:MM:SS" form. */
export function sqlNow(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

export function buildCors(request: Request, env: Env): CORS {
  const origin = request.headers.get("Origin") ?? "";
  const configured = (env.ALLOWED_ORIGINS ?? "*")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let allowOrigin = "*";
  if (!configured.includes("*")) {
    allowOrigin = origin && configured.includes(origin) ? origin : (configured[0] ?? "null");
  }

  return {
    "access-control-allow-origin": allowOrigin,
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

export function sendJson(
  cors: CORS,
  body: unknown,
  status = 200,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, ...cors, ...extra },
  });
}

export function ok(cors: CORS, data: Record<string, unknown> = {}, status = 200): Response {
  return sendJson(cors, { ok: true, ...data }, status);
}

export function fail(
  cors: CORS,
  status: number,
  code: string,
  message: string,
  details?: unknown,
): Response {
  return sendJson(
    cors,
    { ok: false, error: { code, message, ...(details === undefined ? {} : { details }) } },
    status,
  );
}

export async function readJson<T = unknown>(
  request: Request,
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  const raw = await request.text();
  if (!raw.trim()) return { ok: false, error: "Request body is empty" };
  if (raw.length > MAX_BODY_BYTES) return { ok: false, error: "Request body is too large" };
  try {
    return { ok: true, data: JSON.parse(raw) as T };
  } catch {
    return { ok: false, error: "Request body is not valid JSON" };
  }
}

export function asNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const cleaned = value.replace(/,/g, "").replace(/[^0-9.+\-eE]/g, "");
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function asInt(value: unknown): number | null {
  const n = asNumber(value);
  return n === null ? null : Math.trunc(n);
}

export function asBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (["true", "1", "yes", "on", "y"].includes(s)) return true;
    if (["false", "0", "no", "off", "n"].includes(s)) return false;
  }
  return null;
}

export function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

export function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Constant-time-ish comparison: hash both sides first so the comparison always
 * runs over 64 bytes regardless of the caller's token length.
 */
export async function isAuthorized(
  request: Request,
  expected: string | undefined,
): Promise<boolean> {
  if (!expected) return false;
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;

  const [given, want] = await Promise.all([sha256Hex(match[1].trim()), sha256Hex(expected)]);
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

export type RouteHandler = (
  request: Request,
  env: Env,
  cors: CORS,
) => Promise<Response>;

/**
 * Wraps a Pages Function: same-origin CORS preflight, method check, and the
 * global error envelope the old Worker router produced.
 */
export function route(method: "GET" | "POST", handler: RouteHandler) {
  return async (context: PagesContext<Env>): Promise<Response> => {
    const cors = buildCors(context.request, context.env);
    const requestMethod = context.request.method.toUpperCase();

    if (requestMethod === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (requestMethod !== method) {
      return fail(
        cors,
        405,
        "METHOD_NOT_ALLOWED",
        `Use ${method} for ${new URL(context.request.url).pathname}`,
      );
    }

    try {
      return await handler(context.request, context.env, cors);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          event: "unhandled_error",
          method: requestMethod,
          path: new URL(context.request.url).pathname,
          message,
          stack: err instanceof Error ? err.stack : undefined,
        }),
      );
      return fail(cors, 500, "INTERNAL_ERROR", "Unexpected server error", message);
    }
  };
}
