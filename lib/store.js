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
        plan TEXT NOT NULL DEFAULT 'starter',
        checks_limit INTEGER NOT NULL DEFAULT 200,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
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
        `INSERT INTO users (email, password_hash, name, company)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, company, plan, checks_limit, created_at`,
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
    const r = await this.pool.query(
      'SELECT id, email, name, company, plan, checks_limit, created_at FROM users WHERE id = $1',
      [id]
    );
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async createSession(tokenHash, userId, expiresAt) {
    await this.pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)',
      [tokenHash, userId, expiresAt]
    );
  }

  async getSessionUser(tokenHash) {
    const r = await this.pool.query(
      `SELECT u.id, u.email, u.name, u.company, u.plan, u.checks_limit, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now()`,
      [tokenHash]
    );
    return r.rows[0] ? normalizeUser(r.rows[0]) : null;
  }

  async deleteSession(tokenHash) {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  // Usage is counted per calendar month (plans are monthly).
  async countChecksThisMonth(userId) {
    const r = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM checks
       WHERE user_id = $1 AND created_at >= date_trunc('month', now())`,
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
      };
    } catch {
      return { unlocks: [], waitlist: [], users: [], sessions: [], checks: [] };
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
      plan: 'starter',
      checks_limit: 200,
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
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    return this.data.checks.filter(
      (c) => String(c.user_id) === String(userId) && new Date(c.created_at) >= monthStart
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
function normalizeUser(row, includeHash = false) {
  const user = {
    id: row.id,
    email: row.email,
    name: row.name || '',
    company: row.company || '',
    plan: row.plan || 'starter',
    checksLimit: row.checks_limit == null ? 200 : Number(row.checks_limit),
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
