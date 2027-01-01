'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const path = require('node:path');
if (process.env.NODE_ENV === 'production') {
  const missing = ['DATABASE_URL', 'SESSION_SECRET'].filter((k) => !process.env[k]);
  if (missing.length) {
    // Never fall back to a per-process secret or an ephemeral disk in
    // production: that would silently lose every account on the next boot.
    throw new Error(`Refusing to start in production without ${missing.join(' and ')}`);
  }
}

const store = require('./store');

const scrypt = promisify(crypto.scrypt);

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
// Two routes carry the whole planner, so they get room; everything else takes
// a small body only, so a huge request cannot make the server parse megabytes
// it will never look at.
const jsonSmall = express.json({ limit: '256kb' });
const jsonSave = express.json({ limit: '8mb' });
const SAVE_ROUTES = new Set(['/api/sealed', '/api/doc']);
app.use((req, res, next) => (SAVE_ROUTES.has(req.path) ? jsonSave(req, res, next) : jsonSmall(req, res, next)));

// Nothing under /api may be cached by a browser or a proxy: every response is
// either private data or a live check.
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

// The whole promise is that nobody else can read her writing, and the key lives
// in page memory, so the browser is told to load nothing but our own files.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '));
  next();
});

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

// Scrypt cost for new records. N=65536 with r=8 is the interactive figure
// OWASP lists; the older records used N=16384 and are upgraded in place the
// next time she signs in, so nobody is locked out by the change.
const SCRYPT_N = 65536;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

function scryptKey(password, salt, len, params) {
  return scrypt(password, salt, len, {
    N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM,
  });
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const dk = await scryptKey(password, salt, 64, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `s3$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${dk.toString('base64')}`;
}

// Each record carries the cost it was made with, so an old hash still verifies
// on its own settings and is re-made at the current cost after a good sign-in.
function parseHash(stored) {
  const parts = String(stored || '').split('$');
  if (parts[0] === 's3' && parts.length === 6) {
    const rec = {
      N: Number(parts[1]), r: Number(parts[2]), p: Number(parts[3]),
      salt: Buffer.from(parts[4], 'base64'), dk: Buffer.from(parts[5], 'base64'),
    };
    if (!Number.isFinite(rec.N) || !Number.isFinite(rec.r) || !Number.isFinite(rec.p)) return null;
    return rec;
  }
  if (parts[0] === 's2' && parts.length === 3) {
    return { N: 16384, r: 8, p: 1, salt: Buffer.from(parts[1], 'base64'), dk: Buffer.from(parts[2], 'base64') };
  }
  return null;
}

async function checkPassword(password, stored) {
  try {
    const rec = parseHash(stored);
    if (!rec || !rec.salt.length || !rec.dk.length) return false;
    const dk = await scryptKey(password, rec.salt, rec.dk.length, rec);
    return crypto.timingSafeEqual(dk, rec.dk);
  } catch (err) {
    return false;
  }
}

function needsRehash(stored) {
  const rec = parseHash(stored);
  return !rec || rec.N < SCRYPT_N || rec.r !== SCRYPT_R || rec.p !== SCRYPT_P;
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
    years: {},
    months: {},
    days: {},
    habits: [],
    notes: '',
  };
}

function docPath(userId) {
  return `docs/${userId}.json`;
}

// Encrypted accounts keep two extra records and never a readable document:
//   keys/<id>.json   the keyring: salt plus the data key wrapped twice
//   sealed/<id>.json the planner, AES-256-GCM, opaque to this server
function keyPath(userId) {
  return `keys/${userId}.json`;
}

