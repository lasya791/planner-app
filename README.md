# Planner

A calm, paper-like digital planner that runs in any browser. Sign in on any device and everything you wrote comes back where you left it.

## What it does

- Year page with 12 mini calendars and a list of goals for the year.
- Month pages: calendar, the month's focus, month goals, month notes.
- Week spread: seven columns, one per day, plus habit ticks.
- Day page: three things for today, a lined notes page, habits, one good thing.
- Habits tab: a month grid of ticks per habit.
- Notes tab: one free page.
- Everything saves by itself. No save button.

## How it is built

- `server.js` - Express app: email/password accounts, signed cookie sessions, JSON API.
- `store.js` - JSON document store. In production it writes to a private GitHub repository (`GITHUB_TOKEN`), so the data outlives the free hosting tier. Locally it writes to a folder.
- `public/` - the planner itself: plain HTML, CSS and JavaScript, no build step.

## Running locally

```bash
npm install
LOCAL_STORE_DIR=/tmp/planner-store PORT=3000 npm start
```

## Environment

| variable | meaning |
| --- | --- |
| `GITHUB_TOKEN` | token with contents read/write on the data repo |
| `GITHUB_OWNER` / `GITHUB_REPO` | data repo, default `lasya791/planner-data` |
| `SESSION_SECRET` | secret used to sign session cookies |
| `PORT` | port to listen on (Render sets this) |
| `LOCAL_STORE_DIR` | use a local folder instead of GitHub (development) |
