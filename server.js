'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const path = require('node:path');
const store = require('./store');

const scrypt = promisify(crypto.scrypt);

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE_NAME = 'planner_session';
const SESSION_SECONDS = 60 * 60 * 24 * 30;
const USERS_PATH = 'users.json';
const OWNER_EMAILS = (process.env.OWNER_EMAILS || '')
  .split(',')
  .map((value) => value.trim().toLowerCase())
  .filter(Boolean);
const PORT = process.env.PORT || 3000;

/* ---------------------------------- auth --------------------------------- */

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const dk = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `s2$${salt.toString('base64')}$${dk.toString('base64')}`;
}

async function checkPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3) return false;
    const salt = Buffer.from(parts[1], 'base64');
    const expected = Buffer.from(parts[2], 'base64');
    const dk = await scrypt(password, salt, expected.length, { N: 16384, r: 8, p: 1 });
    return crypto.timingSafeEqual(dk, expected);
  } catch (err) {
    return false;
  }
}

function sign(payload) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
}

function parseCookies(header) {
  const out = {};
  String(header || '')
    .split(';')
    .forEach((part) => {
      const idx = part.indexOf('=');
      if (idx < 0) return;
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    });
  return out;
}

function sessionUser(req) {
  const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!raw) return null;
  const bits = raw.split('.');
  if (bits.length !== 3) return null;
  const [uid, exp, sig] = bits;
  const payload = `${uid}.${exp}`;
  const expected = sign(payload);
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (!Number(exp) || Number(exp) * 1000 < Date.now()) return null;
  return uid;
}