function sealedPath(userId) {
  return `sealed/${userId}.json`;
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

    if (needsRehash(user.passwordHash)) {
      // Move the record to the current cost on a good sign-in. A failure here
      // must never block the sign-in itself.
      try {
        const upgraded = await hashPassword(password);
        await store.updateJSON(USERS_PATH, (draft) => {
          if (!draft || !Array.isArray(draft.users)) return draft;
          const row = draft.users.find((u) => u.id === user.id);
          if (row) row.passwordHash = upgraded;
          return draft;
        });
      } catch (err) {
        console.error('hash upgrade failed', err && err.message);
      }
    }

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

function isKeyring(k) {
  return !!k && typeof k === 'object'
    && k.v === 1
    && k.kdf && typeof k.kdf.salt === 'string' && Number(k.kdf.iterations) > 0
    && k.wrappedByPass && typeof k.wrappedByPass.iv === 'string' && typeof k.wrappedByPass.ct === 'string'
    && k.wrappedByRecovery && typeof k.wrappedByRecovery.iv === 'string' && typeof k.wrappedByRecovery.ct === 'string';
}

function isSealed(b) {
  return !!b && typeof b === 'object'
    && typeof b.iv === 'string' && typeof b.ct === 'string'
    && b.iv.length >= 12 && b.ct.length >= 16;
}

const SEALED_MAX_BYTES = 7.5 * 1024 * 1024;
const HISTORY_VERSIONS = 10;
// Two versions closer together than this are not worth two of the ten slots.
const HISTORY_MIN_GAP_MS = 2 * 60 * 1000;

function sealedSize(sealed) {
  if (!sealed || !sealed.ct) return 0;
  return Buffer.byteLength(JSON.stringify({ iv: sealed.iv, ct: sealed.ct }), 'utf8');
}

function historyIndexPath(userId) {
  return `sealed-history/${userId}.json`;
}

function versionPath(userId, savedAt) {
  return `sealed-history/${userId}/${savedAt}.json`;
}

async function readVersionIndex(userId) {
  const index = await store.getJSON(historyIndexPath(userId));
  const list = index && Array.isArray(index.versions) ? index.versions : [];
  return list
    .filter((v) => v && Number.isFinite(Number(v.savedAt)))
    .sort((a, b) => b.savedAt - a.savedAt);
}

async function keepVersion(userId, record) {
  if (!record || !record.ct || !record.updatedAt) return;
  try {
    const list = await readVersionIndex(userId);
    if (list.some((v) => v.savedAt === record.updatedAt)) return;
    if (list.length && list[0].savedAt - record.updatedAt < HISTORY_MIN_GAP_MS) return;
    const entry = { savedAt: record.updatedAt, size: sealedSize(record) };
    await store.putJSON(versionPath(userId, record.updatedAt), {
      iv: record.iv, ct: record.ct, updatedAt: record.updatedAt,
    });
    const next = [entry, ...list].sort((a, b) => b.savedAt - a.savedAt).slice(0, HISTORY_VERSIONS);
    const dropped = list.filter((v) => !next.some((n) => n.savedAt === v.savedAt));
    await store.putJSON(historyIndexPath(userId), { versions: next });
    for (const old of dropped) {
      try { await store.deleteJSON(versionPath(userId, old.savedAt)); } catch (err) { /* already gone */ }
    }
  } catch (err) {
    // History is a convenience; a failure here must never fail the save.
    console.error('history write failed', err && err.message);
  }
}

async function accountState(userId) {
  const keyring = await store.getJSON(keyPath(userId));
  const sealed = await store.getJSON(sealedPath(userId));
  const plain = await store.getJSON(docPath(userId));
  return { keyring, sealed, plain };
}

app.get('/api/key', requireUser, async (req, res) => {
  try {
    const keyring = await store.getJSON(keyPath(req.userId));
    return res.json({ keyring: keyring || null });
  } catch (err) {
    console.error('read key failed', err && err.message);
    return res.status(503).json({ error: 'Could not reach your key just now.' });
  }
});

app.put('/api/key', requireUser, async (req, res) => {
  try {
    const keyring = req.body && req.body.keyring;
    const replace = !!(req.body && req.body.replace);
    if (!isKeyring(keyring)) return res.status(400).json({ error: 'bad keyring' });
    const existing = await store.getJSON(keyPath(req.userId));
    if (existing && !replace) return res.status(409).json({ error: 'This account already has a key.' });
    await store.putJSON(keyPath(req.userId), keyring);
    return res.json({ ok: true });
  } catch (err) {
    console.error('write key failed', err && err.message);
    return res.status(503).json({ error: 'Could not save your key just now.' });
  }
});

app.get('/api/sealed', requireUser, async (req, res) => {
  try {
    const { keyring, sealed, plain } = await accountState(req.userId);
    return res.json({
      keyring: keyring || null,
      sealed: sealed || null,
      legacyPlaintext: !!plain,
      savedAt: sealed && sealed.updatedAt ? sealed.updatedAt : 0,
      size: sealedSize(sealed),
    });
  } catch (err) {
    console.error('read sealed failed', err && err.message);
    return res.status(503).json({ error: 'Could not load your planner. Retrying soon.' });
  }
});

app.put('/api/sealed', requireUser, async (req, res) => {
  try {
    const sealed = req.body && req.body.sealed;
    const base = req.body ? req.body.baseSavedAt : undefined;
    if (!isSealed(sealed)) return res.status(400).json({ error: 'bad sealed document' });
    const size = Buffer.byteLength(JSON.stringify(sealed), 'utf8');
    if (size > SEALED_MAX_BYTES) return res.status(413).json({ error: 'That entry is too large to save.' });
    const keyring = await store.getJSON(keyPath(req.userId));
    if (!keyring) return res.status(409).json({ error: 'Set a passphrase before saving.' });
    const current = await store.getJSON(sealedPath(req.userId));
    // A client that says which version it started from can be told the server
    // has moved on, instead of quietly overwriting a newer copy made on her
    // phone. A client that says nothing (an older tab) is let through, so the
    // guard can never leave her unable to save at all.
    const baseNum = Number(base);
    if (current && current.updatedAt && Number.isFinite(baseNum) && baseNum !== current.updatedAt) {
      return res.status(409).json({
        error: 'This planner was changed somewhere else since this tab loaded it.',
        code: 'stale',
        savedAt: current.updatedAt,
      });
    }
    const record = { v: 1, alg: 'AES-256-GCM', iv: sealed.iv, ct: sealed.ct, updatedAt: Date.now() };
    await store.putJSON(sealedPath(req.userId), record);
    if (current && current.ct) await keepVersion(req.userId, current);
    return res.json({ savedAt: record.updatedAt });
  } catch (err) {
    console.error('write sealed failed', err && err.message);
    return res.status(503).json({ error: 'Could not save just now. Retrying soon.' });
  }
});

// The last few saves are kept so a mistake noticed later can be undone. Each
// version is its own row, so a save never has to rewrite the whole history.
app.get('/api/sealed/history', requireUser, async (req, res) => {
  try {
    const versions = await readVersionIndex(req.userId);
    return res.json({ versions });
  } catch (err) {
    console.error('read history failed', err && err.message);
    return res.status(503).json({ error: 'Could not read the earlier saves just now.' });
  }
});

app.post('/api/sealed/restore', requireUser, async (req, res) => {
  try {
    const wanted = Number(req.body && req.body.savedAt);
    if (!Number.isFinite(wanted) || wanted <= 0) return res.status(400).json({ error: 'Pick a version first.' });
    const version = await store.getJSON(versionPath(req.userId, wanted));
    if (!version || !version.ct) return res.status(404).json({ error: 'That earlier save is no longer here.' });
    // A look first, so the browser can prove the passphrase in use still opens
    // that version before the server replaces anything.
    if (req.body && req.body.dryRun) {
      return res.json({ sealed: { iv: version.iv, ct: version.ct }, savedAt: version.updatedAt });
    }
    const current = await store.getJSON(sealedPath(req.userId));
    const record = { v: 1, alg: 'AES-256-GCM', iv: version.iv, ct: version.ct, updatedAt: Date.now() };
    await store.putJSON(sealedPath(req.userId), record);
    // The copy being replaced goes into the history too, so restoring is itself
    // undoable.
    if (current && current.ct) await keepVersion(req.userId, current);
    return res.json({ savedAt: record.updatedAt, sealed: { iv: record.iv, ct: record.ct } });
  } catch (err) {
    console.error('restore failed', err && err.message);
    return res.status(503).json({ error: 'Could not restore that save just now.' });
  }
});

// Retires the readable copy once the sealed copy is safely stored. Refuses
// unless a keyring and a sealed document both exist, so a client bug can never
// delete the only copy of anything.
app.delete('/api/plaintext', requireUser, async (req, res) => {
  try {
    const { keyring, sealed } = await accountState(req.userId);
    if (!keyring || !sealed) return res.status(409).json({ error: 'Nothing to retire yet.' });
    await store.deleteJSON(docPath(req.userId));
    return res.json({ ok: true });
  } catch (err) {
    console.error('delete plaintext failed', err && err.message);
    return res.status(503).json({ error: 'Could not finish that just now.' });
  }
});

// Readable documents are served only to accounts that have not turned
// encryption on. Once a keyring exists this path is closed for good.
app.get('/api/doc', requireUser, async (req, res) => {
  try {
    const keyring = await store.getJSON(keyPath(req.userId));
    if (keyring) return res.status(409).json({ error: 'This account is encrypted.', encrypted: true });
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
    const keyring = await store.getJSON(keyPath(req.userId));
    if (keyring) return res.status(409).json({ error: 'This account is encrypted.', encrypted: true });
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

/* -------------------------------- reminders ------------------------------- */
// A reminder is a Web Push message that says one fixed line: open the planner.
// The server keeps a push subscription (an endpoint URL and two keys), the
// times she picked and her timezone, and nothing else, so it never needs to
// read a single word she wrote.

// Loaded only when the reminder feature is configured. Reminders are switched
// off in the app, and a host that only runs the planner should never pay for
// this at start-up (and some runtimes cannot require it at all).
let webpush = null;
let webpushLoaded = false;
function pushLib() {
  if (webpushLoaded) return webpush;
  webpushLoaded = true;
  try {
    webpush = require('web-push');
  } catch (err) {
    console.error('web-push unavailable', err && err.message);
    webpush = null;
  }
  return webpush;
}

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || '';
const PUSH_TICK_KEY = process.env.PUSH_TICK_KEY || '';
const PUSH_WORKER_URL = process.env.PUSH_WORKER_URL || '';
const PUSH_READY = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (PUSH_READY && VAPID_SUBJECT) {
  const lib = pushLib();
  if (lib) lib.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}

const PUSH_TITLE = 'Your planner is waiting.';
const PUSH_BODY = "Tap to open today's page.";
// The browser sends its own zone; this is only the fallback when it does not.
const DEFAULT_TZ = 'UTC';
const MAX_REMINDERS = 8;
// A reminder fires once for its day if a check lands inside this window after
// its time. The window is wide on purpose: the outside scheduler can be late,
// and a wide window plus the once-a-day record below still sends it only once.
const DUE_WINDOW_MIN = 60;
const DEFAULT_REMINDERS = [
  { id: 'morning', hour: 8, minute: 0, enabled: true },
  { id: 'evening', hour: 21, minute: 0, enabled: true },
];

function pushPath(userId) {
  return `push/${userId}.json`;
}

function cleanTz(value) {
  const tz = String(value || '').trim();
  if (!tz || tz.length > 60) return DEFAULT_TZ;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date());
    return tz;
  } catch (err) {
    return DEFAULT_TZ;
  }
}

// What the clock in her timezone says right now: her date and minutes past
// midnight. Every due check is done in her clock, never the server's.
function localClock(tz, when) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(when).reduce((acc, part) => {
    acc[part.type] = part.value;
    return acc;
  }, {});
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(hour) * 60 + Number(parts.minute),
  };
}

