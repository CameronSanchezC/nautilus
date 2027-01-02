# Nautilus: AI Photo Scan for CX Teams

Standalone Nautilus site for Render: landing page, email-gated live demo,
customer accounts (signup/login), a dashboard with usage + scan history,
and Stripe subscription billing.
One npm dependency (`pg`); everything else is Node built-ins (Node 18+).

## What's here

- `server.js`: HTTP server: pages + JSON APIs.
- `lib/store.js`: storage layer. Postgres when `DATABASE_URL` is set,
  JSON file (`$DATA_DIR/store.json`) with the same interface when it is not
  (local dev/tests).
- `lib/auth.js`: scrypt password hashing, opaque session tokens.
- `lib/totp.js` + `lib/qr.js`: TOTP two-factor authentication
- `lib/email-2fa.js`: email-code two-factor authentication
  (RFC 6238) and the local QR encoder for the setup screen, so the
  setup secret never goes to a third-party QR image service.
- `lib/stripe.js`: Stripe billing without the SDK: form-encoded API calls,
  plan/price resolution, webhook signature verification.
- `lib/email.js`: transactional email without an SDK: Google Workspace
  SMTP (app password, STARTTLS) or Resend, plus welcome, verification,
  password reset, email changed, billing, and demo-result templates.
  Unconfigured sends are logged as skipped and never break the calling
  flow. The admin Email section previews every template from the same
  catalog the server sends from.
- `lib/image-fetch.js`: SSRF-guarded server-side image fetching for the
  public API (https only, public IPs only, pinned connections, size/time/
  content-type caps).
- `public/index.html`: landing page (hero, problem, how it works,
  email-gated demo, CRM integrations, economics, pricing, waitlist, FAQ).
- `public/login.html`, `public/signup.html`, `public/dashboard.html`,
  `public/forgot-password.html`, `public/verify-email.html`,
  `public/reset-password.html`: customer accounts and dashboard.
- `render.yaml`: Render Blueprint: Starter web service, health scan `/api/health` (readiness: migrations complete and database answering).
- `package.json`: `npm start` runs `node server.js`.

## Accounts & dashboard

- `GET /signup` / `POST /api/auth/signup` `{ name, company, email, password }`: creates an account on the Free plan (20 scans/month) and logs in.
  Work email only: personal domains (Gmail, Yahoo, Outlook, iCloud,
  and similar) are rejected for signup, demo unlock, and team
  invites; existing accounts can still log in. Copy offers a
  small-business exception: contact support@nautiluscx.com for
  manual setup.
  Paid plans: Starter $49/mo (1,000 scans), Growth $149/mo (5,000 scans),
  Scale is custom per customer, assigned by the admin (see Billing). Free is dashboard scans only: API keys, the
  Gorgias connection, and `/api/v1/*` return 403 `upgrade_required` on
  Free, including the site admin's own account. Revoking a
  key and disconnecting Gorgias stay allowed on Free for cleanup.
  Custom reply drafts are paid only too: `POST
  /api/account/reply-settings` `{ voice, policy, signOff }` saves the
  account's voice (300 chars), policy (1,000), and sign-off (200) on
  the owner row, shared by the team and editable by owner/admins.
  Paid scans (dashboard, API, Gorgias) shape `customerReply` with
  them, with the sign-off appended if the model leaves it out; Free
  and demo keep the standard draft, and saved settings stop applying
  on downgrade. Settings never move the verdict or evidence, and
  replies stay non-accusatory whatever the settings say.
  Money saved estimate: Profile has an optional average
  refund/replacement cost (`POST /api/account/savings`
  `{ avgReplacementCost }`, $1-$100,000, null or blank clears it;
  owner/admins edit, members view, stored on the owner row). No
  default: until it is set, no savings figure shows anywhere. Once
  set, Home shows estimated saved this month and all time
  (flagged likely AI-edited/AI-generated team scans times the
  average, training excluded), flagged history detail and CSV
  carry `estimatedSaved` / `estimated_saved`, and API/Gorgias
  notes add an estimated-saved line. It is an estimate; the team
  still makes the final call.
  Passwords are hashed with scrypt; minimum 8 characters.
- `GET /login` / `POST /api/auth/login` `{ email, password }`: generic error
  on failure; rate-limited to 10 attempts per email+IP per 15 minutes.
  When two-factor authentication is on, a correct password returns
  `{ twoFactorRequired: true, twoFactorMethods, emailCodeSent }` plus
  a 10-minute httpOnly challenge cookie instead of a session;
  `POST /api/auth/login/2fa` `{ code }` finishes login with a 6-digit
  authenticator code, a 6-digit email code, or a single-use recovery
  code. Five wrong codes kill the challenge. Email-only accounts are
  emailed a code right away; accounts with both methods can request
  one with `POST /api/auth/login/2fa/email` (challenge cookie
  required, 60-second resend cooldown, challenge extended to match
  the fresh code).
- Two-factor authentication (required for every account: Free,
  paid, Scale, team seats, and the site admin; per login user, team
  seats have their own). Two methods, either or both: authenticator
  app and email codes. An account with no method on gets a
  setup-only session: `GET /two-factor-setup` (choose a method,
  confirm, save recovery codes, then continue to the dashboard or
  admin), the 2FA setup endpoints, minimal `GET /api/auth/me`
  status (`twoFactorSetupRequired: true`), and logout. Every other
  session API returns 403 `two_factor_setup_required`, and
  `/dashboard` and `/admin` redirect to setup. Existing sessions
  are kept, not logged out. API keys and Gorgias machine endpoints
  are not human logins and keep working. New signups and team
  invite accepts land on setup before the dashboard. Turning off
  the last method is blocked (409 `two_factor_required`); turning
  off one of two still works. Setup also lives in the dashboard
  Settings. Authenticator:
  `POST /api/account/2fa/setup` `{ password }` returns a one-time
  setup secret, otpauth URL, and QR SVG (pending setup expires in
  10 minutes); `POST /api/account/2fa/enable` `{ code }` confirms
  the first code and turns it on; `POST /api/account/2fa/disable`
  `{ password, code }` turns the authenticator off only. Email
  codes: `POST /api/account/2fa/email/setup` `{ password }` emails
  a setup code to the account address and
  `POST /api/account/2fa/email/enable` `{ code }` turns email codes
  on only once that code comes back;
  `POST /api/account/2fa/email/disable` `{ password }` or `{ code }`
  turns email codes off only; `POST /api/account/2fa/email/code`
  `{ password }` emails a code that can prove a sensitive change.
  `POST /api/account/2fa/recovery-codes` `{ password, code }`
  replaces the recovery code set. Recovery codes (10, shown once)
  are shared across methods: the first method turned on issues the
  set. One method must stay on, so the set is never cleared by
  turning a method off. Authenticator codes
  accept one 30-second step of clock drift and cannot be replayed
  (the accepted counter is recorded). Email codes are 6 digits,
  crypto-random, single-use, expire in 10 minutes, die after 5
  wrong tries, resend at most every 60 seconds, and are
  rate-limited per account and IP; only an HMAC hash bound to the
  user and purpose (setup, login, change) is stored, and the code
  never appears in the email subject or logs. Turning a method on
  or off, and admin resets, send an account security notice email.
  Secrets are stored AES-256-GCM encrypted with a key derived from
  `INTEGRATION_SECRET_KEY` (falling back to `SESSION_SECRET`, then
  `OPENAI_API_KEY`); rotating that secret makes saved 2FA secrets
  unreadable, same as Gorgias keys. Recovery codes are stored only
  as SHA-256 hashes. `/api/auth/me` and `/api/dashboard` expose
  `twoFactorEnabled`, `totpEnabled`, `emailTwoFactorEnabled`,
  `twoFactorMethods`, and `recoveryCodesRemaining`, never a secret
  or code.
