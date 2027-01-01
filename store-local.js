'use strict';

// Tiny JSON document store for development: one file per document under
// LOCAL_STORE_DIR (or ./.store). Production uses Postgres (store-pg.js); the
// old GitHub-backed branch was removed, it was unused and its delete was a
// silent no-op.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const LOCAL_DIR = process.env.LOCAL_STORE_DIR || path.join(__dirname, '.store');

const cache = new Map(); // p -> { data, sha }
const locks = new Map();

function clone(v) {
  return v === null || v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function withLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(key, run.then(() => {}, () => {}));
  return run;
}

function localPath(p) {
  const safe = String(p).replace(/\.\./g, '_').replace(/^\/+/, '');
  return path.join(LOCAL_DIR, safe);
}

async function readRaw(p) {
  try {
    const text = await fsp.readFile(localPath(p), 'utf8');
    return { data: JSON.parse(text) };
  } catch (err) {
    return { data: null };
  }
}

async function writeRaw(p, data) {
  await fsp.mkdir(path.dirname(localPath(p)), { recursive: true });
  await fsp.writeFile(localPath(p), JSON.stringify(data), 'utf8');
  return { conflict: false };
}

async function getJSON(p) {
  const hit = cache.get(p);
  if (hit) return clone(hit.data);
  const raw = await readRaw(p);
  cache.set(p, { data: raw.data, sha: raw.sha });
  return clone(raw.data);
}

// Read-modify-write with retry on conflict. `fn(draft, existed)` mutates or returns a new value.
async function updateJSON(p, fn) {
  return withLock(p, async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const raw = await readRaw(p);
      const existed = raw.data !== null && raw.data !== undefined;
      const draft = clone(raw.data);
      const returned = await fn(draft, existed);
      const value = returned === undefined ? draft : returned;
      const written = await writeRaw(p, value);
      if (!written.conflict) {
        cache.set(p, { data: clone(value), sha: written.sha });
        return clone(value);
      }
    }
    throw new Error('store conflict: too many retries');
  });
}

async function putJSON(p, data) {
  return updateJSON(p, () => data);
}

async function deleteJSON(p) {
  try { await fsp.unlink(localPath(p)); } catch (err) { /* already gone */ }
  cache.delete(p);
}

module.exports = { getJSON, putJSON, updateJSON, deleteJSON, backend: 'local' };