function dayBefore(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) - 86400000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
}

function cleanReminders(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const out = [];
  const seen = new Set();
  for (const raw of list.slice(0, MAX_REMINDERS)) {
    if (!raw || typeof raw !== 'object') return null;
    const hour = Number(raw.hour);
    const minute = Number(raw.minute);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    let id = String(raw.id || '').replace(/[^a-z0-9]/gi, '').slice(0, 20);
    if (!id || seen.has(id)) id = crypto.randomBytes(4).toString('hex');
    seen.add(id);
    out.push({ id, hour, minute, enabled: raw.enabled !== false });
  }
  return out;
}

function validSubscription(sub) {
  if (!sub || typeof sub !== 'object') return false;
  const endpoint = String(sub.endpoint || '');
  const okEndpoint = /^https:\/\/[^\s]{10,}$/.test(endpoint)
    || (process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(endpoint));
  if (!okEndpoint || endpoint.length > 1500) return false;
  const keys = sub.keys;
  if (!keys || typeof keys !== 'object') return false;
  if (!/^[A-Za-z0-9_\-+/=]{40,300}$/.test(String(keys.p256dh || ''))) return false;
  if (!/^[A-Za-z0-9_\-+/=]{8,100}$/.test(String(keys.auth || ''))) return false;
  return true;
}

