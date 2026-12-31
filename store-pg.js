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

const pool = new Pool({
  connectionString,
  max: Number(process.env.PG_POOL_MAX || 5),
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

async function ping() {
  await ensureSchema();
  await pool.query('SELECT 1');
  return true;
}

module.exports = { getJSON, putJSON, updateJSON, ping, backend: 'postgres' };
