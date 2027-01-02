// Nautilus storage layer.
//
// When DATABASE_URL is set (Render Postgres), all data lives in Postgres.
// When it is absent (local dev / tests), the same interface is backed by a
// JSON file. Callers only see the async interface below; they never know
// which backend is active.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeProvenanceText, sanitizeEvidenceList,
  publicProvenance, publicEngines } =
  require('./provenance-display');
const { shiftDay, summarizeVisitorDays, cleanDimensionValue,
  summarizeVisitorDimensions, DIMENSIONS } =
  require('./visitor-analytics');

// Normalize the optional dimension values on a landing visit into
// [dimension, storedValue] pairs. Defaults keep every pageview
// accounted for (unknown country/region/city, direct referrer)
// without inventing data the edge did not supply.
function landingDimensionEntries(args = {}) {
  const raw = {
    country: args.country,
    region: args.region,
    city: args.city,
    referrer: args.referrerDomain ?? args.referrer,
  };
  return DIMENSIONS.map((dimension) =>
    [dimension, cleanDimensionValue(dimension, raw[dimension])]);
}

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

// ---------------------------------------------------------------- Postgres
class PgStore {
  constructor(connectionString) {
    const { Pool } = require('pg');
    const needsSsl = /sslmode=require/i.test(connectionString);
    this.pool = new Pool({
      connectionString,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 5,
      // A deploy swaps instances and Postgres can drop idle sockets.
      // Bound connects, keep sockets warm, and never let an idle-client
      // error crash the process: pg emits it on the pool, and an
      // unhandled 'error' event takes the whole server down, which
      // reads to customers as being logged out mid-deploy.
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000,
      keepAlive: true,
    });
    this.pool.on('error', (err) => {
      console.error('[nautilus] postgres pool error:', err.message);
    });
  }