- Email flows: signup (and admin-created accounts) send a welcome email
  with a 24-hour verification link. `GET /verify-email?token=...` plus
  `POST /api/auth/verify-email` `{ token }` marks the address verified
  (single-use, hashed at rest); `POST /api/auth/resend-verification`
  (logged in) sends a fresh link, and the dashboard Settings
  shows verification status with a resend button. Login is not blocked
  while unverified. Accounts created before verification existed are
  treated as verified.
- `GET /forgot-password` / `POST /api/auth/forgot-password` `{ email }`:
  always returns the same generic message, and emails a single-use
  1-hour reset link when the account exists. The admin password-reset
  action emails the same link and still returns it once as a fallback.
- Self-serve email change (Settings > Profile > Change email):
  `POST /api/account/email-change` `{ newEmail, password, code }`
  confirms the password plus a current second factor, parks the new
  work email as pending (24 hours, hashed single-use token, 60-second
  resend cooldown), emails a confirmation link to the new inbox and a
  notice to the current one. The current email keeps working until
  `POST /api/account/email-change/confirm` `{ token }` from the
  `/confirm-email` page flips it: the new address is verified, other
  sessions, old reset/magic links, and live email codes are revoked
  (the confirming session stays signed in), email two-factor then
  sends to the new address, the Stripe customer email follows when
  this login owns billing, and both inboxes get a changed notice.
  `DELETE /api/account/email-change` cancels a pending change. Team
  seats change only their own login. Personal domains are rejected
  for the new address, like signup. When an admin changes a
  customer's login email instead, both inboxes get an email-changed
  notice, the new address must verify again, and reset links sent to
  the old address stop working.
- Billing emails: Stripe checkout/subscription activation, plan change,
  cancellation, payment failure, and successful invoice payment send a
  billing notice. Checkout and subscription-created events for the same
  purchase are deduped in memory.
- Demo result email: a finished anonymous demo scan queues a verdict
  email to the unlocked address with the risk score, summary, evidence,
  suggested next step, and a free signup nudge (20 scans a month). It
  is rate limited separately from demo scans: 2 verdict emails per
  recipient per rolling 24 hours and 50 globally by default
  (`DEMO_EMAIL_DAILY_LIMIT` / `DEMO_EMAIL_GLOBAL_DAILY_LIMIT`), so
  rotating IPs cannot spam one inbox. Like the demo scan cap, these
  hits are persisted in the store, so a deploy does not reset them. Logged-in dashboard scans do
  not get this email. The analyze response carries `demoEmail`
  (`queued`, `rateLimited`, `configured`) for anonymous calls.
- Notification alerts: customers control usage and scan-failure
  email toggles in the dashboard Settings
  (`POST /api/account/notifications` `{ usageEmail?, failureEmail? }`,
  booleans only). Admins have a separate pair in Admin, then
  Notifications (`POST /api/admin/notifications`, admin only): customer
  usage alerts and scan failure alerts. The two sets are stored
  separately, so an admin account can silence one without the other.
  Usage alerts email once at 80% and once at 100% of the monthly
  limit per counting period (an admin usage reset starts a fresh set).
  Failure alerts cover server-side dashboard, API, and Gorgias scan
  failures (never a bad photo or bad request) and throttle to once an
  hour per source; the admin copy is one per source per hour across
  all customers. Alert claims are persisted (`notification_events` in
  Postgres, `notificationEvents` in the file store), so deploys cannot
  re-send them, and sending never blocks or fails a scan. Account
  and billing emails always send and are not covered by these toggles.
- Every transactional send is recorded in an email log (`email_logs`
  in Postgres, `emailLogs` in the file store, newest 1,000 kept) with
  template, recipient, subject, provider, status
  (sent/skipped/failed), provider id, and error. Bodies and links are
  never logged, so reset and verification tokens stay out of the log.
- Team seats: paid accounts can invite teammates from the dashboard
  Team section. Free is owner only, with no team seats, including
  for the site admin's own account. A seat is its own login (own email, password, 2FA, and
  notification toggles) with a role on the account: owner (billing,
  plan, roles, team, integrations, scans), admin (invites and member
  removal, integrations, scans), or member (scans and shared
  history). The whole team shares the owner's plan, monthly scan
  limit and usage pool, scan history, API keys, and Gorgias
  connection; usage alerts go to the owner. Seat limits count the
  owner plus seats plus live pending invites: Free 1 (owner only),
  Starter 10,
  Growth 25, Scale 100. `GET /api/team` lists members (pending
  invites only for owners/admins); `POST /api/team/invites`
  `{ email, role }` (owner/admin) emails a 7-day single-use invite
  link and returns it as a fallback; `POST
  /api/team/invites/:id/resend` and `DELETE /api/team/invites/:id`
  manage pending invites; `POST /api/team/members/:id/role`
  `{ role }` is owner-only; `POST /api/team/members/:id/remove`
  (owner, or admin removing a member) and `POST /api/team/leave`
  turn the seat back into its own Free account. Accepting happens at
  `GET /accept-invite?token=<redacted> plus `GET /api/team/invite` and
  `POST /api/team/accept`: new emails create a verified seat account,
  existing accounts must log in as the invited email first and cannot
  join while they have their own team or paid plan. Members cannot
  change billing, company, API keys, or integrations (403). Suspending
  or deleting the owner locks out or deletes the whole team. Seats do
  not count as customers in admin totals, paid users, MRR, or plan mix.
- `POST /api/auth/logout`: clears the session.
- `GET /api/auth/me`: current user + usage, or 401.
- `GET /dashboard` / `GET /api/dashboard`: account info, usage this month
  vs plan limit, and the last 50 checks (verdict, risk, claim, date).
- `POST /api/account/profile` `{ name?, company? }`: the signed-in owner
  edits their own name and company from the dashboard Settings.
  The company name also sits at the sidebar bottom (logo or initials
  tile plus name and a gear); clicking it opens a small popup with
  Settings, Profile, Billing, Admin (site admins only),
  Night mode, and Log out. Empty company
  falls back to account name, then login email.
- `POST /api/account/company-logo` `{ image }` and
  `DELETE /api/account/company-logo`: owner and team admins upload,
  replace, or remove the company logo from Settings > Profile. The
  browser center-crops and resizes to at most 256px; the server
  re-validates raster only (PNG/JPEG/WebP, no SVG), magic bytes,
  square, at most 256px and 256KB, then stores the data URL on the
  owner row (`company_logo`) so the whole team sees it in the
  sidebar and profile. Members can view but not change it (403).
  `GET /api/account/company-logo` serves it to anyone signed in on
  the account; dashboard payloads carry only a versioned
  `companyLogoUrl`, never the image data. No logo means the
  initials tile.
  Profile fields show as plain text until Edit profile reveals the
  inputs; Cancel restores the saved values and Save locks them back
  to plain text.
  Name and company only through this endpoint (an email field in the
  body is ignored); the login email changes through the self-serve
  Change email flow below the profile. Partial updates
  are allowed; a present name must be non-empty, company may be cleared,
  values are trimmed with inner whitespace collapsed, and anything over
  120 characters is a 400. Unauthenticated is a 401.
- Sessions are opaque tokens in an httpOnly, SameSite=Lax cookie (Secure on
  HTTPS), stored server-side as SHA-256 hashes in Postgres, 30-day sliding
  expiry (activity renews it, like Shopify; only 30 days of inactivity logs
  you out). Deploys do not log anyone out: sessions are not in process
  memory, boot migrations run under an advisory lock so overlapping
  instances cannot race them, transient Postgres drops retry once on
  session reads/writes, SIGTERM drains in-flight requests, and the
  dashboard retries a deploy-switchover 502 instead of treating it as a
  logout (only a 401 goes to login). If `DATABASE_URL` ever goes missing
  on Render the app refuses to boot rather than fall back to the ephemeral
  file store, which a deploy would wipe; `ALLOW_EPHEMERAL_STORE=1`
  overrides that guard deliberately.
- Two hosts, one app: `nautiluscx.com` is the marketing site and
  `app.nautiluscx.com` is login, signup, dashboard, and admin. The
  session cookie is host-only (no `Domain`), so signing in on the app
  host does not sign you in on the marketing host, and the marketing
  page stays viewable while signed in (admin sidebar: View website).
  On the app host, `/` sends signed-in users to their dashboard (admins
  to `/admin`) and everyone else to `/login`. APIs stay reachable on
  both hosts, so the Stripe webhook, Gorgias, and public API origins
  do not change. Unknown hosts (localhost, the onrender URL) keep the
  legacy single-host behavior, including the signed-in homepage
  redirect and `/preview`.
  Cutover order: (1) add `app.nautiluscx.com` as a custom domain on the
  Render service, (2) add the GoDaddy CNAME `app` ->
  `nautilus-quqo.onrender.com`, (3) wait for the certificate and verify
  `https://app.nautiluscx.com/login` loads, (4) set
  `APP_SUBDOMAIN_LIVE=1` on Render. Until step 4, marketing-host
  account pages keep working and email/Stripe links keep pointing at
  `APP_URL`, so deploying the code first cannot strand anyone. After
  the flip, `nautiluscx.com/login` (and signup, dashboard, admin,
  forgot/reset/verify) redirect to the app host, and email and Stripe
  return links use `https://app.nautiluscx.com`. Everyone signs in
  once on the new host; old marketing-host cookies do not carry over.