function pushKeyMatches(header) {
  if (!PUSH_TICK_KEY) return false;
  const given = Buffer.from(String(header || ''));
  const want = Buffer.from(PUSH_TICK_KEY);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

// The outside scheduler keeps a day of times in its own cache so it can stay
// quiet and let this service sleep. A changed time must reach it now, not
// tomorrow, so tell it to pull the schedule again.
function notifyScheduler() {
  if (!PUSH_WORKER_URL) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  fetch(PUSH_WORKER_URL, { method: 'POST', headers: { 'x-push-key': PUSH_TICK_KEY }, signal: controller.signal })
    .catch((err) => console.error('scheduler notify failed', err && err.message))
    .finally(() => clearTimeout(timer));
}

async function pushRecord(userId) {
  try {
    return await store.getJSON(pushPath(userId));
  } catch (err) {
    return null;
  }
}

function pushState(record) {
  if (!record || !record.sub) return 'off';
  return record.dead ? 'dead' : 'on';
}

function reminderList(record) {
  if (!record || !Array.isArray(record.reminders) || !record.reminders.length) {
    return DEFAULT_REMINDERS.map((r) => ({ ...r }));
  }
  return record.reminders.map((r) => ({ id: r.id, hour: r.hour, minute: r.minute, enabled: r.enabled !== false }));
}

app.get('/api/push', requireUser, async (req, res) => {
  try {
    const record = await pushRecord(req.userId);
    return res.json({
      ready: PUSH_READY,
      publicKey: PUSH_READY ? VAPID_PUBLIC_KEY : null,
      state: pushState(record),
      deadAt: record && record.dead ? record.deadAt || null : null,
      lastOkAt: (record && record.lastOkAt) || null,
      tz: (record && record.tz) || DEFAULT_TZ,
      reminders: reminderList(record),
    });
  } catch (err) {
    console.error('read push failed', err && err.message);
    return res.status(503).json({ error: 'Could not check reminders just now.' });
  }
});

app.post('/api/push/subscribe', requireUser, async (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ error: 'Reminders are not switched on for this planner yet.' });
  const sub = req.body && req.body.subscription;
  if (!validSubscription(sub)) return res.status(400).json({ error: 'bad subscription' });
  const tz = cleanTz(req.body && req.body.tz);
  try {
    const now = Date.now();
    const record = await store.updateJSON(pushPath(req.userId), (draft) => {
      const next = draft && typeof draft === 'object' ? draft : {};
      next.sub = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } };
      next.tz = tz;
      next.reminders = reminderList(next);
      next.sent = (next.sent && typeof next.sent === 'object') ? next.sent : {};
      next.addedAt = next.addedAt || now;
      next.dead = false;
      next.deadAt = null;
      next.lastError = null;
      return next;
    });
    return res.json({ ok: true, state: pushState(record), tz: record.tz, reminders: reminderList(record) });
  } catch (err) {
    console.error('write push failed', err && err.message);
    return res.status(503).json({ error: 'Could not save the reminder just now.' });
  }
});

