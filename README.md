# Planner

A digital planner for 2027 that runs in the browser. It's the paper planner I wanted: a year view, months, weeks and days, plus habits, journal, notes, a money tracker and a progress page. Everything you write is encrypted in the browser before it's saved.

**Live:** https://planner-app-kohl-tau.vercel.app

## What it does

- Year, month, week and day pages. Each day has what the day is for, three things that matter, a journal line, an evening line, habits, one good thing and a plain notes pad.
- Habits tab with a tick grid for the month, and archived habits.
- Journal tab with search across the journal line, the evening line and the plain notes.
- Templates you can add to a day, week or month (checklists, trackers and so on).
- Money tab with income, expenses, a running total, a graph and a calculator.
- Progress tab showing how the three-things and habit ticks are going.
- Notes tab, one free page.
- Saves by itself, no save button. Prints to PDF through the browser's print, laid out for A4.

## How the accounts work

You sign up with an email and a password. The first time you open the planner it asks for a passphrase, which is separate from the login password, and gives you a recovery key to write down.

The passphrase never leaves the browser. It's turned into a key with PBKDF2-SHA256 (310,000 rounds), and that key unlocks a data key, which encrypts the whole planner with AES-256-GCM. The server only ever stores the account, the key material and one locked blob. It cannot read the planner, and neither can anyone with the database.

If the passphrase and the recovery key are both lost, the writing can't be recovered by anyone. That's the trade for nobody else being able to read it.

## Running it locally

You need Node 18 or newer. No database needed for local work: it writes JSON files to a folder.

```bash
npm install
LOCAL_STORE_DIR=/tmp/planner-store PORT=3000 npm start
```

Then open http://localhost:3000.

With a database instead, set `DATABASE_URL` and drop `LOCAL_STORE_DIR`.

## Environment variables

Copy `.env.example` to `.env` and fill in what you need. In production you need at least the first three.

| variable | what it's for |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Without it the app uses a local folder. |
| `SESSION_SECRET` | Signs the sign-in cookie. Any long random string. |
| `NODE_ENV` | `production` marks the cookie Secure, so use it when the site is on https. |
| `PORT` | Port to listen on. The host usually sets this. |
| `LOCAL_STORE_DIR` | Use a folder instead of Postgres. Local development only. |
| `PG_POOL_MAX` | How many database connections to keep. 1 on a serverless host. |
| `PURGE_TEST_USERS` | `1` deletes any `@example.com` account when the app starts. |
| `PGSSL` | `require` or `disable`. Guessed from the database host otherwise. |
| `OWNER_EMAILS` | Comma separated. When set, only these emails can sign up. |
| `MIGRATE_FROM` | Copy every document from another database at start-up, once. |

Nothing secret is in this repo. `.env` is ignored.

## Stack

- Node and Express for the server, one `server.js` with the routes.
- Postgres for storage (Neon's free tier), one row per JSON document. `store-local.js` does the same thing on a folder for local work.
- Plain HTML, CSS and JavaScript in `public/`, no framework and no build step.
- Web Crypto in the browser for the encryption (`public/crypto.js`).
- Deployed on Vercel. It also runs on Render or anywhere that runs Node.

## Where things are

| file | what it is |
| --- | --- |
| `server.js` | the Express app: accounts, sessions, the JSON API, encryption endpoints |
| `api/index.js` | the entry Vercel calls; it just exports the same app |
| `store.js` | picks the storage backend |
| `store-pg.js` | Postgres store |
| `store-local.js` | the same on a local folder |
| `public/app.js` | the planner itself: pages, editing, autosave, search, print |
| `public/crypto.js` | key derivation and encryption in the browser |
| `public/styles.css` | all the styling, light and dark |

## What is not in this version

Reminders (the push notifications that said "open the planner" at a set time)
are not part of this version. The client UI, the sheet markup, the service
worker and the push half of the server have been removed rather than left
switched off, so there is no unreachable feature sitting in the build. Printing
is the browser's own print; there is no PDF library in the repo.
