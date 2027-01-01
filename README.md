# Planner

A 2027 digital planner that runs in a browser. It works on a Mac and on an
Android phone, and everything written in it is encrypted in the browser before
it is saved, so the server only ever holds a locked box.

Live at https://planner-neg9.onrender.com

## What it does

- Year page: twelve small calendars and the year's goals.
- Month page: the calendar, the month's focus, goals and notes.
- Week page: seven columns with a plan for each day and habit ticks.
- Day page: what the day is for, three things that matter, a journal line, how
  the evening went, the day's habits, one good thing, and a plain ruled notes
  pad of its own.
- Journal tab: every day's writing in one place, with search.
- Habits tab: a month grid of ticks per habit, with archived habits.
- Templates: pages of blocks (checklists, trackers, and so on) that can be added
  to a day, week or month.
- Money tab: what came in, what went out, a running total and a graph, plus a
  calculator.
- Progress tab: how the three-things and habit ticks are going over time.
- Notes tab: one free page.
- Everything saves by itself, there is no save button. It also prints to PDF
  through the browser's own print, laid out for A4.

## What it needs to run

- Node.js 18 or newer.
- A Postgres database. The live one uses Neon's free tier. Without a database
  the app falls back to a local folder, which is only meant for development.
- No build step. The browser files are plain HTML, CSS and JavaScript.

## Running it locally

```bash
npm install
cp .env.example .env        # fill in what you need, or leave it empty
LOCAL_STORE_DIR=/tmp/planner-store PORT=3000 npm start
```

With `LOCAL_STORE_DIR` set, no database is needed: documents are written as
JSON files in that folder. Open http://localhost:3000.

## Deploying

It runs as a Render web service on the free plan, built straight from this
repository.

1. Create a Render web service from this repository, branch `main`.
2. Build command `npm install`, start command `npm start`.
3. Health check path `/api/health`.
4. Add the environment variables from `.env.example`, at least
   `DATABASE_URL`, `SESSION_SECRET` and `NODE_ENV=production`.

Render's free instances sleep after fifteen minutes without traffic and take
about a minute to wake, so the first page load of the day is slow. That is the
plan, not a fault.

## Environment

| variable | needed | meaning |
| --- | --- | --- |
| `DATABASE_URL` | yes in production | Postgres connection string. Without it the app uses a local folder. |
| `SESSION_SECRET` | yes in production | Signs the sign-in cookie. Any long random string. |
| `NODE_ENV` | yes in production | Set to `production` so the cookie is marked Secure. |
| `PORT` | no | Port to listen on. Render sets it. |
| `LOCAL_STORE_DIR` | no | Use a local folder instead of Postgres (development). |
| `PURGE_TEST_USERS` | no | `1` deletes any `@example.com` account when the app starts. |
| `PGSSL` | no | `require` or `disable`. Guessed from the database host otherwise. |
| `PG_POOL_MAX` | no | Postgres pool size, default 5. |
| `OWNER_EMAILS` | no | Comma separated. When set, the create-account tab is hidden. |
| `MIGRATE_FROM` | no | Copy every document from another database at start-up, once. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | no | Only for the reminder push feature, which is switched off in the app. |
| `PUSH_TICK_KEY`, `PUSH_WORKER_URL` | no | Same feature: the outside scheduler's key and address. |

Nothing secret belongs in the repository. `.env` is ignored; `.env.example`
lists the names with empty values.

## How the writing is kept

Signing up creates an account (email and password, password hashed with scrypt).
The first time the planner is opened it asks for a passphrase, separate from the
login password, and that passphrase never leaves the browser:

- `passphrase` -> PBKDF2-SHA256, 310,000 rounds -> a key that unwraps the data key
- a random recovery key unwraps the same data key, so a forgotten passphrase is
  not a lost planner
- the data key encrypts the whole planner with AES-256-GCM

The server stores the account, a keyring (salt plus the data key wrapped twice)
and one sealed document per account. It cannot read the planner, and neither can
anyone with the database. If the passphrase and the recovery key are both lost,
the writing cannot be recovered by anyone.

## Where the code is

| file | what it is |
| --- | --- |
| `server.js` | Express app: accounts, signed cookie sessions, the JSON API, encryption endpoints |
| `store.js` | picks the storage backend |
| `store-pg.js` | Postgres document store, one row per document |
| `store-local.js` | the same interface on a local folder, for development |
| `public/app.js` | the planner: pages, editing, autosave, search, print |
| `public/crypto.js` | key derivation, wrapping and encryption in the browser |
| `public/planner-pdf.js` | builds the A4 pages for printing |
| `public/styles.css` | all of the styling, light and dark |
| `public/sw.js` | service worker for the reminder feature, which is switched off |

## Not in here on purpose

No analytics, no third-party scripts, no fonts or assets from a CDN, no build
step. The page loads only its own files.
