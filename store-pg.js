'use strict';

// Postgres document store: one row per JSON document.
// Used in production (DATABASE_URL). Keeps the same tiny interface as the
// local file store so server.js does not care which one is running.

const { Pool } = require('pg');

const connectionString = process.env.DATABASE_URL || '';
const host = (() => {
  try { return new URL(connectionString).hostname; } catch (err) { return ''; }
})();

// Render's internal URL has a bare hostname and no TLS; external URLs need it.
const sslSetting = process.env.PGSSL
  || (host.includes('.') ? 'require' : 'disable');

// One connection per instance where the host runs a copy of the app per
// request (Vercel), because every copy would otherwise open its own handful and
// the database's connection limit is reached long before the traffic is.
const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const poolMax = Number(process.env.PG_POOL_MAX || (isServerless ? 1 : 5));

const pool = new Pool({
  connectionString,
  max: Number.isFinite(poolMax) && poolMax > 0 ? poolMax : 1,
  ssl: sslSetting === 'require' ? { rejectUnauthorized: false } : false,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

let schemaReady = null;

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = pool.query(`
      CREATE TABLE IF NOT EXISTS documents (
        path text PRIMARY KEY,
        data jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

function clone(value) {
  return value === null || value === undefined ? value : JSON.parse(JSON.stringify(value));
}

async function getJSON(path) {
  await ensureSchema();
  const res = await pool.query('SELECT data FROM documents WHERE path = $1', [path]);
  return res.rows.length ? clone(res.rows[0].data) : null;
}

async function updateJSON(path, fn) {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [path]);
    const res = await client.query('SELECT data FROM documents WHERE path = $1', [path]);
    const existed = res.rows.length > 0;
    const draft = existed ? clone(res.rows[0].data) : null;
    const returned = await fn(draft, existed);
    const value = returned === undefined ? draft : returned;
    await client.query(
      `INSERT INTO documents (path, data, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [path, value]
    );
    await client.query('COMMIT');
    return clone(value);
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) { /* connection already gone */ }
    throw err;
  } finally {
    client.release();
  }
}

async function putJSON(path, data) {
  return updateJSON(path, () => data);
}

