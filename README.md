# Nautilus — AI Photo Check for CX Teams

Standalone Nautilus site for Render: landing page, email-gated live demo,
customer accounts (signup/login), and a dashboard with usage + check history.
One npm dependency (`pg`); everything else is Node built-ins (Node 18+).

## What's here

- `server.js` — HTTP server: pages + JSON APIs.
- `lib/store.js` — storage layer. Postgres when `DATABASE_URL` is set,
  JSON file (`$DATA_DIR/store.json`) with the same interface when it is not
  (local dev/tests).
- `lib/auth.js` — scrypt password hashing, opaque session tokens.
- `public/index.html` — landing page (hero, problem, how it works,
  email-gated demo, CRM roadmap, economics, pricing, waitlist, FAQ).
- `public/login.html`, `public/signup.html`, `public/dashboard.html` —
  customer accounts and dashboard.
- `render.yaml` — Render Blueprint: free web service, health check `/api/health`.
- `package.json` — `npm start` runs `node server.js`.

## Accounts & dashboard

- `GET /signup` / `POST /api/auth/signup` `{ name, company, email, password }`
  — creates an account on the Starter plan (200 checks/month) and logs in.
  Passwords are hashed with scrypt; minimum 8 characters.
- `GET /login` / `POST /api/auth/login` `{ email, password }` — generic error
  on failure; rate-limited to 10 attempts per email+IP per 15 minutes.
- `POST /api/auth/logout` — clears the session.
- `GET /api/auth/me` — current user + usage, or 401.
- `GET /dashboard` / `GET /api/dashboard` — account info, usage this month
  vs plan limit, and the last 50 checks (verdict, risk, claim, date).
- Sessions are opaque tokens in an httpOnly, SameSite=Lax cookie (Secure on
  HTTPS), stored server-side as SHA-256 hashes, 30-day expiry.
- Logged-in `POST /api/analyze` counts toward the monthly limit, is saved to
  check history, and returns `usage`. Over the limit it returns 429 with a
  clear message. The anonymous email-gated demo flow is unchanged.
- Magic-link login is not built yet: it needs an email provider. The auth
  module is structured so it can be added (issue a single-use token, email
  the link, exchange it for a session).

## Other APIs

- `GET /api/health` — `{ ok, service, checkerConfigured, storage }`.
- `POST /api/unlock` `{ email }` — records a demo unlock (tagged
  `demo-unlock`, distinct from waitlist signups).
- `POST /api/waitlist` `{ email, name, company, teamSize, crm }` — records a
  waitlist signup; upgrades a demo unlock in place. Joining also unlocks the demo.
- `POST /api/analyze` `{ email, imageBase64, mimeType, claimContext }` —
  anonymous callers need an unlocked email; logged-in callers use their
  session. Calls the OpenAI Chat Completions vision API and returns structured
  JSON: verdict (`likely_real` / `likely_ai_generated` / `likely_ai_edited` /
  `uncertain`), risk score 0–100, text findings, claim-region assessment,
  evidence signals, areas to zoom, recommended next step, and a polite
  non-accusatory customer reply. Images capped at ~8MB; anonymous demo
  rate-limited to 10 checks/hour per email+IP. Without `OPENAI_API_KEY` it
  returns a clear 503 and no usage is counted.

## Environment variables

- `DATABASE_URL` — Render Postgres internal connection string. When set, all
  data (users, sessions, checks, unlocks, waitlist) lives in Postgres and
  tables are created on boot. When absent, the JSON file store is used.
- `OPENAI_API_KEY` (required for the checker) — set in Render, never
  committed. `render.yaml` declares it with `sync: false`. Currently unset on
  purpose: the checker stays unconfigured and everything stays free.
- `OPENAI_MODEL` — defaults to `gpt-4o-mini`.
- `PORT` — set by Render automatically.
- `DATA_DIR` — file-store location when `DATABASE_URL` is absent;
  defaults to `./data`.

## Data storage — read this

Production uses Render's free Postgres via `DATABASE_URL`.

**The free Render Postgres expires on 2027-01-29.** Before then, either
upgrade it to a paid instance or migrate (dump/restore) to another Postgres
(Neon/Supabase free tiers work — just swap `DATABASE_URL`). If it lapses,
accounts, sessions, checks, unlocks, and waitlist data are lost.

Without `DATABASE_URL`, data goes to `$DATA_DIR/store.json`. On Render's free
web tier that disk is ephemeral (wiped on deploy/restart), so the file store
is for local dev only. Signups are also console-logged
(`[nautilus] demo unlock: …`, `[nautilus] waitlist signup: …`,
`[nautilus] signup: …`).

## Deploy on Render

1. Push this folder to the GitHub repo (`CameronSanchezC/nautilus`); the
   service auto-deploys on commit.
2. `DATABASE_URL` is set on the web service (internal connection string from
   the free Postgres instance). `npm install` runs as the build command so
   `pg` is available.
3. Leave `OPENAI_API_KEY` unset until ready to pay per check; the site,
   accounts, and dashboard all work without it, and the checker returns a
   clear "not configured" message.

Free-tier notes: the web service sleeps after inactivity, so the first
request after idle takes ~30–60 seconds.

## Run locally

```bash
cd nautilus-render
npm install
npm start            # file store; open http://localhost:3000
# or, against Postgres:
DATABASE_URL=postgres://… OPENAI_API_KEY=sk-... npm start
```