app.post('/api/push/unsubscribe', requireUser, async (req, res) => {
  try {
    const record = await store.updateJSON(pushPath(req.userId), (draft) => {
      if (!draft || typeof draft !== 'object') return draft;
      draft.sub = null;
      draft.dead = false;
      draft.deadAt = null;
      return draft;
    });
    return res.json({ ok: true, state: pushState(record), reminders: reminderList(record) });
  } catch (err) {
    console.error('delete push failed', err && err.message);
    return res.status(503).json({ error: 'Could not turn reminders off just now.' });
  }
});

// The times she picked, stored per account in her timezone. The reply is what
// is stored, so the app paints the list from this and never from the form.
app.post('/api/push/reminders', requireUser, async (req, res) => {
  const reminders = cleanReminders(req.body && req.body.reminders);
  if (!reminders) return res.status(400).json({ error: 'Those times cannot be saved.' });
  const tz = cleanTz(req.body && req.body.tz);
  try {
    const record = await store.updateJSON(pushPath(req.userId), (draft) => {
      const next = draft && typeof draft === 'object' ? draft : {};
      const before = reminderList(next);
      next.reminders = reminders;
      next.tz = tz;
      next.sent = (next.sent && typeof next.sent === 'object') ? next.sent : {};
      // A changed time is a new reminder: forget the old once-a-day marks for
      // anything whose hour or minute moved, so today's send is not blocked.
      const previous = new Map(before.map((r) => [r.id, `${r.hour}:${r.minute}`]));
      reminders.forEach((r) => {
        const was = previous.get(r.id);
        if (was && was !== `${r.hour}:${r.minute}`) delete next.sent[r.id];
      });
      return next;
    });
    notifyScheduler();
    return res.json({ ok: true, tz: record.tz, reminders: reminderList(record) });
  } catch (err) {
    console.error('save reminders failed', err && err.message);
    return res.status(503).json({ error: 'Could not save those times just now.' });
  }
});