- Logged-in `POST /api/analyze` counts toward the monthly limit, is saved to
  scan history, and returns `usage`. Over the limit it returns 429 with a
  clear message. The anonymous email-gated demo flow is unchanged.
- Dashboard navigation labels the landing section Home (the internal
  overview route and hash are unchanged). Settings opens with a
  company summary (logo or initials, company, email, plan) and compact
  rows with live status for Profile, Security, Notifications, Reply
  drafts, Billing, Team, and Integrations. Every customer Settings
  page uses the same compact grouped layout; Account no longer repeats
  plan, support, or scans blocks, and team seats get a quiet Leave
  team danger zone at the bottom.
- Billing: Settings > Billing shows plan, price, scans, next
  billing date and amount, payment method brand and last4, status,
  and past invoices with View/PDF links, plus upgrade buttons
  (Starter/Growth) and Manage billing (Stripe portal) once subscribed.
  Owner and team admins can view it; members are locked out and only
  the owner can change billing. Free shows a plain no-invoices state;
  Stripe failures degrade to a plain note while Manage billing still
  works.
  Pricing-section buttons go to Stripe Checkout when logged in, `/signup`
  when logged out. Without `STRIPE_SECRET_KEY`, billing endpoints return a
  clear 503 and the UI says paid plans are not open yet.
- Magic-link login: the login page is magic-link primary (email +
  "Email me a sign-in link"); password sits behind "Use password
  instead" with forgot-password there. Auth pages share the
  dashboard card scale and night mode. "Email me a sign-in link"
  (`POST /api/auth/magic-link` `{ email }`) replaces the password
  step and, because consuming the link proves control of the
  inbox, satisfies email-code two-factor (no second email code).
  An authenticator, when set, is still required after the link,
  and email codes are refused for that challenge so they cannot
  bypass it; password login keeps the email-code step unchanged.
  The response is identical whether or not the account exists
  (rate limits and the 60-second resend cooldown answer the same
  generic way), existing accounts only, and a link never creates an
  account. Tokens are crypto-random, hashed at rest, single-use,
  and expire in 15 minutes; one live link per account, so a fresh
  request invalidates the previous link, and password-reset
  issuance or completion, a login-email change, and suspension kill
  a live link. The emailed link lands on `/magic-login` on the app
  host, which consumes it with
  `POST /api/auth/magic-link/consume` `{ token }` (a POST, so inbox
  link scanners prefetching the URL cannot burn the single use) and
  lands in a full session for email-code-only accounts, an
  authenticator/recovery challenge when an authenticator is set,
  or the setup-only session when no two-factor method is on
  (forced setup still applies). Suspended and deleted
  accounts cannot use a link. Consuming proves the inbox, so an
  unverified email becomes verified. The sign-in link email is in
  the admin template catalog and editable like every other
  template; recipient logs show it with the token redacted.

## Admin view

- `GET /admin` + `GET /api/admin/overview`: totals (users, paid users,
  waitlist, demo unlocks, scans this month/all time, estimated MRR,
  scanner/billing configured), recent users with usage, waitlist, demo
  unlocks, and recent scans. The overview also carries `analytics`:
  a zero-filled 30-day timeseries (signups/waitlist/demo unlocks/scans,
  UTC days), funnel totals, verdict breakdown, plan mix, top 5 customers
  by this month's usage, a merged 15-event activity feed, and a health
  block (scanner/billing/storage/server time; `dbExpiresAt` from the
  `DB_EXPIRES_AT` env var, `lastWebhookAt` null until webhook tracking
  exists). The admin Overview renders these as charts, a funnel, and a
  health strip.
- `POST /api/admin/users/:id/plan` `{ plan: "free" | "starter" | "growth" }`: manual plan override (comp/adjust); sets plan + monthly limit and is
  console-logged. Note: a later Stripe webhook for that user can overwrite it.
- `POST /api/admin/users` `{ name, email, company, plan, password? }`:
  admin manually creates a customer account ("Add customer" button in the
  Customers section). Plan sets the monthly limit (free 20 / starter 1,000 /
  growth 5,000); duplicate email is a 409. If `password` is omitted a
  strong temporary password is generated and returned once in the response
  (`tempPassword`) for the admin to share manually, only its hash is
  stored and it is never emailed. A welcome email with a verification
  link is sent when email is configured.
