import type { CORS, Env } from "../_lib/types";
import { route, ok } from "../_lib/http";

async function handleHealth(_request: Request, env: Env, cors: CORS): Promise<Response> {
  let dbOk = false;
  let dbError: string | null = null;
  try {
    const row = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
    dbOk = row?.ok === 1;
  } catch (err) {
    dbError = err instanceof Error ? err.message : String(err);
  }

  return ok(cors, {
    status: dbOk ? "healthy" : "degraded",
    d1_connected: dbOk,
    d1_error: dbError,
    environment: env.ENVIRONMENT ?? "production",
    gemini_configured: Boolean(env.GEMINI_API_KEY),
    webhook_secret_configured: Boolean(env.WEBHOOK_SECRET),
    dashboard_password_configured: Boolean(env.DASHBOARD_PASSWORD),
    server_time: new Date().toISOString(),
  });
}

export const onRequest = route("GET", handleHealth);