// One-off copy of every document from another database (used when moving
// hosting or a database provider). Safe to run repeatedly: it upserts.
async function migrateFrom(sourceUrl) {
  if (!sourceUrl) return 0;
  const { Pool: SourcePool } = require('pg');
  const sourceHost = (() => { try { return new URL(sourceUrl).hostname; } catch (e) { return ''; } })();
  const source = new SourcePool({
    connectionString: sourceUrl,
    ssl: process.env.PGSSL === 'require' || sourceHost.includes('.') ? { rejectUnauthorized: false } : false,
    max: 2,
    connectionTimeoutMillis: 10000,
  });
  try {
    const res = await source.query('SELECT path, data, updated_at FROM documents');
    let copied = 0;
    for (const row of res.rows) {
      await pool.query(
        `INSERT INTO documents (path, data, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [row.path, row.data, row.updated_at]
      );
      copied += 1;
    }
    console.log(`migrated ${copied} documents`);
    return copied;
  } finally {
    await source.end().catch(() => {});
  }
}

/* --------------------------------- accounts -------------------------------
 * Accounts live in their own table rather than inside one shared JSON
 * document: a unique index on the email makes a duplicate account impossible
 * even when two signups arrive at once, and a login reads one row instead of
 * the whole user list.
 */
let accountsReady = null;

function ensureAccounts() {
  if (!accountsReady) {
    accountsReady = pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id text PRIMARY KEY,
        email text NOT NULL,
        password_hash text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )
    `).then(() => pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version integer NOT NULL DEFAULT 0'))
      .then(() => pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_verifier_hash text'))
      .then(() => pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_salt text'))
      .then(() => pool.query('CREATE UNIQUE INDEX IF NOT EXISTS users_email_key ON users (lower(email))'))
      .catch((err) => {
        accountsReady = null;
        throw err;
      });
  }
  return accountsReady;
}

function userRow(r) {
  return {
    id: r.id,
    email: r.email,
    passwordHash: r.passwordHash,
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt,
    recoveryVerifierHash: r.recoveryVerifierHash || null,
  };
}

async function listUsers() {
  await ensureAccounts();
  const res = await pool.query(`SELECT id, email, password_hash AS "passwordHash",
      created_at AS "createdAt", recovery_verifier_hash AS "recoveryVerifierHash" FROM users`);
  return res.rows.map(userRow);
}

// A login reads the one row it needs, not every account. With a single pooled
// connection per instance, reading everything was the difference between one
// round trip and one per account.
async function findUserById(id) {
  await ensureAccounts();
  const res = await pool.query(`SELECT id, email, password_hash AS "passwordHash",
      created_at AS "createdAt", recovery_verifier_hash AS "recoveryVerifierHash"
    FROM users WHERE id = $1 LIMIT 1`, [String(id || '')]);
  return res.rows.length ? userRow(res.rows[0]) : null;
}

async function findUserByEmail(email) {
  await ensureAccounts();
  const res = await pool.query(`SELECT id, email, password_hash AS "passwordHash",
      created_at AS "createdAt", recovery_verifier_hash AS "recoveryVerifierHash"
    FROM users WHERE lower(email) = lower($1) LIMIT 1`, [String(email || '')]);
  return res.rows.length ? userRow(res.rows[0]) : null;
}

async function createUser(user) {
  await ensureAccounts();
  await pool.query(
    `INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO NOTHING`,
    [user.id, user.email, user.passwordHash]
  );
  return user;
}

async function setPasswordHash(id, hash) {
  await ensureAccounts();
  const res = await pool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, hash]);
  return res.rowCount > 0;
}

// The verifier is what the browser derives from the recovery key. Only a hash
// of it is kept, and it can only ever reset a login password.
async function setRecoveryVerifier(id, hash) {
  await ensureAccounts();
  const res = await pool.query('UPDATE users SET recovery_verifier_hash = $2 WHERE id = $1', [id, hash]);
  return res.rowCount > 0;
}

// A salt of its own per account, so rotating any server secret cannot quietly
// invalidate a reset she has already set up.
async function getResetSalt(id) {
  await ensureAccounts();
  const res = await pool.query('SELECT reset_salt AS s FROM users WHERE id = $1', [id]);
  return res.rows.length ? (res.rows[0].s || null) : null;
}

async function setResetSalt(id, salt) {
  await ensureAccounts();
  const res = await pool.query('UPDATE users SET reset_salt = $2 WHERE id = $1', [id, salt]);
  return res.rowCount > 0;
}

async function getRecoveryVerifier(id) {
  await ensureAccounts();
  const res = await pool.query('SELECT recovery_verifier_hash AS v FROM users WHERE id = $1', [id]);
  return res.rows.length ? (res.rows[0].v || null) : null;
}

// Every session carries the account's token version. Raising it ends every
// session that account has anywhere, which is what a logout or a password
// change has to be able to do.
async function getTokenVersion(id) {
  await ensureAccounts();
  const res = await pool.query('SELECT token_version AS tv FROM users WHERE id = $1', [id]);
  if (!res.rows.length) return null;
  return Number(res.rows[0].tv) || 0;
}

async function bumpTokenVersion(id) {
  await ensureAccounts();
  const res = await pool.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1 RETURNING token_version AS tv', [id]);
  return res.rows.length ? Number(res.rows[0].tv) : null;
}

/* ------------------------------ rate limits -------------------------------
 * One row per key, counted by a single statement so two processes cannot both
 * read a stale count. Kept in the database because a serverless host runs
 * several copies of the app, and a per-process counter is no limit at all.
 */
let limitsReady = null;

function ensureLimits() {
  if (!limitsReady) {
    limitsReady = pool.query(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key text PRIMARY KEY,
        count integer NOT NULL DEFAULT 0,
        first_at timestamptz NOT NULL DEFAULT now()
      )
    `).catch((err) => {
      limitsReady = null;
      throw err;
    });
  }
  return limitsReady;
}

// Counts one hit and says whether it is still inside the allowance.
async function rateHit(key, windowMs, max) {
  await ensureLimits();
  const res = await pool.query(
    `INSERT INTO rate_limits (key, count, first_at) VALUES ($1, 1, now())
     ON CONFLICT (key) DO UPDATE SET
       count = CASE WHEN rate_limits.first_at < now() - ($2::bigint * interval '1 millisecond')
                    THEN 1 ELSE rate_limits.count + 1 END,
       first_at = CASE WHEN rate_limits.first_at < now() - ($2::bigint * interval '1 millisecond')
                       THEN now() ELSE rate_limits.first_at END
     RETURNING count`,
    [key, Math.round(windowMs)]
  );
  const count = Number(res.rows[0].count) || 1;
  return { allowed: count <= max, count };
}

// Old rows would otherwise sit in the table for ever.
async function pruneLimits(olderThanMs) {
  await ensureLimits();
  await pool.query("DELETE FROM rate_limits WHERE first_at < now() - ($1::bigint * interval '1 millisecond')", [Math.round(olderThanMs)]);
}

async function deleteJSON(path) {
  await ensureSchema();
  await pool.query('DELETE FROM documents WHERE path = $1', [path]);
}

async function ping() {
  await ensureSchema();
  await pool.query('SELECT 1');
  return true;
}

// True when the connection string goes through the provider's own pooler.
function isPooled() {
  return /-pooler\./.test(host);
}

module.exports = { getJSON, putJSON, updateJSON, deleteJSON, ping, migrateFrom, backend: 'postgres', isPooled, poolMax, listUsers, createUser, setPasswordHash, getTokenVersion, bumpTokenVersion, rateHit, pruneLimits, setRecoveryVerifier, getRecoveryVerifier, findUserByEmail, findUserById, getResetSalt, setResetSalt };