- Customer management: search customers by name/email/company
  (`GET /api/admin/overview?q=...`), click a customer for a detail panel
  (name/company/email profile in left-label, right-value rows aligned
  with the signed-up/plan/status rows below, shown as plain text until
  Edit profile reveals the inputs in the same right column, with
  Cancel/Save, plan/status/renewal, usage, recent scans, Stripe IDs,
  editable admin notes). Actions, all admin-only
  and console-logged:
  `GET /api/admin/users/:id`, `POST .../profile`
  `{ name?, company?, email? }` (edit the customer's name, company,
  and login email in the drawer; email is normalized and must be
  unique case-insensitively, duplicate is a 409; existing sessions
  stay signed in and future logins use the new email; changing an
  admin account to a non-admin email is blocked until `ADMIN_EMAILS`
  is updated),
  `POST .../suspend` `{ suspended }` (suspended
  users cannot log in and existing sessions stop working),
  `POST .../reset-usage` (this month's count restarts from now),
  `POST .../notes` `{ notes }`,
  `POST .../reset-2fa` (clears both of the customer's two-factor
  methods, recovery codes, live email codes, and open login
  challenges so a locked-out customer can log in and must set 2FA
  up again before opening their dashboard, and emails them a
  security notice;
  the customer drawer shows 2FA methods and recovery codes left),
  `POST .../password-reset` (emails a one-time reset link, 1h expiry,
  and returns it once as a manual fallback with `emailSent` /
  `emailConfigured`; `POST /api/auth/reset-password`
  `{ token, newPassword }` consumes it and invalidates all sessions),
  and `POST .../delete` (hard-deletes the user,
  their sessions and scans; waitlist/unlock rows stay; admins and self
  cannot be deleted).
- Email section: config status (provider, from/reply-to, SMTP host,
  port, TLS mode, and whether the SMTP user/password and Resend key
  are set, never their values), the full template catalog with
  triggers, and an HTML and plain-text preview with sample data. Each
  template's subject and body are editable in place (read-only with a
  small Edit email button, then Cancel/Save, plus Reset to default):
  every sentence is real editable text and placeholders are only
  true dynamic values like `{{name}}` or `{{planName}}` (conditional
  copy gets its own template row, such as welcome signup vs admin
  created or usage 80% vs 100%); required placeholders cannot be
  deleted, unknown ones are rejected with a plain
  error, edited HTML is escaped, and the heading, button and its
  link, and trademark footer are automatic. Saved overrides persist
  (Postgres `email_template_overrides`, file-store twin) and apply to
  real sends, previews, and test sends; no override means the
  default wording. Overrides saved before the variant split, with
  sentence placeholders like `{{welcomeLine}}`, migrate by expanding
  to the variant's real sentences and keep applying until that
  variant is saved or reset. A test send is subject-prefixed `[Test]`, sample
  data only, 10 per admin per hour, and logged like a real send. The
  recipient log sits in a collapsed "Who emails went to" section,
  closed by default, with recipient/subject search plus template and
  status filters inside it; rows show recipient, template label,
  subject, status, and time, clicking one shows metadata detail, and
  each template row summarizes sent count and last recipient. Log
  rows are metadata only: bodies are never stored, and codes, token
  links, bearer tokens, and key-shaped values are redacted from
  subject, provider ID, and error before storage and on read. APIs,
  all admin-only: `GET /api/admin/email?limit=100&q=&template=&status=`
  (config, templates with override and sent summary, logs, stats),
  `GET /api/admin/email/templates/:id/preview`,
  `POST /api/admin/email/templates/:id` `{ subject, body }` (save
  override, 400 with a plain placeholder error),
  `POST /api/admin/email/templates/:id/reset`,
  `GET /api/admin/email/logs/:id`, and
  `POST /api/admin/email/test` `{ template, to? }` (defaults to the
  admin's own email; invalid template or recipient is a 400, an
  unconfigured provider returns `skipped: true`, and a provider
  failure is a 502 with the log entry).
- Admin scan: admins can run the full scanner from the Scan photo
  section, outside Training. No label, optional claim, photo scanned
  in memory only and shown only with the result, never stored. The
  run is recorded with source `admin` and shows in the admin Scans
  list; it is excluded from plan usage, customer history, Customer
  feedback, Training, and money-saved counts. The result shows
  verdict, risk, evidence, reply draft, and the estimated-saved
  amount when the admin account has an average cost set. API,
  admin-only: `POST /api/admin/check`
  `{ imageBase64, mimeType, claimContext }`, rate limited to 60 per
  admin per hour.
- Training upload: admins can upload their own photo in the Training
  section, label it `real`, `ai_generated`, or `ai_edited`, add an
  optional claim and note, and run the scanner. The photo is scanned
  in memory only and never stored. The run is recorded with source
  `training`, the ground truth is kept in result metadata, and
  feedback is auto-labeled `correct` only when the verdict exactly
  matches the label, otherwise `wrong` (so an AI-generated verdict on
  an AI-edited photo is a category miss, not a false positive).
  Training runs are counted separately in training stats
  (`trainingChecks`, `sourceTotals`, `bySource.training`) and are
  excluded from plan usage counting, so they never consume monthly
  scans. API, admin-only:
  `POST /api/admin/training/upload`
  `{ imageBase64, mimeType, groundTruth, claimContext, note }`,
  rate limited to 60 uploads per admin per hour. The response shows
  the result, ground truth, expected verdict, outcome, unchanged plan
  usage, and updated stats.
- Scan history: full detail drawer (summary, evidence, next step,
  reply draft, Copy reply / Copy evidence), search by claim or ticket
  ID, verdict/source/teammate/date filters, server-side pagination
  with Load more, and CSV export of the filtered view (formula
  injection neutralized, no photo). Team-scoped: seats share the
  owner's history, other teams get nothing. API:
  `GET /api/checks?q&verdict&source&checkedBy&from&to&limit&offset`,
  `GET /api/checks/:checkId`, `GET /api/checks/export.csv` (same
  filters, 10,000 row cap). Sidebar badge is the real team total.
- User verdict feedback: on the dashboard result and in scan history
  detail, the account owner can mark their own verdict `correct` or
  `wrong` (report an error), with an optional note, and can change or
  clear it. API: `POST /api/checks/:checkId/feedback` `{ label, note }`
  (label also accepts `clear`), logged-in and own scans only, training
  uploads excluded, rate limited to 60 per user per hour. Reports are
  stored separately from admin labels (`user_check_feedback` in
  Postgres, `userCheckFeedback` in the file store), show on the admin
  Customer feedback card with who reported and their note, and no
  email is sent. Customer feedback stats and exports use the admin
  label when present, otherwise the user report, so a scan is never
  counted twice; exports include the user report label/note but omit
  who reported it.
- Training and Customer feedback are separate admin sections with
  separate lists, stats, filters, labels, and exports, so customer
  activity cannot skew Cameron's training benchmark. Training holds
  only the signed-in admin's own training-source uploads. Customer
  feedback holds user reports plus every customer scan (not training or admin)
  (dashboard, demo, API, and Gorgias), where admins mark each verdict
  `correct`, `wrong`, or `unsure` with an optional reviewer note.
  Training uploads can also be relabeled or cleared there. One
  current admin label is stored per scan (`check_feedback` in
  Postgres, `checkFeedback` in the file store). Each section reports
  its own labeled/unlabeled counts, accuracy over decisive labels
  (correct + wrong; unsure excluded), false positives (wrong AI
  verdicts), false negatives (wrong likely-real verdicts), and their
  rates. Customer feedback filters add `reported` and
  `reported_wrong` for user reports. APIs, all admin-only:
  `GET /api/admin/training?limit=100&filter=all|unlabeled|labeled|correct|wrong|unsure`,
  `POST /api/admin/training/:checkId/feedback` `{ label, note }`
  (own training scans only, label also accepts `clear`),
  `POST /api/admin/training/clear-my-training-checks` `{ confirm: true }`,
  `GET /api/admin/training/export?format=json|csv`,
  `GET /api/admin/customer-feedback?limit=100&filter=reported_wrong|reported|unlabeled|all|labeled|correct|wrong|unsure`,
  `POST /api/admin/customer-feedback/:checkId/feedback` `{ label, note }`
  (non-training scans only, label also accepts `clear`), and
  `GET /api/admin/customer-feedback/export?format=json|csv`.
  Labeling a scan through the wrong section returns 404. Clear my
  training scans deletes only the signed-in admin's own
  training-source scans and the feedback on them. His dashboard,
  demo, API, and Gorgias scans stay. Other customers' scans and
  feedback, plus all accounts, plans, keys, and integrations, stay
  untouched. The admin button asks for confirmation before calling
  it. When a customer scan has a Gorgias ticket id and the account
  has a saved Gorgias subdomain, the card links to
  `https://<subdomain>.gorgias.com/app/tickets/<id>` so the reviewer
  can view the photo in the ticket; Nautilus stores no copy. Exports
  contain scan/claim/evidence/ground-truth/label metadata only
  (including that ticket link), with no account email and no photo,
  because photos are never stored.
