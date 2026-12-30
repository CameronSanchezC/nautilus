// Nautilus storage layer.
//
// When DATABASE_URL is set (Render Postgres), all data lives in Postgres.
// When it is absent (local dev / tests), the same interface is backed by a
// JSON file. Callers only see the async interface below; they never know
// which backend is active.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
    });
  }

  async init() {
    await this.pool.query(`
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
      -- Migration for admin customer management.
      ALTER TABLE users ADD COLUMN IF NOT EXISTS is_suspended BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_notes TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS usage_reset_at TIMESTAMPTZ;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_token_expires_at TIMESTAMPTZ;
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
      CREATE TABLE IF NOT EXISTS unlocks (
        email TEXT PRIMARY KEY,
        source TEXT NOT NULL DEFAULT 'demo-unlock',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS waitlist (
        email TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        company TEXT NOT NULL DEFAULT '',
        team_size TEXT NOT NULL DEFAULT '',
        crm TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'waitlist',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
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

  // Returns true if the email was already on the waitlist.
  async upsertWaitlist({ email, name, company, teamSize, crm }) {
    const existing = await this.pool.query('SELECT email FROM waitlist WHERE email = $1', [email]);
    if (existing.rowCount > 0) {
      await this.pool.query(
        `UPDATE waitlist SET
           crm = CASE WHEN $2 <> '' THEN $2 ELSE crm END,
           name = CASE WHEN $3 <> '' THEN $3 ELSE name END,
           company = CASE WHEN $4 <> '' THEN $4 ELSE company END,
           team_size = CASE WHEN $5 <> '' THEN $5 ELSE team_size END
         WHERE email = $1`,
        [email, crm, name, company, teamSize]
      );
      return true;
    }
    // Upgrade a demo unlock to a full waitlist entry.
    await this.pool.query('DELETE FROM unlocks WHERE email = $1', [email]);
    await this.pool.query(
      'INSERT INTO waitlist (email, name, company, team_size, crm) VALUES ($1, $2, $3, $4, $5)',
      [email, name, company, teamSize, crm]
    );
    return false;
  }

  async createUser({ email, passwordHash, name, company }) {
    try {
      const r = await this.pool.query(
        `INSERT INTO users (email, password_hash, name, company, plan, checks_limit)
         VALUES ($1, $2, $3, $4, 'free', 20)
         RETURNING *`,
        [email, passwordHash, name, company]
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
    await this.pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, userId, expiresAt]
    );
  }

  async getSessionUser(tokenHash) {
    const r = await this.pool.query(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash]
    );
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async deleteSession(tokenHash) {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  // Usage is counted per calendar month (plans are monthly). An admin
  // usage reset moves the start of the counting window to usage_reset_at.
  async countChecksThisMonth(userId) {
    const r = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM checks c JOIN users u ON u.id = c.user_id
       WHERE c.user_id = $1
         AND c.created_at >= GREATEST(date_trunc('month', now()),
                                      COALESCE(u.usage_reset_at, date_trunc('month', now())))`,
      [userId]
    );
    return r.rows[0].n;
  }

  async addCheck({ userId, email, verdict, risk, claimContext, result }) {
    const r = await this.pool.query(
      `INSERT INTO checks (user_id, email, verdict, risk, claim_context, result_json)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, verdict, risk, claim_context, created_at`,
      [userId || null, email || '', verdict || '', risk == null ? null : risk,
       claimContext || '', result ? JSON.stringify(result) : null]
    );
    return normalizeCheck(r.rows[0]);
  }


  // ---------- admin ----------
  async adminOverview(limit = 50, q = '') {
    const lim = Math.min(Math.max(1, limit|0), 200);
    const needle = '%' + String(q || '').trim().replace(/[\\%_]/g, '\\$&') + '%';
    const [totals, users, waitlist, unlocks, checks] = await Promise.all([
      this.pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM users) AS users,
          (SELECT COUNT(*)::int FROM users
             WHERE plan IN ('starter','growth')
               AND subscription_status IN ('active','trialing','past_due')) AS paid_users,
          (SELECT COUNT(*)::int FROM waitlist) AS waitlist,
          (SELECT COUNT(*)::int FROM unlocks) AS demo_unlocks,
          (SELECT COUNT(*)::int FROM checks
             WHERE created_at >= date_trunc('month', now())) AS checks_this_month,
          (SELECT COUNT(*)::int FROM checks) AS checks_all_time,
          (SELECT COALESCE(SUM(CASE plan WHEN 'starter' THEN 49 WHEN 'growth' THEN 149 ELSE 0 END),0)::int
             FROM users
             WHERE plan IN ('starter','growth')
               AND subscription_status IN ('active','trialing','past_due')) AS estimated_mrr`),
      this.pool.query(
        `SELECT u.id, u.name, u.company, u.email, u.plan, u.subscription_status,
                u.checks_limit, u.created_at, u.is_suspended,
                (SELECT COUNT(*)::int FROM checks c
                   WHERE c.user_id = u.id
                     AND c.created_at >= GREATEST(date_trunc('month', now()),
                           COALESCE(u.usage_reset_at, date_trunc('month', now())))) AS usage_this_month
           FROM users u
          WHERE ($2 = '%%' OR u.name ILIKE $2 OR u.email ILIKE $2 OR u.company ILIKE $2)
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
                c.verdict, c.risk, c.claim_context
           FROM checks c LEFT JOIN users u ON u.id = c.user_id
          ORDER BY c.created_at DESC, c.id DESC LIMIT $1`, [lim]),
    ]);
    const t = totals.rows[0];
    return {
      totals: {
        users: t.users, paidUsers: t.paid_users, waitlist: t.waitlist,
        demoUnlocks: t.demo_unlocks, checksThisMonth: t.checks_this_month,
        checksAllTime: t.checks_all_time, estimatedMrr: t.estimated_mrr,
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
      })),
    };
  }

  async setUserPlan(userId, plan, checksLimit) {
    const r = await this.pool.query(
      'UPDATE users SET plan = $2, checks_limit = $3 WHERE id = $1 RETURNING *',
      [userId, plan, checksLimit]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // ---------- admin customer management ----------
  async getAdminUserDetail(userId) {
    let r;
    try {
      r = await this.pool.query(
        `SELECT u.*,
                (SELECT COUNT(*)::int FROM checks c WHERE c.user_id = u.id
                   AND c.created_at >= GREATEST(date_trunc('month', now()),
                         COALESCE(u.usage_reset_at, date_trunc('month', now())))) AS usage_this_month,
                (SELECT COUNT(*)::int FROM checks c WHERE c.user_id = u.id) AS checks_all_time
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
    };
  }

  async setUserSuspended(userId, suspended) {
    const r = await this.pool.query(
      'UPDATE users SET is_suspended = $2 WHERE id = $1 RETURNING *',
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
    const r = await this.pool.query(
      `UPDATE users SET reset_token_hash = $2, reset_token_expires_at = $3
        WHERE id = $1 RETURNING *`, [userId, tokenHash, expiresAt]);
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  // Single-use: clears the token, sets the password, kills all sessions.
  async consumePasswordReset(tokenHash, passwordHash) {
    const r = await this.pool.query(
      `UPDATE users SET password_hash = $2, reset_token_hash = NULL,
              reset_token_expires_at = NULL
        WHERE reset_token_hash = $1 AND reset_token_expires_at > now()
        RETURNING *`, [tokenHash, passwordHash]);
    if (!r.rows[0]) return null;
    await this.pool.query('DELETE FROM sessions WHERE user_id = $1', [r.rows[0].id]);
    return normalizeUser(r.rows[0]);
  }

  // Hard delete: user + sessions + their checks. Waitlist/unlock rows stay.
  async deleteUser(userId) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query('SELECT * FROM users WHERE id = $1', [userId]);
      if (!found.rows[0]) { await client.query('ROLLBACK'); return null; }
      await client.query('DELETE FROM checks WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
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

  async listChecks(userId, limit = 50) {
    const r = await this.pool.query(
      `SELECT id, verdict, risk, claim_context, created_at FROM checks
       WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [userId, limit]
    );
    return r.rows.map(normalizeCheck);
  }
}

// ---------------------------------------------------------------- JSON file
class FileStore {
  constructor() {
    this.data = this.load();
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
        settings: parsed.settings || {},
      };
    } catch {
      return { unlocks: [], waitlist: [], users: [], sessions: [], checks: [], settings: {} };
    }
  }

  save() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, STORE_FILE);
  }

  async init() {}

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

  async upsertWaitlist({ email, name, company, teamSize, crm }) {
    const existing = this.data.waitlist.find((w) => w.email === email);
    if (existing) {
      if (crm) existing.crm = crm;
      if (name) existing.name = name;
      if (company) existing.company = company;
      if (teamSize) existing.teamSize = teamSize;
      this.save();
      return true;
    }
    this.data.unlocks = this.data.unlocks.filter((u) => u.email !== email);
    this.data.waitlist.push({
      email, name, company, teamSize, crm, source: 'waitlist', at: new Date().toISOString(),
    });
    this.save();
    return false;
  }

  async createUser({ email, passwordHash, name, company }) {
    if (this.data.users.some((u) => u.email === email)) return null;
    const user = {
      id: crypto.randomUUID(),
      email,
      password_hash: passwordHash,
      name,
      company,
      plan: 'free',
      checks_limit: 20,
      stripe_customer_id: null,
      stripe_subscription_id: null,
      subscription_status: null,
      current_period_end: null,
      is_suspended: false,
      admin_notes: '',
      usage_reset_at: null,
      reset_token_hash: null,
      reset_token_expires_at: null,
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
    };
    for (const [key, col] of Object.entries(cols)) {
      if (key in fields && fields[key] !== undefined) {
        user[col] = fields[key] instanceof Date ? fields[key].toISOString() : fields[key];
      }
    }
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
    return this.getUserById(session.user_id);
  }

  async deleteSession(tokenHash) {
    this.data.sessions = this.data.sessions.filter((s) => s.token_hash !== tokenHash);
    this.save();
  }

  async countChecksThisMonth(userId) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    return this.usageThisMonth(user, userId);
  }

  // Checks counted from max(month start, admin usage-reset time).
  usageThisMonth(user, userId) {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const resetAt = user && user.usage_reset_at ? new Date(user.usage_reset_at) : null;
    const from = resetAt && resetAt > monthStart ? resetAt : monthStart;
    return this.data.checks.filter(
      (c) => String(c.user_id) === String(userId) && new Date(c.created_at) >= from
    ).length;
  }

  async addCheck({ userId, email, verdict, risk, claimContext, result }) {
    const check = {
      id: crypto.randomUUID(),
      user_id: userId || null,
      email: email || '',
      verdict: verdict || '',
      risk: risk == null ? null : risk,
      claim_context: claimContext || '',
      result_json: result || null,
      created_at: new Date().toISOString(),
    };
    this.data.checks.push(check);
    this.save();
    return normalizeCheck(check);
  }


  // ---------- admin ----------
  async adminOverview(limit = 50, q = '') {
    const lim = Math.min(Math.max(1, limit|0), 200);
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const needle = String(q || '').trim().toLowerCase();
    const matches = (u) => !needle ||
      [u.name, u.email, u.company].some((v) => String(v || '').toLowerCase().includes(needle));
    const billingActive = (u) => ['starter','growth'].includes(u.plan) &&
      ['active','trialing','past_due'].includes(u.subscription_status);
    const price = { starter: 49, growth: 149 };
    const usage = (u) => this.usageThisMonth(u, u.id);
    const byDateDesc = (a, b) => new Date(b.created_at || b.at) - new Date(a.created_at || a.at);
    const waitlistEmails = new Set(this.data.waitlist.map((w) => w.email));
    const userById = new Map(this.data.users.map((u) => [String(u.id), u]));
    return {
      totals: {
        users: this.data.users.length,
        paidUsers: this.data.users.filter(billingActive).length,
        waitlist: this.data.waitlist.length,
        demoUnlocks: this.data.unlocks.length,
        checksThisMonth: this.data.checks.filter((c) => new Date(c.created_at) >= monthStart).length,
        checksAllTime: this.data.checks.length,
        estimatedMrr: this.data.users.filter(billingActive)
          .reduce((sum, u) => sum + (price[u.plan] || 0), 0),
      },
      users: [...this.data.users].filter(matches).sort(byDateDesc).slice(0, lim).map((u) => ({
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
      })),
    };
  }

  async setUserPlan(userId, plan, checksLimit) {
    const user = this.data.users.find((u) => String(u.id) === String(userId));
    if (!user) return null;
    user.plan = plan;
    user.checks_limit = checksLimit;
    this.save();
    return normalizeUser(user);
  }

  // ---------- admin customer management ----------
  findUser(userId) {
    return this.data.users.find((u) => String(u.id) === String(userId)) || null;
  }

  async getAdminUserDetail(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    return {
      user: normalizeUser(user),
      usageThisMonth: this.usageThisMonth(user, user.id),
      checksAllTime: this.data.checks.filter(
        (c) => String(c.user_id) === String(user.id)).length,
      recentChecks: await this.listChecks(user.id, 20),
    };
  }

  async setUserSuspended(userId, suspended) {
    const user = this.findUser(userId);
    if (!user) return null;
    user.is_suspended = Boolean(suspended);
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
    this.data.sessions = this.data.sessions.filter(
      (s) => String(s.user_id) !== String(user.id));
    this.save();
    return normalizeUser(user);
  }

  // Hard delete: user + sessions + their checks. Waitlist/unlock rows stay.
  async deleteUser(userId) {
    const user = this.findUser(userId);
    if (!user) return null;
    this.data.checks = this.data.checks.filter(
      (c) => String(c.user_id) !== String(user.id));
    this.data.sessions = this.data.sessions.filter(
      (s) => String(s.user_id) !== String(user.id));
    this.data.users = this.data.users.filter((u) => String(u.id) !== String(user.id));
    this.save();
    return normalizeUser(user);
  }

  async listChecks(userId, limit = 50) {
    return this.data.checks
      .filter((c) => String(c.user_id) === String(userId))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, limit)
      .map(normalizeCheck);
  }
}

// ---------------------------------------------------------------- shaping
// password_hash is only included when explicitly requested (login check);
// it must never reach an HTTP response.
const iso = (v) => (v instanceof Date ? v.toISOString() : v);

function normalizeUser(row, includeHash = false) {
  const user = {
    id: row.id,
    email: row.email,
    name: row.name || '',
    company: row.company || '',
    plan: row.plan || 'free',
    checksLimit: row.checks_limit == null ? 20 : Number(row.checks_limit),
    stripeCustomerId: row.stripe_customer_id || null,
    stripeSubscriptionId: row.stripe_subscription_id || null,
    subscriptionStatus: row.subscription_status || null,
    currentPeriodEnd: row.current_period_end instanceof Date
      ? row.current_period_end.toISOString() : (row.current_period_end || null),
    isSuspended: Boolean(row.is_suspended),
    adminNotes: row.admin_notes || '',
    usageResetAt: row.usage_reset_at instanceof Date
      ? row.usage_reset_at.toISOString() : (row.usage_reset_at || null),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
  if (includeHash) user.passwordHash = row.password_hash;
  return user;
}

function normalizeCheck(row) {
  return {
    id: row.id,
    verdict: row.verdict || '',
    risk: row.risk == null ? null : Number(row.risk),
    claimContext: row.claim_context || '',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function createStore() {
  if (process.env.DATABASE_URL) return new PgStore(process.env.DATABASE_URL);
  return new FileStore();
}

module.exports = { createStore };
