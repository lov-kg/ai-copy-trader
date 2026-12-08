# AI Copy-Trader — one Cloudflare Pages deployment

This folder is the whole product: a static Next.js dashboard exported to `out/` **plus** the
backend running as Cloudflare Pages Functions with D1. There is no separate Worker.

```
web-dashboard/
├─ functions/                  # Cloudflare Pages Functions (backend)
│  ├─ _lib/                    # shared, not routed (underscore prefix)
│  │  ├─ gemini.ts             # Gemini prompt / schema / REST call
│  │  ├─ http.ts               # CORS, bearer auth, JSON helpers, route()
│  │  ├─ parser.ts             # deterministic signal parser + intent merge
│  │  ├─ settings.ts           # settings access, symbol aliases / resolution
│  │  ├─ store.ts              # D1 queries + risk engine
│  │  └─ types.ts              # D1/Env structural types
│  └─ api/
│     ├─ dashboard.ts          # GET  /api/dashboard
│     ├─ health.ts             # GET  /api/health
│     ├─ settings.ts           # POST /api/settings
│     ├─ sync.ts               # GET  /api/sync
│     ├─ sync/ack.ts           # POST /api/sync/ack
│     └─ webhook.ts            # POST /api/webhook
├─ schema.sql                  # D1 schema (copied from worker/schema.sql)
├─ src/                        # Next.js App Router UI (static export)
│  ├─ app/{globals.css,layout.tsx,page.tsx}
│  ├─ components/Dashboard.tsx
│  └─ lib/{api.ts,storage.ts}
├─ next.config.mjs             # output: 'export'
├─ package.json
└─ README.md
```

The UI only ever calls same-origin relative paths (`/api/dashboard`, `/api/settings`,
`/api/webhook`), so there is no URL to configure.

## Routes

| Method | Path            | Auth header                        | Purpose |
| ------ | --------------- | ---------------------------------- | ------- |
| GET    | `/api/health`   | none                               | Liveness + D1/Gemini/config checks |
| POST   | `/api/webhook`  | `Bearer WEBHOOK_SECRET`            | Ingest a Telegram/TradingView/EA signal |
| GET    | `/api/sync`     | `Bearer WEBHOOK_SECRET`            | MT5 EA pending command queue + settings |
| POST   | `/api/sync/ack` | `Bearer WEBHOOK_SECRET`            | MT5 EA reports fill / close |
| GET    | `/api/dashboard`| `Bearer DASHBOARD_PASSWORD`        | Dashboard snapshot (settings, stats, signals, trades) |
| POST   | `/api/settings` | `Bearer DASHBOARD_PASSWORD`        | Update settings / pause kill switch |

All responses use the original Worker envelope (`{ ok: true, ... }` or
`{ ok: false, error: { code, message, details? } }`). Bearer tokens are compared
timing-safely (SHA-256 + constant-time byte compare).

## 1. Create the D1 database

```bash
cd web-dashboard
npx wrangler d1 create ai-copy-trader-db
```

Copy the returned `database_id`. Apply the schema:

```bash
npx wrangler d1 execute ai-copy-trader-db --remote --file ./schema.sql
```

(`--file ./schema.sql` is idempotent and safe to re-run.)

## 2. Create the Pages project

1. Push this repo to GitHub.
2. Cloudflare dashboard → **Workers & Pages → Create → Pages → Connect to Git**.
3. Build settings:

   | Setting | Value |
   | ------- | ----- |
   | Framework preset | `Next.js (Static HTML Export)` |
   | Build command | `npm run build` |
   | Build output directory | `out` |
   | Root directory | `web-dashboard` (only if the repo contains other folders) |
   | Environment variable | `NODE_VERSION=22` |

4. **Settings → Functions → D1 database bindings** → add binding:
   - **Variable name:** `DB`
   - **D1 database:** `ai-copy-trader-db`
   - Add it to both **Production** and **Preview**.

5. **Settings → Environment variables / Secrets** (Production and Preview):
   - `WEBHOOK_SECRET` — machine secret used by the webhook producer and the MT5 EA.
   - `DASHBOARD_PASSWORD` — the password you type into the dashboard.
   - `GEMINI_API_KEY` — Google AI Studio key.
   - Optional: `GEMINI_MODEL` (default `gemini-3.5-flash-lite`), `GEMINI_BASE_URL`,
     `ALLOWED_ORIGINS` (default `*`; same-origin deployment does not need it),
     `ENVIRONMENT`.

6. **Deployments → Retry deployment** so the new binding and secrets are picked up.

Everything in `functions/` is compiled automatically; there is no separate Worker deploy.

## 3. First visit

- Open `https://<project>.pages.dev`.
- Enter the `DASHBOARD_PASSWORD`. It is stored in `localStorage` and sent only as a
  Bearer token to this same origin. Auto-unlocks on later visits; a 401 re-locks.
- Use **Secrets** in the header to store the separate `WEBHOOK_SECRET` used by the
  **Test Signal** simulator.

## 4. Point the MT5 EA and signal sources at Pages

Replace the old Worker base URL with the Pages domain everywhere:

- MT5 EA `WebhookBaseUrl` / server URL → `https://<project>.pages.dev`
  (then allow it in MT5 Tools → Options → Expert Advisors → WebRequest).
- EA endpoints stay `/api/sync` and `/api/sync/ack` with `Bearer WEBHOOK_SECRET`.
- Telegram/TradingView/other producers → `https://<project>.pages.dev/api/webhook`.

## Local development

```bash
npm install
npm run dev      # UI only; /api/* is not served by next dev
npm run build    # static export into ./out
```

To exercise the real Functions + D1 locally you need a temporary `wrangler.toml` in this
folder (do **not** commit it if its `database_id` is a placeholder):

```toml
name = "ai-copy-trader-pages"
pages_build_output_dir = "out"
compatibility_date = "2025-10-01"

[[d1_databases]]
binding = "DB"
database_name = "ai-copy-trader-db"
database_id = "local-dev"
```

Then:

```bash
npx wrangler d1 execute ai-copy-trader-db --local --file ./schema.sql
cp .dev.vars.example .dev.vars        # fill in the secrets
npx wrangler pages dev                # http://127.0.0.1:8787
```

If you keep `wrangler.toml` for local work, replace `database_id` with the real ID before
committing it, or Cloudflare Pages will try to use it for the deployed bindings.

## Notes

- `next.config.mjs` sets `output: 'export'`, `images.unoptimized`, `trailingSlash`, and
  `outputFileTracingRoot` (the parent repo also has a lockfile).
- The feed auto-refreshes with `GET /api/dashboard?limit=50` every 5 seconds. In-progress
  settings edits are preserved across refreshes.
- A static dashboard stores the password in browser `localStorage`; it is a private,
  single-operator console, not a multi-user auth system.