- Access is limited to logged-in users whose email is in `ADMIN_EMAILS`
  (comma-separated; defaults to `cameronsanchezc@gmail.com` when unset).
  Non-admins are redirected from `/admin` to `/dashboard` and get 403 from
  the admin APIs. Admins see an "Admin" link in the dashboard header
  (`isAdmin` in `/api/auth/me` and `/api/dashboard`).

## Billing (Stripe)

- `GET /api/billing/overview` (auth, owner/team admin): current
  plan/amount/scans, next billing date and amount, payment method
  brand/last4, and the last 12 invoices (date, amount, status,
  hosted/PDF links, Stripe https URLs only) from the Stripe
  subscription, customer, and invoices. Members get 403. The Stripe
  side is cached for a minute per account and cleared by subscription
  webhooks; Stripe errors return 200 with a plain `stripeError` note
  and the local plan facts, so the page never breaks.
- `POST /api/billing/checkout` `{ plan: "starter" | "growth" }` (auth):
  creates/reuses the Stripe customer and a subscription Checkout Session;
  returns `{ url }`. Success/cancel return to
  `/dashboard?billing=success|cancelled`.
- `POST /api/billing/portal` (auth): Stripe Billing Portal session
  `{ url }` (update card, invoices, cancel). 400 if no billing account yet.
- `POST /api/stripe/webhook`: signature-verified
  (`STRIPE_WEBHOOK_SECRET`). Handles `checkout.session.completed`,
  `customer.subscription.created/updated/deleted`,
  `invoice.payment_failed`, `invoice.payment_action_required`, and
  `invoice.payment_succeeded` / `invoice.paid`, keeping `plan`, `checks_limit`,
  `subscription_status`, and `current_period_end` in sync. Active/trialing
  (and past_due while Stripe retries) keep the paid plan; canceled/unpaid
  drop to Free (20 scans/mo) so the product stays usable.
- Prices: defaults are Starter $49/mo (1,000 scans) and Growth $149/mo
  (5,000 scans). Edit them in **Admin > Pricing**
  (`GET/POST /api/admin/pricing`): saving stores the new price and scans
  in `settings` (`pricing_<plan>_amount_cents` / `_checks_limit`), creates
  a new Stripe monthly Price for each changed plan (and for any unchanged
  plan missing a usable Stripe Price, so a no-change save provisions it),
  and the landing page and dashboard read the live values from
  `GET /api/pricing`. Existing subscribers never get a worse deal: a save moves each
  subscription down to the new price only when that is cheaper than the
  price it is on (from the next renewal, no proration), and raises
  anyone below the new scans limit up to it. A price rise or a scans
  cut only applies to new subscribers and plan changes. The scans
  limit also rides in the Stripe Price metadata, and webhooks keep the
  higher of the current and subscribed limits on the same plan, so a
  renewal can never cut scans. Replaced Price IDs are kept in
  `stripe_price_history_<plan>` so their webhooks still map to the plan. If billing is not configured, the save
  still stores the pricing and clears the cached Price ID so the first
  checkout creates a price at the new amount.
- Scale is the highest tier: custom price and scans per customer, no
  global price and no self-serve checkout. Assign it in **Admin >
  Customers > customer > Scale** (read-only terms with an Edit button,
  like the profile), or see every Scale customer's terms in **Admin >
  Pricing**. `POST /api/admin/users/:id/scale`
  `{ amountCents, checksLimit }` (Stripe only, no other payment
  route): a live
  Stripe subscription moves to a new per-customer Scale Price (new price
  from the next renewal, no proration, new scans right away), or, with
  no live subscription, a Stripe Checkout payment link is created to
  send the customer and Scale starts when they pay (webhook applies the
  exact terms in the price metadata; an agreed scans cut applies,
  unlike the standard-plan never-worsen rule). Terms live on the user
  row (`scale_amount_cents`, `scale_checks_limit`, `scale_status`
  pending/active, Scale price/product IDs, payment link and its
  expiry); active Scale counts in paid users and estimated
  MRR at their custom price. Moving a customer off Scale, or a canceled
  Scale subscription, clears the custom terms. A failed Stripe step
  archives any price just created and saves nothing. The pending
  payment link can be emailed from the same Scale section with
  **Send payment link** (`POST /api/admin/users/:id/scale/send-link`),
  after confirming recipient and amount; the copy link stays. An
  unexpired link is reused, an expired one is regenerated for the
  same terms before sending, and a send failure is plain with the
  link still copyable. The Scale payment link email is editable in
  Admin > Email; the checkout link never appears in the recipient
  log.
- `STRIPE_PRICE_STARTER` / `STRIPE_PRICE_GROWTH` env Price IDs override
  admin pricing for checkout, so an admin save for that plan is refused
  (409) while the env var is set. Leave them unset to manage pricing in
  the admin; the first checkout then creates the Product + recurring
  Price and caches the IDs in the `settings` table.

### Stripe setup (do test mode first)

1. Create a Stripe account at stripe.com. Stay in **test mode** (toggle in
   the dashboard) until a full test checkout + webhook cycle works.
2. Developers → API keys: copy the **Secret key** (`sk_test_…` in test
   mode, `sk_live_…` live). Paste it into Render → nautilus service →
   Environment as `STRIPE_SECRET_KEY`. Never commit it.
