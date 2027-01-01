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
// One proxy hop, the one our host adds. Trusting every hop let the caller set
// X-Forwarded-For and so choose its own "IP", which made the login limit
// meaningless. Set TRUST_PROXY_HOPS if the app is ever put behind more.
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS || 1));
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

// Token versions are read on every authenticated request, so they are held for
// a few seconds per process. That keeps a keystroke's save from making a round
// trip for it while a logout still lands almost at once.
const tokenVersionCache = new Map();
const TV_TTL_MS = 15000;

async function accountTokenVersion(uid) {
  const hit = tokenVersionCache.get(uid);
  if (hit && Date.now() - hit.at < TV_TTL_MS) return hit.tv;
  let tv = 0;
  if (store.getTokenVersion) {
    try { tv = await store.getTokenVersion(uid); } catch (err) { return hit ? hit.tv : 0; }
    if (tv === null) tv = 0;
  }
  tokenVersionCache.set(uid, { tv, at: Date.now() });
  return tv;
}

function forgetTokenVersion(uid) {
  tokenVersionCache.delete(uid);
}

async function sessionUser(req) {
  const raw = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!raw) return null;
  const bits = raw.split('.');
  // A session made before token versions existed has three parts. It is still
  // honoured while the account has never raised its version, so shipping this
  // does not sign everyone out of a working session.
  const legacy = bits.length === 3;
  if (bits.length !== 4 && !legacy) return null;
  const [uid, exp, tvRaw, sig] = legacy ? [bits[0], bits[1], '0', bits[2]] : bits;
  const tv = tvRaw;
  const payload = legacy ? `${uid}.${exp}` : `${uid}.${exp}.${tv}`;
  const expected = sign(payload);
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  if (!Number(exp) || Number(exp) * 1000 < Date.now()) return null;
  // A session made before this account's token version was raised is over,
  // wherever it is being used from.
  const current = await accountTokenVersion(uid);
  if (Number(tv) !== Number(current)) return null;
  return uid;
}

async function setSession(res, userId) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  // Read fresh, never from the short cache: signing in right after a logout
  // elsewhere must not hand back a session that is already dead.
  let tv = 0;
  if (store.getTokenVersion) {
    try {
      const fresh = await store.getTokenVersion(userId);
      if (fresh !== null && fresh !== undefined) tv = Number(fresh) || 0;
    } catch (err) { tv = await accountTokenVersion(userId); }
  }
  tokenVersionCache.set(userId, { tv, at: Date.now() });
  const payload = `${userId}.${exp}.${tv}`;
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