function setSession(res, userId) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = `${userId}.${exp}`;
  const value = `${payload}.${sign(payload)}`;
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}${secure}`
  );
}

function clearSession(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function requireUser(req, res, next) {
  const uid = sessionUser(req);
  if (!uid) return res.status(401).json({ error: 'not signed in' });
  req.userId = uid;
  return next();
}

function normaliseEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 200;
}

/* ------------------------------ login limits ------------------------------ */

const attempts = new Map();
function tooManyAttempts(ip) {
  const row = attempts.get(ip);
  if (!row) return false;
  if (Date.now() - row.first > 15 * 60 * 1000) {
    attempts.delete(ip);
    return false;
  }
  return row.count >= 12;
}
const signups = new Map();
function tooManySignups(ip) {
  const row = signups.get(ip);
  if (!row) return false;
  if (Date.now() - row.first > 60 * 60 * 1000) {
    signups.delete(ip);
    return false;
  }
  return row.count >= 5;
}
function noteSignup(ip) {
  const row = signups.get(ip);
  if (!row || Date.now() - row.first > 60 * 60 * 1000) {
    signups.set(ip, { first: Date.now(), count: 1 });
    return;
  }
  row.count += 1;
}

function noteAttempt(ip) {
  const row = attempts.get(ip);
  if (!row || Date.now() - row.first > 15 * 60 * 1000) {
    attempts.set(ip, { first: Date.now(), count: 1 });
    return;
  }
  row.count += 1;
}

/* ---------------------------------- docs --------------------------------- */

function emptyDoc() {
  return {
    v: 1,
    yearGoals: [],
    months: {},
    days: {},
    habits: [],
    notes: '',
  };
}

function docPath(userId) {
  return `docs/${userId}.json`;
}

async function readUsers() {
  const data = await store.getJSON(USERS_PATH);
  if (!data || !Array.isArray(data.users)) return { users: [] };
  return data;
}

/* --------------------------------- routes -------------------------------- */

app.get('/api/health', async (req, res) => {
  try {
    if (store.ping) await store.ping();
    res.json({ ok: true, store: store.backend });
  } catch (err) {
    console.error('health check failed', err && err.message);
    res.status(503).json({ ok: false, store: store.backend });
  }
});

app.get('/api/version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ build: BUILD_ID });
});

app.get('/api/config', (req, res) => {
  res.json({ private: OWNER_EMAILS.length > 0 });
});

app.get('/api/me', (req, res) => {
  const uid = sessionUser(req);
  if (!uid) return res.status(401).json({ error: 'not signed in' });
  return readUsers().then((data) => {
    const user = data.users.find((u) => u.id === uid);
    if (!user) {
      clearSession(res);
      return res.status(401).json({ error: 'not signed in' });
    }
    return res.json({ email: user.email, createdAt: user.createdAt });
  });
});

app.post('/api/signup', async (req, res) => {
  try {
    const email = normaliseEmail(req.body && req.body.email);
    const password = String((req.body && req.body.password) || '');
    if (!validEmail(email)) return res.status(400).json({ error: 'That email address does not look right.' });
    if (password.length < 8) return res.status(400).json({ error: 'Use a password with at least 8 characters.' });
    if (password.length > 200) return res.status(400).json({ error: 'That password is too long.' });
    if (OWNER_EMAILS.length && !OWNER_EMAILS.includes(email)) {
      return res.status(403).json({ error: 'This planner is private. Sign in with the account it was made for.' });
    }

    const ip = req.ip || 'unknown';
    if (tooManyAttempts(ip)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });
    if (tooManySignups(ip)) return res.status(429).json({ error: 'Too many accounts from this connection. Try again later.' });
    noteSignup(ip);

    const existing = await readUsers();
    if (existing.users.some((u) => u.email === email)) {
      return res.status(409).json({ error: 'There is already an account with that email. Sign in instead.' });
    }

    const passwordHash = await hashPassword(password);
    const user = {
      id: crypto.randomBytes(9).toString('hex'),
      email,
      passwordHash,
      createdAt: new Date().toISOString(),
    };

    let created = false;
    await store.updateJSON(USERS_PATH, (draft) => {
      if (!draft || !Array.isArray(draft.users)) draft = { users: [] };
      if (draft.users.some((u) => u.email === email)) return draft;
      draft.users.push(user);
      created = true;
      return draft;
    });
    if (!created) {
      return res.status(409).json({ error: 'There is already an account with that email. Sign in instead.' });
    }

    await store.putJSON(docPath(user.id), emptyDoc());
    setSession(res, user.id);
    return res.json({ email: user.email });
  } catch (err) {
    console.error('signup failed', err && err.message);
    return res.status(500).json({ error: 'Could not create the account just now. Try again in a moment.' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const email = normaliseEmail(req.body && req.body.email);
    const password = String((req.body && req.body.password) || '');
    const ip = req.ip || 'unknown';
    if (tooManyAttempts(ip)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });
    noteAttempt(ip);

    const data = await readUsers();
    const user = data.users.find((u) => u.email === email);
    const ok = user ? await checkPassword(password, user.passwordHash) : false;
    if (!ok) return res.status(401).json({ error: 'Email or password is wrong.' });

    setSession(res, user.id);
    return res.json({ email: user.email });
  } catch (err) {
    console.error('login failed', err && err.message);
    return res.status(500).json({ error: 'Could not sign in just now. Try again in a moment.' });
  }
});

app.post('/api/logout', (req, res) => {
  clearSession(res);
  res.json({ ok: true });
});

app.get('/api/doc', requireUser, async (req, res) => {
  try {
    let doc = await store.getJSON(docPath(req.userId));
    if (!doc) {
      doc = emptyDoc();
      await store.putJSON(docPath(req.userId), doc);
    }
    return res.json({ doc });
  } catch (err) {
    console.error('read doc failed', err && err.message);
    return res.status(503).json({ error: 'Could not load your planner. Retrying soon.' });
  }
});

app.put('/api/doc', requireUser, async (req, res) => {
  try {
    const doc = req.body && req.body.doc;
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return res.status(400).json({ error: 'bad document' });
    }
    const size = Buffer.byteLength(JSON.stringify(doc), 'utf8');
    if (size > 900 * 1024) return res.status(413).json({ error: 'That entry is too large to save.' });
    doc.v = 1;
    doc.updatedAt = Date.now();
    await store.putJSON(docPath(req.userId), doc);
    return res.json({ savedAt: doc.updatedAt });
  } catch (err) {
    console.error('write doc failed', err && err.message);
    return res.status(503).json({ error: 'Could not save just now. Retrying soon.' });
  }
});

/* --------------------------------- static -------------------------------- */

const publicDir = path.join(__dirname, 'public');
const BUILD_ID = Date.now().toString(36);
const indexHtml = require('node:fs')
  .readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  .replace(/__V__/g, BUILD_ID);

app.use(express.static(publicDir, {
  index: false,
  etag: true,
  lastModified: true,
  setHeaders(res, filePath, stat) {
    const stamp = res.req && res.req.query ? res.req.query.v : undefined;
    if (stamp && stamp === BUILD_ID) {
      // A URL carrying this boot's build stamp can never go stale: the stamp
      // changes on every deploy, so the browser may keep it for good.
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      // Anything without the current stamp must be revalidated, so an old
      // stylesheet can never outlive a deploy.
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  },
}));
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(indexHtml);
});

async function purgeTestUsers() {
  if (process.env.PURGE_TEST_USERS !== '1') return;
  try {
    const removed = [];
    await store.updateJSON(USERS_PATH, (draft) => {
      if (!draft || !Array.isArray(draft.users)) return { users: [] };
      const keep = [];
      draft.users.forEach((u) => {
        if (String(u.email || '').toLowerCase().endsWith('@example.com')) removed.push(u.id);
        else keep.push(u);
      });
      draft.users = keep;
      return draft;
    });
    if (removed.length) {
      console.log(`purged ${removed.length} test accounts`);
      for (const id of removed) {
        if (store.deleteJSON) await store.deleteJSON(`docs/${id}.json`);
      }
    }
  } catch (err) {
    console.error('purge failed', err && err.message);
  }
}

app.listen(PORT, () => {
  console.log(`planner listening on ${PORT} (store: ${store.backend})`);
  purgeTestUsers();
  if (process.env.MIGRATE_FROM && store.migrateFrom) {
    store.migrateFrom(process.env.MIGRATE_FROM)
      .then((n) => console.log(`migration finished: ${n} documents`))
      .catch((err) => console.error('migration failed', err && err.message));
  }
});