3. Developers → Webhooks → Add endpoint:
   `https://nautilus-quqo.onrender.com/api/stripe/webhook`
   Events: `checkout.session.completed`,
   `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `invoice.payment_failed`,
   `invoice.payment_action_required`, `invoice.payment_succeeded`.
   Copy the endpoint's **Signing secret** (`whsec_…`) into Render as
   `STRIPE_WEBHOOK_SECRET`.
4. Optional: enable the Billing Portal (Settings → Billing → Customer
   portal) so Manage billing works.
5. Test: sign up on the site, upgrade with test card `4242 4242 4242 4242`
   (any future expiry/CVC), confirm the dashboard plan flips and the
   webhook deliveries show 200 in Stripe. Then repeat steps 2–3 with live
   keys (live mode has its own webhook endpoint + secret).
6. Before live mode: activate the Stripe account (business/bank details)
   so payouts work. Stripe takes ~2.9% + 30¢ per successful charge;
   there is no monthly Stripe fee.

## API keys, public API & Gorgias

- Dashboard → **Integrations**: create/revoke API keys (max 5 active),
  Gorgias setup steps, and a generic API example. Keys look like
  `naut_live_…`, are shown **once** at creation, and are stored only as
  SHA-256 hashes (plus prefix/last4/name/created/last-used for display).
- `GET /api/keys`, `POST /api/keys` `{ name }` (201, returns the full key
  once), `POST /api/keys/:id/revoke` or `DELETE /api/keys/:id`, session
  auth. Revoked keys stop working immediately.
- `POST /api/v1/check`: `Authorization: Bearer naut_live_…`, JSON body
  `{ imageUrl }` **or** `{ imageBase64, mimeType }`, optional
  `{ claim, ticketId, source }` (snake_case aliases accepted).
  `imageUrl` is fetched server-side with SSRF guards: https only, the host
  must resolve exclusively to public IPs (loopback/private/link-local/
  metadata addresses are blocked, including after redirects), the
  connection is pinned to a validated IP, 10s timeout, ~8MB cap, and the
  response must be JPEG/PNG/WebP/GIF.
- `POST /api/v1/gorgias/check`: same auth, plus tolerant input
  shapes (`image_url`, `attachment_url`, `url`, nested `ticket.id`,
  `attachments[0].url`, …). Gorgias HTTP integrations time out after
  about 5 seconds and a scan takes longer, so this endpoint is async:
  it validates auth and the saved connection, answers `202 {}` (empty
  JSON body, deliberately: Gorgias stores integration responses as
  back-office data and a populated response appears to break the
  Gorgias AI Agent on the same ticket) right away, then pulls the
  photo (with only `ticket_id`, using the owner's saved connection),
  scans it, and posts the verdict back as a private internal note
  plus tag in the background. Retries, duplicates, and already-scanned
  photos get the same empty `202 {}`. The note post is delayed by
  `GORGIAS_NOTE_DELAY_MS` (default 60000, 0 = immediate) so the AI
  Agent can finish the customer message first.
  Validation errors (401/400/429/503) still return synchronously.
  Scans are recorded with `source` = `api`/`gorgias` and the ticket ID,
  and count toward the owner's monthly plan limit; queued jobs hold a
  slot against the limit. The direct `POST /api/v1/check` stays
  synchronous with the verdict in the response.
- `GET/POST/DELETE /api/integrations/gorgias`, `POST
  /api/integrations/gorgias/test`: session auth. Save/test/disconnect the
  per-user Gorgias subdomain + agent email + REST API key. Responses only
  ever show the key masked by last 4.
- Response: `{ ok, checkId, verdict, verdictLabel, risk, confidence,
  summary, provenance, evidence[], recommendedAction,
  customerReply, noteText, tag, ticketId, source,
  usage: { used, limit, remaining, plan } }`.
  `noteText` is a ready-to-post internal note; `tag` looks like
  `nautilus-likely-ai-edited`. `confidence` is qualitative
  (high/medium/low), derived from how far the risk score sits from 50.
- Errors are JSON `{ error, code }`: 401 missing/invalid/revoked key,
  403 suspended account, 400 no/invalid/blocked image, 413 image too
  large, 429 monthly limit reached (`usage_limit_reached`, includes
  `usage`) or per-key rate limit (300/hour), 502 image fetch/analyzer
  failure, 503 scanner not configured (no `OPENAI_API_KEY`; no usage
  counted).

### Gorgias setup (pull mode)

Gorgias HTTP integrations cannot pass a ticket attachment URL variable, so
Nautilus pulls the photo itself: Gorgias sends the ticket id, Nautilus
reads the ticket messages through the Gorgias REST API, downloads the
newest customer photo, scans it, and posts the verdict back as a private
internal note plus a tag. The endpoint answers `202 {}` (empty body)
immediately because Gorgias only waits about 5 seconds and because a
populated response appears to disturb the Gorgias AI Agent; the verdict
note lands on the ticket after the scan plus the note delay
(`GORGIAS_NOTE_DELAY_MS`, default 60 seconds). Tickets with no photo are
skipped in the background with no usage counted. Pull mode is also
damage-only: the ticket subject or a customer message must mention
damage or a refund (damaged, broken, cracked, leaking, spilled,
defective, refund, replacement, and similar words in
`lib/gorgias.js`), otherwise the ticket is skipped with reason
`not_damage_claim`, no note, and no usage. A skipped photo is not
claimed, so a later customer message with damage words can still
trigger its scan. Direct dashboard and API scans are not filtered.
Each attachment is
scanned once per ticket, so retries and the verdict note cannot retrigger
a second scan or double-count usage. If a scan fails, no note is
posted and that photo is held off for 15 minutes so it cannot loop.

1. In Gorgias: **Settings -> REST API**, create or copy the API key.
2. In Nautilus: dashboard -> Integrations -> Gorgias. Save the subdomain
   (the `yourstore` in `yourstore.gorgias.com`), the agent email that owns
   the key, and the key. The key is stored AES-256-GCM encrypted (set
   `INTEGRATION_SECRET_KEY` in the server environment before saving;
   changing it later makes saved keys unreadable) and is only ever shown
   masked by its last 4 characters. Click **Test connection**.
3. In Nautilus: create an API key above the Gorgias panel and copy it.
4. In Gorgias: **Settings -> Integrations -> HTTP**, create an
   integration. Trigger: ticket message created. Method **POST**, URL
   `https://nautilus-quqo.onrender.com/api/v1/gorgias/check`.
5. Headers: `Authorization: Bearer <your Nautilus API key>` and
   `Content-Type: application/json`.
6. Request body:

   ```json
   {
     "ticket_id": "{{ticket.id}}",
     "claim": "{{ticket.subject}}"
   }
   ```

7. Test on a ticket with a known photo. The verdict appears as a private
   internal note and a `nautilus-...` tag on the ticket, and in the
   Nautilus dashboard history. Sending `image_url` instead still works
   for systems that have a public photo URL; with a saved Gorgias
   connection and a ticket id, the note and tag are still posted back.

Note: built against the Gorgias REST API docs (ticket messages,
internal-note creation, ticket tags, Basic auth with email + API key).
Not yet verified against a live Gorgias account.

## Other APIs

- `GET /api/health`: readiness scan Render gates deploys on.
  200 with `{ ok, ready, migrations: "complete", database: "ok",
  service, checkerConfigured, billingConfigured, storage }` only
  when migrations are done and the database answers (ping cached
  a few seconds). 503 while booting or if the database is down.
  No secrets in the response.
- `POST /api/unlock` `{ email }`: records a demo unlock for a work
  email (personal domains rejected; tagged
  `demo-unlock`, distinct from waitlist signups).
- `POST /api/waitlist` `{ email, name, company, teamSize, crm }`: records a
  waitlist signup; upgrades a demo unlock in place. Joining also unlocks the demo.
- `POST /api/chatbot` `{ message, history }`: landing assistant.
  Deterministic published-fact answers first (product, live pricing,
  demo, privacy/security, integrations); a capped Luna fallback only
  for relevant unmatched questions (default 5 per visitor and 100
  globally per rolling 24 hours, persisted caps, 220 output tokens),
  then a support-email fallback. Customer text never names providers
  or models. Chat text is not stored and no photos are accepted.
  Overall chat is rate-limited per IP (default 30/hour).
- `POST /api/chatbot/lead` `{ name, company, email, note }`: optional
  widget follow-up. Work email required; stored with waitlist leads
  as source `chatbot` and emailed to support with the visitor as
  reply-to. Repeat/global caps default to 2 per email and 50 total
  per rolling 24 hours.
