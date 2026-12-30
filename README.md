# Nautilus — AI Photo Check for CX Teams

Standalone version of the Nautilus landing page + live demo checker, built to deploy on Render. Zero npm dependencies — Node built-ins only (Node 18+).

## What's here

- `server.js` — HTTP server: serves the page and the JSON APIs.
- `public/index.html` — the single-page site (hero, problem, how it works, email-gated demo, pricing, savings calculator, CRM roadmap, FAQ, waitlist).
- `render.yaml` — Render Blueprint: free web service, health check at `/api/health`.
- `package.json` — `npm start` runs `node server.js`.

## APIs

- `GET /api/health` — `{ ok, service, checkerConfigured }`.
- `POST /api/unlock` `{ email }` — validates and records a demo unlock (tagged `demo-unlock`, distinct from waitlist signups).
- `POST /api/waitlist` `{ email, crm }` — records a waitlist signup; upgrades a demo unlock in place. Joining also unlocks the demo.
- `POST /api/analyze` `{ email, imageBase64, mimeType, claimContext }` — requires an unlocked email, calls the OpenAI Chat Completions vision API, returns structured JSON: verdict (`likely_real` / `likely_ai_generated` / `likely_ai_edited` / `uncertain`), risk score 0–100, text findings, claim-region assessment, evidence signals, areas to zoom, recommended next step, and a polite non-accusatory customer reply. Images capped at ~8MB; rate-limited to 10 checks/hour per email+IP. Without `OPENAI_API_KEY` it returns a clear 503.

## Environment variables

- `OPENAI_API_KEY` (required for the checker) — set in Render, never committed. `render.yaml` declares it with `sync: false`, so Render prompts for it on Blueprint deploy.
- `OPENAI_MODEL` — defaults to `gpt-4o-mini`.
- `PORT` — set by Render automatically.
- `DATA_DIR` — where `store.json` (unlocks + waitlist) lives; defaults to `./data`.

## Deploy on Render

1. Push this folder to a GitHub repo (e.g. `nautilus`).
2. In Render: **New → Blueprint**, connect the repo. Render reads `render.yaml`.
3. When prompted, enter `OPENAI_API_KEY` (create one at platform.openai.com → API keys; add a small amount of credit — each check costs roughly a fraction of a cent to a few cents depending on model).
4. Deploy. The service gets a `https://nautilus-….onrender.com` URL. Add a custom domain later under the service's Settings if wanted.

Free-tier notes: the service sleeps after inactivity, so the first request after idle takes ~30–60 seconds. Upgrade the plan to keep it always on.

## Data storage — read this

Unlocks and waitlist signups are appended to a JSON file (`$DATA_DIR/store.json`) **and** logged to the console (`[nautilus] demo unlock: …`, `[nautilus] waitlist signup: …`).

**Render's free-tier disk is ephemeral**: the JSON file is wiped on every deploy and restart. The console logs are the durable record for now (Render dashboard → service → Logs). Before real traffic, move storage to Postgres (Render Postgres free tier or Neon/Supabase) — the store shape is just `{ unlocks: [], waitlist: [] }`, so the migration is small.

## Run locally

```bash
cd nautilus-render
OPENAI_API_KEY=sk-... npm start   # key optional; without it /api/analyze returns 503
# open http://localhost:3000
```