// Called by the scheduler outside Render. It does not decide anything: the due
// check happens here, in her clock, so the same call is safe to repeat.
app.post('/api/push/due', async (req, res) => {
  if (!PUSH_READY) return res.status(503).json({ error: 'push not configured' });
  if (!pushKeyMatches(req.get('x-push-key'))) return res.status(403).json({ error: 'no' });
  try {
    const { users } = await readUsers();
    const now = Date.now();
    const out = { checked: 0, due: 0, sent: 0, dead: 0, failed: 0 };
    for (const user of users) {
      const record = await pushRecord(user.id);
      if (!record || !record.sub || record.dead) continue;
      out.checked += 1;
      const clock = localClock(cleanTz(record.tz), now);
      const due = [];
      for (const reminder of reminderList(record)) {
        if (reminder.enabled === false) continue;
        const scheduled = reminder.hour * 60 + reminder.minute;
        let delta = clock.minutes - scheduled;
        let day = clock.date;
        if (delta < 0) {
          delta += 1440;
          day = dayBefore(clock.date);
        }
        if (delta >= DUE_WINDOW_MIN) continue;
        if (record.sent && record.sent[reminder.id] === day) continue;
        due.push({ reminder, day });
      }
      if (!due.length) continue;
      out.due += due.length;
      for (const item of due) {
        const payload = JSON.stringify({
          slot: item.reminder.id,
          title: PUSH_TITLE,
          body: PUSH_BODY,
          url: '/#/day',
        });
        try {
          const lib = pushLib();
          if (!lib) throw new Error('push library unavailable');
          await lib.sendNotification(record.sub, payload, { TTL: 3600, urgency: 'high', timeout: 10000 });
          await store.updateJSON(pushPath(user.id), (draft) => {
            if (!draft || !draft.sub) return draft;
            draft.lastTryAt = now;
            draft.lastOkAt = now;
            draft.lastError = null;
            draft.sent = (draft.sent && typeof draft.sent === 'object') ? draft.sent : {};
            draft.sent[item.reminder.id] = item.day;
            return draft;
          });
          out.sent += 1;
        } catch (err) {
          const status = err && err.statusCode;
          // 404 and 410 mean the browser dropped this subscription. It will
          // never work again, so say so on the account instead of failing
          // quietly for the rest of the year.
          const gone = status === 404 || status === 410;
          await store.updateJSON(pushPath(user.id), (draft) => {
            if (!draft || !draft.sub) return draft;
            draft.lastTryAt = now;
            draft.lastError = status ? `HTTP ${status}` : String((err && err.message) || 'send failed').slice(0, 200);
            if (gone) {
              draft.dead = true;
              draft.deadAt = now;
            }
            return draft;
          });
          if (gone) out.dead += 1;
          else out.failed += 1;
        }
      }
    }
    return res.json(out);
  } catch (err) {
    console.error('push due failed', err && err.message);
    return res.status(503).json({ error: 'due check failed' });
  }
});