- Landing visitor analytics are first-party and aggregate: homepage
  pageviews plus daily unique visitors in Admin > Analytics (today,
  last 7 days, last 30 days; UTC), with separate last-30-day totals
  by country, state/region, city, and referrer domain. Geo comes
  from hosting-edge headers (`cf-ipcountry`, `cf-region-code`,
  `cf-ipcity`, and equivalents) when present, otherwise "Unknown";
  no IP lookup is performed. A rotating daily HMAC dedupes uniques;
  raw IP/browser data, full referrer URLs, paths, query strings,
  cookies, and client IDs are not stored, and dimensions are never
  cross-tabulated per visitor. Hashes are pruned after the day
  boundary; dimension totals are pruned after 90 days. Bots,
  prefetches, preview, DNT, and Global Privacy Control requests are
  not counted. Multi-day uniques sum each day's uniques (no
  cross-day tracking).
- `POST /api/analyze` `{ email, imageBase64, mimeType, claimContext }`:
  anonymous callers need an unlocked email; logged-in callers use their
  session. Calls the OpenAI Chat Completions vision API and returns structured
  JSON: verdict (`likely_real` / `likely_ai_generated` / `likely_ai_edited` /
  `uncertain`), risk score 0–100, text findings, claim-region assessment,
  evidence signals, areas to zoom, recommended next step, and a polite
  non-accusatory customer reply. AI stamp checks are split
  (Dec 31, 2026): our local stamp reader is on by default
  (`PROVENANCE_LOCAL_ENABLED` unset or `1`; `0` pauses it) and the
  OpenAI provenance backup is enabled separately
  (`OPENAI_PROVENANCE_ENABLED=1`; set `0` to pause). Stamps are
  read locally first (`lib/c2pa.js` parses the original bytes for
  C2PA content credentials, XMP digital source type, EXIF software
  fields, and PNG generator text; no external call, no rate limit,
  and plain camera EXIF or a camera-signed C2PA manifest never
  counts). Sequence (Jan 1, 2027): local reader first, then the
  Luna passes (full frame, text audit, damage zoom); the OpenAI
  SynthID backup fires ONLY when local + Luna found no AI
  (likely_real or uncertain), as the final check. When AI is
  already found it is skipped (`provenance.openaiSkipped:
  "ai_already_found"`) so its rate-limited budget is spent on
  misses. Cache (24h by file hash) and 429 cooldown still apply. With both paused, results carry
  `provenance: { checked: false, detected: false,
  method: "disabled" }` and no evidence claims a stamp was found or
  checked. A detected stamp overrides real/uncertain at risk 90+;
  not_detected changes nothing. `/api/health` reports
  `provenanceEnabled`, `provenanceLocalEnabled`, and
  `openaiProvenanceEnabled`. Images capped at ~8MB; anonymous demo
  capped at 2 scans per email+IP per rolling 24 hours, plus a global
  cap of 50 demo scans per rolling 24 hours to protect the OpenAI
  credit (tune with `DEMO_DAILY_LIMIT` / `DEMO_GLOBAL_DAILY_LIMIT`).
  Cap hits are persisted in the store (`demo_cap_hits` in Postgres,
  `demoCapHits` in the file store) as hashed buckets with no raw
  email or IP, pruned after the window, so deploys and restarts do
  not reset either cap. If the cap store errors, the demo fails
  closed with a 503 instead of running uncapped. Demo responses
  include `demo.remaining` (the tighter of the personal and global
  caps), and the landing page swaps Scan this photo for Start free
  as soon as a finished scan reports zero remaining.
  A finished anonymous demo also queues the demo result email above.
  Logged-in dashboard scans are not demo-capped and get no demo
  email. Without `OPENAI_API_KEY` it returns a clear 503 and no usage
  is counted.

## Environment variables

- `DATABASE_URL`: Render Postgres internal connection string. When set, all
  data (users, sessions, scans, unlocks, waitlist) lives in Postgres and
  tables are created on boot. When absent, the JSON file store is used.
- `OPENAI_API_KEY` (required for the scanner): set in Render, never
  committed. `render.yaml` declares it with `sync: false`. Currently unset on
  purpose: the scanner stays unconfigured and everything stays free.
- `OPENAI_MODEL`: defaults to `gpt-6-luna`. The live Render
  environment variable must also be set to `gpt-6-luna`; it overrides
  the code default.
- `OPENAI_BASE_URL`: optional API base override (tests/proxies);
  defaults to `https://api.openai.com/v1`.
- `PROVENANCE_LOCAL_ENABLED`: our local AI stamp reader. On by
  default: unset or `1` (or `true`/`on`/`yes`) runs it; set `0`
  (or `false`/`off`/`no`) to pause it. Live Render should carry
  `PROVENANCE_LOCAL_ENABLED=1` so the state is explicit.
- `OPENAI_PROVENANCE_ENABLED`: OpenAI provenance backup. Paused by
  default in code: unset or `0` never calls it; set `1` (or
  `true`/`on`/`yes`) to enable it as the final check when local +
  Luna found no AI. Live Render carries `OPENAI_PROVENANCE_ENABLED=1`
  (turned back on Jan 1, 2027). The old single `PROVENANCE_ENABLED` switch is
  retired and ignored; remove it from Render.
- `STRIPE_SECRET_KEY`: required for billing; unset = billing 503s cleanly.
- `STRIPE_WEBHOOK_SECRET`: required to accept Stripe webhooks.
- `STRIPE_PRICE_STARTER` / `STRIPE_PRICE_GROWTH`: optional pre-made Price
  IDs; auto-created and cached when absent. When set, they override
  Admin > Pricing for checkout and block admin saves for that plan.
- `EMAIL_PROVIDER`: `auto` (default), `smtp`, `resend`, or `none`.
  Auto uses Resend when `RESEND_API_KEY` is set, otherwise SMTP when
  `SMTP_USER` + `SMTP_PASS` are set, otherwise email is skipped and
  logged. `GET /api/health` reports `emailConfigured` / `emailProvider`
  without exposing secrets.
- Google Workspace SMTP: set `SMTP_USER=support@nautiluscx.com` and
  `SMTP_PASS` to a Google app password for that account (Google Account,
  Security, App passwords; requires 2-Step Verification). Defaults are
  `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=false`
  (STARTTLS). Port 465 uses implicit TLS. `SMTP_STARTTLS` can be
  `auto`, `true`, or `false`; `SMTP_AUTH=false` is only for a trusted
  local relay. Never commit the app password. Google shows the app
  password in spaced groups of four; pasting it with or without
  spaces both work. SMTP connects over IPv4 only (Render has no IPv6
  egress), and connect failures log the host, port, and cause.
- Resend (optional): set `RESEND_API_KEY` and verify the
  `nautiluscx.com` domain in Resend (SPF/DKIM DNS records) before
  sending from it. `RESEND_API_BASE` overrides the API base for tests.
- `EMAIL_FROM`: sender, defaults to
  `Nautilus <support@nautiluscx.com>`. `EMAIL_REPLY_TO` defaults to
  `support@nautiluscx.com`. `EMAIL_TIMEOUT_MS` defaults to 8000.
