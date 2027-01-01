'use strict';

// Tiny JSON document store.
// In production it keeps files in a private GitHub repo (durable, free).
// For local testing set LOCAL_STORE_DIR to a folder.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const OWNER = process.env.GITHUB_OWNER || '';
const REPO = process.env.GITHUB_REPO || '';
const BRANCH = process.env.GITHUB_BRANCH || 'main';
const TOKEN = process.env.GITHUB_TOKEN || '';
const LOCAL_DIR = process.env.LOCAL_STORE_DIR || '';
const API = 'https://api.github.com';

const useGithub = Boolean(TOKEN) && !LOCAL_DIR;

// This backend is only for development. In production the app uses Postgres,
// so there is no repository name baked in here: set GITHUB_OWNER and
// GITHUB_REPO if you want to try the GitHub store.
if (useGithub && (!OWNER || !REPO)) {
  throw new Error('GITHUB_OWNER and GITHUB_REPO must be set to use the GitHub store.');
}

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
  return path.join(LOCAL_DIR, p);
}

async function ghFetch(method, p, body) {
  const isGet = method === 'GET';
  const url = isGet
    ? `${API}/repos/${OWNER}/${REPO}/contents/${encodeURI(p)}?ref=${BRANCH}`
    : `${API}/repos/${OWNER}/${REPO}/contents/${encodeURI(p)}`;
  const headers = {
    Authorization: `Bearer ${TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'planner-app',
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function readRaw(p) {
  if (!useGithub) {
    try {
      const text = await fsp.readFile(localPath(p), 'utf8');
      return { data: JSON.parse(text), sha: 'local' };
    } catch (err) {
      if (err.code === 'ENOENT') return { data: null, sha: null };
      throw err;
    }
  }
  const res = await ghFetch('GET', p);
  if (res.status === 404) return { data: null, sha: null };
  if (!res.ok) {
    throw new Error(`store read failed (${res.status})`);
  }
  const body = await res.json();
  const text = Buffer.from(body.content || '', 'base64').toString('utf8');
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (err) {
    data = null;
  }
  return { data, sha: body.sha };
}

async function writeRaw(p, data, sha) {
  const text = JSON.stringify(data);
  if (!useGithub) {
    await fsp.mkdir(path.dirname(localPath(p)), { recursive: true });
    await fsp.writeFile(localPath(p), text, 'utf8');
    return { conflict: false, sha: 'local' };
  }
  const body = {
    message: `planner: update ${p}`,
    content: Buffer.from(text, 'utf8').toString('base64'),
    branch: BRANCH,
  };
  if (sha) body.sha = sha;
  const res = await ghFetch('PUT', p, body);
  if (res.status === 409 || res.status === 422) return { conflict: true };
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`store write failed (${res.status}) ${detail.slice(0, 200)}`);
  }
  const out = await res.json();
  return { conflict: false, sha: out.content && out.content.sha };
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
      const written = await writeRaw(p, value, raw.sha);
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