// What the outside scheduler reads once a day so it can call /api/push/due only
// when something is actually due. No account details, only times.
app.get('/api/push/schedule', async (req, res) => {
  if (!pushKeyMatches(req.get('x-push-key') || req.query.key)) return res.status(403).json({ error: 'no' });
  try {
    const { users } = await readUsers();
    const reminders = [];
    for (const user of users) {
      const record = await pushRecord(user.id);
      if (!record || !record.sub || record.dead) continue;
      const tz = cleanTz(record.tz);
      reminderList(record).forEach((r) => {
        if (r.enabled === false) return;
        reminders.push({ tz, hour: r.hour, minute: r.minute });
      });
    }
    return res.json({ now: Date.now(), reminders });
  } catch (err) {
    console.error('schedule failed', err && err.message);
    return res.status(503).json({ error: 'schedule failed' });
  }
});

/* --------------------------------- static -------------------------------- */

const publicDir = path.join(__dirname, 'public');
// The stamp in every asset URL. On a host that runs several copies of this
// file at once (Vercel), a per-process stamp would differ between them, so use
// the deployment's own id there and fall back to the boot time elsewhere.
// One stamp for the page and for /api/version, the same on every process and
// every deploy: a hash of the files that ship. A per-boot or per-process stamp
// made the two disagree, which left the "planner has been updated" bar showing
// for everyone, for ever.
const BUILD_ID = (() => {
  try {
    const hash = crypto.createHash('sha1');
    ['server.js', 'public/app.js', 'public/crypto.js', 'public/styles.css', 'public/sw.js'].forEach((rel) => {
      try { hash.update(require('node:fs').readFileSync(path.join(__dirname, rel))); } catch (err) { /* not shipped here */ }
    });
    return hash.digest('hex').slice(0, 7);
  } catch (err) {
    return process.env.BUILD_ID || 'dev';
  }
})();

// The page itself, with the asset stamp filled in. On a host that serves the
// files itself (Vercel) this folder is not beside the code, and the page is
// served from there instead, so a missing file must not stop the app booting.
let indexHtml = null;
try {
  indexHtml = require('node:fs')
    .readFileSync(path.join(publicDir, 'index.html'), 'utf8')
    .replace(/__V__/g, BUILD_ID);
} catch (err) {
  indexHtml = null;
}

if (require('node:fs').existsSync(publicDir)) {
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
}

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.get('*', (req, res) => {
  if (!indexHtml) return res.status(404).type('text').send('Not found');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  return res.type('html').send(indexHtml);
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

// Work that should happen once when a copy of the app starts, whether that is a
// long-running server (Render) or a function that starts on demand (Vercel).
let bootRan = false;
function boot() {
  if (bootRan) return;
  bootRan = true;
  purgeTestUsers();
  if (process.env.MIGRATE_FROM && store.migrateFrom) {
    store.migrateFrom(process.env.MIGRATE_FROM)
      .then((n) => console.log(`migration finished: ${n} documents`))
      .catch((err) => console.error('migration failed', err && err.message));
  }
}

// A function host hands each request to the exported app, so the one-time work
// runs on the first request instead of at listen time. It never delays a reply.
app.use((req, res, next) => {
  if (!bootRan) {
    try { boot(); } catch (err) { console.error('boot failed', err && err.message); }
  }
  next();
});

module.exports = app;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`planner listening on ${PORT} (store: ${store.backend})`);
    boot();
  });
}