- `CHATBOT_MESSAGE_LIMIT` (default 30/hour per IP),
  `CHATBOT_AI_DAILY_LIMIT` / `CHATBOT_AI_GLOBAL_DAILY_LIMIT`
  (defaults 5 / 100 per rolling 24 hours), and
  `CHATBOT_LEAD_DAILY_LIMIT` / `CHATBOT_LEAD_GLOBAL_DAILY_LIMIT`
  (defaults 2 / 50): landing chatbot abuse and spend caps.
- `VISITOR_ANALYTICS_SECRET`: optional dedicated secret for the
  rotating daily visitor hash. Falls back to
  `INTEGRATION_SECRET_KEY`, then `SESSION_SECRET`. Without a secret,
  landing visits are not recorded.
- `DEMO_DAILY_LIMIT` / `DEMO_GLOBAL_DAILY_LIMIT`: anonymous demo
  scans per email+IP and globally per rolling 24 hours (defaults 2
  and 50), persisted in the store across deploys.
  `DEMO_EMAIL_DAILY_LIMIT` / `DEMO_EMAIL_GLOBAL_DAILY_LIMIT`: demo
  verdict emails per recipient and globally per rolling 24 hours
  (defaults 2 and 50), persisted the same way.
- `APP_URL`: marketing origin; set it to `https://nautiluscx.com` in
  production. Defaults to the request host.
- `APP_SUBDOMAIN_LIVE`: set to `1` only after `app.nautiluscx.com`
  serves HTTPS (Render custom domain + GoDaddy CNAME `app` ->
  `nautilus-quqo.onrender.com`). Gates the marketing -> app redirects
  and app-host email/Stripe links. `/api/health` reports it as
  `appSubdomainLive`.
- `ACCOUNT_URL`: optional override for the account origin used in
  email and Stripe return links; defaults to
  `https://app.nautiluscx.com` once live.
- `ADMIN_EMAILS`: comma-separated emails allowed into `/admin`;
  defaults to `cameronsanchezc@gmail.com` when unset.
- `DB_EXPIRES_AT`: optional ISO date the database expires (free-tier
  Postgres); shown as a countdown in the admin health strip when set.
- `PORT`: set by Render automatically.
- `DATA_DIR`: file-store location when `DATABASE_URL` is absent;
  defaults to `./data`.

## Data storage: read this

Production uses Render's free Postgres via `DATABASE_URL`.

**The free Render Postgres expires on 2027-01-29.** Before then, either
upgrade it to a paid instance or migrate (dump/restore) to another Postgres
(Neon/Supabase free tiers work, just swap `DATABASE_URL`). If it lapses,
accounts, sessions, scans, unlocks, waitlist, and cached Stripe price IDs
are lost.

Without `DATABASE_URL`, data goes to `$DATA_DIR/store.json`. On Render's free
web tier that disk is ephemeral (wiped on deploy/restart), so the file store
is for local dev only. Signups are also console-logged
(`[nautilus] demo unlock: …`, `[nautilus] waitlist signup: …`,
`[nautilus] signup: …`).

## Deploy on Render (runbook)

Deploy after each build (Cameron, Dec 31, 2026; batching paused).
Upload order matters with per-folder GitHub commits: `lib/` first,
then `server.js`, then `public/`, then tests/README, so a new
server never runs against an older lib it depends on.

1. Run the full suite and the local page audit. All green before
   pushing; never deploy on a red suite.

   ```bash
   npm test
   npm run smoke:local
   ```

   `smoke:local` parses every inline script on every public page,
   verifies every element id the JS looks up exists in the same
   page, and requires the error boundary include. It exists
   because the Dec 31, 2026 check-to-scan rename broke both and
   blanked dashboard/admin while word-only tests stayed green.
2. Push to the GitHub repo (`CameronSanchezC/nautilus`); the service
   auto-deploys on commit.
3. Render starts the new instance beside the old one and gates
   traffic on `GET /api/health` (`healthCheckPath` in
   `render.yaml`). The new instance only takes traffic after
   health returns 200: migrations complete and Postgres
   answering. If health never passes, Render cancels the deploy
   and the old instance keeps serving. Health and
   `GET /api/version` report `version`, `commit`
   (`RENDER_GIT_COMMIT`, short), and `bootedAt`, so confirm the
   live build is the intended one, not just that a server answers.
4. Verify in the Render Dashboard (service Settings, Health
   Scans) that the health scan path is `/api/health`, the
   instance type is Starter (paid), and no persistent disk is
   attached. A disk or a free instance disables zero-downtime
   deploys. Blueprint and dashboard settings can drift if the
   service was created by hand, so scan the dashboard, not just
   `render.yaml`.
5. After the deploy shows live in Render, run the full smoke
   before calling it live:

   ```bash
   npm run smoke
   ```

   It re-runs the local page audit, waits for health readiness,
   then checks key marketing/app routes (landing, plans, legal,
   login, signup, dashboard shell, signed-out admin redirect to
   /dashboard, assets), the pricing
   and version APIs, the signed-out auth answer, and a 404.
   Exits nonzero on any failure. A deploy is not "live" until
   smoke passes and the exact surface that changed is retested.
6. `DATABASE_URL` is set on the web service (internal connection
   string from the Postgres instance). `npm install` runs as the
   build command so `pg` is available.

Frontend safety nets: every public page loads
`public/assets/error-boundary.js` first; a page script error
shows a plain "Something went wrong" fallback with a reload
button instead of a blank page (a small notice if the page had
already rendered). Dashboard, admin, login, and setup pages also
load `public/assets/reliability.js`: safe reads retry with
backoff behind a Reconnecting banner during deploy windows.
Writes (scans, payments, sends) are never auto-retried. Every
response carries security headers (CSP, frame denial, nosniff,
referrer and permissions policies; HSTS on HTTPS). CSP still
allows inline script/style because pages are single-file; that
is a known trade-off, not an oversight.

If a page blanks or health fails after a deploy: do not stack
another change on top. Check `/api/health` and `/api/version`
(which build is actually serving), Render deploy logs, then
re-run `npm run smoke:local` against the deployed files. Roll
back by redeploying the previous commit in Render if the fix
is not obvious in minutes.

Known structural risks (audit, Dec 31, 2026): `server.js`
(~6,300 lines), `lib/store.js` (~4,900), `lib/email.js`
(~2,300), dashboard/admin HTML (~4,200/3,900) are single files;
find/replace edits can hit code, not just copy, which is how
the blank-page rename break happened. Internal names still say
"check" (routes `/api/v1/check`, fields `checksLimit`, store
methods) while customer copy says "scan"; that split is
deliberate back-compat, do not rename internals casually.
Server logs include account emails as an audit trail; no
passwords, tokens, codes, or API keys are logged. Split files
only behind the smoke/test net, never as a big-bang rewrite.

## Run locally

```bash
cd nautilus-render
npm install
npm start            # file store; open http://localhost:3000
# or, against Postgres:
DATABASE_URL=postgres://… OPENAI_API_KEY=sk-... npm start
```

## Legal pages

`/terms`, `/privacy`, and `/refunds` (`public/terms.html`, `privacy.html`,
`refunds.html`) are plain-English **drafts, not legal advice**. Before taking
real payments: fill the visible placeholders (`[Legal entity name]`,
`[State]`, `[contact email]`) and have a lawyer review them. The privacy
policy's image claim matches the code: submitted photos are processed for a
verdict and not stored; only scan metadata (verdict, risk, evidence summary,
claim context, source, ticket ID) is retained.