  // Retry once on a transient connection failure (deploy switchover,
  // Postgres restart, dropped idle socket). Session reads/writes use
  // this so a blip returns the signed-in user instead of a 500 that
  // the dashboard can only show as a broken, logged-out page.
  async queryWithRetry(text, params) {
    try {
      return await this.pool.query(text, params);
    } catch (err) {
      const transient = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE',
        'ETIMEDOUT', '57P01', '57P02', '57P03', '08000', '08003',
        '08006', '08001', '08004'].includes(err.code) ||
        /connection terminated|terminating connection|server closed/i
          .test(String(err.message || ''));
      if (!transient) throw err;
      await new Promise((r) => setTimeout(r, 250));
      return this.pool.query(text, params);
    }
  }

  async close() {
    await this.pool.end().catch(() => {});
  }

  // Readiness probe for /api/health: one cheap round trip, bounded
  // so a hung database fails the check fast instead of hanging it.
  async ping(timeoutMs = 1500) {
    let timer;
    try {
      await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('database ping timed out')), timeoutMs);
        }),
      ]);
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  async init() {
    // Deploys boot the new instance while the old one still serves.
    // Serialize migrations with an advisory lock so two boots cannot
    // race the DDL below and fail init (every request then 500s,
    // sessions included, until the next deploy).
    const client = await this.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))',
        ['nautilus-init']);
      await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        company TEXT NOT NULL DEFAULT '',
        plan TEXT NOT NULL DEFAULT 'free',
        checks_limit INTEGER NOT NULL DEFAULT 20,
        stripe_customer_id TEXT,
        stripe_subscription_id TEXT,
        subscription_status TEXT,
        current_period_end TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Migration for databases created before billing existed.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS subscription_status TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ;
      -- Scale (highest tier): custom price and checks assigned per
      -- customer by the admin. Scale is Stripe only: scale_status is
      -- pending (Stripe payment link sent, not paid yet) or active
      -- (on a Stripe subscription).
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_amount_cents INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_checks_limit INTEGER;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_status TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_stripe_price_id TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_stripe_product_id TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_checkout_url TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS scale_checkout_expires_at TIMESTAMPTZ;
      -- Migration for admin customer management.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notes TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS usage_reset_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_token_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS verification_token_expires_at TIMESTAMPTZ;
      -- Magic sign-in link: one live link per account, hashed at
      -- rest, 15 minute expiry, last-sent stamp for resend cooldown.
      -- A fresh request replaces (invalidates) the previous link.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS magic_login_token_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS magic_login_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS magic_login_last_sent_at TIMESTAMPTZ;
      -- Self-serve email change: the new login email waits here
      -- until its inbox confirms. Only the token hash is stored;
      -- the current email keeps working until the flip.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email_token_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_email_last_sent_at TIMESTAMPTZ;
      CREATE UNIQUE INDEX IF NOT EXISTS users_pending_email_idx
        ON users (lower(pending_email)) WHERE pending_email IS NOT NULL;
      -- Optional TOTP two-factor authentication. Secrets are stored
      -- AES-256-GCM encrypted (lib/totp.js), recovery codes only as
      -- SHA-256 hashes. Pending secret is the not-yet-confirmed setup.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_secret_encrypted TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_pending_expires_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_enabled_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_counter BIGINT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_code_hashes JSONB NOT NULL DEFAULT '[]'::jsonb;
      -- Email-code two-factor, an alternative or backup to the
      -- authenticator. Enabled is a timestamp; the codes themselves
      -- live in email_2fa_codes as HMAC hashes only (lib/email-2fa.js).
      ALTER TABLE users ADD COLUMN IF NOT EXISTS email_2fa_enabled_at TIMESTAMPTZ;
      -- Notification email preferences. Customer and admin alerts are
      -- separate: an admin account controls both sets independently.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_usage_email BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_failure_email BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notify_usage_email BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notify_failure_email BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notify_signup_email BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notify_subscription_email BOOLEAN NOT NULL DEFAULT true;
      -- Custom reply drafts (paid plans): the account owner's voice,
      -- policy, and sign-off, shared by the whole team. Stored on the
      -- owner row; kept but unused if the account drops to Free.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reply_voice TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reply_policy TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reply_signoff TEXT NOT NULL DEFAULT '';
      -- Company logo: a small validated raster data URL (PNG/JPEG/
      -- WebP, square, at most 256px, capped in lib/company-logo.js)
      -- on the account owner row, shared by the whole team. NULL
      -- means the initials tile.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS company_logo TEXT;
      -- Money saved estimate: the customer's own average refund or
      -- replacement cost, in cents, on the account owner row. NULL
      -- means not set, and every savings figure stays hidden.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS avg_replacement_cost_cents BIGINT;
      -- Team seats: a seat is its own login (team_role admin/member)
      -- pointing at the account owner, whose plan, billing, checks
      -- limit, API keys, and Gorgias connection the whole team shares.
      -- Owners have team_owner_id NULL and team_role 'owner'. Deleting
      -- an owner cascades to their seats and invites.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS team_owner_id BIGINT
        REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS team_role TEXT
        NOT NULL DEFAULT 'owner';
      CREATE INDEX IF NOT EXISTS users_team_owner_idx
        ON users (team_owner_id);
      CREATE TABLE IF NOT EXISTS team_invites (
        id BIGSERIAL PRIMARY KEY,
        owner_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member'
          CHECK (role IN ('admin', 'member')),
        token_hash TEXT NOT NULL UNIQUE,
        invited_by_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        accepted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS team_invites_pending_idx
        ON team_invites (owner_id, lower(email))
        WHERE accepted_at IS NULL;
      -- One row per alert actually claimed, so usage thresholds email
      -- once per period and failure alerts throttle to once an hour.
      CREATE TABLE IF NOT EXISTS notification_events (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_id, kind, dedupe_key)
      );
      CREATE TABLE IF NOT EXISTS totp_challenges (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Magic-link sign-ins that still owe an authenticator code:
      -- the link proved the inbox, so email codes must not be
      -- accepted for that challenge.
      ALTER TABLE totp_challenges
        ADD COLUMN IF NOT EXISTS authenticator_only BOOLEAN
        NOT NULL DEFAULT FALSE;
      -- One live email code per user and purpose (setup, login,
      -- change). Sending a fresh code replaces the old one.
      CREATE TABLE IF NOT EXISTS email_2fa_codes (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL CHECK (purpose IN ('setup', 'login', 'change')),
        code_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NOT NULL,
        last_sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (user_id, purpose)
      );
      -- Accounts created before verification existed are trusted. New
      -- signups carry a verification token hash, so this cannot mark a
      -- pending signup verified on a later boot.
      UPDATE users SET email_verified_at = created_at
       WHERE email_verified_at IS NULL AND verification_token_hash IS NULL;
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS checks (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
        email TEXT NOT NULL DEFAULT '',
        verdict TEXT NOT NULL DEFAULT '',
        risk INTEGER,
        claim_context TEXT NOT NULL DEFAULT '',
        result_json JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Migration for API/Gorgias checks: where a check came from + ticket.
      ALTER TABLE checks ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'dashboard';
      ALTER TABLE checks ADD COLUMN IF NOT EXISTS ticket_id TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS checks_user_created_idx
        ON checks (user_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS checks_verdict_idx ON checks (verdict);
      CREATE INDEX IF NOT EXISTS checks_source_idx ON checks (source);
      CREATE INDEX IF NOT EXISTS checks_ticket_idx ON checks (ticket_id);
      -- Photo-source checker removed Dec 30, 2026: drop its legacy
      -- fingerprint index and any rows it held.
      DROP TABLE IF EXISTS photo_fingerprints;
      -- Training labels for checks. One current label per check; the
      -- photo itself is never stored, only verdict/evidence metadata.
      CREATE TABLE IF NOT EXISTS check_feedback (
        check_id BIGINT PRIMARY KEY REFERENCES checks(id) ON DELETE CASCADE,
        label TEXT NOT NULL CHECK (label IN ('correct', 'wrong', 'unsure')),
        note TEXT NOT NULL DEFAULT '',
        reason_code TEXT NOT NULL DEFAULT '',
        reviewed_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS check_feedback_label_idx
        ON check_feedback (label);
      -- Customer reports from the dashboard, kept separate from admin
      -- labels so an admin review never erases what the user reported.
      -- No email is sent; reports surface in admin Customer feedback only.
      CREATE TABLE IF NOT EXISTS user_check_feedback (
        check_id BIGINT PRIMARY KEY REFERENCES checks(id) ON DELETE CASCADE,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        label TEXT NOT NULL CHECK (label IN ('correct', 'wrong')),
        note TEXT NOT NULL DEFAULT '',
        reason_code TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS user_check_feedback_label_idx
        ON user_check_feedback (label);
      -- Feedback reason codes (master spec, Jan 1 2027).
      ALTER TABLE check_feedback
        ADD COLUMN IF NOT EXISTS reason_code TEXT NOT NULL DEFAULT '';
      ALTER TABLE user_check_feedback
        ADD COLUMN IF NOT EXISTS reason_code TEXT NOT NULL DEFAULT '';
      CREATE TABLE IF NOT EXISTS api_keys (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL DEFAULT 'API key',
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL DEFAULT '',
        last4 TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_used_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS api_keys_user_idx ON api_keys (user_id);
      -- Per-user Gorgias connection. api_key_encrypted is AES-256-GCM
      -- ciphertext (see lib/gorgias.js), never the plain key.
      CREATE TABLE IF NOT EXISTS gorgias_connections (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        subdomain TEXT NOT NULL,
        email TEXT NOT NULL,
        api_key_encrypted TEXT NOT NULL,
        api_key_last4 TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS unlocks (
        email TEXT PRIMARY KEY,
        source TEXT NOT NULL DEFAULT 'demo-unlock',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Pricing update Dec 2026: Starter 200 to 1,000 checks, Growth
      -- 1,000 to 5,000. Existing users keep their plan; only the old
      -- standard limits move up, custom limits are left alone.
      UPDATE users SET checks_limit = 1000 WHERE plan = 'starter' AND checks_limit = 200;
      UPDATE users SET checks_limit = 5000 WHERE plan = 'growth' AND checks_limit = 1000;
      CREATE TABLE IF NOT EXISTS waitlist (
        email TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        company TEXT NOT NULL DEFAULT '',
        team_size TEXT NOT NULL DEFAULT '',
        crm TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'waitlist',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Transactional email audit log for admin Email. Metadata only:
      -- never the body, because reset and verification links are
      -- secrets and demo evidence does not need a second copy here.
      CREATE TABLE IF NOT EXISTS email_logs (
        id BIGSERIAL PRIMARY KEY,
        template TEXT NOT NULL DEFAULT 'email',
        recipient TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT 'none',
        status TEXT NOT NULL DEFAULT 'failed'
          CHECK (status IN ('sent', 'skipped', 'failed')),
        provider_id TEXT,
        error TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS email_logs_created_idx
        ON email_logs (created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS email_logs_recipient_idx
        ON email_logs (recipient, created_at DESC);
      -- Exact catalog row behind a send (billing variants and admin
      -- alert copies share a function), so admin logs and per
      -- template summaries can name the real template.
      ALTER TABLE email_logs ADD COLUMN IF NOT EXISTS template_id TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS email_logs_template_idx
        ON email_logs (template_id, created_at DESC);
      -- Admin-edited email subject/body overrides, one per catalog
      -- template. Reset deletes the row and defaults take over.
      CREATE TABLE IF NOT EXISTS email_template_overrides (
        template_id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      -- Anonymous demo cap hits (demo checks + demo verdict emails).
      -- Persisted so a deploy or restart cannot reset the 2-per-day
      -- personal cap or the global cap. Bucket is a SHA-256 hash of
      -- namespace + email (+ IP for checks), never the raw values,
      -- so this table holds no new personal data. Rows older than
      -- the rolling window are pruned on each consume.
      CREATE TABLE IF NOT EXISTS demo_cap_hits (
        id BIGSERIAL PRIMARY KEY,
        bucket TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS demo_cap_hits_bucket_idx
        ON demo_cap_hits (bucket, created_at DESC);
      -- First-party landing analytics. Daily aggregate counts only,
      -- plus one-way daily visitor hashes kept just long enough to
      -- dedupe today/yesterday. No IP address, browser string, cookie
      -- id, full referrer, path, or query string is stored. Country,
      -- state/region, city, and referrer domain live in
      -- visitor_dimensions as separate daily totals, never combined
      -- per visitor, and are pruned after 90 days.
      CREATE TABLE IF NOT EXISTS visitor_days (
        day DATE PRIMARY KEY,
        pageviews BIGINT NOT NULL DEFAULT 0,
        unique_visitors BIGINT NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS visitor_hashes (
        day DATE NOT NULL,
        visitor_hash TEXT NOT NULL,
        PRIMARY KEY (day, visitor_hash)
      );
      CREATE INDEX IF NOT EXISTS visitor_hashes_day_idx
        ON visitor_hashes (day);
      CREATE TABLE IF NOT EXISTS visitor_dimensions (
        day DATE NOT NULL,
        dimension TEXT NOT NULL,
        value TEXT NOT NULL,
        pageviews BIGINT NOT NULL DEFAULT 0,
        unique_visitors BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (day, dimension, value)
      );
      CREATE INDEX IF NOT EXISTS visitor_dimensions_day_idx
        ON visitor_dimensions (day);
      `);
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))',
        ['nautilus-init']).catch(() => {});
      client.release();
    }
  }

  async isUnlocked(email) {
    const r = await this.pool.query(
      'SELECT 1 FROM unlocks WHERE email = $1 UNION SELECT 1 FROM waitlist WHERE email = $1 LIMIT 1',
      [email]
    );
    return r.rowCount > 0;
  }

  async addUnlock(email) {
    const r = await this.pool.query(
      'INSERT INTO unlocks (email) VALUES ($1) ON CONFLICT (email) DO NOTHING',
      [email]
    );
    return r.rowCount > 0;
  }

  // Demo cap gate, persisted: check the personal and global buckets
  // before consuming either, so a block on one does not burn the
  // other. Returns the block reason (or null when the hit was
  // recorded) plus remaining counts. The advisory lock serializes
  // cap checks per namespace, so overlapping deploys or extra
  // instances cannot both slip past the limit.
  async consumeDemoCap(args) {
    const cap = cleanDemoCapArgs(args);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
        ['nautilus-demo-cap:' + cap.namespace]);
      await client.query(
        'DELETE FROM demo_cap_hits WHERE bucket LIKE $1 AND created_at <= $2',
        [cap.namespace + ':%', cap.cutoff]);
      const r = await client.query(
        `SELECT bucket, COUNT(*)::int AS n FROM demo_cap_hits
          WHERE bucket IN ($1, $2) AND created_at > $3
          GROUP BY bucket`,
        [cap.personalBucket, cap.globalBucket, cap.cutoff]);
      const counts = new Map(r.rows.map((row) => [row.bucket, Number(row.n) || 0]));
      const personalUsed = counts.get(cap.personalBucket) || 0;
      const globalUsed = counts.get(cap.globalBucket) || 0;
      let block = null;
      if (personalUsed >= cap.personalLimit) block = 'personal';
      else if (globalUsed >= cap.globalLimit) block = 'global';
      if (block) {
        await client.query('ROLLBACK');
        return demoCapResult(cap, block, personalUsed, globalUsed);
      }
      await client.query(
        'INSERT INTO demo_cap_hits (bucket, created_at) VALUES ($1, $3), ($2, $3)',
        [cap.personalBucket, cap.globalBucket, cap.now]);
      await client.query('COMMIT');
      return demoCapResult(cap, null, personalUsed + 1, globalUsed + 1);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }


  async recordLandingVisit(args = {}) {
    const { day, visitorHash } = args;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ||
        !/^[a-f0-9]{64}$/.test(String(visitorHash || ''))) return null;
    const dimensions = landingDimensionEntries(args);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        ['nautilus-visitor-analytics']);
      const inserted = await client.query(
        `INSERT INTO visitor_hashes (day, visitor_hash)
         VALUES ($1::date, $2) ON CONFLICT DO NOTHING RETURNING 1`,
        [day, visitorHash]);
      const isNewVisitor = inserted.rowCount > 0;
      const r = await client.query(
        `INSERT INTO visitor_days (day, pageviews, unique_visitors)
         VALUES ($1::date, 1, $2)
         ON CONFLICT (day) DO UPDATE SET
           pageviews = visitor_days.pageviews + 1,
           unique_visitors = visitor_days.unique_visitors + $2
         RETURNING to_char(day, 'YYYY-MM-DD') AS day,
           pageviews, unique_visitors`,
        [day, isNewVisitor ? 1 : 0]);
      // Separate daily totals per dimension. A unique visitor is
      // attributed to the country/region/city/referrer of their
      // first pageview that day; pageviews count every view.
      for (const [dimension, value] of dimensions) {
        await client.query(
          `INSERT INTO visitor_dimensions
             (day, dimension, value, pageviews, unique_visitors)
           VALUES ($1::date, $2, $3, 1, $4)
           ON CONFLICT (day, dimension, value) DO UPDATE SET
             pageviews = visitor_dimensions.pageviews + 1,
             unique_visitors = visitor_dimensions.unique_visitors + $4`,
          [day, dimension, value, isNewVisitor ? 1 : 0]);
      }
      // Aggregates stay; hashes only need to survive the day boundary.
      // Dimension totals are pruned after 90 days.
      await client.query(
        `DELETE FROM visitor_hashes
          WHERE day < $1::date - interval '1 day'`, [day]);
      await client.query(
        `DELETE FROM visitor_dimensions
          WHERE day < $1::date - interval '90 days'`, [day]);
      await client.query('COMMIT');
      const row = r.rows[0] || {};
      return {
        date: row.day || day,
        pageviews: Number(row.pageviews) || 0,
        uniqueVisitors: Number(row.unique_visitors) || 0,
        isNewVisitor,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async visitorAnalytics(today) {
    const r = await this.pool.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day,
              pageviews, unique_visitors
         FROM visitor_days
        WHERE day > $1::date - interval '30 days'
          AND day <= $1::date
        ORDER BY day`, [today]);
    const d = await this.pool.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, dimension, value,
              pageviews, unique_visitors
         FROM visitor_dimensions
        WHERE day > $1::date - interval '30 days'
          AND day <= $1::date`, [today]);
    return {
      ...summarizeVisitorDays(r.rows, today),
      dimensions: summarizeVisitorDimensions(d.rows, today),
    };
  }

  async addEmailLog(entry) {
    const clean = cleanEmailLog(entry);
    const r = await this.pool.query(
      `INSERT INTO email_logs
         (template, template_id, recipient, subject, provider, status,
          provider_id, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [clean.template, clean.templateId, clean.recipient, clean.subject,
        clean.provider, clean.status, clean.providerId, clean.error]);
    // Keep the audit log bounded on the free database. The admin UI
    // only needs recent delivery history, not every send forever.
    await this.pool.query(
      `DELETE FROM email_logs WHERE id IN (
         SELECT id FROM email_logs ORDER BY created_at DESC, id DESC
         OFFSET 1000)`);
    return normalizeEmailLog(r.rows[0]);
  }

  async listEmailLogs(limit = 100, filters = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const clean = cleanEmailLogFilters(filters);
    const where = [];
    const params = [];
    if (clean.q) {
      params.push('%' + clean.q + '%');
      where.push(`(lower(recipient) LIKE $${params.length}
        OR lower(subject) LIKE $${params.length})`);
    }
    if (clean.template) {
      params.push(clean.template);
      where.push(`(template_id = $${params.length}
        OR template = $${params.length})`);
    }
    if (clean.status) {
      params.push(clean.status);
      where.push(`status = $${params.length}`);
    }
    params.push(lim);
    const r = await this.pool.query(
      `SELECT * FROM email_logs
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length}`, params);
    return r.rows.map(normalizeEmailLog);
  }

  async getEmailLog(id) {
    if (!/^\d+$/.test(String(id || ''))) return null;
    const r = await this.pool.query(
      'SELECT * FROM email_logs WHERE id = $1', [id]);
    return r.rows[0] ? normalizeEmailLog(r.rows[0]) : null;
  }

  // Per catalog template: total sent, and who the last sent message
  // went to and when. Metadata only, like the log itself.
  async emailTemplateLogSummary() {
    const r = await this.pool.query(
      `SELECT COALESCE(NULLIF(template_id, ''), template) AS template_key,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
         (array_agg(recipient ORDER BY created_at DESC, id DESC)
           FILTER (WHERE status = 'sent'))[1] AS last_recipient,
         MAX(created_at) FILTER (WHERE status = 'sent') AS last_sent_at,
         (array_agg(status ORDER BY created_at DESC, id DESC))[1] AS last_status,
         MAX(created_at) AS last_at
       FROM email_logs
       GROUP BY COALESCE(NULLIF(template_id, ''), template)`);
    return r.rows.map(normalizeEmailTemplateSummary);
  }

  async getEmailTemplateOverrides() {
    const r = await this.pool.query(
      'SELECT * FROM email_template_overrides ORDER BY template_id');
    return r.rows.map(normalizeEmailTemplateOverride);
  }

  async getEmailTemplateOverride(templateId) {
    const r = await this.pool.query(
      'SELECT * FROM email_template_overrides WHERE template_id = $1',
      [String(templateId || '')]);
    return r.rows[0] ? normalizeEmailTemplateOverride(r.rows[0]) : null;
  }

  async setEmailTemplateOverride(templateId, { subject, body, updatedBy }) {
    const r = await this.pool.query(
      `INSERT INTO email_template_overrides
         (template_id, subject, body, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (template_id) DO UPDATE SET
         subject = EXCLUDED.subject, body = EXCLUDED.body,
         updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING *`,
      [String(templateId), String(subject), String(body),
        String(updatedBy || '')]);
    return normalizeEmailTemplateOverride(r.rows[0]);
  }

  async deleteEmailTemplateOverride(templateId) {
    const r = await this.pool.query(
      'DELETE FROM email_template_overrides WHERE template_id = $1',
      [String(templateId || '')]);
    return r.rowCount > 0;
  }

  async emailLogStats() {
    const r = await this.pool.query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
         COUNT(*) FILTER (WHERE status = 'skipped')::int AS skipped,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
         COUNT(*) FILTER (
           WHERE created_at >= now() - interval '24 hours')::int AS last_24h,
         MAX(created_at) AS last_at
       FROM email_logs`);
    const row = r.rows[0] || {};
    return {
      total: Number(row.total) || 0,
      sent: Number(row.sent) || 0,
      skipped: Number(row.skipped) || 0,
      failed: Number(row.failed) || 0,
      last24h: Number(row.last_24h) || 0,
      lastAt: iso(row.last_at) || null,
    };
  }

  // Returns true if the email was already on the waitlist.
  // 'chatbot' is a legacy lead source kept so existing leads retain
  // their attribution after the widget removal; no new chatbot leads.
  async upsertWaitlist({ email, name, company, teamSize, crm, source }) {
    const cleanSource = source === 'chatbot' ? 'chatbot' : 'waitlist';
    const existing = await this.pool.query('SELECT email FROM waitlist WHERE email = $1', [email]);
    if (existing.rowCount > 0) {
      await this.pool.query(
        `UPDATE waitlist SET
           crm = CASE WHEN $2 <> '' THEN $2 ELSE crm END,
           name = CASE WHEN $3 <> '' THEN $3 ELSE name END,
           company = CASE WHEN $4 <> '' THEN $4 ELSE company END,
           team_size = CASE WHEN $5 <> '' THEN $5 ELSE team_size END,
           source = CASE WHEN $6 = 'chatbot' THEN $6 ELSE source END
         WHERE email = $1`,
        [email, crm, name, company, teamSize, cleanSource]
      );
      return true;
    }
    // Upgrade a demo unlock to a full waitlist entry.
    await this.pool.query('DELETE FROM unlocks WHERE email = $1', [email]);
    await this.pool.query(
      'INSERT INTO waitlist (email, name, company, team_size, crm, source) VALUES ($1, $2, $3, $4, $5, $6)',
      [email, name, company, teamSize, crm, cleanSource]
    );
    return false;
  }

  async createUser({ email, passwordHash, name, company, plan = 'free',
      checksLimit = 20, teamOwnerId = null, teamRole = 'owner',
      emailVerifiedAt = null }) {
    try {
      const r = await this.pool.query(
        `INSERT INTO users (email, password_hash, name, company, plan,
           checks_limit, team_owner_id, team_role, email_verified_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [email, passwordHash, name, company, plan, checksLimit,
         teamOwnerId, teamRole, emailVerifiedAt]
      );
      return normalizeUser(r.rows[0]);
    } catch (err) {
      if (err.code === '23505') return null; // unique violation: email taken
      throw err;
    }
  }

  async getUserByEmail(email) {
    const r = await this.pool.query('SELECT * FROM users WHERE email = $1', [email]);
    return r.rows[0] ? normalizeUser(r.rows[0], true) : null;
  }

  async getUserById(id) {
    const r = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async getUserByStripeCustomerId(customerId) {
    if (!customerId) return null;
    const r = await this.pool.query(
      'SELECT * FROM users WHERE stripe_customer_id = $1', [customerId]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async getUserByStripeSubscriptionId(subscriptionId) {
    if (!subscriptionId) return null;
    const r = await this.pool.query(
      'SELECT * FROM users WHERE stripe_subscription_id = $1', [subscriptionId]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Patch billing fields; only keys present in `fields` are written.
  async updateUserBilling(userId, fields) {
    const cols = {
      plan: 'plan', checksLimit: 'checks_limit',
      stripeCustomerId: 'stripe_customer_id',
      stripeSubscriptionId: 'stripe_subscription_id',
      subscriptionStatus: 'subscription_status',
      currentPeriodEnd: 'current_period_end',
      scaleAmountCents: 'scale_amount_cents',
      scaleChecksLimit: 'scale_checks_limit',
      scaleStatus: 'scale_status',
      scaleStripePriceId: 'scale_stripe_price_id',
      scaleStripeProductId: 'scale_stripe_product_id',
      scaleCheckoutUrl: 'scale_checkout_url',
      scaleCheckoutExpiresAt: 'scale_checkout_expires_at',
    };
    const sets = [];
    const values = [];
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) { values.push(fields[key]); sets.push(`${col} = $${values.length}`); }
    }
    if (!sets.length) return this.getUserById(userId);
    values.push(userId);
    const r = await this.pool.query(
      `UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Name and company, plus email when an admin profile edit supplies
  // it. Keys absent from `fields` keep their current value, so a
  // partial update cannot blank another field. Email uniqueness is
  // case-insensitive and excludes the target account, so saving the
  // same email is allowed. Sessions reference user_id and are left
  // untouched when the login email changes. Returns
  // { duplicateEmail: true } when another account owns the email.
  async updateUserProfile(userId, fields) {
    const sets = [];
    const values = [];
    let emailParam = null;
    for (const col of ['name', 'company', 'email']) {
      if (col in fields && fields[col] !== undefined) {
        values.push(fields[col]);
        sets.push(`${col} = $${values.length}`);
        if (col === 'email') emailParam = values.length;
      }
    }
    if (emailParam) {
      // A changed login email must be verified again, and reset links
      // sent to the old address stop working. Resaving the same email
      // keeps its verified state.
      sets.push(`email_verified_at = CASE
        WHEN lower(email) = lower($${emailParam}) THEN email_verified_at ELSE NULL END`);
      sets.push(`verification_token_hash = CASE
        WHEN lower(email) = lower($${emailParam}) THEN verification_token_hash ELSE NULL END`);
      sets.push(`verification_token_expires_at = CASE
        WHEN lower(email) = lower($${emailParam})
          THEN verification_token_expires_at ELSE NULL END`);
      sets.push(`reset_token_hash = CASE
        WHEN lower(email) = lower($${emailParam}) THEN reset_token_hash ELSE NULL END`);
      sets.push(`reset_token_expires_at = CASE
        WHEN lower(email) = lower($${emailParam}) THEN reset_token_expires_at ELSE NULL END`);
      sets.push(`magic_login_token_hash = CASE
        WHEN lower(email) = lower($${emailParam}) THEN magic_login_token_hash ELSE NULL END`);
      sets.push(`magic_login_expires_at = CASE
        WHEN lower(email) = lower($${emailParam}) THEN magic_login_expires_at ELSE NULL END`);
      sets.push(`magic_login_last_sent_at = CASE
        WHEN lower(email) = lower($${emailParam}) THEN magic_login_last_sent_at ELSE NULL END`);
      sets.push(`pending_email = CASE
        WHEN lower(email) = lower($${emailParam}) THEN pending_email ELSE NULL END`);
      sets.push(`pending_email_token_hash = CASE
        WHEN lower(email) = lower($${emailParam}) THEN pending_email_token_hash ELSE NULL END`);
      sets.push(`pending_email_expires_at = CASE
        WHEN lower(email) = lower($${emailParam})
          THEN pending_email_expires_at ELSE NULL END`);
      sets.push(`pending_email_last_sent_at = CASE
        WHEN lower(email) = lower($${emailParam})
          THEN pending_email_last_sent_at ELSE NULL END`);
    }
    if (!sets.length) return this.getUserById(userId);
    values.push(userId);
    const duplicateGuard = emailParam
      ? ` AND NOT EXISTS (
            SELECT 1 FROM users other
            WHERE other.id <> users.id
              AND lower(other.email) = lower($${emailParam})
          )`
      : '';
    try {
      const r = await this.pool.query(
        `UPDATE users SET ${sets.join(', ')}
         WHERE id = $${values.length}${duplicateGuard}
         RETURNING *`,
        values);
      if (r.rows[0]) return normalizeUser(r.rows[0]);
      if (emailParam && await this.getUserById(userId)) {
        return { duplicateEmail: true };
      }
      return null;
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      if (err.code === '23505') return { duplicateEmail: true };
      throw err;
    }
  }

  // Notification preferences. Only keys present are written, so a
  // customer toggle can never clobber the separate admin toggles.
  async updateNotificationSettings(userId, fields) {
    const cols = {
      usageEmail: 'notify_usage_email',
      failureEmail: 'notify_failure_email',
      adminUsageEmail: 'admin_notify_usage_email',
      adminFailureEmail: 'admin_notify_failure_email',
      adminSignupEmail: 'admin_notify_signup_email',
      adminSubscriptionEmail: 'admin_notify_subscription_email',
    };
    const sets = [];
    const values = [];
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) {
        values.push(Boolean(fields[key]));
        sets.push(`${col} = $${values.length}`);
      }
    }
    if (!sets.length) return this.getUserById(userId);
    values.push(userId);
    try {
      const r = await this.pool.query(
        `UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
        values);
      return r.rows[0] ? normalizeUser(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
  }

  // Custom reply settings. Only keys present are written.
  async updateReplySettings(userId, fields) {
    const cols = {
      voice: 'reply_voice', policy: 'reply_policy', signOff: 'reply_signoff',
    };
    const sets = [];
    const values = [];
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) {
        values.push(String(fields[key] || ''));
        sets.push(`${col} = $${values.length}`);
      }
    }
    if (!sets.length) return this.getUserById(userId);
    values.push(userId);
    try {
      const r = await this.pool.query(
        `UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`,
        values);
      return r.rows[0] ? normalizeUser(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
  }

  // Company logo data URL on the owner row; null removes it.
  async updateCompanyLogo(userId, dataUrl) {
    try {
      const r = await this.pool.query(
        'UPDATE users SET company_logo = $1 WHERE id = $2 RETURNING *',
        [dataUrl || null, userId]);
      return r.rows[0] ? normalizeUser(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
  }

  // Average refund/replacement cost in cents; null clears it and
  // hides every savings figure again.
  async updateAvgReplacementCost(userId, cents) {
    try {
      const r = await this.pool.query(
        'UPDATE users SET avg_replacement_cost_cents = $1 WHERE id = $2 RETURNING *',
        [cents == null ? null : cents, userId]);
      return r.rows[0] ? normalizeUser(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
  }

  async getUsersByEmails(emails) {
    const wanted = [...new Set((emails || [])
      .map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))];
    if (!wanted.length) return [];
    const r = await this.pool.query(
      'SELECT * FROM users WHERE lower(email) = ANY($1::text[])', [wanted]);
    return r.rows.map((row) => normalizeUser(row));
  }

  // Claim an alert slot. True only for the first claim of this
  // user + kind + dedupe key, so restarts and races cannot re-email.
  async claimNotification(userId, kind, dedupeKey) {
    const r = await this.pool.query(
      `INSERT INTO notification_events (user_id, kind, dedupe_key)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, kind, dedupe_key) DO NOTHING`,
      [userId, String(kind).slice(0, 80), String(dedupeKey).slice(0, 300)]);
    return r.rowCount > 0;
  }

  // ---------- team seats ----------
  // Members include the owner row first. Invites are pending only.
  async listTeam(ownerId) {
    const [members, invites] = await Promise.all([
      this.pool.query(
        `SELECT * FROM users
          WHERE id = $1 OR team_owner_id = $1
          ORDER BY (team_owner_id IS NOT NULL), created_at ASC, id ASC`,
        [ownerId]),
      this.pool.query(
        `SELECT * FROM team_invites
          WHERE owner_id = $1 AND accepted_at IS NULL
            AND expires_at > now()
          ORDER BY created_at DESC, id DESC`,
        [ownerId]),
    ]);
    return {
      members: members.rows.map((row) => normalizeUser(row)),
      invites: invites.rows.map(normalizeTeamInvite),
    };
  }

  // Seats in use: owner + seats + live pending invites.
  async countTeamSeats(ownerId) {
    const r = await this.pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM users
           WHERE id = $1 OR team_owner_id = $1) +
         (SELECT COUNT(*)::int FROM team_invites
           WHERE owner_id = $1 AND accepted_at IS NULL
             AND expires_at > now()) AS n`,
      [ownerId]);
    return r.rows[0].n;
  }

  // Re-inviting the same email refreshes the pending invite (new
  // token, role, and expiry) instead of stacking duplicates.
  async createTeamInvite({ ownerId, email, role, tokenHash, invitedById,
      expiresAt }) {
    const r = await this.pool.query(
      `INSERT INTO team_invites
         (owner_id, email, role, token_hash, invited_by_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (owner_id, lower(email)) WHERE accepted_at IS NULL
       DO UPDATE SET role = EXCLUDED.role,
         token_hash = EXCLUDED.token_hash,
         invited_by_id = EXCLUDED.invited_by_id,
         expires_at = EXCLUDED.expires_at
       RETURNING *`,
      [ownerId, email, role, tokenHash, invitedById, expiresAt]);
    return normalizeTeamInvite(r.rows[0]);
  }

  async getTeamInviteByTokenHash(tokenHash) {
    const r = await this.pool.query(
      `SELECT i.*, o.name AS owner_name, o.company AS owner_company,
              o.email AS owner_email, o.plan AS owner_plan
         FROM team_invites i JOIN users o ON o.id = i.owner_id
        WHERE i.token_hash = $1`,
      [tokenHash]);
    if (!r.rows[0]) return null;
    const invite = normalizeTeamInvite(r.rows[0]);
    invite.owner = {
      id: r.rows[0].owner_id,
      name: r.rows[0].owner_name || '',
      company: r.rows[0].owner_company || '',
      email: r.rows[0].owner_email || '',
      plan: r.rows[0].owner_plan || 'free',
    };
    invite.expired = new Date(invite.expiresAt) <= new Date();
    return invite;
  }

  async refreshTeamInvite(ownerId, inviteId, tokenHash, expiresAt) {
    let r;
    try {
      r = await this.pool.query(
        `UPDATE team_invites SET token_hash = $3, expires_at = $4
          WHERE id = $1 AND owner_id = $2 AND accepted_at IS NULL
          RETURNING *`,
        [inviteId, ownerId, tokenHash, expiresAt]);
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
    return r.rows[0] ? normalizeTeamInvite(r.rows[0]) : null;
  }

  async deleteTeamInvite(ownerId, inviteId) {
    try {
      const r = await this.pool.query(
        `DELETE FROM team_invites
          WHERE id = $1 AND owner_id = $2 AND accepted_at IS NULL
          RETURNING *`,
        [inviteId, ownerId]);
      return r.rows[0] ? normalizeTeamInvite(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
  }

  // Join the team: the accepting account becomes a seat on the owner.
  // Its own plan fields go back to Free defaults; the shared plan is
  // always read from the owner, so nothing here can double-bill.
  async acceptTeamInvite(tokenHash, userId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT * FROM team_invites
          WHERE token_hash = $1 AND accepted_at IS NULL
            AND expires_at > now() FOR UPDATE`,
        [tokenHash]);
      if (!found.rows[0]) { await client.query('ROLLBACK'); return null; }
      const invite = found.rows[0];
      const updated = await client.query(
        `UPDATE users SET team_owner_id = $2, team_role = $3,
           plan = 'free', checks_limit = 20,
           email_verified_at = COALESCE(email_verified_at, now())
          WHERE id = $1 RETURNING *`,
        [userId, invite.owner_id, invite.role]);
      if (!updated.rows[0]) { await client.query('ROLLBACK'); return null; }
      await client.query(
        'UPDATE team_invites SET accepted_at = now() WHERE id = $1',
        [invite.id]);
      await client.query('COMMIT');
      return {
        user: normalizeUser(updated.rows[0]),
        invite: normalizeTeamInvite(invite),
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async updateTeamMemberRole(ownerId, memberId, role) {
    try {
      const r = await this.pool.query(
        `UPDATE users SET team_role = $3
          WHERE id = $1 AND team_owner_id = $2 RETURNING *`,
        [memberId, ownerId, role]);
      return r.rows[0] ? normalizeUser(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
  }

  // Removing a seat (or leaving) turns the login back into its own
  // Free account. Their past checks stay with them; team usage and
  // history simply stop including them from that moment.
  async detachTeamMember(ownerId, memberId) {
    try {
      const r = await this.pool.query(
        `UPDATE users SET team_owner_id = NULL, team_role = 'owner',
           plan = 'free', checks_limit = 20
          WHERE id = $1 AND team_owner_id = $2 RETURNING *`,
        [memberId, ownerId]);
      return r.rows[0] ? normalizeUser(r.rows[0]) : null;
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
  }

  async getSetting(key) {
    const r = await this.pool.query('SELECT value FROM settings WHERE key = $1', [key]);
    return r.rows[0] ? r.rows[0].value : null;
  }

  async setSetting(key, value) {
    await this.pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, String(value)]);
  }

  async createSession(tokenHash, userId, expiresAt) {
    await this.queryWithRetry(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, userId, expiresAt]
    );
  }

  async getSessionUser(tokenHash) {
    const r = await this.queryWithRetry(
      `SELECT u.*, s.expires_at AS session_expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash]
    );
    if (!r.rows[0]) return null;
    const user = normalizeUser(r.rows[0]);
    user.sessionExpiresAt = new Date(r.rows[0].session_expires_at).toISOString();
    return user;
  }

  async deleteSession(tokenHash) {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  // Sliding renewal: push a still-valid session back to a full window.
  async extendSession(tokenHash, expiresAt) {
    const r = await this.queryWithRetry(
      `UPDATE sessions SET expires_at = $2
       WHERE token_hash = $1 AND expires_at > now()`,
      [tokenHash, expiresAt]);
    return r.rowCount > 0;
  }

  // Usage is counted per calendar month (plans are monthly). An admin
  // usage reset moves the start of the counting window to usage_reset_at.
  // Shared team usage: whoever asks (owner or seat), the count is the
  // whole team's checks against the owner's limit and reset time.
  async countChecksThisMonth(userId) {
    const r = await this.pool.query(
      `WITH actor AS (
         SELECT COALESCE(team_owner_id, id) AS owner_id
           FROM users WHERE id = $1)
       SELECT COUNT(*)::int AS n
         FROM checks c
         JOIN users member ON member.id = c.user_id
         JOIN users owner ON owner.id =
           (SELECT owner_id FROM actor)
        WHERE COALESCE(member.team_owner_id, member.id) = owner.id
          AND COALESCE(c.source, '') NOT IN ('training', 'admin')
          AND c.created_at >= GREATEST((date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
              COALESCE(owner.usage_reset_at, (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')))`,
      [userId]
    );
    return r.rows[0].n;
  }

  async addCheck({ userId, email, verdict, risk, claimContext, result, source,
      ticketId }) {
    const r = await this.pool.query(
      `INSERT INTO checks (user_id, email, verdict, risk, claim_context, result_json, source, ticket_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, verdict, risk, claim_context, source, ticket_id, created_at`,
      [userId || null, email || '', verdict || '', risk == null ? null : risk,
       claimContext || '', result ? JSON.stringify(result) : null,
       source || 'dashboard', ticketId ? String(ticketId).slice(0, 120) : '']
    );
    return normalizeCheck(r.rows[0]);
  }

  // ---------- API keys ----------
  // Returns the key record, or null when the user already has 5 active keys.
  async createApiKey(userId, { name, keyHash, keyPrefix, last4 }) {
    const active = await this.pool.query(
      'SELECT COUNT(*)::int AS n FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL',
      [userId]);
    if (active.rows[0].n >= 5) return null;
    const r = await this.pool.query(
      `INSERT INTO api_keys (user_id, name, key_hash, key_prefix, last4)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, key_prefix, last4, created_at, last_used_at, revoked_at`,
      [userId, name, keyHash, keyPrefix, last4]);
    return normalizeApiKey(r.rows[0]);
  }

  async listApiKeys(userId) {
    const r = await this.pool.query(
      `SELECT id, name, key_prefix, last4, created_at, last_used_at, revoked_at
         FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50`,
      [userId]);
    return r.rows.map(normalizeApiKey);
  }

  async revokeApiKey(userId, keyId) {
    let r;
    try {
      r = await this.pool.query(
        `UPDATE api_keys SET revoked_at = now()
          WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL
          RETURNING id, name, key_prefix, last4, created_at, last_used_at, revoked_at`,
        [keyId, userId]);
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
    return r.rows[0] ? normalizeApiKey(r.rows[0]) : null;
  }

  // Resolve a bearer key hash to its owner; touches last_used_at.
  // Returns { user, apiKey } or null. Suspended owners are returned too,
  // the caller decides the 403 so it can say why.
  async getApiKeyUser(keyHash) {
    const r = await this.pool.query(
      `SELECT u.*, k.id AS key_id, k.name AS key_name, k.key_prefix, k.last4
         FROM api_keys k JOIN users u ON u.id = k.user_id
        WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, [keyHash]);
    if (!r.rows[0]) return null;
    await this.pool.query('UPDATE api_keys SET last_used_at = now() WHERE id = $1',
      [r.rows[0].key_id]);
    return {
      user: normalizeUser(r.rows[0]),
      apiKey: { id: r.rows[0].key_id, name: r.rows[0].key_name,
                prefix: r.rows[0].key_prefix, last4: r.rows[0].last4 },
    };
  }

  // ---------- Gorgias connection ----------
  async getGorgiasConnection(userId) {
    const r = await this.pool.query(
      'SELECT * FROM gorgias_connections WHERE user_id = $1', [userId]);
    return r.rows[0] ? normalizeGorgiasConnection(r.rows[0], true) : null;
  }

  async saveGorgiasConnection(userId, { subdomain, email, apiKeyEncrypted, apiKeyLast4 }) {
    const r = await this.pool.query(
      `INSERT INTO gorgias_connections
         (user_id, subdomain, email, api_key_encrypted, api_key_last4)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET
         subdomain = EXCLUDED.subdomain, email = EXCLUDED.email,
         api_key_encrypted = EXCLUDED.api_key_encrypted,
         api_key_last4 = EXCLUDED.api_key_last4, updated_at = now()
       RETURNING *`,
      [userId, subdomain, email, apiKeyEncrypted, apiKeyLast4]);
    return normalizeGorgiasConnection(r.rows[0]);
  }

  async deleteGorgiasConnection(userId) {
    const r = await this.pool.query(
      'DELETE FROM gorgias_connections WHERE user_id = $1', [userId]);
    return r.rowCount > 0;
  }

  // Dedupe: has this exact ticket attachment already been checked?
  // Stops the verdict internal note from retriggering a second check.
  async hasGorgiasAttachmentCheck(userId, ticketId, attachmentKey) {
    const r = await this.pool.query(
      `SELECT 1 FROM checks
        WHERE user_id = $1 AND source = 'gorgias' AND ticket_id = $2
          AND result_json->>'gorgiasAttachmentKey' = $3 LIMIT 1`,
      [userId, String(ticketId), attachmentKey]);
    return r.rowCount > 0;
  }


  // ---------- training and customer feedback review ----------
  // Training is scoped to the signed-in admin's own training uploads.
  // Customer feedback is every customer check (not training or admin), including user
  // reports from the dashboard. The two scopes never mix.
  reviewScopeSql(scope, admin, firstParam) {
    if (scope === 'training') {
      return {
        clause: `c.source = 'training' AND (c.user_id = $${firstParam}
          OR (c.user_id IS NULL AND lower(c.email) = lower($${firstParam + 1})))`,
        params: [admin && admin.id, (admin && admin.email) || ''],
      };
    }
    return { clause: "COALESCE(c.source, '') NOT IN ('training', 'admin')", params: [] };
  }

  async listReviewChecks(limit = 100, filter = 'all', scope = 'customer', admin = null) {
    const lim = Math.min(Math.max(1, limit|0), 500);
    const f = normalizeTrainingFilter(filter);
    const scoped = this.reviewScopeSql(scope, admin, 2);
    const params = [lim, ...scoped.params];
    const clauses = [scoped.clause];
    // Effective label: an admin label wins, otherwise the user report.
    if (f === 'unlabeled') clauses.push('fb.check_id IS NULL AND uf.check_id IS NULL');
    else if (f === 'labeled') clauses.push('(fb.check_id IS NOT NULL OR uf.check_id IS NOT NULL)');
    else if (f === 'reported') clauses.push('uf.check_id IS NOT NULL');
    else if (f === 'reported_wrong') clauses.push("uf.label = 'wrong'");
    else if (f !== 'all') {
      params.push(f);
      clauses.push(`COALESCE(fb.label, uf.label) = $${params.length}`);
    }
    const r = await this.pool.query(
      `SELECT c.id, c.created_at, c.email, c.user_id, u.email AS user_email,
              c.verdict, c.risk, c.claim_context, c.result_json, c.source,
              c.ticket_id, gc.subdomain AS gorgias_subdomain,
              fb.label AS feedback_label, fb.note AS feedback_note,
              fb.reason_code AS feedback_reason_code,
              fb.reviewed_by AS feedback_reviewed_by,
              fb.created_at AS feedback_created_at,
              fb.updated_at AS feedback_updated_at,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              ru.email AS user_feedback_reported_by,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         FROM checks c
         LEFT JOIN users u ON u.id = c.user_id
         LEFT JOIN gorgias_connections gc ON gc.user_id = c.user_id
         LEFT JOIN check_feedback fb ON fb.check_id = c.id
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
         LEFT JOIN users ru ON ru.id = uf.user_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY c.created_at DESC, c.id DESC LIMIT $1`, params);
    return r.rows.map(normalizeTrainingCheck);
  }

  async listTrainingChecks(limit = 100, filter = 'all', admin = null) {
    return this.listReviewChecks(limit, filter, 'training', admin);
  }

  async listCustomerFeedbackChecks(limit = 100, filter = 'all') {
    return this.listReviewChecks(limit, filter, 'customer', null);
  }

  async reviewStats(scope = 'customer', admin = null) {
    const scoped = this.reviewScopeSql(scope, admin, 1);
    const [total, labeled, sources] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(*)::int AS n FROM checks c WHERE ${scoped.clause}`,
        scoped.params),
      this.pool.query(
        `SELECT c.verdict, c.source, c.result_json,
                COALESCE(fb.label, uf.label) AS label,
                CASE WHEN fb.check_id IS NOT NULL THEN 'admin'
                     ELSE 'user' END AS feedback_source,
                uf.check_id IS NOT NULL AS has_user_feedback,
                uf.label AS user_feedback_label
           FROM checks c
           LEFT JOIN check_feedback fb ON fb.check_id = c.id
           LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
          WHERE ${scoped.clause}
            AND (fb.check_id IS NOT NULL OR uf.check_id IS NOT NULL)`,
        scoped.params),
      this.pool.query(
        `SELECT COALESCE(NULLIF(c.source, ''), 'dashboard') AS source,
                COUNT(*)::int AS n FROM checks c
          WHERE ${scoped.clause} GROUP BY 1`, scoped.params),
    ]);
    const sourceTotals = {};
    for (const row of sources.rows) sourceTotals[row.source] = row.n;
    return buildTrainingStats(total.rows[0].n, labeled.rows.map((row) => ({
      verdict: row.verdict, source: row.source, label: row.label,
      feedbackSource: row.feedback_source,
      hasUserFeedback: Boolean(row.has_user_feedback),
      userFeedbackLabel: row.user_feedback_label || '',
      groundTruth: trainingGroundTruth(parseResultJson(row.result_json)),
    })), sourceTotals, scope);
  }

  async trainingStats(admin = null) {
    return this.reviewStats('training', admin);
  }

  async customerFeedbackStats() {
    return this.reviewStats('customer', null);
  }

  // Returns the updated training row, or null when the check is gone.
  // label "clear" removes the feedback row.
  async setCheckFeedback(checkId, { label, note, reasonCode, reviewedBy, scope = 'customer', admin = null }) {
    const scoped = this.reviewScopeSql(scope, admin, 2);
    let exists;
    try {
      exists = await this.pool.query(
        `SELECT c.id FROM checks c WHERE c.id = $1 AND ${scoped.clause}`,
        [checkId, ...scoped.params]);
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
    if (!exists.rows[0]) return null;
    if (label === 'clear') {
      await this.pool.query('DELETE FROM check_feedback WHERE check_id = $1', [checkId]);
    } else {
      await this.pool.query(
        `INSERT INTO check_feedback (check_id, label, note, reason_code, reviewed_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (check_id) DO UPDATE SET
           label = EXCLUDED.label, note = EXCLUDED.note,
           reason_code = EXCLUDED.reason_code,
           reviewed_by = EXCLUDED.reviewed_by, updated_at = now()`,
        [checkId, label, note || '', reasonCode || '', reviewedBy || '']);
    }
    const r = await this.pool.query(
      `SELECT c.id, c.created_at, c.email, c.user_id, u.email AS user_email,
              c.verdict, c.risk, c.claim_context, c.result_json, c.source,
              c.ticket_id, gc.subdomain AS gorgias_subdomain,
              fb.label AS feedback_label, fb.note AS feedback_note,
              fb.reason_code AS feedback_reason_code,
              fb.reviewed_by AS feedback_reviewed_by,
              fb.created_at AS feedback_created_at,
              fb.updated_at AS feedback_updated_at,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              ru.email AS user_feedback_reported_by,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         FROM checks c
         LEFT JOIN users u ON u.id = c.user_id
         LEFT JOIN gorgias_connections gc ON gc.user_id = c.user_id
         LEFT JOIN check_feedback fb ON fb.check_id = c.id
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
         LEFT JOIN users ru ON ru.id = uf.user_id
        WHERE c.id = $1`, [checkId]);
    return r.rows[0] ? normalizeTrainingCheck(r.rows[0]) : null;
  }

  async exportReviewDataset(limit = 10000, scope = 'customer', admin = null) {
    const lim = Math.min(Math.max(1, limit|0), 10000);
    const scoped = this.reviewScopeSql(scope, admin, 2);
    const r = await this.pool.query(
      `SELECT c.id, c.created_at, c.email, c.user_id, u.email AS user_email,
              c.verdict, c.risk, c.claim_context, c.result_json, c.source,
              c.ticket_id, gc.subdomain AS gorgias_subdomain,
              fb.label AS feedback_label, fb.note AS feedback_note,
              fb.reason_code AS feedback_reason_code,
              fb.reviewed_by AS feedback_reviewed_by,
              fb.created_at AS feedback_created_at,
              fb.updated_at AS feedback_updated_at,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              ru.email AS user_feedback_reported_by,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         FROM checks c
         LEFT JOIN check_feedback fb ON fb.check_id = c.id
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
         LEFT JOIN users ru ON ru.id = uf.user_id
         LEFT JOIN users u ON u.id = c.user_id
         LEFT JOIN gorgias_connections gc ON gc.user_id = c.user_id
        WHERE ${scoped.clause}
          AND (fb.check_id IS NOT NULL OR uf.check_id IS NOT NULL)
        ORDER BY c.created_at ASC, c.id ASC LIMIT $1`,
      [lim, ...scoped.params]);
    return r.rows.map((row) => trainingExportRow(normalizeTrainingCheck(row)));
  }

  async exportTrainingDataset(limit = 10000, admin = null) {
    return this.exportReviewDataset(limit, 'training', admin);
  }

  async exportCustomerFeedbackDataset(limit = 10000) {
    return this.exportReviewDataset(limit, 'customer', null);
  }

  // Clear only the admin's own training-source checks and the
  // feedback on them. Own means user_id is the admin, or a legacy
  // training check with no user_id carrying the admin email. The
  // admin's dashboard, demo, API, and Gorgias checks stay, as do
  // other customers' checks and feedback, plus all accounts, plans,
  // keys, and integrations. Feedback rows are deleted explicitly
  // before the checks so counts are exact.
  async clearMyTrainingChecks(admin) {
    const own = `source = 'training' AND (user_id = $1
      OR (user_id IS NULL AND lower(email) = lower($2)))`;
    const params = [admin.id, admin.email || ''];
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const adminFeedback = await client.query(
        `DELETE FROM check_feedback
          WHERE check_id IN (SELECT id FROM checks WHERE ${own})`, params);
      const userFeedback = await client.query(
        `DELETE FROM user_check_feedback
          WHERE check_id IN (SELECT id FROM checks WHERE ${own})`, params);
      const checks = await client.query(
        `DELETE FROM checks WHERE ${own}`, params);
      await client.query('COMMIT');
      return {
        deletedChecks: checks.rowCount,
        deletedAdminFeedback: adminFeedback.rowCount,
        deletedUserFeedback: userFeedback.rowCount,
        deletedFeedback: adminFeedback.rowCount + userFeedback.rowCount,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Dashboard verdict feedback. Own checks only; training uploads are
  // admin ground-truth runs, not customer verdicts, so they are out.
  // Returns the normalized check with feedback, or null when the check
  // is not this user's. label "clear" removes the report.
  async setUserCheckFeedback(userId, checkId, { label, note, reasonCode }) {
    let owned;
    try {
      owned = await this.pool.query(
        `SELECT c.id FROM checks c
           JOIN users actor ON actor.id = $2
           JOIN users checker ON checker.id = c.user_id
          WHERE c.id = $1
            AND COALESCE(checker.team_owner_id, checker.id) =
                COALESCE(actor.team_owner_id, actor.id)
            AND COALESCE(c.source, '') NOT IN ('training', 'admin')`,
        [checkId, userId]);
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
    if (!owned.rows[0]) return null;
    if (label === 'clear') {
      await this.pool.query(
        'DELETE FROM user_check_feedback WHERE check_id = $1 AND user_id = $2',
        [checkId, userId]);
    } else {
      await this.pool.query(
        `INSERT INTO user_check_feedback (check_id, user_id, label, note, reason_code)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (check_id) DO UPDATE SET
           user_id = EXCLUDED.user_id, label = EXCLUDED.label,
           note = EXCLUDED.note, reason_code = EXCLUDED.reason_code,
           updated_at = now()`,
        [checkId, userId, label, note || '', reasonCode || '']);
    }
    const r = await this.pool.query(
      `SELECT c.id, c.verdict, c.risk, c.claim_context, c.source,
              c.ticket_id, c.created_at,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         FROM checks c
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
        WHERE c.id = $1`, [checkId]);
    return r.rows[0] ? normalizeCheck(r.rows[0]) : null;
  }


  // ---------- admin ----------
  async adminOverview(limit = 50, q = '') {
    const lim = Math.min(Math.max(1, limit|0), 200);
    const needle = '%' + String(q || '').trim().replace(/[\\%_]/g, '\\$&') + '%';
    const [totals, users, waitlist, unlocks, checks,
           series, verdicts, plans, topCustomers, activity] = await Promise.all([
      this.pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM users WHERE team_owner_id IS NULL) AS users,
          (SELECT COUNT(*)::int FROM users
             WHERE team_owner_id IS NULL AND ((plan IN ('starter','growth')
               AND subscription_status IN ('active','trialing','past_due'))
                OR (plan = 'scale'
               AND scale_status = 'active'))) AS paid_users,
          (SELECT COUNT(*)::int FROM waitlist) AS waitlist,
          (SELECT COUNT(*)::int FROM unlocks) AS demo_unlocks,
          (SELECT COUNT(*)::int FROM checks
             WHERE created_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')) AS checks_this_month,
          (SELECT COUNT(*)::int FROM checks) AS checks_all_time,
          (SELECT COALESCE(SUM(CASE plan
               WHEN 'starter' THEN COALESCE(
                 (SELECT value::numeric FROM settings
                   WHERE key = 'pricing_starter_amount_cents'), 4900)
               WHEN 'growth' THEN COALESCE(
                 (SELECT value::numeric FROM settings
                   WHERE key = 'pricing_growth_amount_cents'), 14900)
               WHEN 'scale' THEN COALESCE(scale_amount_cents, 0)
               ELSE 0 END), 0) / 100
             FROM users
             WHERE team_owner_id IS NULL AND ((plan IN ('starter','growth')
               AND subscription_status IN ('active','trialing','past_due'))
                OR (plan = 'scale'
               AND scale_status = 'active'))) AS estimated_mrr`),
      this.pool.query(
        `SELECT u.id, u.name, u.company, u.email, u.plan, u.subscription_status,
                u.checks_limit, u.created_at, u.is_suspended,
                (SELECT COUNT(*)::int FROM checks c
                   WHERE c.user_id IN (SELECT id FROM users m WHERE COALESCE(m.team_owner_id, m.id) = u.id)
                     AND COALESCE(c.source, '') NOT IN ('training', 'admin')
                     AND c.created_at >= GREATEST((date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
                           COALESCE(u.usage_reset_at, (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')))) AS usage_this_month
           FROM users u
          WHERE u.team_owner_id IS NULL
            AND ($2 = '%%' OR u.name ILIKE $2 OR u.email ILIKE $2 OR u.company ILIKE $2)
          ORDER BY u.created_at DESC, u.id DESC LIMIT $1`, [lim, needle]),
      this.pool.query(
        `SELECT name, email, company, team_size, crm, source, created_at
           FROM waitlist ORDER BY created_at DESC LIMIT $1`, [lim]),
      this.pool.query(
        `SELECT un.email, un.created_at,
                EXISTS (SELECT 1 FROM waitlist w WHERE w.email = un.email) AS upgraded
           FROM unlocks un ORDER BY un.created_at DESC LIMIT $1`, [lim]),
      this.pool.query(
        `SELECT c.id, c.created_at, c.email, c.user_id, u.email AS user_email,
                c.verdict, c.risk, c.claim_context, c.source, c.ticket_id, c.result_json
           FROM checks c LEFT JOIN users u ON u.id = c.user_id
          ORDER BY c.created_at DESC, c.id DESC LIMIT $1`, [lim]),
      // Last 30 UTC days, zero-filled.
      this.pool.query(`
        WITH days AS (
          SELECT (generate_series(
            (now() AT TIME ZONE 'UTC')::date - 29,
            (now() AT TIME ZONE 'UTC')::date,
            interval '1 day'))::date AS day)
        SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
          (SELECT COUNT(*)::int FROM users
             WHERE team_owner_id IS NULL
               AND (created_at AT TIME ZONE 'UTC')::date = d.day) AS signups,
          (SELECT COUNT(*)::int FROM waitlist
             WHERE (created_at AT TIME ZONE 'UTC')::date = d.day) AS waitlist,
          (SELECT COUNT(*)::int FROM unlocks
             WHERE (created_at AT TIME ZONE 'UTC')::date = d.day) AS demo_unlocks,
          (SELECT COUNT(*)::int FROM checks
             WHERE (created_at AT TIME ZONE 'UTC')::date = d.day) AS checks
          FROM days d ORDER BY d.day`),
      this.pool.query(
        `SELECT verdict, COUNT(*)::int AS n FROM checks GROUP BY verdict`),
      this.pool.query(
        `SELECT plan, COUNT(*)::int AS n FROM users WHERE team_owner_id IS NULL GROUP BY plan`),
      this.pool.query(
        `SELECT u.id, u.name, u.company, u.email, u.plan, u.checks_limit,
                (SELECT COUNT(*)::int FROM checks c
                   WHERE c.user_id IN (SELECT id FROM users m WHERE COALESCE(m.team_owner_id, m.id) = u.id)
                     AND COALESCE(c.source, '') NOT IN ('training', 'admin')
                     AND c.created_at >= GREATEST((date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
                           COALESCE(u.usage_reset_at, (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')))) AS usage_this_month
           FROM users u
          WHERE u.team_owner_id IS NULL
          ORDER BY usage_this_month DESC, u.created_at ASC, u.id ASC LIMIT 5`),
      this.pool.query(`
        SELECT * FROM (
          SELECT * FROM (
            SELECT 'signup' AS type, name, email, created_at AS ts, plan AS detail
              FROM users WHERE team_owner_id IS NULL
              ORDER BY created_at DESC, id DESC LIMIT 15) s
          UNION ALL
          SELECT * FROM (
            SELECT 'waitlist' AS type, name, email, created_at AS ts,
                   COALESCE(NULLIF(crm, ''), company, '') AS detail
              FROM waitlist ORDER BY created_at DESC LIMIT 15) w
          UNION ALL
          SELECT * FROM (
            SELECT 'demo_unlock' AS type, '' AS name, email, created_at AS ts,
                   source AS detail
              FROM unlocks ORDER BY created_at DESC LIMIT 15) un
          UNION ALL
          SELECT * FROM (
            SELECT 'check' AS type, COALESCE(u.name, '') AS name,
                   COALESCE(NULLIF(u.email, ''), c.email, '') AS email,
                   c.created_at AS ts,
                   c.verdict || CASE WHEN c.risk IS NOT NULL
                     THEN ' · risk ' || c.risk ELSE '' END AS detail
              FROM checks c LEFT JOIN users u ON u.id = c.user_id
             ORDER BY c.created_at DESC, c.id DESC LIMIT 15) ch
        ) events ORDER BY ts DESC LIMIT 15`),
    ]);
    const t = totals.rows[0];
    return {
      totals: {
        users: t.users, paidUsers: t.paid_users, waitlist: t.waitlist,
        demoUnlocks: t.demo_unlocks, checksThisMonth: t.checks_this_month,
        checksAllTime: t.checks_all_time, estimatedMrr: Number(t.estimated_mrr) || 0,
      },
      users: users.rows.map((r) => ({
        id: r.id, name: r.name || '', company: r.company || '', email: r.email,
        plan: r.plan, status: r.subscription_status || null,
        usageThisMonth: r.usage_this_month, checksLimit: Number(r.checks_limit),
        isSuspended: Boolean(r.is_suspended),
        createdAt: iso(r.created_at),
      })),
      waitlist: waitlist.rows.map((r) => ({
        name: r.name || '', email: r.email, company: r.company || '',
        teamSize: r.team_size || '', crm: r.crm || '', source: r.source || 'waitlist',
        createdAt: iso(r.created_at),
      })),
      demoUnlocks: unlocks.rows.map((r) => ({
        email: r.email, createdAt: iso(r.created_at), upgradedToWaitlist: Boolean(r.upgraded),
      })),
      recentChecks: checks.rows.map((r) => ({
        id: r.id, createdAt: iso(r.created_at),
        email: r.user_email || r.email || '', userId: r.user_id,
        verdict: r.verdict || '', risk: r.risk == null ? null : Number(r.risk),
        claimContext: r.claim_context || '',
        source: r.source || 'dashboard', ticketId: r.ticket_id || '',
        diagnostics: scanDiagnostics(parseResultJson(r.result_json)),
      })),
      analytics: buildAnalytics({
        totals: {
          users: t.users, paidUsers: t.paid_users,
          waitlist: t.waitlist, demoUnlocks: t.demo_unlocks,
        },
        timeseries: series.rows.map((r) => ({
          date: r.day, signups: r.signups, waitlist: r.waitlist,
          demoUnlocks: r.demo_unlocks, checks: r.checks,
        })),
        verdictRows: verdicts.rows.map((r) => [r.verdict, r.n]),
        planRows: plans.rows.map((r) => [r.plan, r.n]),
        topCustomers: topCustomers.rows.map((r) => ({
          id: r.id, name: r.name || '', company: r.company || '', email: r.email,
          plan: r.plan || 'free', usageThisMonth: r.usage_this_month,
          checksLimit: Number(r.checks_limit),
        })),
        activity: activity.rows.map((r) => ({
          type: r.type, name: r.name || '', email: r.email || '',
          detail: r.detail || '', timestamp: iso(r.ts),
        })),
      }),
    };
  }

  async setUserPlan(userId, plan, checksLimit) {
    // Moving off Scale clears the custom terms, so a stale Scale price
    // can never resurface in the admin or in estimated MRR. This is a
    // plan override only; it does not cancel a Stripe subscription.
    const clearScale = plan !== 'scale'
      ? `, scale_amount_cents = NULL, scale_checks_limit = NULL,
           scale_status = NULL, scale_stripe_price_id = NULL,
           scale_checkout_url = NULL, scale_checkout_expires_at = NULL`
      : '';
    const r = await this.pool.query(
      `UPDATE users SET plan = $2, checks_limit = $3${clearScale}
        WHERE id = $1 RETURNING *`,
      [userId, plan, checksLimit]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Everyone with Scale terms: on Scale now, or sent a Scale payment
  // link they have not paid yet. For Admin > Pricing.
  async listScaleCustomers() {
    const r = await this.pool.query(
      `SELECT * FROM users
        WHERE team_owner_id IS NULL
          AND (plan = 'scale' OR scale_amount_cents IS NOT NULL)
        ORDER BY created_at DESC, id DESC LIMIT 200`);
    return r.rows.map((row) => normalizeUser(row));
  }

  // Move everyone on a plan whose limit was the old standard to the new
  // standard (admin pricing edit). Custom limits are left alone.
  async updatePlanChecksLimit(plan, fromLimit, toLimit) {
    const r = await this.pool.query(
      'UPDATE users SET checks_limit = $3 WHERE team_owner_id IS NULL AND plan = $1 AND checks_limit = $2',
      [plan, fromLimit, toLimit]);
    return r.rowCount || 0;
  }

  // Never-worsen pricing rule: raise everyone on a plan who is below the
  // new checks limit up to it. Nobody is ever lowered by a pricing edit,
  // so a higher custom limit stays higher.
  async raisePlanChecksLimit(plan, toLimit) {
    const r = await this.pool.query(
      'UPDATE users SET checks_limit = $2 WHERE team_owner_id IS NULL AND plan = $1 AND checks_limit < $2',
      [plan, toLimit]);
    return r.rowCount || 0;
  }

  // ---------- admin customer management ----------
  async getAdminUserDetail(userId) {
    let r;
    try {
      r = await this.pool.query(
        `SELECT u.*,
                (SELECT COUNT(*)::int FROM checks c
                   WHERE c.user_id IN (SELECT id FROM users m
                     WHERE COALESCE(m.team_owner_id, m.id) = u.id)
                   AND COALESCE(c.source, '') NOT IN ('training', 'admin')
                   AND c.created_at >= GREATEST((date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
                         COALESCE(u.usage_reset_at, (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')))) AS usage_this_month,
                (SELECT COUNT(*)::int FROM checks c
                   WHERE c.user_id IN (SELECT id FROM users m
                     WHERE COALESCE(m.team_owner_id, m.id) = u.id)) AS checks_all_time
           FROM users u WHERE u.id = $1`, [userId]);
    } catch (err) {
      if (err.code === '22P02') return null; // non-numeric id
      throw err;
    }
    if (!r.rows[0]) return null;
    const user = normalizeUser(r.rows[0]);
    return {
      user,
      usageThisMonth: r.rows[0].usage_this_month,
      checksAllTime: r.rows[0].checks_all_time,
      recentChecks: await this.listChecks(userId, 20),
      team: user.teamOwnerId ? null : await this.listTeam(user.id),
    };
  }

  // ---------- two-factor authentication ----------
  // Internal state only: encrypted secret + recovery hashes. This must
  // never reach an HTTP response; normalizeUser exposes status/count.
  // `enabled` is the authenticator; `emailEnabled` is email codes.
  // Either one on means login needs a second factor.
  async getTotpState(userId) {
    let r;
    try {
      r = await this.pool.query(
        `SELECT totp_secret_encrypted, totp_pending_secret_encrypted,
                totp_pending_expires_at, totp_enabled_at, totp_last_counter,
                recovery_code_hashes, email_2fa_enabled_at
           FROM users WHERE id = $1`, [userId]);
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
    if (!r.rows[0]) return null;
    const row = r.rows[0];
    return {
      enabled: Boolean(row.totp_secret_encrypted),
      secretEncrypted: row.totp_secret_encrypted || null,
      pendingSecretEncrypted: row.totp_pending_secret_encrypted || null,
      pendingExpiresAt: iso(row.totp_pending_expires_at) || null,
      enabledAt: iso(row.totp_enabled_at) || null,
      lastCounter: row.totp_last_counter == null
        ? null : Number(row.totp_last_counter),
      recoveryCodeHashes: Array.isArray(row.recovery_code_hashes)
        ? row.recovery_code_hashes : [],
      emailEnabled: Boolean(row.email_2fa_enabled_at),
      emailEnabledAt: iso(row.email_2fa_enabled_at) || null,
    };
  }

  async getTwoFactorState(userId) {
    return this.getTotpState(userId);
  }

  async setTotpPending(userId, secretEncrypted, expiresAt) {
    const r = await this.pool.query(
      `UPDATE users SET totp_pending_secret_encrypted = $2,
              totp_pending_expires_at = $3
        WHERE id = $1 AND totp_secret_encrypted IS NULL RETURNING *`,
      [userId, secretEncrypted, expiresAt]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Moves the pending secret live and stores hashed recovery codes.
  // A null recovery set keeps the existing one (email codes were
  // turned on first and already issued recovery codes).
  async enableTotp(userId, recoveryCodeHashes, lastCounter) {
    const r = await this.pool.query(
      `UPDATE users SET totp_secret_encrypted = totp_pending_secret_encrypted,
              totp_pending_secret_encrypted = NULL,
              totp_pending_expires_at = NULL,
              totp_enabled_at = now(), totp_last_counter = $2,
              recovery_code_hashes = CASE WHEN $3::jsonb IS NULL
                THEN recovery_code_hashes ELSE $3::jsonb END
        WHERE id = $1 AND totp_pending_secret_encrypted IS NOT NULL
          AND totp_pending_expires_at > now()
        RETURNING *`,
      [userId, lastCounter,
        recoveryCodeHashes == null
          ? null : JSON.stringify(recoveryCodeHashes)]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async setTotpLastCounter(userId, counter) {
    await this.pool.query(
      `UPDATE users SET totp_last_counter = $2
        WHERE id = $1
          AND (totp_last_counter IS NULL OR totp_last_counter < $2)`,
      [userId, counter]);
  }

  // Single-use: removes the hash only if it is still present.
  async consumeRecoveryCode(userId, codeHash) {
    const r = await this.pool.query(
      `UPDATE users SET recovery_code_hashes =
              COALESCE((SELECT jsonb_agg(h) FROM jsonb_array_elements_text(
                          recovery_code_hashes) AS h WHERE h <> $2),
                        '[]'::jsonb)
        WHERE id = $1 AND recovery_code_hashes @> $3::jsonb
        RETURNING id`,
      [userId, codeHash, JSON.stringify([codeHash])]);
    return r.rowCount > 0;
  }

  async replaceRecoveryCodes(userId, recoveryCodeHashes) {
    const r = await this.pool.query(
      `UPDATE users SET recovery_code_hashes = $2::jsonb
        WHERE id = $1 AND (totp_secret_encrypted IS NOT NULL
          OR email_2fa_enabled_at IS NOT NULL) RETURNING *`,
      [userId, JSON.stringify(recoveryCodeHashes)]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Turns email codes on or off. Turning off also kills any live
  // email codes; recovery codes go too when no method is left.
  async setEmailTwoFactor(userId, enabled, recoveryCodeHashes = null) {
    let r;
    try {
      r = await this.pool.query(
        `UPDATE users SET
                email_2fa_enabled_at = CASE WHEN $2 THEN now() ELSE NULL END,
                recovery_code_hashes = CASE
                  WHEN $3::jsonb IS NOT NULL THEN $3::jsonb
                  WHEN NOT $2 AND totp_secret_encrypted IS NULL
                    THEN '[]'::jsonb
                  ELSE recovery_code_hashes END
          WHERE id = $1 RETURNING *`,
        [userId, Boolean(enabled),
          recoveryCodeHashes == null
            ? null : JSON.stringify(recoveryCodeHashes)]);
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
    if (!r.rows[0]) return null;
    if (!enabled) {
      await this.pool.query(
        'DELETE FROM email_2fa_codes WHERE user_id = $1', [userId]);
      if (!r.rows[0].totp_secret_encrypted) {
        await this.pool.query(
          'DELETE FROM totp_challenges WHERE user_id = $1', [userId]);
      }
    }
    return normalizeUser(r.rows[0]);
  }

  // Turns the authenticator off only. Email codes and recovery codes
  // stay when email codes are still on.
  async clearAuthenticator(userId) {
    let r;
    try {
      r = await this.pool.query(
        `UPDATE users SET totp_secret_encrypted = NULL,
                totp_pending_secret_encrypted = NULL,
                totp_pending_expires_at = NULL, totp_enabled_at = NULL,
                totp_last_counter = NULL,
                recovery_code_hashes = CASE
                  WHEN email_2fa_enabled_at IS NULL THEN '[]'::jsonb
                  ELSE recovery_code_hashes END
          WHERE id = $1 RETURNING *`, [userId]);
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
    if (!r.rows[0]) return null;
    if (!r.rows[0].email_2fa_enabled_at) {
      await this.pool.query(
        'DELETE FROM totp_challenges WHERE user_id = $1', [userId]);
    }
    return normalizeUser(r.rows[0]);
  }

  // Admin reset: both methods, recovery codes, live email codes, and
  // any open login challenges all go, so password alone works again.
  async clearAllTwoFactor(userId) {
    let r;
    try {
      r = await this.pool.query(
        `UPDATE users SET totp_secret_encrypted = NULL,
                totp_pending_secret_encrypted = NULL,
                totp_pending_expires_at = NULL, totp_enabled_at = NULL,
                totp_last_counter = NULL, email_2fa_enabled_at = NULL,
                recovery_code_hashes = '[]'::jsonb
          WHERE id = $1 RETURNING *`, [userId]);
    } catch (err) {
      if (err.code === '22P02') return null;
      throw err;
    }
    if (!r.rows[0]) return null;
    await this.pool.query(
      'DELETE FROM totp_challenges WHERE user_id = $1', [userId]);
    await this.pool.query(
      'DELETE FROM email_2fa_codes WHERE user_id = $1', [userId]);
    return normalizeUser(r.rows[0]);
  }

  async clearTotp(userId) {
    return this.clearAllTwoFactor(userId);
  }

  // ---------- email two-factor codes ----------
  // One live code per user and purpose; a fresh send replaces it and
  // resets the attempt count. Only the HMAC hash is stored.
  async saveEmailTwoFactorCode({ userId, purpose, codeHash, expiresAt }) {
    await this.pool.query(
      'DELETE FROM email_2fa_codes WHERE expires_at <= now()');
    const r = await this.pool.query(
      `INSERT INTO email_2fa_codes
         (user_id, purpose, code_hash, attempts, expires_at, last_sent_at)
       VALUES ($1, $2, $3, 0, $4, now())
       ON CONFLICT (user_id, purpose) DO UPDATE SET
         code_hash = EXCLUDED.code_hash, attempts = 0,
         expires_at = EXCLUDED.expires_at, last_sent_at = now()
       RETURNING last_sent_at, expires_at`,
      [userId, purpose, codeHash, expiresAt]);
    return {
      lastSentAt: iso(r.rows[0].last_sent_at),
      expiresAt: iso(r.rows[0].expires_at),
    };
  }

  async getEmailTwoFactorCode(userId, purpose) {
    const r = await this.pool.query(
      `SELECT code_hash, attempts, expires_at, last_sent_at
         FROM email_2fa_codes
        WHERE user_id = $1 AND purpose = $2`,
      [userId, purpose]);
    if (!r.rows[0]) return null;
    return {
      codeHash: r.rows[0].code_hash,
      attempts: Number(r.rows[0].attempts) || 0,
      expiresAt: iso(r.rows[0].expires_at),
      lastSentAt: iso(r.rows[0].last_sent_at),
    };
  }

  async bumpEmailTwoFactorCodeAttempts(userId, purpose) {
    const r = await this.pool.query(
      `UPDATE email_2fa_codes SET attempts = attempts + 1
        WHERE user_id = $1 AND purpose = $2 RETURNING attempts`,
      [userId, purpose]);
    return r.rows[0] ? Number(r.rows[0].attempts) : null;
  }

  // Conditional on the hash when given, so consuming a code is
  // single-use even under concurrent submits.
  async deleteEmailTwoFactorCode(userId, purpose, codeHash = null) {
    const r = codeHash
      ? await this.pool.query(
        `DELETE FROM email_2fa_codes
          WHERE user_id = $1 AND purpose = $2 AND code_hash = $3`,
        [userId, purpose, codeHash])
      : await this.pool.query(
        'DELETE FROM email_2fa_codes WHERE user_id = $1 AND purpose = $2',
        [userId, purpose]);
    return r.rowCount > 0;
  }

  async createTotpChallenge(tokenHash, userId, expiresAt,
      { authenticatorOnly = false } = {}) {
    await this.pool.query(
      'DELETE FROM totp_challenges WHERE expires_at <= now()');
    await this.pool.query(
      `INSERT INTO totp_challenges
         (token_hash, user_id, expires_at, authenticator_only)
       VALUES ($1, $2, $3, $4)`,
      [tokenHash, userId, expiresAt, Boolean(authenticatorOnly)]);
  }

  async getTotpChallenge(tokenHash) {
    const r = await this.pool.query(
      `SELECT user_id, attempts, expires_at, authenticator_only
         FROM totp_challenges
        WHERE token_hash = $1 AND expires_at > now()`, [tokenHash]);
    if (!r.rows[0]) return null;
    return {
      userId: r.rows[0].user_id,
      attempts: Number(r.rows[0].attempts) || 0,
      expiresAt: iso(r.rows[0].expires_at),
      authenticatorOnly: Boolean(r.rows[0].authenticator_only),
    };
  }

  async bumpTotpChallengeAttempts(tokenHash) {
    const r = await this.pool.query(
      `UPDATE totp_challenges SET attempts = attempts + 1
        WHERE token_hash = $1 RETURNING attempts`, [tokenHash]);
    return r.rows[0] ? Number(r.rows[0].attempts) : null;
  }

  async deleteTotpChallenge(tokenHash) {
    await this.pool.query(
      'DELETE FROM totp_challenges WHERE token_hash = $1', [tokenHash]);
  }

  // A fresh email code gets a full 10 minutes, so the login challenge
  // it belongs to is extended to match.
  async extendTotpChallenge(tokenHash, expiresAt) {
    const r = await this.pool.query(
      `UPDATE totp_challenges SET expires_at = $2
        WHERE token_hash = $1 AND expires_at > now() RETURNING user_id`,
      [tokenHash, expiresAt]);
    return r.rowCount > 0;
  }

  async setUserSuspended(userId, suspended) {
    // Suspending kills any live sign-in link so reactivating the
    // account later cannot revive it.
    const r = await this.pool.query(
      `UPDATE users SET is_suspended = $2,
         magic_login_token_hash = CASE WHEN $2 THEN NULL
           ELSE magic_login_token_hash END,
         magic_login_expires_at = CASE WHEN $2 THEN NULL
           ELSE magic_login_expires_at END,
         magic_login_last_sent_at = CASE WHEN $2 THEN NULL
           ELSE magic_login_last_sent_at END,
         pending_email = CASE WHEN $2 THEN NULL ELSE pending_email END,
         pending_email_token_hash = CASE WHEN $2 THEN NULL
           ELSE pending_email_token_hash END,
         pending_email_expires_at = CASE WHEN $2 THEN NULL
           ELSE pending_email_expires_at END,
         pending_email_last_sent_at = CASE WHEN $2 THEN NULL
           ELSE pending_email_last_sent_at END
        WHERE id = $1 RETURNING *`,
      [userId, Boolean(suspended)]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async resetUserUsage(userId) {
    const r = await this.pool.query(
      'UPDATE users SET usage_reset_at = now() WHERE id = $1 RETURNING *', [userId]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async setAdminNotes(userId, notes) {
    const r = await this.pool.query(
      'UPDATE users SET admin_notes = $2 WHERE id = $1 RETURNING *', [userId, notes]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async createPasswordReset(userId, tokenHash, expiresAt) {
    // Issuing a reset (forgot password or admin reset) kills any
    // live sign-in link: the account is in recovery, old links die.
    const r = await this.pool.query(
      `UPDATE users SET reset_token_hash = $2, reset_token_expires_at = $3,
              magic_login_token_hash = NULL, magic_login_expires_at = NULL,
              magic_login_last_sent_at = NULL
        WHERE id = $1 RETURNING *`, [userId, tokenHash, expiresAt]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Single-use: clears the token, sets the password, kills all sessions.
  async consumePasswordReset(tokenHash, passwordHash) {
    const r = await this.pool.query(
      `UPDATE users SET password_hash = $2, reset_token_hash = NULL,
              reset_token_expires_at = NULL,
              magic_login_token_hash = NULL, magic_login_expires_at = NULL,
              magic_login_last_sent_at = NULL
        WHERE reset_token_hash = $1 AND reset_token_expires_at > now()
        RETURNING *`, [tokenHash, passwordHash]);
    if (!r.rows[0]) return null;
    await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [r.rows[0].id]);
    return normalizeUser(r.rows[0]);
  }


  async createEmailVerification(userId, tokenHash, expiresAt) {
    const r = await this.pool.query(
      `UPDATE users SET email_verified_at = NULL,
              verification_token_hash = $2,
              verification_token_expires_at = $3
        WHERE id = $1 RETURNING *`, [userId, tokenHash, expiresAt]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Single-use: clears the token and stamps the verification time.
  async consumeEmailVerification(tokenHash) {
    const r = await this.pool.query(
      `UPDATE users SET email_verified_at = now(),
              verification_token_hash = NULL,
              verification_token_expires_at = NULL
        WHERE verification_token_hash = $1
          AND verification_token_expires_at > now()
        RETURNING *`, [tokenHash]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }


  // Magic sign-in link state for cooldown checks. Hash never leaves
  // the store; only timing does.
  async getMagicLoginLinkState(userId) {
    const r = await this.pool.query(
      `SELECT magic_login_expires_at, magic_login_last_sent_at
         FROM users WHERE id = $1
          AND magic_login_token_hash IS NOT NULL`, [userId]);
    if (!r.rows[0]) return null;
    return {
      expiresAt: iso(r.rows[0].magic_login_expires_at) || null,
      lastSentAt: iso(r.rows[0].magic_login_last_sent_at) || null,
    };
  }

  // One live link per account: storing a fresh hash invalidates the
  // previous link immediately.
  async createMagicLoginLink(userId, tokenHash, expiresAt) {
    const r = await this.pool.query(
      `UPDATE users SET magic_login_token_hash = $2,
              magic_login_expires_at = $3, magic_login_last_sent_at = now()
        WHERE id = $1 RETURNING *`, [userId, tokenHash, expiresAt]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Conditional consume: the update only matches a live, unexpired
  // hash and clears it in the same statement, so two clicks (or a
  // click and a replay) cannot both win. Consuming also proves the
  // inbox, so an unverified email becomes verified.
  async consumeMagicLoginLink(tokenHash) {
    const r = await this.pool.query(
      `UPDATE users SET magic_login_token_hash = NULL,
              magic_login_expires_at = NULL,
              magic_login_last_sent_at = NULL,
              email_verified_at = COALESCE(email_verified_at, now()),
              verification_token_hash = NULL,
              verification_token_expires_at = NULL
        WHERE magic_login_token_hash = $1
          AND magic_login_expires_at > now()
        RETURNING *`, [tokenHash]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async deleteMagicLoginLink(userId) {
    const r = await this.pool.query(
      `UPDATE users SET magic_login_token_hash = NULL,
              magic_login_expires_at = NULL,
              magic_login_last_sent_at = NULL
        WHERE id = $1 AND magic_login_token_hash IS NOT NULL`, [userId]);
    return r.rowCount > 0;
  }

  // Self-serve email change state. Hash never leaves the store.
  async getEmailChangeState(userId) {
    const r = await this.pool.query(
      `SELECT pending_email, pending_email_expires_at,
              pending_email_last_sent_at
         FROM users WHERE id = $1 AND pending_email IS NOT NULL`,
      [userId]);
    if (!r.rows[0]) return null;
    return {
      pendingEmail: r.rows[0].pending_email,
      expiresAt: iso(r.rows[0].pending_email_expires_at) || null,
      lastSentAt: iso(r.rows[0].pending_email_last_sent_at) || null,
    };
  }

  // Park the new email until its inbox confirms. Expired pendings
  // on other accounts are cleared first so they cannot block the
  // address forever. Returns { duplicateEmail: true } when another
  // account owns the address or holds a live pending for it.
  async createEmailChange(userId, newEmail, tokenHash, expiresAt) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE users SET pending_email = NULL,
                pending_email_token_hash = NULL,
                pending_email_expires_at = NULL,
                pending_email_last_sent_at = NULL
          WHERE id <> $1 AND lower(pending_email) = lower($2)
            AND (pending_email_expires_at IS NULL
                 OR pending_email_expires_at <= now())`,
        [userId, newEmail]);
      const r = await client.query(
        `UPDATE users SET pending_email = $2,
                pending_email_token_hash = $3,
                pending_email_expires_at = $4,
                pending_email_last_sent_at = now()
          WHERE id = $1
            AND NOT EXISTS (
              SELECT 1 FROM users other
               WHERE other.id <> users.id
                 AND (lower(other.email) = lower($2)
                      OR lower(other.pending_email) = lower($2)))
          RETURNING *`,
        [userId, newEmail, tokenHash, expiresAt]);
      if (!r.rows[0]) {
        const exists = await client.query(
          'SELECT 1 FROM users WHERE id = $1', [userId]);
        await client.query('ROLLBACK');
        return exists.rows[0] ? { duplicateEmail: true } : null;
      }
      await client.query('COMMIT');
      return normalizeUser(r.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') return { duplicateEmail: true };
      if (err.code === '22P02') return null;
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteEmailChange(userId) {
    const r = await this.pool.query(
      `UPDATE users SET pending_email = NULL,
              pending_email_token_hash = NULL,
              pending_email_expires_at = NULL,
              pending_email_last_sent_at = NULL
        WHERE id = $1 AND pending_email IS NOT NULL`, [userId]);
    return r.rowCount > 0;
  }

  // Confirming the new inbox flips the login email in one
  // transaction: verified at once (the click proved the inbox),
  // old reset/magic/verification links and live email codes die,
  // and every other session is revoked. The session that confirms
  // (when it belongs to this account) stays signed in.
  async consumeEmailChange(tokenHash, keepSessionTokenHash) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        `SELECT * FROM users
          WHERE pending_email_token_hash = $1
            AND pending_email_expires_at > now()
          FOR UPDATE`, [tokenHash]);
      if (!found.rows[0]) {
        await client.query('ROLLBACK');
        return null;
      }
      const row = found.rows[0];
      const oldEmail = row.email;
      const newEmail = row.pending_email;
      const taken = await client.query(
        `SELECT 1 FROM users
          WHERE id <> $1 AND lower(email) = lower($2)`,
        [row.id, newEmail]);
      if (taken.rows[0]) {
        await client.query(
          `UPDATE users SET pending_email = NULL,
                  pending_email_token_hash = NULL,
                  pending_email_expires_at = NULL,
                  pending_email_last_sent_at = NULL
            WHERE id = $1`, [row.id]);
        await client.query('COMMIT');
        return { duplicateEmail: true, oldEmail, newEmail };
      }
      const r = await client.query(
        `UPDATE users SET email = $2, email_verified_at = now(),
                pending_email = NULL, pending_email_token_hash = NULL,
                pending_email_expires_at = NULL,
                pending_email_last_sent_at = NULL,
                verification_token_hash = NULL,
                verification_token_expires_at = NULL,
                reset_token_hash = NULL, reset_token_expires_at = NULL,
                magic_login_token_hash = NULL,
                magic_login_expires_at = NULL,
                magic_login_last_sent_at = NULL
          WHERE id = $1 RETURNING *`, [row.id, newEmail]);
      await client.query(
        `DELETE FROM sessions
          WHERE user_id = $1
            AND ($2::text IS NULL OR token_hash <> $2)`,
        [row.id, keepSessionTokenHash || null]);
      await client.query(
        'DELETE FROM email_2fa_codes WHERE user_id = $1', [row.id]);
      await client.query(
        'DELETE FROM totp_challenges WHERE user_id = $1', [row.id]);
      await client.query('COMMIT');
      return { user: normalizeUser(r.rows[0]), oldEmail, newEmail };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '23505') return { duplicateEmail: true };
      throw err;
    } finally {
      client.release();
    }
  }

  // Hard delete: user + sessions + their checks. Waitlist/unlock rows stay.
  async deleteUser(userId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query('SELECT * FROM users WHERE id = $1', [userId]);
      if (!found.rows[0]) { await client.query('ROLLBACK'); return null; }
      // Deleting an owner deletes their seats too (FK cascade), so
      // clear the whole team's checks and sessions first.
      await client.query(
        `DELETE FROM checks WHERE user_id IN
           (SELECT id FROM users WHERE id = $1 OR team_owner_id = $1)`,
        [userId]);
      await client.query(
        `DELETE FROM sessions WHERE user_id IN
           (SELECT id FROM users WHERE id = $1 OR team_owner_id = $1)`,
        [userId]);
      await client.query('DELETE FROM users WHERE id = $1', [userId]);
      await client.query('COMMIT');
      return normalizeUser(found.rows[0]);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '22P02') return null;
      throw err;
    } finally {
      client.release();
    }
  }

  // Duplicate-photo candidates: perceptual hashes only, same
  // account/team only, customer sources only (admin/training
  // benchmark retests and demo scans never count as reuse).
  // Photos themselves are never stored.
  async listPhotoHashCandidates(userId, limit = 500) {
    const r = await this.pool.query(
      `SELECT c.id, c.source, c.created_at, c.claim_context, c.ticket_id,
              c.result_json->'diagnostics'->'signals'->>'perceptualHash'
                AS perceptual_hash
         FROM checks c
         JOIN users actor ON actor.id = $1
         JOIN users checker ON checker.id = c.user_id
        WHERE COALESCE(checker.team_owner_id, checker.id) =
              COALESCE(actor.team_owner_id, actor.id)
          AND COALESCE(c.source, '') NOT IN ('admin', 'training', 'demo')
          AND c.result_json->'diagnostics'->'signals'->>'perceptualHash'
              IS NOT NULL
        ORDER BY c.created_at DESC, c.id DESC LIMIT $2`,
      [userId, Math.min(Math.max(1, limit | 0), 2000)]
    );
    return r.rows.map((row) => ({
      checkId: row.id,
      createdAt: iso(row.created_at),
      source: row.source,
      claimContext: row.claim_context || '',
      ticketId: row.ticket_id || '',
      perceptualHash: row.perceptual_hash,
    }));
  }

  // Shared team history: owner and seats see the same checks.
  async listChecks(userId, limit = 50) {
    const r = await this.pool.query(
      `SELECT c.id, c.verdict, c.risk, c.claim_context, c.source,
              c.ticket_id, c.created_at, c.email,
              checker.email AS checker_email,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         FROM checks c
         JOIN users actor ON actor.id = $1
         JOIN users checker ON checker.id = c.user_id
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
        WHERE COALESCE(checker.team_owner_id, checker.id) =
              COALESCE(actor.team_owner_id, actor.id)
          AND COALESCE(c.source, '') <> 'admin'
        ORDER BY c.created_at DESC, c.id DESC LIMIT $2`,
      [userId, limit]
    );
    return r.rows.map(normalizeCheck);
  }

  // Server-side history search: team-scoped, filtered, paginated.
  // Returns the page plus the real filtered total for the badge/UI.
  async searchChecks(userId, rawFilters = {}) {
    const f = cleanCheckFilters(rawFilters);
    const params = [userId];
    const where = [
      `COALESCE(checker.team_owner_id, checker.id) =
       COALESCE(actor.team_owner_id, actor.id)`,
      `COALESCE(c.source, '') <> 'admin'`,
    ];
    const add = (clause, value) => {
      params.push(value);
      where.push(clause.replace('?', '$' + params.length));
    };
    if (f.q) {
      const like = '%' + f.q.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
      params.push(like);
      const n = '$' + params.length;
      where.push(`(c.claim_context ILIKE ${n} ESCAPE '\\' OR
        c.ticket_id ILIKE ${n} ESCAPE '\\')`);
    }
    if (f.verdict) add('c.verdict = ?', f.verdict);
    if (f.source) add('c.source = ?', f.source);
    if (f.checkedBy) add('LOWER(checker.email) = ?', f.checkedBy);
    if (f.from) add('c.created_at >= ?', f.from);
    if (f.to) add('c.created_at < ?', f.to);
    const fromSql = `FROM checks c
         JOIN users actor ON actor.id = $1
         JOIN users checker ON checker.id = c.user_id
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
        WHERE ${where.join(' AND ')}`;
    const totalRow = await this.pool.query(
      `SELECT COUNT(*)::int AS n ${fromSql}`, params);
    params.push(f.limit, f.offset);
    const r = await this.pool.query(
      `SELECT c.id, c.verdict, c.risk, c.claim_context, c.source,
              c.ticket_id, c.created_at, c.email,
              checker.email AS checker_email,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         ${fromSql}
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return {
      checks: r.rows.map(normalizeCheck),
      total: totalRow.rows[0].n,
      limit: f.limit,
      offset: f.offset,
    };
  }

  async countTeamChecks(userId) {
    const r = await this.pool.query(
      `SELECT COUNT(*)::int AS n
         FROM checks c
         JOIN users actor ON actor.id = $1
         JOIN users checker ON checker.id = c.user_id
        WHERE COALESCE(checker.team_owner_id, checker.id) =
              COALESCE(actor.team_owner_id, actor.id)
          AND COALESCE(c.source, '') <> 'admin'`,
      [userId]
    );
    return r.rows[0].n;
  }

  // Flagged team checks for the money-saved estimate: likely
  // AI-edited or AI-generated, training checks excluded. This
  // month is the calendar month, matching usage counting.
  async flaggedCheckCounts(userId) {
    const r = await this.pool.query(
      `SELECT
         COUNT(*) FILTER (
           WHERE c.created_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'))::int
           AS this_month,
         COUNT(*)::int AS all_time
         FROM checks c
         JOIN users actor ON actor.id = $1
         JOIN users checker ON checker.id = c.user_id
        WHERE COALESCE(checker.team_owner_id, checker.id) =
              COALESCE(actor.team_owner_id, actor.id)
          AND c.verdict IN ('likely_ai_edited', 'likely_ai_generated')
          AND COALESCE(c.source, '') NOT IN ('training', 'admin')`,
      [userId]
    );
    return {
      thisMonth: r.rows[0] ? r.rows[0].this_month : 0,
      allTime: r.rows[0] ? r.rows[0].all_time : 0,
    };
  }

  // Full detail for one check, only when it belongs to the actor's
  // team. Returns evidence/reply metadata, never the photo.
  async getCheckDetail(userId, checkId) {
    const r = await this.pool.query(
      `SELECT c.id, c.verdict, c.risk, c.claim_context, c.result_json,
              c.source, c.ticket_id, c.created_at, c.email,
              checker.email AS checker_email,
              uf.label AS user_feedback_label, uf.note AS user_feedback_note,
              uf.reason_code AS user_feedback_reason_code,
              uf.created_at AS user_feedback_created_at,
              uf.updated_at AS user_feedback_updated_at
         FROM checks c
         JOIN users actor ON actor.id = $1
         JOIN users checker ON checker.id = c.user_id
         LEFT JOIN user_check_feedback uf ON uf.check_id = c.id
        WHERE c.id::text = $2
          AND COALESCE(c.source, '') <> 'admin'
          AND COALESCE(checker.team_owner_id, checker.id) =
              COALESCE(actor.team_owner_id, actor.id)
        LIMIT 1`,
      [userId, String(checkId)]
    );
    return r.rows[0] ? normalizeCheckDetail(r.rows[0]) : null;
  }
}

// ---------------------------------------------------------------- JSON file
class FileStore {
  constructor() {
    this.data = this.load();
  }

  async close() {}

  async ping() {
    return !!this.data;
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
      return {
        unlocks: parsed.unlocks || [],
        waitlist: parsed.waitlist || [],
        users: parsed.users || [],
        sessions: parsed.sessions || [],
        checks: parsed.checks || [],
        checkFeedback: parsed.checkFeedback || [],
        userCheckFeedback: parsed.userCheckFeedback || [],
        apiKeys: parsed.apiKeys || [],
        gorgiasConnections: parsed.gorgiasConnections || [],
        emailLogs: parsed.emailLogs || [],
        emailTemplateOverrides: parsed.emailTemplateOverrides || {},
        totpChallenges: parsed.totpChallenges || [],
        emailTwoFactorCodes: parsed.emailTwoFactorCodes || [],
        demoCapHits: parsed.demoCapHits || [],
        notificationEvents: parsed.notificationEvents || [],
        teamInvites: parsed.teamInvites || [],
        visitorDays: parsed.visitorDays || [],
        visitorHashes: parsed.visitorHashes || [],
        visitorDimensions: parsed.visitorDimensions || [],
        settings: parsed.settings || {},
      };
    } catch {
      return { unlocks: [], waitlist: [], users: [], sessions: [], checks: [], checkFeedback: [], userCheckFeedback: [], apiKeys: [], gorgiasConnections: [], emailLogs: [], emailTemplateOverrides: {}, totpChallenges: [], emailTwoFactorCodes: [], demoCapHits: [], notificationEvents: [], teamInvites: [], visitorDays: [], visitorHashes: [], visitorDimensions: [], settings: {} };
    }
  }

  save() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, STORE_FILE);
  }

  async init() {
    // Pricing update Dec 2026, same rule as Postgres: existing users
    // keep their plan, old standard limits move up, custom limits stay.
    let changed = false;
    for (const u of this.data.users) {
      if (u.plan === 'starter' && u.checks_limit === 200) { u.checks_limit = 1000; changed = true; }
      if (u.plan === 'growth' && u.checks_limit === 1000) { u.checks_limit = 5000; changed = true; }
      // Accounts created before verification existed are trusted.
      // Pending signups carry a token hash and stay unverified.
      if (u.email_verified_at === undefined && !u.verification_token_hash) {
        u.email_verified_at = u.created_at || new Date().toISOString();
        changed = true;
      }
      if (u.verification_token_hash === undefined) {
        u.verification_token_hash = null;
        u.verification_token_expires_at = null;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  async isUnlocked(email) {
    return this.data.unlocks.some((u) => u.email === email) ||
      this.data.waitlist.some((w) => w.email === email);
  }

  async addUnlock(email) {
    if (this.data.unlocks.some((u) => u.email === email)) return false;
    this.data.unlocks.push({ email, source: 'demo-unlock', at: new Date().toISOString() });
    this.save();
    return true;
  }

  // Same persisted demo cap gate as Postgres (see PgStore). The body
  // has no awaits, so check-and-consume cannot interleave within this
  // process, and save() makes the hit survive a restart.
  async consumeDemoCap(args) {
    const cap = cleanDemoCapArgs(args);
    if (!Array.isArray(this.data.demoCapHits)) this.data.demoCapHits = [];
    const before = this.data.demoCapHits.length;
    this.data.demoCapHits = this.data.demoCapHits.filter((hit) =>
      !(String(hit.bucket || '').startsWith(cap.namespace + ':') &&
        new Date(hit.created_at).getTime() <= cap.cutoffMs));
    const count = (bucket) => this.data.demoCapHits.filter((hit) =>
      hit.bucket === bucket &&
      new Date(hit.created_at).getTime() > cap.cutoffMs).length;
    const personalUsed = count(cap.personalBucket);
    const globalUsed = count(cap.globalBucket);
    let block = null;
    if (personalUsed >= cap.personalLimit) block = 'personal';
    else if (globalUsed >= cap.globalLimit) block = 'global';
    if (block) {
      if (this.data.demoCapHits.length !== before) this.save();
      return demoCapResult(cap, block, personalUsed, globalUsed);
    }
    const at = cap.now.toISOString();
    this.data.demoCapHits.push(
      { bucket: cap.personalBucket, created_at: at },
      { bucket: cap.globalBucket, created_at: at });
    this.save();
    return demoCapResult(cap, null, personalUsed + 1, globalUsed + 1);
  }


  async recordLandingVisit(args = {}) {
    const { day, visitorHash } = args;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ||
        !/^[a-f0-9]{64}$/.test(String(visitorHash || ''))) return null;
    if (!Array.isArray(this.data.visitorDays)) this.data.visitorDays = [];
    if (!Array.isArray(this.data.visitorHashes)) this.data.visitorHashes = [];
    if (!Array.isArray(this.data.visitorDimensions)) {
      this.data.visitorDimensions = [];
    }
    const isNewVisitor = !this.data.visitorHashes.some((row) =>
      row.day === day && row.visitorHash === visitorHash);
    if (isNewVisitor) this.data.visitorHashes.push({ day, visitorHash });
    let row = this.data.visitorDays.find((item) => item.day === day);
    if (!row) {
      row = { day, pageviews: 0, uniqueVisitors: 0 };
      this.data.visitorDays.push(row);
    }
    row.pageviews = (Number(row.pageviews) || 0) + 1;
    if (isNewVisitor) {
      row.uniqueVisitors = (Number(row.uniqueVisitors) || 0) + 1;
    }
    for (const [dimension, value] of landingDimensionEntries(args)) {
      let entry = this.data.visitorDimensions.find((item) =>
        item.day === day && item.dimension === dimension &&
        item.value === value);
      if (!entry) {
        entry = { day, dimension, value, pageviews: 0, uniqueVisitors: 0 };
        this.data.visitorDimensions.push(entry);
      }
      entry.pageviews = (Number(entry.pageviews) || 0) + 1;
      if (isNewVisitor) {
        entry.uniqueVisitors = (Number(entry.uniqueVisitors) || 0) + 1;
      }
    }
    const keepFrom = shiftDay(day, -1);
    this.data.visitorHashes = this.data.visitorHashes.filter((item) =>
      item.day >= keepFrom);
    const dimensionKeepFrom = shiftDay(day, -90);
    this.data.visitorDimensions = this.data.visitorDimensions.filter(
      (item) => item.day >= dimensionKeepFrom);
    this.save();
    return {
      date: day,
      pageviews: row.pageviews,
      uniqueVisitors: row.uniqueVisitors,
      isNewVisitor,
    };
  }

  async visitorAnalytics(today) {
    return {
      ...summarizeVisitorDays(this.data.visitorDays || [], today),
      dimensions: summarizeVisitorDimensions(
        this.data.visitorDimensions || [], today),
    };
  }


  async addEmailLog(entry) {
    const clean = cleanEmailLog(entry);
    const log = {
      id: crypto.randomUUID(),
      template: clean.template,
      template_id: clean.templateId,
      recipient: clean.recipient,
      subject: clean.subject,
      provider: clean.provider,
      status: clean.status,
      provider_id: clean.providerId,
      error: clean.error,
      created_at: new Date().toISOString(),
    };
    if (!Array.isArray(this.data.emailLogs)) this.data.emailLogs = [];
    this.data.emailLogs.push(log);
    if (this.data.emailLogs.length > 1000) {
      this.data.emailLogs = this.data.emailLogs.slice(-1000);
    }
    this.save();
    return normalizeEmailLog(log);
  }

  async listEmailLogs(limit = 100, filters = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const clean = cleanEmailLogFilters(filters);
    return (this.data.emailLogs || [])
      .map((log, index) => ({ log, index }))
      .filter(({ log }) => emailLogMatches(log, clean))
      .sort((a, b) =>
        (new Date(b.log.created_at) - new Date(a.log.created_at)) ||
        (b.index - a.index))
      .slice(0, lim)
      .map(({ log }) => normalizeEmailLog(log));
  }

  async getEmailLog(id) {
    const log = (this.data.emailLogs || [])
      .find((item) => String(item.id) === String(id));
    return log ? normalizeEmailLog(log) : null;
  }

  async emailTemplateLogSummary() {
    const byKey = new Map();
    const sorted = [...(this.data.emailLogs || [])].sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at));
    for (const log of sorted) {
      const key = log.template_id || log.template || 'email';
      if (!byKey.has(key)) {
        byKey.set(key, {
          template_key: key, total: 0, sent: 0,
          last_recipient: null, last_sent_at: null,
          last_status: log.status || 'failed', last_at: log.created_at,
        });
      }
      const row = byKey.get(key);
      row.total += 1;
      if (log.status === 'sent') {
        row.sent += 1;
        if (!row.last_recipient) {
          row.last_recipient = log.recipient || '';
          row.last_sent_at = log.created_at;
        }
      }
    }
    return [...byKey.values()].map(normalizeEmailTemplateSummary);
  }

  async getEmailTemplateOverrides() {
    return Object.values(this.data.emailTemplateOverrides || {})
      .map(normalizeEmailTemplateOverride)
      .sort((a, b) => a.templateId.localeCompare(b.templateId));
  }

  async getEmailTemplateOverride(templateId) {
    const row = (this.data.emailTemplateOverrides || {})[templateId];
    return row ? normalizeEmailTemplateOverride(row) : null;
  }

  async setEmailTemplateOverride(templateId, { subject, body, updatedBy }) {
    if (!this.data.emailTemplateOverrides) this.data.emailTemplateOverrides = {};
    const row = {
      template_id: String(templateId),
      subject: String(subject),
      body: String(body),
      updated_by: String(updatedBy || ''),
      updated_at: new Date().toISOString(),
    };
    this.data.emailTemplateOverrides[templateId] = row;
    this.save();
    return normalizeEmailTemplateOverride(row);
  }

  async deleteEmailTemplateOverride(templateId) {
    if (!this.data.emailTemplateOverrides ||
        !this.data.emailTemplateOverrides[templateId]) return false;
    delete this.data.emailTemplateOverrides[templateId];
    this.save();
    return true;
  }

  async emailLogStats() {
    const logs = this.data.emailLogs || [];
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const sorted = [...logs].sort(
      (a, b) => new Date(b.created_at) - new Date(a.created_at));
    return {
      total: logs.length,
      sent: logs.filter((log) => log.status === 'sent').length,
      skipped: logs.filter((log) => log.status === 'skipped').length,
      failed: logs.filter((log) => log.status === 'failed').length,
      last24h: logs.filter(
        (log) => new Date(log.created_at).getTime() >= dayAgo).length,
      lastAt: sorted[0] ? iso(sorted[0].created_at) : null,
    };
  }

  async upsertWaitlist({ email, name, company, teamSize, crm, source }) {
    const cleanSource = source === 'chatbot' ? 'chatbot' : 'waitlist';
    const existing = this.data.waitlist.find((w) => w.email === email);
    if (existing) {
      if (crm) existing.crm = crm;
      if (name) existing.name = name;
      if (company) existing.company = company;
      if (teamSize) existing.teamSize = teamSize;
      if (cleanSource === 'chatbot') existing.source = cleanSource;
      this.save();
      return true;
    }
    this.data.unlocks = this.data.unlocks.filter((u) => u.email !== email);
    this.data.waitlist.push({
      email, name, company, teamSize, crm, source: cleanSource, at: new Date().toISOString(),
    });
    this.save();
    return false;
  }

  async createUser({ email, passwordHash, name, company, plan = 'free',
      checksLimit = 20, teamOwnerId = null, teamRole = 'owner',
      emailVerifiedAt = null }) {
    if (this.data.users.some((u) => u.email === email)) return null;
    const user = {
      id: crypto.randomUUID(),
      email,
      password_hash: passwordHash,
      name,
      company,
      plan,
      checks_limit: checksLimit,
      stripe_customer_id: null,
      stripe_subscription_id: null,
      subscription_status: null,
      current_period_end: null,
      scale_amount_cents: null,
      scale_checks_limit: null,
      scale_status: null,
      scale_stripe_price_id: null,
      scale_stripe_product_id: null,
      scale_checkout_url: null,
      scale_checkout_expires_at: null,
      is_suspended: false,
      admin_notes: '',
      usage_reset_at: null,
      reset_token_hash: null,
      reset_token_expires_at: null,
      magic_login_token_hash: null,
      magic_login_expires_at: null,
      magic_login_last_sent_at: null,
      email_verified_at: emailVerifiedAt
        ? new Date(emailVerifiedAt).toISOString() : null,
      verification_token_hash: null,
      verification_token_expires_at: null,
      totp_secret_encrypted: null,
      totp_pending_secret_encrypted: null,
      totp_pending_expires_at: null,
      totp_enabled_at: null,
      totp_last_counter: null,
      recovery_code_hashes: [],
      email_2fa_enabled_at: null,
      notify_usage_email: true,
      notify_failure_email: true,
      admin_notify_usage_email: true,
      admin_notify_failure_email: true,
      admin_notify_signup_email: true,
      admin_notify_subscription_email: true,
      company_logo: null,
      team_owner_id: teamOwnerId,
      team_role: teamRole,
      created_at: new Date().toISOString(),
    };
    this.data.users.push(user);
    this.save();
    return normalizeUser(user);
  }

  async getUserByEmail(email) {
    const user = this.data.users.find((u) => u.email === email);
    return user ? normalizeUser(user, true) : null;
  }

  async getUserById(id) {
    const user = this.data.users.find((u) => String(u.id) === String(id));
    return user ? normalizeUser(user) : null;
  }

  async getUserByStripeCustomerId(customerId) {
    if (!customerId) return null;
    const user = this.data.users.find((u) => u.stripe_customer_id === customerId);
    return user ? normalizeUser(user) : null;
  }

  async getUserByStripeSubscriptionId(subscriptionId) {
    if (!subscriptionId) return null;
    const user = this.data.users.find((u) => u.stripe_subscription_id === subscriptionId);
    return user ? normalizeUser(user) : null;
  }

  async updateUserBilling(userId, fields) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    const cols = {
      plan: 'plan', checksLimit: 'checks_limit',
      stripeCustomerId: 'stripe_customer_id',
      stripeSubscriptionId: 'stripe_subscription_id',
      subscriptionStatus: 'subscription_status',
      currentPeriodEnd: 'current_period_end',
      scaleAmountCents: 'scale_amount_cents',
      scaleChecksLimit: 'scale_checks_limit',
      scaleStatus: 'scale_status',
      scaleStripePriceId: 'scale_stripe_price_id',
      scaleStripeProductId: 'scale_stripe_product_id',
      scaleCheckoutUrl: 'scale_checkout_url',
      scaleCheckoutExpiresAt: 'scale_checkout_expires_at',
    };
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) {
        user[col] = fields[key] instanceof Date ? fields[key].toISOString() : fields[key];
      }
    }
    this.save();
    return normalizeUser(user);
  }

  // Name and company, plus email when an admin profile edit supplies
  // it. Absent keys keep their current value. Email uniqueness is
  // case-insensitive and excludes the target account. Sessions
  // reference user_id and stay signed in after an email change.
  async updateUserProfile(userId, fields) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    if (fields.email !== undefined) {
      const wanted = String(fields.email).toLowerCase();
      const taken = this.data.users.some((u) =>
        String(u.id) !== String(userId) &&
        String(u.email || '').toLowerCase() === wanted);
      if (taken) return { duplicateEmail: true };
    }
    const emailChanged = fields.email !== undefined &&
      String(user.email || '').toLowerCase() !== String(fields.email).toLowerCase();
    for (const col of ['name', 'company', 'email']) {
      if (col in fields && fields[col] !== undefined) user[col] = fields[col];
    }
    if (emailChanged) {
      // New login email needs verification; old reset links die here.
      user.email_verified_at = null;
      user.verification_token_hash = null;
      user.verification_token_expires_at = null;
      user.reset_token_hash = null;
      user.reset_token_expires_at = null;
      user.magic_login_token_hash = null;
      user.magic_login_expires_at = null;
      user.magic_login_last_sent_at = null;
      user.pending_email = null;
      user.pending_email_token_hash = null;
      user.pending_email_expires_at = null;
      user.pending_email_last_sent_at = null;
    }
    this.save();
    return normalizeUser(user);
  }

  async updateNotificationSettings(userId, fields) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    const cols = {
      usageEmail: 'notify_usage_email',
      failureEmail: 'notify_failure_email',
      adminUsageEmail: 'admin_notify_usage_email',
      adminFailureEmail: 'admin_notify_failure_email',
      adminSignupEmail: 'admin_notify_signup_email',
      adminSubscriptionEmail: 'admin_notify_subscription_email',
    };
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) user[col] = Boolean(fields[key]);
    }
    this.save();
    return normalizeUser(user);
  }

  async updateReplySettings(userId, fields) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    const cols = {
      voice: 'reply_voice', policy: 'reply_policy', signOff: 'reply_signoff',
    };
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) {
        user[col] = String(fields[key] || '');
      }
    }
    this.save();
    return normalizeUser(user);
  }

  async updateCompanyLogo(userId, dataUrl) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    user.company_logo = dataUrl || null;
    this.save();
    return normalizeUser(user);
  }

  async updateAvgReplacementCost(userId, cents) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    user.avg_replacement_cost_cents = cents == null ? null : cents;
    this.save();
    return normalizeUser(user);
  }

  async getUsersByEmails(emails) {
    const wanted = new Set((emails || [])
      .map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
    return this.data.users
      .filter((u) => wanted.has(String(u.email || '').toLowerCase()))
      .map((u) => normalizeUser(u));
  }

  async claimNotification(userId, kind, dedupeKey) {
    if (!Array.isArray(this.data.notificationEvents)) {
      this.data.notificationEvents = [];
    }
    const cleanKind = String(kind).slice(0, 80);
    const cleanKey = String(dedupeKey).slice(0, 300);
    const exists = this.data.notificationEvents.some((e) =>
      String(e.user_id) === String(userId) &&
      e.kind === cleanKind && e.dedupe_key === cleanKey);
    if (exists) return false;
    this.data.notificationEvents.push({
      id: crypto.randomUUID(),
      user_id: userId,
      kind: cleanKind,
      dedupe_key: cleanKey,
      created_at: new Date().toISOString(),
    });
    // Keep the file store bounded; old dedupe keys never match again
    // because keys carry their period or hour.
    if (this.data.notificationEvents.length > 5000) {
      this.data.notificationEvents = this.data.notificationEvents.slice(-5000);
    }
    this.save();
    return true;
  }


  // ---------- team seats (file twin of PgStore) ----------
  teamOwnerIdOf(user) {
    return user && user.team_owner_id ? user.team_owner_id : (user && user.id);
  }

  teamMemberIds(ownerId) {
    return new Set(this.data.users
      .filter((u) => String(u.id) === String(ownerId) ||
        String(u.team_owner_id) === String(ownerId))
      .map((u) => String(u.id)));
  }

  pendingInvites(ownerId) {
    if (!Array.isArray(this.data.teamInvites)) this.data.teamInvites = [];
    return this.data.teamInvites.filter((i) =>
      String(i.owner_id) === String(ownerId) && !i.accepted_at &&
      new Date(i.expires_at) > new Date());
  }

  async listTeam(ownerId) {
    const members = this.data.users
      .filter((u) => String(u.id) === String(ownerId) ||
        String(u.team_owner_id) === String(ownerId))
      .sort((a, b) => (a.team_owner_id ? 1 : 0) - (b.team_owner_id ? 1 : 0) ||
        new Date(a.created_at) - new Date(b.created_at))
      .map((u) => normalizeUser(u));
    const invites = this.pendingInvites(ownerId)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map(normalizeTeamInvite);
    return { members, invites };
  }

  async countTeamSeats(ownerId) {
    return this.teamMemberIds(ownerId).size +
      this.pendingInvites(ownerId).length;
  }

  async createTeamInvite({ ownerId, email, role, tokenHash, invitedById,
      expiresAt }) {
    if (!Array.isArray(this.data.teamInvites)) this.data.teamInvites = [];
    let invite = this.data.teamInvites.find((i) =>
      String(i.owner_id) === String(ownerId) && !i.accepted_at &&
      String(i.email).toLowerCase() === String(email).toLowerCase());
    if (!invite) {
      invite = {
        id: crypto.randomUUID(), owner_id: ownerId, email,
        created_at: new Date().toISOString(), accepted_at: null,
      };
      this.data.teamInvites.push(invite);
    }
    invite.role = role;
    invite.token_hash = tokenHash;
    invite.invited_by_id = invitedById;
    invite.expires_at = new Date(expiresAt).toISOString();
    this.save();
    return normalizeTeamInvite(invite);
  }

  async getTeamInviteByTokenHash(tokenHash) {
    if (!Array.isArray(this.data.teamInvites)) this.data.teamInvites = [];
    const row = this.data.teamInvites.find((i) => i.token_hash === tokenHash);
    if (!row) return null;
    const owner = this.findUser(row.owner_id);
    const invite = normalizeTeamInvite(row);
    invite.owner = owner ? {
      id: owner.id, name: owner.name || '', company: owner.company || '',
      email: owner.email || '', plan: owner.plan || 'free',
    } : null;
    invite.expired = new Date(invite.expiresAt) <= new Date();
    return invite;
  }

  async refreshTeamInvite(ownerId, inviteId, tokenHash, expiresAt) {
    const invite = (this.data.teamInvites || []).find((i) =>
      String(i.id) === String(inviteId) &&
      String(i.owner_id) === String(ownerId) && !i.accepted_at);
    if (!invite) return null;
    invite.token_hash = tokenHash;
    invite.expires_at = new Date(expiresAt).toISOString();
    this.save();
    return normalizeTeamInvite(invite);
  }

  async deleteTeamInvite(ownerId, inviteId) {
    const invite = (this.data.teamInvites || []).find((i) =>
      String(i.id) === String(inviteId) &&
      String(i.owner_id) === String(ownerId) && !i.accepted_at);
    if (!invite) return null;
    this.data.teamInvites = this.data.teamInvites.filter(
      (i) => String(i.id) !== String(invite.id));
    this.save();
    return normalizeTeamInvite(invite);
  }

  async acceptTeamInvite(tokenHash, userId) {
    const invite = (this.data.teamInvites || []).find((i) =>
      i.token_hash === tokenHash && !i.accepted_at &&
      new Date(i.expires_at) > new Date());
    const user = this.findUser(userId);
    if (!invite || !user) return null;
    user.team_owner_id = invite.owner_id;
    user.team_role = invite.role;
    user.plan = 'free';
    user.checks_limit = 20;
    if (!user.email_verified_at) {
      user.email_verified_at = new Date().toISOString();
    }
    invite.accepted_at = new Date().toISOString();
    this.save();
    return { user: normalizeUser(user), invite: normalizeTeamInvite(invite) };
  }

  async updateTeamMemberRole(ownerId, memberId, role) {
    const user = this.data.users.find((u) =>
      String(u.id) === String(memberId) &&
      String(u.team_owner_id) === String(ownerId));
    if (!user) return null;
    user.team_role = role;
    this.save();
    return normalizeUser(user);
  }

  async detachTeamMember(ownerId, memberId) {
    const user = this.data.users.find((u) =>
      String(u.id) === String(memberId) &&
      String(u.team_owner_id) === String(ownerId));
    if (!user) return null;
    user.team_owner_id = null;
    user.team_role = 'owner';
    user.plan = 'free';
    user.checks_limit = 20;
    this.save();
    return normalizeUser(user);
  }

  async getSetting(key) {
    return this.data.settings[key] == null ? null : this.data.settings[key];
  }

  async setSetting(key, value) {
    this.data.settings[key] = String(value);
    this.save();
  }

  async createSession(tokenHash, userId, expiresAt) {
    this.data.sessions = this.data.sessions.filter((s) => new Date(s.expires_at) > new Date());
    this.data.sessions.push({
      token_hash: tokenHash,
      user_id: userId,
      expires_at: new Date(expiresAt).toISOString(),
      created_at: new Date().toISOString(),
    });
    this.save();
  }

  async getSessionUser(tokenHash) {
    const session = this.data.sessions.find(
      (s) => s.token_hash === tokenHash && new Date(s.expires_at) > new Date()
    );
    if (!session) return null;
    const user = await this.getUserById(session.user_id);
    if (user) user.sessionExpiresAt = session.expires_at;
    return user;
  }

  async deleteSession(tokenHash) {
    this.data.sessions = this.data.sessions.filter((s) => s.token_hash !== tokenHash);
    this.save();
  }

  async extendSession(tokenHash, expiresAt) {
    const session = this.data.sessions.find(
      (s) => s.token_hash === tokenHash && new Date(s.expires_at) > new Date());
    if (!session) return false;
    session.expires_at = new Date(expiresAt).toISOString();
    this.save();
    return true;
  }

  async countChecksThisMonth(userId) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    return this.usageThisMonth(user, userId);
  }

  // Shared team usage (see PgStore): count the whole team's checks
  // from max(month start, the owner's admin usage-reset time).
  usageThisMonth(user, userId) {
    const actor = user || this.findUser(userId);
    const ownerId = this.teamOwnerIdOf(actor) || userId;
    const owner = this.findUser(ownerId) || actor;
    const memberIds = this.teamMemberIds(ownerId);
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const resetAt = owner && owner.usage_reset_at ? new Date(owner.usage_reset_at) : null;
    const from = resetAt && resetAt > monthStart ? resetAt : monthStart;
    return this.data.checks.filter(
      (c) => memberIds.has(String(c.user_id)) && !['training','admin'].includes(c.source) &&
        new Date(c.created_at) >= from
    ).length;
  }

  async addCheck({ userId, email, verdict, risk, claimContext, result, source,
      ticketId }) {
    const check = {
      id: crypto.randomUUID(),
      user_id: userId || null,
      email: email || '',
      verdict: verdict || '',
      risk: risk == null ? null : risk,
      claim_context: claimContext || '',
      result_json: result || null,
      source: source || 'dashboard',
      ticket_id: ticketId ? String(ticketId).slice(0, 120) : '',
      created_at: new Date().toISOString(),
    };
    this.data.checks.push(check);
    this.save();
    return normalizeCheck(check);
  }

  // ---------- API keys ----------
  async createApiKey(userId, { name, keyHash, keyPrefix, last4 }) {
    const active = this.data.apiKeys.filter(
      (k) => String(k.user_id) === String(userId) && !k.revoked_at).length;
    if (active >= 5) return null;
    const key = {
      id: crypto.randomUUID(),
      user_id: userId,
      name,
      key_hash: keyHash,
      key_prefix: keyPrefix,
      last4,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    };
    this.data.apiKeys.push(key);
    this.save();
    return normalizeApiKey(key);
  }

  async listApiKeys(userId) {
    return this.data.apiKeys
      .filter((k) => String(k.user_id) === String(userId))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 50)
      .map(normalizeApiKey);
  }

  async revokeApiKey(userId, keyId) {
    const key = this.data.apiKeys.find((k) =>
      String(k.id) === String(keyId) && String(k.user_id) === String(userId) && !k.revoked_at);
    if (!key) return null;
    key.revoked_at = new Date().toISOString();
    this.save();
    return normalizeApiKey(key);
  }

  async getApiKeyUser(keyHash) {
    const key = this.data.apiKeys.find((k) => k.key_hash === keyHash && !k.revoked_at);
    if (!key) return null;
    const user = this.findUser(key.user_id);
    if (!user) return null;
    key.last_used_at = new Date().toISOString();
    this.save();
    return {
      user: normalizeUser(user),
      apiKey: { id: key.id, name: key.name, prefix: key.key_prefix, last4: key.last4 },
    };
  }

  // ---------- Gorgias connection ----------
  async getGorgiasConnection(userId) {
    const row = this.data.gorgiasConnections.find(
      (c) => String(c.user_id) === String(userId));
    return row ? normalizeGorgiasConnection(row, true) : null;
  }

  async saveGorgiasConnection(userId, { subdomain, email, apiKeyEncrypted, apiKeyLast4 }) {
    let row = this.data.gorgiasConnections.find(
      (c) => String(c.user_id) === String(userId));
    if (!row) {
      row = { user_id: userId, created_at: new Date().toISOString() };
      this.data.gorgiasConnections.push(row);
    }
    row.subdomain = subdomain;
    row.email = email;
    row.api_key_encrypted = apiKeyEncrypted;
    row.api_key_last4 = apiKeyLast4;
    row.updated_at = new Date().toISOString();
    this.save();
    return normalizeGorgiasConnection(row);
  }

  async deleteGorgiasConnection(userId) {
    const before = this.data.gorgiasConnections.length;
    this.data.gorgiasConnections = this.data.gorgiasConnections.filter(
      (c) => String(c.user_id) !== String(userId));
    this.save();
    return this.data.gorgiasConnections.length < before;
  }

  async hasGorgiasAttachmentCheck(userId, ticketId, attachmentKey) {
    return this.data.checks.some((c) =>
      String(c.user_id) === String(userId) && c.source === 'gorgias' &&
      String(c.ticket_id) === String(ticketId) &&
      c.result_json && c.result_json.gorgiasAttachmentKey === attachmentKey);
  }

  // ---------- training feedback ----------
  trainingRow(check) {
    const feedback = (this.data.checkFeedback || []).find(
      (f) => String(f.check_id) === String(check.id));
    const userFeedback = (this.data.userCheckFeedback || []).find(
      (f) => String(f.check_id) === String(check.id));
    const reporter = userFeedback
      ? this.data.users.find((u) => String(u.id) === String(userFeedback.user_id)) : null;
    const owner = check.user_id
      ? this.data.users.find((u) => String(u.id) === String(check.user_id)) : null;
    const gorgiasConnection = check.user_id
      ? (this.data.gorgiasConnections || []).find(
        (g) => String(g.user_id) === String(check.user_id)) : null;
    return normalizeTrainingCheck({
      ...check,
      user_email: owner ? owner.email : '',
      gorgias_subdomain: gorgiasConnection ? gorgiasConnection.subdomain : '',
      feedback_label: feedback ? feedback.label : null,
      feedback_note: feedback ? feedback.note : '',
      feedback_reason_code: feedback ? feedback.reason_code || '' : '',
      feedback_reviewed_by: feedback ? feedback.reviewed_by : '',
      feedback_created_at: feedback ? feedback.created_at : null,
      feedback_updated_at: feedback ? feedback.updated_at : null,
      user_feedback_label: userFeedback ? userFeedback.label : null,
      user_feedback_note: userFeedback ? userFeedback.note : '',
      user_feedback_reason_code: userFeedback ? userFeedback.reason_code || '' : '',
      user_feedback_reported_by: reporter ? reporter.email : '',
      user_feedback_created_at: userFeedback ? userFeedback.created_at : null,
      user_feedback_updated_at: userFeedback ? userFeedback.updated_at : null,
    });
  }

  reviewChecks(scope = 'customer', admin = null) {
    const adminEmail = String((admin && admin.email) || '').toLowerCase();
    return this.data.checks.filter((check) => scope === 'training'
      ? check.source === 'training' &&
        (String(check.user_id) === String(admin && admin.id) ||
          (!check.user_id &&
            String(check.email || '').toLowerCase() === adminEmail))
      : !['training','admin'].includes(check.source));
  }

  async listReviewChecks(limit = 100, filter = 'all', scope = 'customer', admin = null) {
    const lim = Math.min(Math.max(1, limit|0), 500);
    const f = normalizeTrainingFilter(filter);
    return [...this.reviewChecks(scope, admin)]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map((check) => this.trainingRow(check))
      .filter((row) => {
        const effective = row.feedback || row.userFeedback;
        return f === 'all' ? true
          : f === 'unlabeled' ? !effective
          : f === 'labeled' ? Boolean(effective)
          : f === 'reported' ? Boolean(row.userFeedback)
          : f === 'reported_wrong'
            ? Boolean(row.userFeedback && row.userFeedback.label === 'wrong')
          : effective && effective.label === f;
      })
      .slice(0, lim);
  }

  async listTrainingChecks(limit = 100, filter = 'all', admin = null) {
    return this.listReviewChecks(limit, filter, 'training', admin);
  }

  async listCustomerFeedbackChecks(limit = 100, filter = 'all') {
    return this.listReviewChecks(limit, filter, 'customer', null);
  }

  async reviewStats(scope = 'customer', admin = null) {
    const checks = this.reviewChecks(scope, admin);
    const adminByCheck = new Map((this.data.checkFeedback || [])
      .map((f) => [String(f.check_id), f]));
    const userByCheck = new Map((this.data.userCheckFeedback || [])
      .map((f) => [String(f.check_id), f]));
    const labeled = checks
      .map((check) => {
        const adminLabel = adminByCheck.get(String(check.id));
        const user = userByCheck.get(String(check.id));
        const effective = adminLabel || user;
        return effective ? {
          verdict: check.verdict, source: check.source, label: effective.label,
          feedbackSource: adminLabel ? 'admin' : 'user',
          hasUserFeedback: Boolean(user),
          userFeedbackLabel: user ? user.label : '',
          groundTruth: trainingGroundTruth(parseResultJson(check.result_json)),
        } : null;
      })
      .filter(Boolean);
    const sourceTotals = {};
    for (const check of checks) {
      const source = check.source || 'dashboard';
      sourceTotals[source] = (sourceTotals[source] || 0) + 1;
    }
    return buildTrainingStats(checks.length, labeled, sourceTotals, scope);
  }

  async trainingStats(admin = null) {
    return this.reviewStats('training', admin);
  }

  async customerFeedbackStats() {
    return this.reviewStats('customer', null);
  }

  async setCheckFeedback(checkId, { label, note, reasonCode, reviewedBy, scope = 'customer', admin = null }) {
    const check = this.reviewChecks(scope, admin)
      .find((c) => String(c.id) === String(checkId));
    if (!check) return null;
    if (!Array.isArray(this.data.checkFeedback)) this.data.checkFeedback = [];
    if (label === 'clear') {
      this.data.checkFeedback = this.data.checkFeedback.filter(
        (f) => String(f.check_id) !== String(checkId));
    } else {
      const now = new Date().toISOString();
      let row = this.data.checkFeedback.find(
        (f) => String(f.check_id) === String(checkId));
      if (!row) {
        row = { check_id: check.id, created_at: now };
        this.data.checkFeedback.push(row);
      }
      row.label = label;
      row.note = note || '';
      row.reason_code = reasonCode || '';
      row.reviewed_by = reviewedBy || '';
      row.updated_at = now;
    }
    this.save();
    return this.trainingRow(check);
  }

  async exportReviewDataset(limit = 10000, scope = 'customer', admin = null) {
    const lim = Math.min(Math.max(1, limit|0), 10000);
    return [...this.reviewChecks(scope, admin)]
      .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
      .map((check) => this.trainingRow(check))
      .filter((row) => row.feedback || row.userFeedback)
      .slice(0, lim)
      .map(trainingExportRow);
  }

  async exportTrainingDataset(limit = 10000, admin = null) {
    return this.exportReviewDataset(limit, 'training', admin);
  }

  async exportCustomerFeedbackDataset(limit = 10000) {
    return this.exportReviewDataset(limit, 'customer', null);
  }

  // Clear only the admin's own training-source checks and feedback
  // (see PgStore). His other checks and other customers' checks
  // and feedback stay untouched.
  async clearMyTrainingChecks(admin) {
    if (!Array.isArray(this.data.checkFeedback)) this.data.checkFeedback = [];
    if (!Array.isArray(this.data.userCheckFeedback)) {
      this.data.userCheckFeedback = [];
    }
    const adminEmail = String(admin.email || '').toLowerCase();
    const ownIds = new Set(this.data.checks
      .filter((c) => c.source === 'training' &&
        (String(c.user_id) === String(admin.id) ||
          (!c.user_id && String(c.email || '').toLowerCase() === adminEmail)))
      .map((c) => String(c.id)));
    const deletedChecks = ownIds.size;
    const deletedAdminFeedback = this.data.checkFeedback
      .filter((f) => ownIds.has(String(f.check_id))).length;
    const deletedUserFeedback = this.data.userCheckFeedback
      .filter((f) => ownIds.has(String(f.check_id))).length;
    this.data.checkFeedback = this.data.checkFeedback
      .filter((f) => !ownIds.has(String(f.check_id)));
    this.data.userCheckFeedback = this.data.userCheckFeedback
      .filter((f) => !ownIds.has(String(f.check_id)));
    this.data.checks = this.data.checks
      .filter((c) => !ownIds.has(String(c.id)));
    this.save();
    return {
      deletedChecks,
      deletedAdminFeedback,
      deletedUserFeedback,
      deletedFeedback: deletedAdminFeedback + deletedUserFeedback,
    };
  }

  // Dashboard verdict feedback, own checks only (see PgStore).
  async setUserCheckFeedback(userId, checkId, { label, note, reasonCode }) {
    const actor = this.findUser(userId);
    const memberIds = this.teamMemberIds(this.teamOwnerIdOf(actor));
    const check = this.data.checks.find((c) =>
      String(c.id) === String(checkId) &&
      memberIds.has(String(c.user_id)) &&
      !['training','admin'].includes(c.source));
    if (!check) return null;
    if (!Array.isArray(this.data.userCheckFeedback)) {
      this.data.userCheckFeedback = [];
    }
    if (label === 'clear') {
      this.data.userCheckFeedback = this.data.userCheckFeedback.filter(
        (f) => String(f.check_id) !== String(checkId));
    } else {
      const now = new Date().toISOString();
      let row = this.data.userCheckFeedback.find(
        (f) => String(f.check_id) === String(checkId));
      if (!row) {
        row = { check_id: check.id, created_at: now };
        this.data.userCheckFeedback.push(row);
      }
      row.user_id = userId;
      row.label = label;
      row.note = note || '';
      row.reason_code = reasonCode || '';
      row.updated_at = now;
    }
    this.save();
    const feedback = this.data.userCheckFeedback.find(
      (f) => String(f.check_id) === String(check.id));
    return normalizeCheck({
      ...check,
      user_feedback_label: feedback ? feedback.label : null,
      user_feedback_note: feedback ? feedback.note : '',
      user_feedback_reason_code: feedback ? feedback.reason_code || '' : '',
      user_feedback_created_at: feedback ? feedback.created_at : null,
      user_feedback_updated_at: feedback ? feedback.updated_at : null,
    });
  }



  // ---------- admin ----------
  async adminOverview(limit = 50, q = '') {
    const lim = Math.min(Math.max(1, limit|0), 200);
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const needle = String(q || '').trim().toLowerCase();
    const matches = (u) => !needle ||
      [u.name, u.email, u.company].some((v) => String(v || '').toLowerCase().includes(needle));
    const owners = this.data.users.filter((u) => !u.team_owner_id);
    const billingActive = (u) => !u.team_owner_id &&
      ((['starter','growth'].includes(u.plan) &&
        ['active','trialing','past_due'].includes(u.subscription_status)) ||
      (u.plan === 'scale' && u.scale_status === 'active'));
    const priceCents = (plan, fallback) => {
      const v = Number(this.data.settings['pricing_' + plan + '_amount_cents']);
      return Number.isInteger(v) && v >= 100 ? v : fallback;
    };
    const price = {
      starter: priceCents('starter', 4900) / 100,
      growth: priceCents('growth', 14900) / 100,
    };
    const usage = (u) => this.usageThisMonth(u, u.id);
    const byDateDesc = (a, b) => new Date(b.created_at || b.at) - new Date(a.created_at || a.at);
    const waitlistEmails = new Set(this.data.waitlist.map((w) => w.email));
    const userById = new Map(this.data.users.map((u) => [String(u.id), u]));
    const totals = {
      users: owners.length,
      paidUsers: this.data.users.filter(billingActive).length,
      waitlist: this.data.waitlist.length,
      demoUnlocks: this.data.unlocks.length,
      checksThisMonth: this.data.checks.filter((c) => new Date(c.created_at) >= monthStart).length,
      checksAllTime: this.data.checks.length,
      estimatedMrr: this.data.users.filter(billingActive)
        .reduce((sum, u) => sum + (u.plan === 'scale'
          ? (Number(u.scale_amount_cents) || 0) / 100
          : (price[u.plan] || 0)), 0),
    };
    // Last 30 UTC days, zero-filled.
    const dayKey = (v) => {
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
    };
    const seriesByDay = new Map();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      const key = d.toISOString().slice(0, 10);
      seriesByDay.set(key, { date: key, signups: 0, waitlist: 0, demoUnlocks: 0, checks: 0 });
    }
    const bump = (rows, field, at) => {
      for (const row of rows) {
        const slot = seriesByDay.get(dayKey(at(row)));
        if (slot) slot[field] += 1;
      }
    };
    bump(owners, 'signups', (u) => u.created_at);
    bump(this.data.waitlist, 'waitlist', (w) => w.at || w.created_at);
    bump(this.data.unlocks, 'demoUnlocks', (u) => u.at || u.created_at);
    bump(this.data.checks, 'checks', (c) => c.created_at);
    const countBy = (rows, key) => {
      const out = new Map();
      for (const row of rows) out.set(key(row), (out.get(key(row)) || 0) + 1);
      return [...out.entries()];
    };
    const activity = [
      ...owners.map((u) => ({
        type: 'signup', name: u.name || '', email: u.email,
        detail: u.plan || 'free', timestamp: u.created_at,
      })),
      ...this.data.waitlist.map((w) => ({
        type: 'waitlist', name: w.name || '', email: w.email,
        detail: w.crm || w.company || '', timestamp: w.at || w.created_at,
      })),
      ...this.data.unlocks.map((u) => ({
        type: 'demo_unlock', name: '', email: u.email,
        detail: u.source || 'demo-unlock', timestamp: u.at || u.created_at,
      })),
      ...this.data.checks.map((c) => {
        const owner = c.user_id ? userById.get(String(c.user_id)) : null;
        return {
          type: 'check', name: (owner && owner.name) || '',
          email: (owner && owner.email) || c.email || '',
          detail: (c.verdict || '') + (c.risk == null ? '' : ' · risk ' + c.risk),
          timestamp: c.created_at,
        };
      }),
    ].filter((e) => e.timestamp && !Number.isNaN(new Date(e.timestamp).getTime()))
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, 15);
    return {
      totals,
      users: [...owners].filter(matches).sort(byDateDesc).slice(0, lim).map((u) => ({
        id: u.id, name: u.name || '', company: u.company || '', email: u.email,
        plan: u.plan || 'free', status: u.subscription_status || null,
        usageThisMonth: usage(u),
        checksLimit: u.checks_limit == null ? 20 : Number(u.checks_limit),
        isSuspended: Boolean(u.is_suspended),
        createdAt: u.created_at,
      })),
      waitlist: [...this.data.waitlist].sort(byDateDesc).slice(0, lim).map((w) => ({
        name: w.name || '', email: w.email, company: w.company || '',
        teamSize: w.teamSize || '', crm: w.crm || '', source: w.source || 'waitlist',
        createdAt: w.at || w.created_at,
      })),
      demoUnlocks: [...this.data.unlocks].sort(byDateDesc).slice(0, lim).map((u) => ({
        email: u.email, createdAt: u.at || u.created_at,
        upgradedToWaitlist: waitlistEmails.has(u.email),
      })),
      recentChecks: [...this.data.checks].sort(byDateDesc).slice(0, lim).map((c) => ({
        id: c.id, createdAt: c.created_at,
        email: (c.user_id && userById.get(String(c.user_id)) || {}).email || c.email || '',
        userId: c.user_id || null,
        verdict: c.verdict || '', risk: c.risk == null ? null : Number(c.risk),
        claimContext: c.claim_context || '',
        source: c.source || 'dashboard', ticketId: c.ticket_id || '',
        diagnostics: scanDiagnostics(parseResultJson(c.result_json)),
      })),
      analytics: buildAnalytics({
        totals,
        timeseries: [...seriesByDay.values()],
        verdictRows: countBy(this.data.checks, (c) => c.verdict || ''),
        planRows: countBy(owners, (u) => u.plan || 'free'),
        topCustomers: [...owners]
          .map((u) => ({
            id: u.id, name: u.name || '', company: u.company || '', email: u.email,
            plan: u.plan || 'free', usageThisMonth: usage(u),
            checksLimit: u.checks_limit == null ? 20 : Number(u.checks_limit),
            createdAt: u.created_at,
          }))
          .sort((a, b) => b.usageThisMonth - a.usageThisMonth ||
            new Date(a.createdAt) - new Date(b.createdAt))
          .slice(0, 5)
          .map(({ createdAt, ...rest }) => rest),
        activity,
      }),
    };
  }

  async setUserPlan(userId, plan, checksLimit) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    user.plan = plan;
    user.checks_limit = checksLimit;
    if (plan !== 'scale') {
      // Moving off Scale clears the custom terms (see the Postgres twin).
      user.scale_amount_cents = null;
      user.scale_checks_limit = null;
      user.scale_status = null;
      user.scale_stripe_price_id = null;
      user.scale_checkout_url = null;
      user.scale_checkout_expires_at = null;
    }
    this.save();
    return normalizeUser(user);
  }

  // File-store twin of listScaleCustomers above.
  async listScaleCustomers() {
    return [...this.data.users]
      .filter((u) => !u.team_owner_id &&
        (u.plan === 'scale' || u.scale_amount_cents != null))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 200)
      .map((u) => normalizeUser(u));
  }

  // File-store twin of the Postgres method above.
  async updatePlanChecksLimit(plan, fromLimit, toLimit) {
    let count = 0;
    for (const user of this.data.users) {
      if (!user.team_owner_id && user.plan === plan &&
          Number(user.checks_limit) === fromLimit) {
        user.checks_limit = toLimit;
        count++;
      }
    }
    if (count) this.save();
    return count;
  }

  // File-store twin of raisePlanChecksLimit above.
  async raisePlanChecksLimit(plan, toLimit) {
    let count = 0;
    for (const user of this.data.users) {
      if (!user.team_owner_id && user.plan === plan &&
          Number(user.checks_limit) < toLimit) {
        user.checks_limit = toLimit;
        count++;
      }
    }
    if (count) this.save();
    return count;
  }

  // ---------- admin customer management ----------
  findUser(userId) {
    return this.data.users.find((u) => String(u.id) === String(userId)) || null;
  }

  async getAdminUserDetail(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    const memberIds = this.teamMemberIds(this.teamOwnerIdOf(user));
    return {
      user: normalizeUser(user),
      usageThisMonth: this.usageThisMonth(user, user.id),
      checksAllTime: this.data.checks.filter(
        (c) => memberIds.has(String(c.user_id))).length,
      recentChecks: await this.listChecks(user.id, 20),
      team: user.team_owner_id ? null : await this.listTeam(user.id),
    };
  }

  // ---------- two-factor authentication ----------
  async getTotpState(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    return {
      enabled: Boolean(user.totp_secret_encrypted),
      secretEncrypted: user.totp_secret_encrypted || null,
      pendingSecretEncrypted: user.totp_pending_secret_encrypted || null,
      pendingExpiresAt: user.totp_pending_expires_at || null,
      enabledAt: user.totp_enabled_at || null,
      lastCounter: user.totp_last_counter == null
        ? null : Number(user.totp_last_counter),
      recoveryCodeHashes: Array.isArray(user.recovery_code_hashes)
        ? [...user.recovery_code_hashes] : [],
      emailEnabled: Boolean(user.email_2fa_enabled_at),
      emailEnabledAt: user.email_2fa_enabled_at || null,
    };
  }

  async getTwoFactorState(userId) {
    return this.getTotpState(userId);
  }

  async setTotpPending(userId, secretEncrypted, expiresAt) {
    const user = this.findUser(userId);
    if (!user || user.totp_secret_encrypted) return null;
    user.totp_pending_secret_encrypted = secretEncrypted;
    user.totp_pending_expires_at = new Date(expiresAt).toISOString();
    this.save();
    return normalizeUser(user);
  }

  async enableTotp(userId, recoveryCodeHashes, lastCounter) {
    const user = this.findUser(userId);
    if (!user || !user.totp_pending_secret_encrypted ||
        !user.totp_pending_expires_at ||
        new Date(user.totp_pending_expires_at) <= new Date()) return null;
    user.totp_secret_encrypted = user.totp_pending_secret_encrypted;
    user.totp_pending_secret_encrypted = null;
    user.totp_pending_expires_at = null;
    user.totp_enabled_at = new Date().toISOString();
    user.totp_last_counter = lastCounter;
    if (recoveryCodeHashes != null) {
      user.recovery_code_hashes = [...recoveryCodeHashes];
    }
    this.save();
    return normalizeUser(user);
  }

  async setTotpLastCounter(userId, counter) {
    const user = this.findUser(userId);
    if (!user) return;
    if (user.totp_last_counter == null || user.totp_last_counter < counter) {
      user.totp_last_counter = counter;
      this.save();
    }
  }

  async consumeRecoveryCode(userId, codeHash) {
    const user = this.findUser(userId);
    if (!user || !Array.isArray(user.recovery_code_hashes)) return false;
    const idx = user.recovery_code_hashes.indexOf(codeHash);
    if (idx < 0) return false;
    user.recovery_code_hashes.splice(idx, 1);
    this.save();
    return true;
  }

  async replaceRecoveryCodes(userId, recoveryCodeHashes) {
    const user = this.findUser(userId);
    if (!user || (!user.totp_secret_encrypted &&
        !user.email_2fa_enabled_at)) return null;
    user.recovery_code_hashes = [...recoveryCodeHashes];
    this.save();
    return normalizeUser(user);
  }

  async setEmailTwoFactor(userId, enabled, recoveryCodeHashes = null) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.email_2fa_enabled_at = enabled
      ? new Date().toISOString() : null;
    if (recoveryCodeHashes != null) {
      user.recovery_code_hashes = [...recoveryCodeHashes];
    } else if (!enabled && !user.totp_secret_encrypted) {
      user.recovery_code_hashes = [];
    }
    if (!enabled) {
      this.data.emailTwoFactorCodes =
        (this.data.emailTwoFactorCodes || []).filter(
          (c) => String(c.user_id) !== String(user.id));
      if (!user.totp_secret_encrypted) {
        this.data.totpChallenges = (this.data.totpChallenges || [])
          .filter((c) => String(c.user_id) !== String(user.id));
      }
    }
    this.save();
    return normalizeUser(user);
  }

  async clearAuthenticator(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.totp_secret_encrypted = null;
    user.totp_pending_secret_encrypted = null;
    user.totp_pending_expires_at = null;
    user.totp_enabled_at = null;
    user.totp_last_counter = null;
    if (!user.email_2fa_enabled_at) {
      user.recovery_code_hashes = [];
      this.data.totpChallenges = (this.data.totpChallenges || []).filter(
        (c) => String(c.user_id) !== String(user.id));
    }
    this.save();
    return normalizeUser(user);
  }

  async clearAllTwoFactor(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.totp_secret_encrypted = null;
    user.totp_pending_secret_encrypted = null;
    user.totp_pending_expires_at = null;
    user.totp_enabled_at = null;
    user.totp_last_counter = null;
    user.email_2fa_enabled_at = null;
    user.recovery_code_hashes = [];
    this.data.totpChallenges = (this.data.totpChallenges || []).filter(
      (c) => String(c.user_id) !== String(user.id));
    this.data.emailTwoFactorCodes =
      (this.data.emailTwoFactorCodes || []).filter(
        (c) => String(c.user_id) !== String(user.id));
    this.save();
    return normalizeUser(user);
  }

  async clearTotp(userId) {
    return this.clearAllTwoFactor(userId);
  }

  // ---------- email two-factor codes ----------
  async saveEmailTwoFactorCode({ userId, purpose, codeHash, expiresAt }) {
    const now = new Date();
    this.data.emailTwoFactorCodes =
      (this.data.emailTwoFactorCodes || []).filter(
        (c) => new Date(c.expires_at) > now &&
          !(String(c.user_id) === String(userId) && c.purpose === purpose));
    const record = {
      id: crypto.randomUUID(),
      user_id: userId,
      purpose,
      code_hash: codeHash,
      attempts: 0,
      expires_at: new Date(expiresAt).toISOString(),
      last_sent_at: now.toISOString(),
      created_at: now.toISOString(),
    };
    this.data.emailTwoFactorCodes.push(record);
    this.save();
    return { lastSentAt: record.last_sent_at, expiresAt: record.expires_at };
  }

  async getEmailTwoFactorCode(userId, purpose) {
    const record = (this.data.emailTwoFactorCodes || []).find((c) =>
      String(c.user_id) === String(userId) && c.purpose === purpose);
    if (!record) return null;
    return {
      codeHash: record.code_hash,
      attempts: Number(record.attempts) || 0,
      expiresAt: record.expires_at,
      lastSentAt: record.last_sent_at,
    };
  }

  async bumpEmailTwoFactorCodeAttempts(userId, purpose) {
    const record = (this.data.emailTwoFactorCodes || []).find((c) =>
      String(c.user_id) === String(userId) && c.purpose === purpose);
    if (!record) return null;
    record.attempts = (Number(record.attempts) || 0) + 1;
    this.save();
    return record.attempts;
  }

  async deleteEmailTwoFactorCode(userId, purpose, codeHash = null) {
    const before = (this.data.emailTwoFactorCodes || []).length;
    this.data.emailTwoFactorCodes =
      (this.data.emailTwoFactorCodes || []).filter((c) =>
        !(String(c.user_id) === String(userId) && c.purpose === purpose &&
          (!codeHash || c.code_hash === codeHash)));
    if (this.data.emailTwoFactorCodes.length === before) return false;
    this.save();
    return true;
  }

  async createTotpChallenge(tokenHash, userId, expiresAt,
      { authenticatorOnly = false } = {}) {
    this.data.totpChallenges = (this.data.totpChallenges || []).filter(
      (c) => new Date(c.expires_at) > new Date());
    this.data.totpChallenges.push({
      token_hash: tokenHash,
      user_id: userId,
      attempts: 0,
      expires_at: new Date(expiresAt).toISOString(),
      created_at: new Date().toISOString(),
      authenticator_only: Boolean(authenticatorOnly),
    });
    this.save();
  }

  async getTotpChallenge(tokenHash) {
    const challenge = (this.data.totpChallenges || []).find((c) =>
      c.token_hash === tokenHash && new Date(c.expires_at) > new Date());
    if (!challenge) return null;
    return {
      userId: challenge.user_id,
      attempts: Number(challenge.attempts) || 0,
      expiresAt: challenge.expires_at,
      authenticatorOnly: Boolean(challenge.authenticator_only),
    };
  }

  async bumpTotpChallengeAttempts(tokenHash) {
    const challenge = (this.data.totpChallenges || []).find(
      (c) => c.token_hash === tokenHash);
    if (!challenge) return null;
    challenge.attempts = (Number(challenge.attempts) || 0) + 1;
    this.save();
    return challenge.attempts;
  }

  async deleteTotpChallenge(tokenHash) {
    this.data.totpChallenges = (this.data.totpChallenges || []).filter(
      (c) => c.token_hash !== tokenHash);
    this.save();
  }

  async extendTotpChallenge(tokenHash, expiresAt) {
    const challenge = (this.data.totpChallenges || []).find((c) =>
      c.token_hash === tokenHash && new Date(c.expires_at) > new Date());
    if (!challenge) return false;
    challenge.expires_at = new Date(expiresAt).toISOString();
    this.save();
    return true;
  }

  async setUserSuspended(userId, suspended) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.is_suspended = Boolean(suspended);
    if (suspended) {
      user.magic_login_token_hash = null;
      user.magic_login_expires_at = null;
      user.magic_login_last_sent_at = null;
      user.pending_email = null;
      user.pending_email_token_hash = null;
      user.pending_email_expires_at = null;
      user.pending_email_last_sent_at = null;
    }
    this.save();
    return normalizeUser(user);
  }

  async resetUserUsage(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.usage_reset_at = new Date().toISOString();
    this.save();
    return normalizeUser(user);
  }

  async setAdminNotes(userId, notes) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.admin_notes = notes;
    this.save();
    return normalizeUser(user);
  }

  async createPasswordReset(userId, tokenHash, expiresAt) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.reset_token_hash = tokenHash;
    user.reset_token_expires_at = new Date(expiresAt).toISOString();
    user.magic_login_token_hash = null;
    user.magic_login_expires_at = null;
    user.magic_login_last_sent_at = null;
    this.save();
    return normalizeUser(user);
  }

  // Single-use: clears the token, sets the password, kills all sessions.
  async consumePasswordReset(tokenHash, passwordHash) {
    const user = this.data.users.find((u) =>
      u.reset_token_hash === tokenHash &&
      u.reset_token_expires_at && new Date(u.reset_token_expires_at) > new Date());
    if (!user) return null;
    user.password_hash = passwordHash;
    user.reset_token_hash = null;
    user.reset_token_expires_at = null;
    user.magic_login_token_hash = null;
    user.magic_login_expires_at = null;
    user.magic_login_last_sent_at = null;
    this.data.sessions = this.data.sessions.filter(
      (s) => String(s.user_id) !== String(user.id));
    this.save();
    return normalizeUser(user);
  }


  async createEmailVerification(userId, tokenHash, expiresAt) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.email_verified_at = null;
    user.verification_token_hash = tokenHash;
    user.verification_token_expires_at = new Date(expiresAt).toISOString();
    this.save();
    return normalizeUser(user);
  }

  async consumeEmailVerification(tokenHash) {
    const user = this.data.users.find((u) =>
      u.verification_token_hash === tokenHash &&
      u.verification_token_expires_at &&
      new Date(u.verification_token_expires_at) > new Date());
    if (!user) return null;
    user.email_verified_at = new Date().toISOString();
    user.verification_token_hash = null;
    user.verification_token_expires_at = null;
    this.save();
    return normalizeUser(user);
  }


  async getMagicLoginLinkState(userId) {
    const user = this.findUser(userId);
    if (!user || !user.magic_login_token_hash) return null;
    return {
      expiresAt: user.magic_login_expires_at || null,
      lastSentAt: user.magic_login_last_sent_at || null,
    };
  }

  async createMagicLoginLink(userId, tokenHash, expiresAt) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.magic_login_token_hash = tokenHash;
    user.magic_login_expires_at = new Date(expiresAt).toISOString();
    user.magic_login_last_sent_at = new Date().toISOString();
    this.save();
    return normalizeUser(user);
  }

  // Single-use: find and clear in one synchronous step, so a replay
  // in the same process cannot also match. Consuming proves the
  // inbox, so an unverified email becomes verified.
  async consumeMagicLoginLink(tokenHash) {
    const user = this.data.users.find((u) =>
      u.magic_login_token_hash === tokenHash &&
      u.magic_login_expires_at &&
      new Date(u.magic_login_expires_at) > new Date());
    if (!user) return null;
    user.magic_login_token_hash = null;
    user.magic_login_expires_at = null;
    user.magic_login_last_sent_at = null;
    if (!user.email_verified_at) {
      user.email_verified_at = new Date().toISOString();
    }
    user.verification_token_hash = null;
    user.verification_token_expires_at = null;
    this.save();
    return normalizeUser(user);
  }

  async deleteMagicLoginLink(userId) {
    const user = this.findUser(userId);
    if (!user || !user.magic_login_token_hash) return false;
    user.magic_login_token_hash = null;
    user.magic_login_expires_at = null;
    user.magic_login_last_sent_at = null;
    this.save();
    return true;
  }

  // Self-serve email change (file twin of PgStore).
  async getEmailChangeState(userId) {
    const user = this.findUser(userId);
    if (!user || !user.pending_email) return null;
    return {
      pendingEmail: user.pending_email,
      expiresAt: user.pending_email_expires_at || null,
      lastSentAt: user.pending_email_last_sent_at || null,
    };
  }

  async createEmailChange(userId, newEmail, tokenHash, expiresAt) {
    const user = this.findUser(userId);
    if (!user) return null;
    const wanted = String(newEmail).toLowerCase();
    for (const other of this.data.users) {
      if (String(other.id) === String(userId)) continue;
      if (String(other.pending_email || '').toLowerCase() === wanted &&
          (!other.pending_email_expires_at ||
           new Date(other.pending_email_expires_at) <= new Date())) {
        other.pending_email = null;
        other.pending_email_token_hash = null;
        other.pending_email_expires_at = null;
        other.pending_email_last_sent_at = null;
      }
    }
    const taken = this.data.users.some((other) =>
      String(other.id) !== String(userId) &&
      (String(other.email || '').toLowerCase() === wanted ||
       String(other.pending_email || '').toLowerCase() === wanted));
    if (taken) { this.save(); return { duplicateEmail: true }; }
    user.pending_email = newEmail;
    user.pending_email_token_hash = tokenHash;
    user.pending_email_expires_at = new Date(expiresAt).toISOString();
    user.pending_email_last_sent_at = new Date().toISOString();
    this.save();
    return normalizeUser(user);
  }

  async deleteEmailChange(userId) {
    const user = this.findUser(userId);
    if (!user || !user.pending_email) return false;
    user.pending_email = null;
    user.pending_email_token_hash = null;
    user.pending_email_expires_at = null;
    user.pending_email_last_sent_at = null;
    this.save();
    return true;
  }

  // One synchronous step, so a replay cannot also match. See
  // PgStore.consumeEmailChange for the full rule set.
  async consumeEmailChange(tokenHash, keepSessionTokenHash) {
    const user = this.data.users.find((u) =>
      u.pending_email_token_hash === tokenHash &&
      u.pending_email_expires_at &&
      new Date(u.pending_email_expires_at) > new Date());
    if (!user) return null;
    const oldEmail = user.email;
    const newEmail = user.pending_email;
    const taken = this.data.users.some((other) =>
      String(other.id) !== String(user.id) &&
      String(other.email || '').toLowerCase() ===
        String(newEmail).toLowerCase());
    user.pending_email = null;
    user.pending_email_token_hash = null;
    user.pending_email_expires_at = null;
    user.pending_email_last_sent_at = null;
    if (taken) {
      this.save();
      return { duplicateEmail: true, oldEmail, newEmail };
    }
    user.email = newEmail;
    user.email_verified_at = new Date().toISOString();
    user.verification_token_hash = null;
    user.verification_token_expires_at = null;
    user.reset_token_hash = null;
    user.reset_token_expires_at = null;
    user.magic_login_token_hash = null;
    user.magic_login_expires_at = null;
    user.magic_login_last_sent_at = null;
    this.data.sessions = (this.data.sessions || []).filter((session) =>
      String(session.user_id) !== String(user.id) ||
      (keepSessionTokenHash &&
       session.token_hash === keepSessionTokenHash));
    this.data.emailTwoFactorCodes =
      (this.data.emailTwoFactorCodes || []).filter(
        (c) => String(c.user_id) !== String(user.id));
    this.data.totpChallenges = (this.data.totpChallenges || []).filter(
      (c) => String(c.user_id) !== String(user.id));
    this.save();
    return { user: normalizeUser(user), oldEmail, newEmail };
  }

  // Hard delete: user + sessions + their checks. Waitlist/unlock rows stay.
  async deleteUser(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    // Deleting an owner deletes their seats and invites too.
    const teamIds = this.teamMemberIds(user.id);
    const deletedCheckIds = new Set(this.data.checks
      .filter((c) => teamIds.has(String(c.user_id)))
      .map((c) => String(c.id)));
    this.data.checkFeedback = (this.data.checkFeedback || []).filter(
      (f) => !deletedCheckIds.has(String(f.check_id)));
    this.data.userCheckFeedback = (this.data.userCheckFeedback || []).filter(
      (f) => !deletedCheckIds.has(String(f.check_id)) &&
        String(f.user_id) !== String(user.id));
    this.data.checks = this.data.checks.filter(
      (c) => !teamIds.has(String(c.user_id)));
    this.data.sessions = this.data.sessions.filter(
      (s) => !teamIds.has(String(s.user_id)));
    this.data.apiKeys = this.data.apiKeys.filter(
      (k) => !teamIds.has(String(k.user_id)));
    this.data.gorgiasConnections = this.data.gorgiasConnections.filter(
      (c) => !teamIds.has(String(c.user_id)));
    this.data.totpChallenges = (this.data.totpChallenges || []).filter(
      (c) => !teamIds.has(String(c.user_id)));
    this.data.emailTwoFactorCodes =
      (this.data.emailTwoFactorCodes || []).filter(
        (c) => !teamIds.has(String(c.user_id)));
    this.data.teamInvites = (this.data.teamInvites || []).filter(
      (i) => String(i.owner_id) !== String(user.id) &&
        !teamIds.has(String(i.invited_by_id)));
    this.data.users = this.data.users.filter(
      (u) => !teamIds.has(String(u.id)));
    this.save();
    return normalizeUser(user);
  }

  // Duplicate-photo candidates (see PgStore): hashes only,
  // same team, customer sources only.
  async listPhotoHashCandidates(userId, limit = 500) {
    const actor = this.findUser(userId);
    const memberIds = this.teamMemberIds(this.teamOwnerIdOf(actor));
    return this.data.checks
      .filter((c) => memberIds.has(String(c.user_id)) &&
        !['admin', 'training', 'demo'].includes(c.source || ''))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map((c) => {
        const result = parseResultJson(c.result_json);
        const hash = result && result.diagnostics &&
          result.diagnostics.signals
          ? result.diagnostics.signals.perceptualHash : null;
        return hash ? {
          checkId: c.id, createdAt: c.created_at,
          source: c.source, perceptualHash: hash,
          claimContext: c.claim_context || '',
          ticketId: c.ticket_id || '',
        } : null;
      })
      .filter(Boolean)
      .slice(0, Math.min(Math.max(1, limit | 0), 2000));
  }

  async listChecks(userId, limit = 50) {
    const actor = this.findUser(userId);
    const memberIds = this.teamMemberIds(this.teamOwnerIdOf(actor));
    const feedbackByCheck = new Map((this.data.userCheckFeedback || [])
      .map((f) => [String(f.check_id), f]));
    return this.data.checks
      .filter((c) => memberIds.has(String(c.user_id)) && c.source !== 'admin')
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, limit)
      .map((check) => {
        const feedback = feedbackByCheck.get(String(check.id));
        const checker = this.findUser(check.user_id);
        return normalizeCheck({
          ...check,
          checker_email: checker ? checker.email : '',
          user_feedback_label: feedback ? feedback.label : null,
          user_feedback_note: feedback ? feedback.note : '',
      user_feedback_reason_code: feedback ? feedback.reason_code || '' : '',
          user_feedback_created_at: feedback ? feedback.created_at : null,
          user_feedback_updated_at: feedback ? feedback.updated_at : null,
        });
      });
  }

  teamChecks(userId) {
    const actor = this.findUser(userId);
    const memberIds = this.teamMemberIds(this.teamOwnerIdOf(actor));
    const feedbackByCheck = new Map((this.data.userCheckFeedback || [])
      .map((f) => [String(f.check_id), f]));
    return this.data.checks
      .filter((c) => memberIds.has(String(c.user_id)) && c.source !== 'admin')
      .sort((a, b) =>
        (new Date(b.created_at) - new Date(a.created_at)) ||
        String(b.id).localeCompare(String(a.id)))
      .map((check) => {
        const feedback = feedbackByCheck.get(String(check.id));
        const checker = this.findUser(check.user_id);
        return {
          row: check,
          normalized: normalizeCheck({
            ...check,
            checker_email: checker ? checker.email : '',
            user_feedback_label: feedback ? feedback.label : null,
            user_feedback_note: feedback ? feedback.note : '',
      user_feedback_reason_code: feedback ? feedback.reason_code || '' : '',
            user_feedback_created_at: feedback ? feedback.created_at : null,
            user_feedback_updated_at: feedback ? feedback.updated_at : null,
          }),
        };
      });
  }

  async searchChecks(userId, rawFilters = {}) {
    const f = cleanCheckFilters(rawFilters);
    const q = f.q.toLowerCase();
    const matched = this.teamChecks(userId).filter(({ normalized: c }) => {
      if (q && !(c.claimContext.toLowerCase().includes(q) ||
          String(c.ticketId).toLowerCase().includes(q))) return false;
      if (f.verdict && c.verdict !== f.verdict) return false;
      if (f.source && c.source !== f.source) return false;
      if (f.checkedBy &&
          c.checkedByEmail.toLowerCase() !== f.checkedBy) return false;
      const at = new Date(c.createdAt);
      if (f.from && at < new Date(f.from)) return false;
      if (f.to && at >= new Date(f.to)) return false;
      return true;
    });
    return {
      checks: matched.slice(f.offset, f.offset + f.limit)
        .map(({ normalized }) => normalized),
      total: matched.length,
      limit: f.limit,
      offset: f.offset,
    };
  }

  async countTeamChecks(userId) {
    return this.teamChecks(userId).length;
  }

  async flaggedCheckCounts(userId) {
    const now = new Date();
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    let thisMonth = 0;
    let allTime = 0;
    for (const { row } of this.teamChecks(userId)) {
      if (!['likely_ai_edited', 'likely_ai_generated'].includes(row.verdict)) continue;
      if (row.source === 'training' || row.source === 'admin') continue;
      allTime++;
      if (new Date(row.created_at).getTime() >= monthStart) thisMonth++;
    }
    return { thisMonth, allTime };
  }

  async getCheckDetail(userId, checkId) {
    const found = this.teamChecks(userId)
      .find(({ row }) => String(row.id) === String(checkId));
    if (!found) return null;
    const feedback = (this.data.userCheckFeedback || [])
      .find((f) => String(f.check_id) === String(checkId));
    const checker = this.findUser(found.row.user_id);
    return normalizeCheckDetail({
      ...found.row,
      checker_email: checker ? checker.email : '',
      user_feedback_label: feedback ? feedback.label : null,
      user_feedback_note: feedback ? feedback.note : '',
      user_feedback_reason_code: feedback ? feedback.reason_code || '' : '',
      user_feedback_created_at: feedback ? feedback.created_at : null,
      user_feedback_updated_at: feedback ? feedback.updated_at : null,
    });
  }
}

// ---------------------------------------------------------------- shaping
// password_hash is only included when explicitly requested (login check);
// it must never reach an HTTP response.
const iso = (v) => (v instanceof Date ? v.toISOString() : v);

// Demo cap buckets are hashes, not raw email/IP values: the cap only
// needs to recognize a repeat visitor, not store who they are. The
// namespace prefix stays readable so counts can be inspected per cap.
function demoCapBucket(namespace, kind, key) {
  const hash = crypto.createHash('sha256')
    .update(namespace + '|' + kind + '|' + String(key || ''))
    .digest('hex');
  return namespace + ':' + hash;
}

function cleanDemoCapArgs(args = {}) {
  const namespace = String(args.namespace || '');
  if (!/^[a-z0-9-]+$/.test(namespace)) {
    throw new Error('demo cap namespace is required');
  }
  const positiveInt = (value, fallback) => {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const windowMs = positiveInt(args.windowMs, 24 * 60 * 60 * 1000);
  const nowMs = Date.now();
  return {
    namespace,
    personalBucket: demoCapBucket(namespace, 'personal', args.personalKey),
    globalBucket: demoCapBucket(namespace, 'global', args.globalKey || 'global'),
    personalLimit: positiveInt(args.personalLimit, 2),
    globalLimit: positiveInt(args.globalLimit, 50),
    now: new Date(nowMs),
    cutoff: new Date(nowMs - windowMs),
    cutoffMs: nowMs - windowMs,
  };
}

// Remaining counts let the landing page swap Check for Start free as
// soon as the last demo check finishes, with no extra click to hit
// the cap. `remaining` is the tighter of the personal/global caps.
function demoCapResult(cap, block, personalUsed, globalUsed) {
  const personalRemaining = Math.max(0, cap.personalLimit - personalUsed);
  const globalRemaining = Math.max(0, cap.globalLimit - globalUsed);
  return {
    block,
    limit: cap.personalLimit,
    used: personalUsed,
    personalRemaining,
    globalLimit: cap.globalLimit,
    globalUsed,
    globalRemaining,
    remaining: block ? 0 : Math.min(personalRemaining, globalRemaining),
  };
}

// Email logs are metadata only. Bodies and links are never accepted
// here, so a reset or verification token cannot land in the log.
// Subject, provider id, and error are also scrubbed on the way in:
// a code, token link, bearer token, or API key that somehow reached
// one of those fields is redacted before it is stored or shown.
function redactEmailLogText(value) {
  return String(value == null ? '' : value)
    .replace(/https?:\/\/\S*[?&]token=\S*/gi, '[redacted link]')
    .replace(/([?&]token=)[^\s&]+/gi, '$1[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/checkout\.stripe\.com\/\S*/gi, '[redacted link]')
    .replace(/\b(sk_(live|test)_|re_|rk_(live|test)_|cs_(live|test)_)[A-Za-z0-9_-]+/g,
      '[redacted key]')
    .replace(/\b\d{6}\b/g, '[redacted code]');
}

function cleanEmailLog(entry = {}) {
  const status = ['sent', 'skipped', 'failed'].includes(entry.status)
    ? entry.status : 'failed';
  const clean = (value, max) => String(value == null ? '' : value)
    .replace(/[\r\n]+/g, ' ').trim().slice(0, max);
  const templateId = clean(entry.templateId || entry.template_id, 80)
    .replace(/[^A-Za-z0-9_-]/g, '');
  return {
    template: clean(entry.template || 'email', 80) || 'email',
    templateId,
    recipient: clean(entry.recipient, 254).toLowerCase(),
    subject: redactEmailLogText(clean(entry.subject, 300)),
    provider: clean(entry.provider || 'none', 40) || 'none',
    status,
    providerId: entry.providerId == null
      ? null : redactEmailLogText(clean(entry.providerId, 300)) || null,
    error: redactEmailLogText(clean(entry.error, 500)),
  };
}

function normalizeEmailLog(row) {
  return {
    id: row.id,
    template: row.template || 'email',
    templateId: row.template_id || '',
    recipient: row.recipient || '',
    // Redact again on read so rows written before scrubbing existed
    // still cannot surface a code or token link in admin.
    subject: redactEmailLogText(row.subject || ''),
    provider: row.provider || 'none',
    status: row.status || 'failed',
    providerId: row.provider_id
      ? redactEmailLogText(row.provider_id) : null,
    error: redactEmailLogText(row.error || ''),
    createdAt: iso(row.created_at) || null,
  };
}

function cleanEmailLogFilters(filters = {}) {
  const clean = (value, max) => String(value == null ? '' : value)
    .replace(/[%_\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const status = ['sent', 'skipped', 'failed'].includes(filters.status)
    ? filters.status : '';
  return {
    q: clean(filters.q || filters.recipient, 120).toLowerCase(),
    template: clean(filters.template, 80),
    status,
  };
}

function emailLogMatches(log, filters) {
  if (filters.q &&
      !String(log.recipient || '').toLowerCase().includes(filters.q) &&
      !String(log.subject || '').toLowerCase().includes(filters.q)) {
    return false;
  }
  if (filters.template &&
      log.template_id !== filters.template &&
      log.template !== filters.template) return false;
  if (filters.status && log.status !== filters.status) return false;
  return true;
}

function normalizeEmailTemplateSummary(row) {
  return {
    templateId: row.template_key || '',
    total: Number(row.total) || 0,
    sent: Number(row.sent) || 0,
    lastRecipient: row.last_recipient || null,
    lastSentAt: iso(row.last_sent_at) || null,
    lastStatus: row.last_status || null,
    lastAt: iso(row.last_at) || null,
  };
}

function normalizeEmailTemplateOverride(row) {
  return {
    templateId: row.template_id || row.templateId || '',
    subject: row.subject || '',
    body: row.body || '',
    updatedBy: row.updated_by || row.updatedBy || '',
    updatedAt: iso(row.updated_at || row.updatedAt) || null,
  };
}

function normalizeUser(row, includeHash = false) {
  const user = {
    id: row.id,
    email: row.email,
    name: row.name || '',
    company: row.company || '',
    companyLogo: row.company_logo || null,
    avgReplacementCostCents: row.avg_replacement_cost_cents == null
      ? null : Number(row.avg_replacement_cost_cents),
    plan: row.plan || 'free',
    checksLimit: row.checks_limit == null ? 20 : Number(row.checks_limit),
    stripeCustomerId: row.stripe_customer_id || null,
    stripeSubscriptionId: row.stripe_subscription_id || null,
    subscriptionStatus: row.subscription_status || null,
    currentPeriodEnd: row.current_period_end instanceof Date
      ? row.current_period_end.toISOString() : (row.current_period_end || null),
    scaleAmountCents: row.scale_amount_cents == null
      ? null : Number(row.scale_amount_cents),
    scaleChecksLimit: row.scale_checks_limit == null
      ? null : Number(row.scale_checks_limit),
    scaleStatus: row.scale_status || null,
    scaleStripePriceId: row.scale_stripe_price_id || null,
    scaleStripeProductId: row.scale_stripe_product_id || null,
    scaleCheckoutUrl: row.scale_checkout_url || null,
    scaleCheckoutExpiresAt: row.scale_checkout_expires_at instanceof Date
      ? row.scale_checkout_expires_at.toISOString()
      : (row.scale_checkout_expires_at || null),
    isSuspended: Boolean(row.is_suspended),
    adminNotes: row.admin_notes || '',
    usageResetAt: row.usage_reset_at instanceof Date
      ? row.usage_reset_at.toISOString() : (row.usage_reset_at || null),
    emailVerifiedAt: row.email_verified_at instanceof Date
      ? row.email_verified_at.toISOString() : (row.email_verified_at || null),
    emailVerified: Boolean(row.email_verified_at),
    pendingEmail: row.pending_email || null,
    pendingEmailExpiresAt: row.pending_email_expires_at instanceof Date
      ? row.pending_email_expires_at.toISOString()
      : (row.pending_email_expires_at || null),
    twoFactorEnabled: Boolean(row.totp_secret_encrypted ||
      row.email_2fa_enabled_at),
    totpEnabled: Boolean(row.totp_secret_encrypted),
    emailTwoFactorEnabled: Boolean(row.email_2fa_enabled_at),
    twoFactorMethods: {
      authenticator: Boolean(row.totp_secret_encrypted),
      email: Boolean(row.email_2fa_enabled_at),
    },
    twoFactorEnabledAt: row.totp_enabled_at instanceof Date
      ? row.totp_enabled_at.toISOString() : (row.totp_enabled_at || null),
    emailTwoFactorEnabledAt: row.email_2fa_enabled_at instanceof Date
      ? row.email_2fa_enabled_at.toISOString()
      : (row.email_2fa_enabled_at || null),
    recoveryCodesRemaining: Array.isArray(row.recovery_code_hashes)
      ? row.recovery_code_hashes.length : 0,
    teamOwnerId: row.team_owner_id || null,
    teamRole: row.team_owner_id
      ? (row.team_role === 'admin' ? 'admin' : 'member')
      : 'owner',
    notifications: {
      usageEmail: row.notify_usage_email !== false,
      failureEmail: row.notify_failure_email !== false,
    },
    adminNotifications: {
      usageEmail: row.admin_notify_usage_email !== false,
      failureEmail: row.admin_notify_failure_email !== false,
      signupEmail: row.admin_notify_signup_email !== false,
      subscriptionEmail: row.admin_notify_subscription_email !== false,
    },
    replySettings: {
      voice: row.reply_voice || '',
      policy: row.reply_policy || '',
      signOff: row.reply_signoff || '',
    },
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
  if (includeHash) user.passwordHash = row.password_hash;
  return user;
}

// Invite metadata only; the token hash never leaves the store.
function normalizeTeamInvite(row) {
  return {
    id: row.id,
    ownerId: row.owner_id,
    email: row.email || '',
    role: row.role === 'admin' ? 'admin' : 'member',
    invitedById: row.invited_by_id || null,
    expiresAt: iso(row.expires_at) || null,
    acceptedAt: iso(row.accepted_at) || null,
    createdAt: iso(row.created_at) || null,
  };
}

function normalizeCheck(row) {
  const result = parseResultJson(row.result_json);
  return {
    id: row.id,
    verdict: row.verdict || '',
    risk: row.risk == null ? null : Number(row.risk),
    claimContext: row.claim_context || '',
    groundTruth: trainingGroundTruth(result),
    source: row.source || 'dashboard',
    ticketId: row.ticket_id || '',
    // Who on the team ran it (shared history).
    checkedByEmail: row.checker_email || row.email || '',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    // The account owner's own verdict feedback, when they sent any.
    feedback: row.user_feedback_label ? {
      label: row.user_feedback_label,
      note: row.user_feedback_note || '',
      reasonCode: row.user_feedback_reason_code || '',
      createdAt: iso(row.user_feedback_created_at) || null,
      updatedAt: iso(row.user_feedback_updated_at) || null,
    } : null,
  };
}

const CHECK_VERDICTS = ['likely_real', 'likely_ai_edited',
  'likely_ai_generated', 'uncertain'];
const CHECK_SOURCES = ['dashboard', 'api', 'gorgias', 'training', 'admin'];

function cleanCheckFilters(raw = {}) {
  const text = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const verdict = text(raw.verdict, 40).toLowerCase();
  const source = text(raw.source, 40).toLowerCase();
  const date = (v) => {
    const t = text(v, 40);
    if (!t) return null;
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  const int = (v, fallback, min, max) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n)
      ? Math.max(min, Math.min(max, n)) : fallback;
  };
  return {
    q: text(raw.q, 200),
    verdict: CHECK_VERDICTS.includes(verdict) ? verdict : '',
    source: CHECK_SOURCES.includes(source) ? source : '',
    checkedBy: text(raw.checkedBy, 254).toLowerCase(),
    from: date(raw.from),
    to: date(raw.to),
    limit: int(raw.limit, 25, 1, 10000),
    offset: int(raw.offset, 0, 0, 1000000),
  };
}

// Full history detail: evidence, summary, next step, and the reply
// draft the agent can copy. Sanitized field by field, so internal
// plumbing (attachment keys), image data, and legacy photo-source
// bullets can never reach the dashboard.
function normalizeCheckDetail(row) {
  const result = parseResultJson(row.result_json);
  // Dashboard boundary: legacy stored evidence is scrubbed to the
  // generic verified-marker line; admin shaping below retains the
  // original method/source detail.
  const evidence = trainingEvidence(result, { admin: false });
  return {
    ...normalizeCheck(row),
    summary: evidence.summary,
    evidence: evidence.evidenceSignals,
    textFindings: evidence.textFindings,
    claimRegion: evidence.claimRegion,
    recommendedNextStep: evidence.recommendedNextStep,
    provenance: evidence.provenance,
    engines: publicEngines(result.engines, result.provenance),
    manipulationTypes: Array.isArray(result.manipulationTypes)
      ? result.manipulationTypes.slice(0, 4) : [],
    counterIndicators: sanitizeEvidenceList(
      Array.isArray(result.counterIndicators)
        ? result.counterIndicators.slice(0, 4) : [],
      Boolean(result.provenance && result.provenance.detected),
      { generic: false }),
    imageQuality: result.imageQuality &&
      typeof result.imageQuality === 'object' ? result.imageQuality : null,
    customerReply: sanitizeProvenanceText(
      String(result.customerReply || '').slice(0, 3000),
      Boolean(result.provenance && result.provenance.detected),
      { generic: false }),
  };
}

// API key metadata only, the hash never leaves the store.
function normalizeApiKey(row) {
  return {
    id: row.id,
    name: row.name || 'API key',
    prefix: row.key_prefix || '',
    last4: row.last4 || '',
    createdAt: iso(row.created_at),
    lastUsedAt: iso(row.last_used_at) || null,
    revokedAt: iso(row.revoked_at) || null,
  };
}

// Masked by default; encrypted key only when the caller will decrypt it
// server-side. The plain key is never stored or returned.
function normalizeGorgiasConnection(row, includeEncrypted = false) {
  const conn = {
    subdomain: row.subdomain || '',
    email: row.email || '',
    apiKeyLast4: row.api_key_last4 || '',
    createdAt: iso(row.created_at) || null,
    updatedAt: iso(row.updated_at) || null,
  };
  if (includeEncrypted) conn.apiKeyEncrypted = row.api_key_encrypted;
  return conn;
}

// ---------- training shaping ----------
// Feedback is a judgment on the verdict, not a fresh verdict:
// correct/wrong/unsure. Accuracy uses decisive labels only (correct +
// wrong). A wrong AI verdict is a false positive; a wrong likely_real
// verdict is a false negative. Wrong "uncertain" counts in accuracy
// but in neither error bucket, since it made no firm call.
const TRAINING_FILTERS = ['all', 'unlabeled', 'labeled', 'correct', 'wrong', 'unsure', 'reported', 'reported_wrong'];
function normalizeTrainingFilter(filter) {
  const f = String(filter || 'all').toLowerCase();
  return TRAINING_FILTERS.includes(f) ? f : 'all';
}

function parseResultJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function cleanStringList(value, maxItems = 8, maxLength = 500) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item == null ? '' : item).trim().slice(0, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
}

// Admin scan diagnostics: what ran on each photo, metadata only.
// New scans record result.diagnostics in runAnalysis; older scans
// only have whatever provenance / zoom fields were saved then, and
// the rest reads unavailable rather than invented.
function scanDiagnostics(result) {
  const r = result && typeof result === 'object' ? result : {};
  const d = r.diagnostics && typeof r.diagnostics === 'object'
    ? r.diagnostics : null;
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  const str = (v, max = 80) => (v == null ? null : String(v).slice(0, max));
  const pass = (name) => (d && d.passes && typeof d.passes[name] === 'object'
    ? d.passes[name] : {});
  const local = pass('localStamp');
  const luna = pass('lunaFull');
  const text = pass('textAudit');
  const zoom = pass('damageZoom');
  const synth = pass('synth');
  const legacyProv = r.provenance && typeof r.provenance === 'object'
    ? r.provenance : null;
  const legacyZoom = r.damageZoom && typeof r.damageZoom === 'object'
    ? r.damageZoom : null;
  const sig = d && d.signals && typeof d.signals === 'object'
    ? d.signals : {};
  const meta = sig.metadata && typeof sig.metadata === 'object'
    ? sig.metadata : {};
  const dup = sig.duplicate && typeof sig.duplicate === 'object'
    ? sig.duplicate : {};
  return {
    recorded: Boolean(d),
    model: d ? str(d.model) : null,
    startedAt: d ? str(d.startedAt, 40) : null,
    durationMs: d ? num(d.durationMs) : null,
    verdictBeforeSynth: d ? str(d.verdictBeforeSynth, 40) : null,
    arbitration: d ? str(d.arbitration, 60) : null,
    engines: (d && d.engines && typeof d.engines === 'object')
      ? d.engines
      : (r.engines && typeof r.engines === 'object' ? r.engines : null),
    // Hashes + presence-only metadata; never the photo or GPS etc.
    signals: {
      perceptualHash: str(sig.perceptualHash, 16),
      exactHash: str(sig.exactHash, 64),
      metadata: {
        format: str(meta.format, 20), mimeType: str(meta.mimeType, 60),
        bytes: num(meta.bytes), width: num(meta.width),
        height: num(meta.height), orientation: num(meta.orientation),
        hasExif: Boolean(meta.hasExif), hasXmp: Boolean(meta.hasXmp),
        hasIcc: Boolean(meta.hasIcc), hasAlpha: Boolean(meta.hasAlpha),
      },
      duplicate: {
        checked: Boolean(dup.checked), matched: Boolean(dup.matched),
        checkId: dup.checkId != null ? dup.checkId : null,
        createdAt: str(dup.createdAt, 40), source: str(dup.source, 40),
        distance: num(dup.distance), exact: Boolean(dup.exact),
      },
    },
    passes: {
      localStamp: {
        status: str(local.status, 40) ||
          (legacyProv && legacyProv.method === 'local'
            ? (legacyProv.detected ? 'detected' : 'not_detected')
            : 'unavailable'),
        checked: Boolean(local.checked),
        detected: Boolean(local.detected),
        c2paPresent: Boolean(local.c2paPresent ||
          (legacyProv && legacyProv.c2paPresent)),
        signals: (Array.isArray(local.signals) ? local.signals : [])
          .slice(0, 4).map((sig) => ({
            source: str(sig && sig.source, 60),
            provider: str(sig && sig.provider),
            model: str(sig && sig.model),
          })),
        durationMs: num(local.durationMs),
      },
      lunaFull: {
        status: str(luna.status, 40) || 'unavailable',
        verdict: str(luna.verdict, 40), riskScore: num(luna.riskScore),
        imageAuthenticityScore: num(luna.imageAuthenticityScore),
        claimRegionScore: num(luna.claimRegionScore),
        overallScore: num(luna.overallScore),
        damagePresent: typeof luna.damagePresent === 'boolean'
          ? luna.damagePresent : null,
        evidenceState: str(luna.evidenceState, 40),
        manipulationIndicatorCount: num(luna.manipulationIndicatorCount),
        claimConsistency: str(luna.claimConsistency, 40),
        claimConsistencyNote: str(luna.claimConsistencyNote, 300),
        uncertainRoute: str(luna.uncertainRoute, 40),
        manipulationTypes: Array.isArray(luna.manipulationTypes)
          ? luna.manipulationTypes.slice(0, 4) : null,
        counterIndicators: Array.isArray(luna.counterIndicators)
          ? luna.counterIndicators.slice(0, 4) : null,
        imageQuality: luna.imageQuality &&
          typeof luna.imageQuality === 'object' ? luna.imageQuality : null,
        damageLocation: luna.damageLocation &&
          typeof luna.damageLocation === 'object'
          ? luna.damageLocation : null,
        durationMs: num(luna.durationMs),
      },
      textAudit: {
        status: str(text.status, 40) || 'unavailable',
        findings: num(text.findings), badFindings: num(text.badFindings),
        durationMs: num(text.durationMs),
      },
      damageZoom: {
        status: str(zoom.status, 40) || (legacyZoom ? 'ok' : 'unavailable'),
        overallScore: num(zoom.overallScore != null
          ? zoom.overallScore : legacyZoom && legacyZoom.overallScore),
        maxTileScore: num(zoom.maxTileScore != null
          ? zoom.maxTileScore : legacyZoom && legacyZoom.maxTileScore),
        strongTiles: num(zoom.strongTiles != null
          ? zoom.strongTiles : legacyZoom && legacyZoom.strongTiles),
        tiles: (Array.isArray(zoom.tiles) ? zoom.tiles : [])
          .slice(0, 9).map((t) => ({ tile: num(t && t.tile), score: num(t && t.score) })),
        durationMs: num(zoom.durationMs),
      },
      synth: {
        status: str(synth.status, 40) ||
          (legacyProv && legacyProv.openaiSkipped === 'ai_already_found'
            ? 'skipped_ai_found'
            : legacyProv && legacyProv.method === 'openai'
              ? (legacyProv.detected ? 'fired_detected' : 'fired_not_detected')
              : 'unavailable'),
        detected: Boolean(synth.detected ||
          (legacyProv && legacyProv.method === 'openai' && legacyProv.detected)),
        cacheHit: Boolean(synth.cacheHit),
        cooldownUntil: str(synth.cooldownUntil, 40),
        durationMs: num(synth.durationMs),
      },
    },
  };
}

// Evidence only, never the photo. Deliberately drops result fields that
// are internal plumbing (attachment keys) or could carry image data.
function trainingEvidence(result, { admin = true } = {}) {
  const textFindings = Array.isArray(result.textFindings)
    ? result.textFindings.slice(0, 8).map((finding) => {
      if (!finding || typeof finding !== 'object') return String(finding || '').slice(0, 500);
      return {
        text: String(finding.text || '').slice(0, 300),
        location: String(finding.location || '').slice(0, 200),
        orientation: String(finding.orientation || '').slice(0, 60),
      };
    })
    : [];
  const detected = Boolean(
    result.provenance && result.provenance.detected);
  const provenance = admin
    ? (result.provenance && typeof result.provenance === 'object'
      ? {
        checked: Boolean(result.provenance.checked),
        detected,
        method: String(result.provenance.method || '').slice(0, 60),
        c2paPresent: Boolean(result.provenance.c2paPresent),
      }
      : null)
    : publicProvenance(result.provenance);
  const summary = String(result.summary || '').slice(0, 1000);
  // Legacy checks may carry photo-source bullets from before that
  // checker was removed; never surface them again.
  const evidenceSignals = cleanStringList(result.evidenceSignals)
    .filter((e) =>
      !/exact photo (has|was) already checked|near match to one already checked|google found a (full|partial) match|google found web pages|looks like a screenshot, not the original/i.test(e));
  const claimRegion = String(result.claimRegion || '').slice(0, 500);
  const recommendedNextStep =
    String(result.recommendedNextStep || '').slice(0, 500);
  return {
    summary: admin ? summary
      : sanitizeProvenanceText(summary, detected),
    evidenceSignals: admin ? evidenceSignals
      : sanitizeEvidenceList(evidenceSignals, detected),
    textFindings,
    claimRegion: admin ? claimRegion
      : sanitizeProvenanceText(claimRegion, detected,
        { generic: false }),
    recommendedNextStep: admin ? recommendedNextStep
      : sanitizeProvenanceText(recommendedNextStep, detected,
        { generic: false }),
    provenance,
  };
}

// Link back to the ticket so a reviewer can see the photo in Gorgias.
// Nautilus stores no photo; the ticket is the only place it lives.
// Both parts are validated before they reach a URL.
function gorgiasTicketUrl(ticketId, subdomain) {
  const ticket = String(ticketId || '').trim();
  const sub = String(subdomain || '').trim().toLowerCase()
    .replace(/\.gorgias\.com$/, '');
  if (!ticket || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(sub)) return null;
  return 'https://' + sub + '.gorgias.com/app/tickets/' +
    encodeURIComponent(ticket);
}

const TRAINING_GROUND_TRUTHS = ['real', 'ai_generated', 'ai_edited'];
function trainingGroundTruth(result) {
  const value = result && typeof result === 'object'
    ? String(result.trainingGroundTruth || '') : '';
  return TRAINING_GROUND_TRUTHS.includes(value) ? value : null;
}

function normalizeTrainingCheck(row) {
  const result = parseResultJson(row.result_json);
  const evidence = trainingEvidence(result);
  return {
    id: row.id,
    createdAt: iso(row.created_at),
    email: row.user_email || row.email || '',
    userId: row.user_id || null,
    verdict: row.verdict || '',
    risk: row.risk == null ? null : Number(row.risk),
    claimContext: row.claim_context || '',
    groundTruth: trainingGroundTruth(result),
    source: row.source || 'dashboard',
    ticketId: row.ticket_id || '',
    ticketUrl: gorgiasTicketUrl(row.ticket_id, row.gorgias_subdomain),
    summary: evidence.summary,
    evidence: evidence.evidenceSignals,
    textFindings: evidence.textFindings,
    claimRegion: evidence.claimRegion,
    recommendedNextStep: evidence.recommendedNextStep,
    provenance: evidence.provenance,
    engines: result.engines && typeof result.engines === 'object'
      ? result.engines : null,
    feedback: row.feedback_label ? {
      label: row.feedback_label,
      note: row.feedback_note || '',
      reasonCode: row.feedback_reason_code || '',
      reviewedBy: row.feedback_reviewed_by || '',
      createdAt: iso(row.feedback_created_at) || null,
      updatedAt: iso(row.feedback_updated_at) || null,
    } : null,
    userFeedback: row.user_feedback_label ? {
      label: row.user_feedback_label,
      note: row.user_feedback_note || '',
      reasonCode: row.user_feedback_reason_code || '',
      reportedBy: row.user_feedback_reported_by || '',
      createdAt: iso(row.user_feedback_created_at) || null,
      updatedAt: iso(row.user_feedback_updated_at) || null,
    } : null,
  };
}

// Export rows omit account email and user id, including who reported
// user feedback. The dataset is verdict, claim, evidence, and label
// metadata only. No photo exists to export. feedback* is the effective
// label: admin when present, otherwise the user report.
function trainingExportRow(row) {
  const effective = row.feedback || row.userFeedback || null;
  return {
    checkId: row.id,
    createdAt: row.createdAt,
    verdict: row.verdict,
    risk: row.risk,
    source: row.source,
    ticketId: row.ticketId,
    ticketUrl: row.ticketUrl || null,
    claimContext: row.claimContext,
    groundTruth: row.groundTruth || null,
    summary: row.summary,
    evidence: row.evidence,
    textFindings: row.textFindings,
    claimRegion: row.claimRegion,
    recommendedNextStep: row.recommendedNextStep,
    provenance: row.provenance,
    feedbackLabel: effective ? effective.label : '',
    feedbackNote: effective ? effective.note : '',
    feedbackReasonCode: effective ? effective.reasonCode || '' : '',
    feedbackSource: row.feedback ? 'admin' : (row.userFeedback ? 'user' : ''),
    userFeedbackLabel: row.userFeedback ? row.userFeedback.label : '',
    userFeedbackNote: row.userFeedback ? row.userFeedback.note : '',
    userFeedbackReasonCode: row.userFeedback
      ? row.userFeedback.reasonCode || '' : '',
    userFeedbackAt: row.userFeedback ? row.userFeedback.updatedAt : null,
    reviewedAt: effective ? effective.updatedAt : null,
  };
}

function buildTrainingStats(totalChecks, labeledRows, sourceTotals, scope = 'customer') {
  const isAi = (verdict) => verdict === 'likely_ai_generated' ||
    verdict === 'likely_ai_edited';
  const stats = {
    scope,
    totalChecks: Number(totalChecks) || 0,
    labeled: 0,
    unlabeled: 0,
    correct: 0,
    wrong: 0,
    unsure: 0,
    decisive: 0,
    accuracy: null,
    falsePositives: 0,
    falseNegatives: 0,
    truePositives: 0,
    trueNegatives: 0,
    falsePositiveRate: null,
    falseNegativeRate: null,
    byVerdict: {},
    bySource: {},
    userFeedback: 0,
    userFeedbackWrong: 0,
    userFeedbackWrongUnreviewed: 0,
    sourceTotals: sourceTotals || {},
    trainingChecks: (sourceTotals && sourceTotals.training) || 0,
  };
  let actualReal = 0;
  let actualAi = 0;
  const expectedVerdict = {
    real: 'likely_real',
    ai_generated: 'likely_ai_generated',
    ai_edited: 'likely_ai_edited',
  };
  for (const row of labeledRows || []) {
    if (!['correct', 'wrong', 'unsure'].includes(row.label)) continue;
    const groundTruth = TRAINING_GROUND_TRUTHS.includes(row.groundTruth)
      ? row.groundTruth : null;
    // A known ground truth decides the outcome, so an AI-generated
    // verdict on an AI-edited photo is a category miss, not a false
    // positive. Unsure still excludes the row from accuracy.
    const label = groundTruth && row.label !== 'unsure'
      ? (row.verdict === expectedVerdict[groundTruth] ? 'correct' : 'wrong')
      : row.label;
    stats.labeled += 1;
    stats[label] += 1;
    if (scope !== 'training' && row.hasUserFeedback) {
      stats.userFeedback += 1;
      if (row.userFeedbackLabel === 'wrong') {
        stats.userFeedbackWrong += 1;
        if (row.feedbackSource !== 'admin') {
          stats.userFeedbackWrongUnreviewed += 1;
        }
      }
    }
    const verdict = row.verdict || 'unknown';
    const source = row.source || 'dashboard';
    if (!stats.byVerdict[verdict]) {
      stats.byVerdict[verdict] = { labeled: 0, correct: 0, wrong: 0, unsure: 0 };
    }
    if (!stats.bySource[source]) {
      stats.bySource[source] = { labeled: 0, correct: 0, wrong: 0, unsure: 0 };
    }
    stats.byVerdict[verdict].labeled += 1;
    stats.byVerdict[verdict][label] += 1;
    stats.bySource[source].labeled += 1;
    stats.bySource[source][label] += 1;
    if (label !== 'unsure') {
      if (groundTruth === 'real') actualReal += 1;
      else if (groundTruth) actualAi += 1;
      else if (label === 'correct' && verdict === 'likely_real') actualReal += 1;
      else if (label === 'wrong' && isAi(verdict)) actualReal += 1;
      else if (label === 'correct' && isAi(verdict)) actualAi += 1;
      else if (label === 'wrong' && verdict === 'likely_real') actualAi += 1;
    }
    if (label === 'correct' && isAi(verdict)) stats.truePositives += 1;
    if (label === 'correct' && verdict === 'likely_real') stats.trueNegatives += 1;
    if (label === 'wrong' && isAi(verdict) &&
        (!groundTruth || groundTruth === 'real')) stats.falsePositives += 1;
    if (label === 'wrong' && verdict === 'likely_real' &&
        (!groundTruth || groundTruth !== 'real')) stats.falseNegatives += 1;
  }
  stats.unlabeled = Math.max(0, stats.totalChecks - stats.labeled);
  stats.decisive = stats.correct + stats.wrong;
  stats.accuracy = stats.decisive ? stats.correct / stats.decisive : null;
  // Denominators count every decisive labeled photo whose true class
  // is known or safely inferred, including category misses and
  // uncertain verdicts on ground-truth uploads.
  stats.falsePositiveRate = actualReal ? stats.falsePositives / actualReal : null;
  stats.falseNegativeRate = actualAi ? stats.falseNegatives / actualAi : null;
  return stats;
}

// Shared admin-analytics shaping so both backends return the same contract.
function buildAnalytics({ totals, timeseries, verdictRows, planRows, topCustomers, activity }) {
  const verdictBreakdown = {
    likely_real: 0, likely_ai_generated: 0, likely_ai_edited: 0, uncertain: 0, other: 0,
  };
  for (const [verdict, n] of verdictRows) {
    if (Object.prototype.hasOwnProperty.call(verdictBreakdown, verdict) && verdict !== 'other') {
      verdictBreakdown[verdict] += Number(n) || 0;
    } else {
      verdictBreakdown.other += Number(n) || 0;
    }
  }
  const planMix = { free: 0, starter: 0, growth: 0, scale: 0 };
  for (const [plan, n] of planRows) {
    if (Object.prototype.hasOwnProperty.call(planMix, plan)) planMix[plan] += Number(n) || 0;
    else planMix.free += Number(n) || 0;
  }
  const labels = {
    signup: 'New signup', waitlist: 'Joined the waitlist',
    demo_unlock: 'Unlocked the demo', check: 'Ran a scan',
  };
  return {
    timeseries,
    funnel: {
      demoUnlocks: totals.demoUnlocks, waitlist: totals.waitlist,
      users: totals.users, paidUsers: totals.paidUsers,
    },
    verdictBreakdown,
    planMix,
    topCustomers,
    activity: activity.map((e) => ({
      type: e.type, label: labels[e.type] || 'Activity',
      name: e.name || '', email: e.email || '', detail: e.detail || '',
      timestamp: iso(e.timestamp),
    })),
  };
}

function createStore() {
  if (process.env.DATABASE_URL) return new PgStore(process.env.DATABASE_URL);
  // On Render the file store lives on an ephemeral disk: every deploy
  // wipes users and sessions, so everyone is logged out (and their
  // account is gone). Refuse to boot that way in production. The
  // failed deploy leaves the previous instance serving, sessions
  // intact, instead of silently starting empty. ALLOW_EPHEMERAL_STORE=1
  // is the deliberate escape hatch.
  if (process.env.RENDER === 'true' &&
      process.env.ALLOW_EPHEMERAL_STORE !== '1') {
    throw new Error(
      'DATABASE_URL is not set on Render. Refusing to use the ' +
      'ephemeral file store, which would wipe accounts and sessions ' +
      'on deploy. Set DATABASE_URL (or ALLOW_EPHEMERAL_STORE=1 to ' +
      'override).');
  }
  return new FileStore();
}

module.exports = { createStore, PgStore, FileStore };