async function requireUser(req, res, next) {
  let uid = null;
  try { uid = await sessionUser(req); } catch (err) { uid = null; }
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

// The address to count against. Our host appends the real client address to
// X-Forwarded-For, so the last entry is the one it wrote and cannot be set by
// the caller; anything earlier in that header can be forged, so it is ignored.
function clientIp(req) {
  const raw = String((req.headers && req.headers['x-forwarded-for']) || '');
  const last = raw.split(',').map((v) => v.trim()).filter(Boolean).pop();
  if (last) return last;
  return req.ip || 'unknown';
}

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX = 12;
const SIGNUP_WINDOW_MS = 60 * 60 * 1000;
const SIGNUP_MAX = 5;
const RESET_WINDOW_MS = 15 * 60 * 1000;
const RESET_MAX = 6;

// A per-process fallback for a host with no database. In production the count
// lives in the database, because a serverless host runs several copies of this
// file at once and a counter in one of them stops nothing.
const memoryLimits = new Map();

function memoryHit(key, windowMs, max) {
  const now = Date.now();
  const row = memoryLimits.get(key);
  if (!row || now - row.first > windowMs) {
    memoryLimits.set(key, { first: now, count: 1 });
    return { allowed: 1 <= max, count: 1 };
  }
  row.count += 1;
  return { allowed: row.count <= max, count: row.count };
}

// Counts one attempt and answers whether it is still inside the allowance. A
// database failure lets the attempt through rather than locking her out.
async function limitHit(key, windowMs, max) {
  if (store.rateHit) {
    try {
      const out = await store.rateHit(key, windowMs, max);
      if (out && typeof out.allowed === 'boolean') return out;
    } catch (err) {
      console.error('shared limit failed', err && err.message);
    }
  }
  return memoryHit(key, windowMs, max);
}

async function tooManyAttempts(ip) {
  return !(await limitHit(`login:${ip}`, LOGIN_WINDOW_MS, LOGIN_MAX)).allowed;
}

async function tooManySignups(ip) {
  return !(await limitHit(`signup:${ip}`, SIGNUP_WINDOW_MS, SIGNUP_MAX)).allowed;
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

// Accounts are read from the users table when the database has one, and from
// the old shared document otherwise. The document is still read as a fallback
// so an account made before the table existed can always sign in, and it is
// still written so nothing depends on one copy alone.
let accountsMigrated = false;

async function migrateAccounts() {
  if (accountsMigrated || !store.listUsers) return;
  accountsMigrated = true;
  try {
    const doc = await store.getJSON(USERS_PATH);
    const users = doc && Array.isArray(doc.users) ? doc.users : [];
    const known = await store.listUsers();
    const have = new Set(known.map((u) => String(u.id)));
    let moved = 0;
    for (const user of users) {
      if (!user || !user.id || !user.email || !user.passwordHash) continue;
      if (have.has(String(user.id))) continue;
      await store.createUser({ id: user.id, email: normaliseEmail(user.email), passwordHash: user.passwordHash });
      moved += 1;
    }
    if (moved) console.log(`migrated ${moved} accounts into the users table`);
    // An account that set up a login reset before salts were stored per
    // account used the value derived from the server secret. Pin it now, while
    // that is still the secret in use, so a later rotation cannot quietly
    // invalidate a reset she has already set up.
    if (store.getResetSalt && store.setResetSalt) {
      let pinned = 0;
      for (const user of await store.listUsers()) {
        if (!user.recoveryVerifierHash) continue;
        const existing = await store.getResetSalt(user.id).catch(() => null);
        if (existing) continue;
        await store.setResetSalt(user.id, fallbackSalt(user.email)).catch(() => null);
        pinned += 1;
      }
      if (pinned) console.log(`pinned the reset salt for ${pinned} account${pinned === 1 ? '' : 's'}`);
    }
  } catch (err) {
    accountsMigrated = false;
    console.error('account migration failed', err && err.message);
  }
}

// One account by email, from the table when there is one and from the old
// document otherwise. A login or a reset touches one row, not the whole list.
async function findAccount(email) {
  const wanted = normaliseEmail(email);
  if (!wanted) return null;
  if (store.findUserByEmail) {
    try {
      const row = await store.findUserByEmail(wanted);
      if (row) return row;
    } catch (err) {
      console.error('account lookup failed', err && err.message);
    }
  }
  const doc = await store.getJSON(USERS_PATH);
  const list = doc && Array.isArray(doc.users) ? doc.users : [];
  return list.find((u) => u && normaliseEmail(u.email) === wanted) || null;
}

async function findAccountById(id) {
  if (!id) return null;
  if (store.findUserById) {
    try {
      const row = await store.findUserById(id);
      if (row) return row;
    } catch (err) {
      console.error('account lookup by id failed', err && err.message);
    }
  }
  const doc = await store.getJSON(USERS_PATH);
  const list = doc && Array.isArray(doc.users) ? doc.users : [];
  return list.find((u) => u && u.id === id) || null;
}

async function readUsers() {
  const doc = await store.getJSON(USERS_PATH);
  const fromDoc = doc && Array.isArray(doc.users) ? doc.users : [];
  if (!store.listUsers) return { users: fromDoc };
  try {
    await migrateAccounts();
    const fromTable = await store.listUsers();
    const seen = new Set(fromTable.map((u) => normaliseEmail(u.email)));
    // The verifier hash lives in its own column, so carry it onto the merged
    // record rather than losing it for accounts read from the table.
    if (store.getRecoveryVerifier) {
      await Promise.all(fromTable.map(async (u) => {
        if (u.recoveryVerifierHash) return;
        try {
          const v = await store.getRecoveryVerifier(u.id);
          if (v) u.recoveryVerifierHash = v;
        } catch (err) { /* leave it missing */ }
      }));
    }
    const merged = fromTable.concat(fromDoc.filter((u) => u && !seen.has(normaliseEmail(u.email))));
    return { users: merged };
  } catch (err) {
    console.error('read users table failed', err && err.message);
    return { users: fromDoc };
  }
}

/* --------------------------------- routes -------------------------------- */

app.get('/api/health', async (req, res) => {
  try {
    if (store.ping) await store.ping();
    res.json({
      ok: true,
      store: store.backend,
      pooled: store.isPooled ? store.isPooled() : null,
      poolMax: store.poolMax || null,
    });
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

app.get('/api/me', async (req, res) => {
  const uid = await sessionUser(req);
  if (!uid) return res.status(401).json({ error: 'not signed in' });
  // One row for the account this session belongs to, not the whole user list
  // on every page load.
  try {
    const user = await findAccountById(uid);
    if (!user) {
      clearSession(res);
      return res.status(401).json({ error: 'not signed in' });
    }
    return res.json({
      email: user.email,
      createdAt: user.createdAt,
      // Whether a login reset is already set up, so the page does not offer to
      // do it twice.
      recoveryReset: Boolean(user.recoveryVerifierHash),
    });
  } catch (err) {
    console.error('read me failed', err && err.message);
    return res.status(503).json({ error: 'Could not check your account just now.' });
  }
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

    const ip = clientIp(req);
    if (await tooManySignups(ip)) return res.status(429).json({ error: 'Too many accounts from this connection. Try again later.' });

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
    if (store.createUser) {
      try {
        await store.createUser(user);
        created = true;
      } catch (err) {
        // A unique index on the email means a racing signup loses here.
        if (err && err.code === '23505') {
          return res.status(409).json({ error: 'There is already an account with that email. Sign in instead.' });
        }
        console.error('users table insert failed', err && err.message);
      }
    }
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
    await setSession(res, user.id);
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
    const ip = clientIp(req);
    if (await tooManyAttempts(ip)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });

    const user = await findAccount(email);
    const ok = user ? await checkPassword(password, user.passwordHash) : false;
    if (!ok) return res.status(401).json({ error: 'Email or password is wrong.' });

    if (needsRehash(user.passwordHash)) {
      // Move the record to the current cost on a good sign-in. A failure here
      // must never block the sign-in itself.
      try {
        const upgraded = await hashPassword(password);
        if (store.setPasswordHash) {
          try { await store.setPasswordHash(user.id, upgraded); } catch (err) { console.error('hash update in table failed', err && err.message); }
        }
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

    await setSession(res, user.id);
    return res.json({ email: user.email });
  } catch (err) {
    console.error('login failed', err && err.message);
    return res.status(500).json({ error: 'Could not sign in just now. Try again in a moment.' });
  }
});

/* ------------------------- login password reset --------------------------
 * The recovery key stays in the browser. The page derives a verifier from it
 * with a slow KDF and a salt we supply, and only that verifier is sent. What
 * the server keeps is a hash of the verifier, which can reset a login password
 * and nothing else: it has no path to the keyring, the ciphertext or the
 * passphrase.
 */

// A salt per email that is stable, needs no storage and cannot be used to ask
// whether an account exists: it is the same shape whether or not one does.
// The salt is stored on the account, so rotating any server secret cannot
// silently invalidate a reset she has already set up. For an address with no
// account, or one that has not enrolled yet, the answer is a stable value of
// the same shape, so the reply never says whether the account exists.
function fallbackSalt(email) {
  return crypto.createHmac('sha256', SESSION_SECRET)
    .update(`reset-salt:${normaliseEmail(email)}`)
    .digest('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 24);
}

app.get('/api/reset/salt', async (req, res) => {
  const email = normaliseEmail(req.query && req.query.email);
  if (!validEmail(email)) return res.status(400).json({ error: 'That email address does not look right.' });
  try {
    const user = await findAccount(email);
    if (user && store.getResetSalt) {
      const stored = await store.getResetSalt(user.id);
      if (stored) return res.json({ salt: stored });
    }
  } catch (err) { /* fall through to the stable value */ }
  return res.json({ salt: fallbackSalt(email) });
});

// Enrolling is only ever done by someone already signed in, who has just typed
// the recovery key in this browser.
app.put('/api/recovery-verifier', requireUser, async (req, res) => {
  try {
    const verifier = String((req.body && req.body.verifier) || '');
    if (verifier.length < 20 || verifier.length > 400) return res.status(400).json({ error: 'bad verifier' });
    const hash = await hashPassword(verifier);
    // The salt the browser used is the one stored, so the value the derivation
    // was made with is the value it is checked against, for good.
    const usedSalt = String((req.body && req.body.salt) || '');
    if (store.setResetSalt && /^[A-Za-z0-9]{8,64}$/.test(usedSalt)) {
      try { await store.setResetSalt(req.userId, usedSalt); } catch (err) { console.error('reset salt failed', err && err.message); }
    }
    if (store.setRecoveryVerifier) {
      await store.setRecoveryVerifier(req.userId, hash);
    } else {
      await store.updateJSON(USERS_PATH, (draft) => {
        if (!draft || !Array.isArray(draft.users)) return draft;
        const row = draft.users.find((u) => u.id === req.userId);
        if (row) row.recoveryVerifierHash = hash;
        return draft;
      });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('verifier save failed', err && err.message);
    return res.status(503).json({ error: 'Could not save that just now.' });
  }
});

// One answer for every failure, so the reply never says whether an account
// exists: a wrong key, an unknown email and an account that never enrolled all
// read the same.
const RESET_FAIL = 'That email and recovery key do not match an account.';

app.post('/api/reset', async (req, res) => {
  try {
    const email = normaliseEmail(req.body && req.body.email);
    const verifier = String((req.body && req.body.verifier) || '');
    const password = String((req.body && req.body.password) || '');
    const ip = clientIp(req);
    if (!(await limitHit(`reset:${ip}`, RESET_WINDOW_MS, RESET_MAX)).allowed) {
      return res.status(429).json({ error: 'Too many tries. Wait a few minutes and try again.' });
    }
    if (!validEmail(email) || verifier.length < 20) return res.status(400).json({ error: RESET_FAIL });
    if (password.length < 8) return res.status(400).json({ error: 'Use a password with at least 8 characters.' });
    if (password.length > 200) return res.status(400).json({ error: 'That password is too long.' });

    const user = await findAccount(email);
    let stored = user ? (user.recoveryVerifierHash || null) : null;
    if (user && !stored && store.getRecoveryVerifier) {
      try { stored = await store.getRecoveryVerifier(user.id); } catch (err) { stored = null; }
    }
    if (!user || !stored) {
      // Spend the same time as a real check so the answer cannot be timed.
      await hashPassword(verifier);
      return res.status(400).json({ error: RESET_FAIL });
    }
    const ok = await checkPassword(verifier, stored);
    if (!ok) return res.status(400).json({ error: RESET_FAIL });

    const fresh = await hashPassword(password);
    if (store.setPasswordHash) {
      try { await store.setPasswordHash(user.id, fresh); } catch (err) { console.error('reset write failed', err && err.message); }
    }
    await store.updateJSON(USERS_PATH, (draft) => {
      if (!draft || !Array.isArray(draft.users)) return draft;
      const row = draft.users.find((u) => u.id === user.id);
      if (row) row.passwordHash = fresh;
      return draft;
    });
    // A reset ends every session the account has, exactly like a logout.
    if (store.bumpTokenVersion) {
      try { await store.bumpTokenVersion(user.id); } catch (err) { console.error('reset revoke failed', err && err.message); }
      forgetTokenVersion(user.id);
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('reset failed', err && err.message);
    return res.status(503).json({ error: 'Could not reset that just now. Try again in a moment.' });
  }
});

app.post('/api/logout', async (req, res) => {
  // Clearing the cookie alone leaves a stolen copy working for a month. Raising
  // the account's token version ends every session it has, including that one.
  try {
    const uid = await sessionUser(req);
    if (uid && store.bumpTokenVersion) {
      await store.bumpTokenVersion(uid);
      forgetTokenVersion(uid);
    }
  } catch (err) {
    console.error('logout revoke failed', err && err.message);
  }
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
const HISTORY_MIN_GAP_MS = Number(process.env.HISTORY_MIN_GAP_MS || 2 * 60 * 1000);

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

async function keepVersion(userId, record, force) {
  if (!record || !record.ct || !record.updatedAt) return;
  try {
    const list = await readVersionIndex(userId);
    if (list.some((v) => v.savedAt === record.updatedAt)) return;
    // Snapshots are spaced out so ten of them cover a useful stretch of time
    // rather than ten seconds. The comparison is in both directions: the copy
    // being replaced is often NEWER than the newest snapshot, because the
    // current copy has moved on since the last one was taken, and that is
    // exactly the state worth keeping.
    // A restore always records the copy it replaces, spacing or not: undoing a
    // restore is the one thing she is most likely to want right after doing it.
    if (!force && list.length && Math.abs(list[0].savedAt - record.updatedAt) < HISTORY_MIN_GAP_MS) return;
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
    // A client that says which version it started from can be told the server
    // has moved on, instead of quietly overwriting a newer copy made on her
    // phone. A client that says nothing (an older tab) is let through, so the
    // guard can never leave her unable to save at all.
    //
    // The compare and the write happen inside one locked update, so two saves
    // arriving together cannot both pass the check and lose one of them.
    const baseNum = Number(base);
    let previous = null;
    let record = null;
    let staleAt = null;
    await store.updateJSON(sealedPath(req.userId), (current) => {
      if (current && current.updatedAt && Number.isFinite(baseNum) && baseNum !== current.updatedAt) {
        staleAt = current.updatedAt;
        return current;
      }
      previous = current;
      record = { v: 1, alg: 'AES-256-GCM', iv: sealed.iv, ct: sealed.ct, updatedAt: Date.now() };
      return record;
    });
    if (staleAt) {
      return res.status(409).json({
        error: 'This planner was changed somewhere else since this tab loaded it.',
        code: 'stale',
        savedAt: staleAt,
      });
    }
    if (previous && previous.ct) await keepVersion(req.userId, previous);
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
    // undoable, and it goes in even when it is inside the spacing window.
    if (current && current.ct) await keepVersion(req.userId, current, true);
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
  // The app itself is one page and its routes live after the hash, so a path
  // that looks like a file is a missing file, not a page. Answering it with
  // the app would tell a browser a stylesheet had loaded when it had not.
  const last = String(req.path || '').split('/').pop();
  if (last.includes('.')) return res.status(404).type('text').send('Not found');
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
  // Counters are deleted once their window has long passed, or the table grows
  // for ever. Once at start, then hourly for a host that stays up.
  if (store.pruneLimits) {
    const sweep = () => store.pruneLimits(24 * 60 * 60 * 1000).catch((err) => console.error('limit sweep failed', err && err.message));
    sweep();
    const timer = setInterval(sweep, 60 * 60 * 1000);
    if (timer.unref) timer.unref();
  }
  // Moving a database is a one-off job, run on purpose, never something that
  // fires on every process start. It only runs when it is asked for explicitly
  // and this process was told to do it.
  if (process.env.MIGRATE_FROM && process.env.MIGRATE_ONCE === '1' && store.migrateFrom) {
    store.migrateFrom(process.env.MIGRATE_FROM)
      .then((n) => console.log(`migration finished: ${n} documents`))
      .catch((err) => console.error('migration failed', err && err.message));
  } else if (process.env.MIGRATE_FROM) {
    console.warn('MIGRATE_FROM is set but MIGRATE_ONCE is not, so nothing was copied.');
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
