'use strict';

/* ------------------------------- constants ------------------------------- */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const DOW_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DOW_LETTER = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

const els = {
  auth: document.getElementById('auth'),
  lock: document.getElementById('lock'),
  rekey: document.getElementById('rekey'),
  setup: document.getElementById('setup'),
  app: document.getElementById('app'),
  view: document.getElementById('view'),
  tabs: document.getElementById('tabs'),
  save: document.getElementById('save-state'),
  banner: document.getElementById('banner'),
  brandYear: document.getElementById('brand-year'),
  accountBtn: document.getElementById('account-btn'),
  accountMenu: document.getElementById('account-menu'),
  accountEmail: document.getElementById('account-email'),
};

const pickerEls = {
  sheet: document.getElementById('picker'),
  title: document.getElementById('picker-title'),
  body: document.getElementById('picker-body'),
  close: document.getElementById('picker-close'),
};

const state = {
  email: null,
  doc: null,
  dek: null,
  dekRaw: null,
  keyring: null,
  sealed: null,
  legacyPlaintext: false,
  // The savedAt of the copy this tab started from. Sent with every save so the
  // server can say "someone else saved since then" instead of overwriting it.
  baseSavedAt: 0,
  // How much there was when this tab opened, so a save that would wipe the
  // planner down to nothing asks first instead of quietly replacing it.
  baselineSize: 0,
  shrinkOk: false,
  bannerKind: null,
  recoveryText: null,
  view: 'day',
  cursor: new Date(),
  dirty: false,
  inflight: false,
  saveTimer: null,
  retryTimer: null,
  picker: null,
  keepTabScroll: false,
  moneyMode: 'list',
};

/* --------------------------------- dates --------------------------------- */

function pad(n) { return String(n).padStart(2, '0'); }
function dkey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function mkey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
function fromKey(k) {
  const parts = String(k || '').split('-').map(Number);
  return new Date(parts[0] || new Date().getFullYear(), (parts[1] || 1) - 1, parts[2] || 1);
}
function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}
function addMonths(d, n) { return new Date(d.getFullYear(), d.getMonth() + n, 1); }
function startOfWeek(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (x.getDay() + 6) % 7;
  x.setDate(x.getDate() - dow);
  return x;
}
function daysInMonth(y, m) { return new Date(y, m + 1, 0).getDate(); }
function todayKey() { return dkey(new Date()); }
function dayOfYear(d) {
  const start = new Date(d.getFullYear(), 0, 1);
  return Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - start) / 86400000) + 1;
}
function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}
function daysInYear(year) {
  return isLeapYear(year) ? 366 : 365;
}

// She does not want week numbers anywhere in the planner, so nothing here
// counts weeks: a week is named by the dates it holds.

/* -------------------------------- helpers -------------------------------- */

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getPath(obj, path) {
  const parts = String(path).split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

function setPath(obj, path, value) {
  const parts = String(path).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const k = parts[i];
    if (cur[k] == null || typeof cur[k] !== 'object') {
      cur[k] = /^\d+$/.test(parts[i + 1]) ? [] : {};
    }
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function deletePath(path) {
  const parts = String(path).split('.');
  const idx = Number(parts.pop());
  const parent = getPath(state.doc, parts.join('.'));
  if (Array.isArray(parent) && Number.isInteger(idx)) parent.splice(idx, 1);
}

// After a goal moves, add or delete, the rows still standing keep their places
// but their positions in the document shift. This renumbers them in place so a
// drop or a delete never has to rebuild the page.
function renumberGoals(path) {
  const rows = [...els.view.querySelectorAll('.goal')].filter((el) => el.getAttribute('data-goal-list') === path);
  rows.forEach((el, i) => {
    el.setAttribute('data-goal-index', String(i));
    const box = el.querySelector('input[data-check]');
    if (box) box.setAttribute('data-check', `${path}.${i}.done`);
    const text = el.querySelector('textarea[data-bind]');
    if (text) text.setAttribute('data-bind', `${path}.${i}.text`);
    const del = el.querySelector('[data-del]');
    if (del) del.setAttribute('data-del', `${path}.${i}`);
  });
}

// Moves one row inside a list and keeps her new order.
function moveInList(path, from, to) {
  const list = getPath(state.doc, path);
  if (!Array.isArray(list)) return;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return;
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  touch();
  route();
}

function newId() { return Math.random().toString(36).slice(2, 9); }

function remember(key, value) {
  try { localStorage.setItem(`planner:last:${key}`, value); } catch (err) { /* private mode */ }
}

function recall(key) {
  try { return localStorage.getItem(`planner:last:${key}`) || ''; } catch (err) { return ''; }
}

/* ---------------------------------- doc ---------------------------------- */

function normaliseDoc(doc) {
  const d = doc && typeof doc === 'object' ? doc : {};
  // Year-level content belongs to one year. Goals used to be a single list for
  // the whole planner, so anything written before this belongs to 2027, the
  // year the planner was made for.
  if (!d.years || typeof d.years !== 'object' || Array.isArray(d.years)) d.years = {};
  if (Array.isArray(d.yearGoals) && d.yearGoals.length) {
    const carry = '2027';
    if (!d.years[carry] || typeof d.years[carry] !== 'object') d.years[carry] = { goals: [] };
    if (!Array.isArray(d.years[carry].goals)) d.years[carry].goals = [];
    d.years[carry].goals = d.yearGoals.concat(d.years[carry].goals);
  }
  delete d.yearGoals;
  Object.keys(d.years).forEach((k) => {
    const yv = d.years[k];
    if (!yv || typeof yv !== 'object' || Array.isArray(yv)) d.years[k] = { goals: [] };
    else if (!Array.isArray(d.years[k].goals)) d.years[k].goals = [];
  });
  if (!d.months || typeof d.months !== 'object') d.months = {};
  if (!d.days || typeof d.days !== 'object') d.days = {};
  if (!Array.isArray(d.habits)) d.habits = [];
  if (!d.weeks || typeof d.weeks !== 'object') d.weeks = {};
  // One record per day of how much of that day got done. Written as she ticks,
  // so a past day keeps the number it had instead of being recomputed from
  // whatever the day looks like today.
  if (!d.progress || typeof d.progress !== 'object' || Array.isArray(d.progress)) d.progress = {};
  if (typeof d.notes !== 'string') d.notes = '';
  if (!d.finance || typeof d.finance !== 'object') d.finance = {};
  repairFinance(d);
  d.habits.forEach((h) => {
    if (!h.id) h.id = newId();
    if (!h.checks || typeof h.checks !== 'object') h.checks = {};
  });
  assignHabitColours(d);
  return d;
}

function ensureYear(key) {
  if (!state.doc.years) state.doc.years = {};
  if (!state.doc.years[key] || typeof state.doc.years[key] !== 'object') state.doc.years[key] = { goals: [] };
  const yv = state.doc.years[key];
  if (!Array.isArray(yv.goals)) yv.goals = [];
  return yv;
}

function ensureMonth(key) {
  if (!state.doc.months[key]) state.doc.months[key] = { focus: '', goals: [], notes: '' };
  const m = state.doc.months[key];
  if (!Array.isArray(m.goals)) m.goals = [];
  return m;
}

function ensureDay(key) {
  // New days carry no `notes` field at all: the journal is where writing goes.
  if (!state.doc.days[key]) state.doc.days[key] = { plan: '', top: [], gratitude: '' };
  const d = state.doc.days[key];
  if (!Array.isArray(d.top)) d.top = [];
  // She decides how many things a day holds. The first time a day is opened it
  // starts with three empty rows; nothing is ever padded back to three after that.
  if (!d.top.length && !d.topSeeded) {
    d.topSeeded = true;
    d.top.push({ text: '', done: false }, { text: '', done: false }, { text: '', done: false });
  }
  if (typeof d.plan !== 'string') d.plan = '';
  if (typeof d.notes !== 'string') d.notes = '';
  // A plain ruled pad of her own on this day, kept apart from the day's Notes.
  if (typeof d.pad !== 'string') d.pad = '';
  if (typeof d.gratitude !== 'string') d.gratitude = '';
  if (!Array.isArray(d.blocks)) d.blocks = [];
  if (!d.journal || typeof d.journal !== 'object') d.journal = { text: '', mood: '' };
  if (typeof d.journal.text !== 'string') d.journal.text = '';
  if (typeof d.journal.mood !== 'string') d.journal.mood = '';
  if (typeof d.evening !== 'string') d.evening = '';
  // Days written before the journal existed kept their words in `notes`. Those
  // are moved across and the old field is cleared, so the same paragraph cannot
  // print under both headings.
  if (!d.journal.text.trim() && (d.notes || '').trim()) {
    d.journal.text = d.notes;
    d.notes = '';
  }
  return d;
}

// A tick has to be readable on whatever ink the habit wears: cream on a dark
// ink, near-black on a light one, whichever wins on contrast.
function tickInk(ink) {
  const hex = String(ink || '').replace('#', '');
  if (hex.length !== 6) return '#fdf6ea';
  const channel = (i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  const onCream = 1.05 / (lum + 0.05);
  const onDark = (lum + 0.05) / 0.05;
  return onCream >= onDark ? '#fdf6ea' : '#1d1611';
}

function habits() { return state.doc.habits; }
function archivedHabits() { return Array.isArray(state.doc.habitsArchived) ? state.doc.habitsArchived : []; }

// A deleted habit keeps its ticks, so it keeps its line on the graphs: those
// days happened. It is labelled with the last name it had, plus "(archived)",
// so nothing on a chart is anonymous and nothing looks live when it is not.
function chartHabits() {
  const live = habits();
  const past = archivedHabits()
    .filter((h) => h.checks && Object.keys(h.checks).length)
    .map((h) => ({ ...h, archived: true, name: `${h.name} (kept)` }));
  return live.concat(past);
}



/* -------------------------------- journal --------------------------------- */

const PROMPTS = [
  'What is one thing you want to remember about today?',
  'What took up the most space in your head today?',
  'What did you do today that your future self will thank you for?',
  'Who did you talk to today, and what stayed with you?',
  'What felt hard today, and what made it slightly easier?',
  'What are you looking forward to tomorrow?',
  'What did you learn today, even a small thing?',
  'Where did your energy go today?',
  'What would you tell a friend who had your day?',
  'What is one thing you are proud of from today?',
  'What did you avoid today, and why?',
  'What made you laugh today?',
  'What is one thing you want to let go of?',
  'What did today teach you about what you want?',
  'What was the quietest moment of your day?',
  'If today had a title, what would it be?',
  'What is one thing you would do differently?',
  'What did you notice today that you usually miss?',
  'What are you carrying into tomorrow?',
  'What did you say yes to today, and what did you say no to?',
  'What is one small thing that went right?',
  'What do you want more of next week?',
  'What is on your mind right now, before sleep?',
  'What is something you are quietly looking forward to?',
];

const MOODS = [['low', 'Low'], ['flat', 'Flat'], ['okay', 'Okay'], ['good', 'Good'], ['great', 'Great']];

function journalPrompt(dateKey) {
  const d = fromKey(dateKey);
  const index = (dayOfYear(d) + d.getFullYear()) % PROMPTS.length;
  return PROMPTS[index];
}

function journalEntries() {
  const out = [];
  Object.keys(state.doc.days).forEach((k) => {
    const day = state.doc.days[k] || {};
    const j = day.journal || {};
    const text = (j.text || '').trim();
    const evening = (day.evening || '').trim();
    if (!text && !evening) return;
    out.push({ k, text, evening, mood: j.mood || '' });
  });
  out.sort((a, b) => (a.k < b.k ? 1 : -1));
  return out;
}

// A day counts as written if either the journal line or the evening line has
// words in it, which is how the entry list already counts them. Today only
// counts once it has words, so a morning does not read as a broken run.
function dayWritten(key) {
  const day = state.doc.days && state.doc.days[key];
  if (!day) return false;
  const text = day.journal && day.journal.text ? String(day.journal.text).trim() : '';
  const evening = day.evening ? String(day.evening).trim() : '';
  return Boolean(text || evening);
}

function journalStreak() {
  let count = 0;
  let cursor = new Date();
  if (!dayWritten(dkey(cursor))) cursor = addDays(cursor, -1);
  for (;;) {
    if (!dayWritten(dkey(cursor))) break;
    count += 1;
    cursor = addDays(cursor, -1);
    if (count > 2000) break;
  }
  return count;
}

/* ------------------------------- templates -------------------------------- */

const TEMPLATES = [
  {
    id: 'daily',
    name: 'Daily page',
    where: 'day',
    blurb: 'The whole day on one page: what it is for, three things that matter, and how it went.',
    fields: [
      { key: 'intention', label: 'Today is about', type: 'text', placeholder: 'one sentence' },
      { key: 'wentwell', label: 'What went well', type: 'area' },
      { key: 'change', label: 'What I would change', type: 'area' },
      { key: 'tomorrow', label: 'Tomorrow starts with', type: 'text' },
    ],
  },
  {
    id: 'weekly',
    name: 'Weekly review',
    where: 'week',
    blurb: 'Ten quiet minutes to close the week and set up the next one.',
    fields: [
      { key: 'wins', label: 'Three wins this week', type: 'area', placeholder: '1. ' },
      { key: 'worked', label: 'What worked', type: 'area' },
      { key: 'didnt', label: 'What did not', type: 'area' },
      { key: 'differently', label: 'One thing to do differently', type: 'text' },
      { key: 'focus', label: 'Next week is about', type: 'text' },
      { key: 'energy', label: 'Energy: what gave it, what took it', type: 'area' },
    ],
  },
  {
    id: 'monthly',
    name: 'Monthly review',
    where: 'month',
    blurb: 'Look back at the month before you plan the next one.',
    fields: [
      { key: 'wins', label: 'Wins worth remembering', type: 'area' },
      { key: 'drained', label: 'What drained me', type: 'area' },
      { key: 'learned', label: 'What I learned', type: 'area' },
      { key: 'habits', label: 'Habits that helped', type: 'area' },
      { key: 'focus', label: 'Next month is about', type: 'text' },
    ],
  },
  {
    id: 'goals',
    name: 'Goal setting',
    where: 'month',
    blurb: 'One goal, broken down until the first step is obvious.',
    fields: [
      { key: 'goal', label: 'The goal', type: 'text' },
      { key: 'why', label: 'Why it matters', type: 'area' },
      { key: 'first', label: 'First small step', type: 'text' },
      { key: 'when', label: 'Done by', type: 'text', placeholder: 'a date' },
      { key: 'obstacle', label: 'What could get in the way, and the plan', type: 'area' },
      { key: 'know', label: 'How I will know it is done', type: 'area' },
    ],
  },
  {
    id: 'habits',
    name: 'Habit tracker',
    where: 'week',
    // Retired from the catalogue: the Habits tab already does this. It stays in
    // the list so a page she already made from it still renders.
    retired: true,
    blurb: 'A week of ticks for the habits you are building, and an honest look at what got in the way.',
    fields: [
      { key: 'rows', label: '', type: 'rows', columns: [
        { label: 'Habit', type: 'text', width: '2.4fr' },
        { label: 'M', type: 'check' }, { label: 'T', type: 'check' }, { label: 'W', type: 'check' },
        { label: 'T', type: 'check' }, { label: 'F', type: 'check' }, { label: 'S', type: 'check' },
        { label: 'S', type: 'check' },
      ] },
      { key: 'stuck', label: 'What made them stick', type: 'area' },
      { key: 'slipped', label: 'What got in the way', type: 'area' },
    ],
  },
  {
    id: 'study',
    name: 'Study and assignment tracker',
    where: 'day',
    blurb: 'Every piece of work, its subject, when it is due, and whether it is actually done.',
    fields: [
      { key: 'rows', label: '', type: 'rows', columns: [
        { label: 'Assignment', type: 'text', width: '2.4fr' },
        { label: 'Subject', type: 'text' },
        { label: 'Due', type: 'text', width: '0.9fr' },
        { label: 'Done', type: 'check' },
      ] },
      { key: 'plan', label: 'Study plan for today', type: 'area', placeholder: 'What, in what order, for how long' },
    ],
  },
];

function blockStore(where, key) {
  if (where === 'day') return ensureDay(key);
  if (where === 'week') {
    if (!state.doc.weeks[key]) state.doc.weeks[key] = {};
    const w = state.doc.weeks[key];
    if (!Array.isArray(w.blocks)) w.blocks = [];
    return w;
  }
  const m = ensureMonth(key);
  if (!Array.isArray(m.blocks)) m.blocks = [];
  return m;
}

function blocksBase(where, key) {
  if (where === 'day') return `days.${key}.blocks`;
  if (where === 'week') return `weeks.${key}.blocks`;
  return `months.${key}.blocks`;
}

function insertBlock(templateId, where, key) {
  const tpl = TEMPLATES.find((t) => t.id === templateId);
  if (!tpl) return;
  const store = blockStore(where, key);
  const fields = {};
  tpl.fields.forEach((f) => {
    if (f.type === 'rows') fields[f.key] = Array.from({ length: 3 }, () => f.columns.map(() => ''));
    else if (f.type === 'check') fields[f.key] = false;
    else fields[f.key] = '';
  });
  store.blocks.push({ id: newId(), t: tpl.id, title: tpl.name, fields });
  touch();
}

function blockHTML(block, basePath, index) {
  const tpl = TEMPLATES.find((t) => t.id === block.t);
  if (!tpl) return '';
  const p = `${basePath}.${index}`;
  const fields = tpl.fields.map((f) => {
    const fieldPath = `${p}.fields.${f.key}`;
    const value = block.fields ? block.fields[f.key] : '';
    if (f.type === 'area') {
      return `<div class="bfield">
        ${f.label ? `<span>${esc(f.label)}</span>` : ''}
        <textarea class="lined small block-area" data-bind="${fieldPath}" placeholder="${esc(f.placeholder || '')}">${esc(value || '')}</textarea>
      </div>`;
    }
    if (f.type === 'rows') {
      const rows = Array.isArray(value) ? value : [];
      const cols = f.columns.map((c) => c.width || '1fr').join(' ');
      const head = f.columns.map((c) => `<span>${esc(c.label)}</span>`).join('');
      const body = rows.map((row, ri) => {
        const cells = f.columns.map((c, ci) => (c.type === 'check'
          ? `<input type="checkbox" data-bind="${fieldPath}.${ri}.${ci}" ${row && row[ci] ? 'checked' : ''} aria-label="${esc(c.label)}">`
          : `<textarea class="grow tpl-cell" rows="1" data-bind="${fieldPath}.${ri}.${ci}" placeholder="${esc(c.placeholder || '')}">${esc(row ? row[ci] : '')}</textarea>`)).join('');
        return `<div class="tpl-row" style="grid-template-columns:${cols} 22px">${cells}<button class="del" data-del-row="${fieldPath}.${ri}" title="Remove row">×</button></div>`;
      }).join('');
      return `<div class="bfield">
        ${f.label ? `<span>${esc(f.label)}</span>` : ''}
        <div class="tpl-rows">
          <div class="tpl-row tpl-head" style="grid-template-columns:${cols} 22px">${head}<span></span></div>
          ${body}
        </div>
        <button class="mini-btn" data-add-row="${fieldPath}">Add row</button>
      </div>`;
    }
    return `<div class="bfield">
      ${f.label ? `<span>${esc(f.label)}</span>` : ''}
      <textarea class="grow single-line" rows="1" data-bind="${fieldPath}" placeholder="${esc(f.placeholder || '')}">${esc(value || '')}</textarea>
    </div>`;
  }).join('');

  return `<section class="card block">
    <div class="block-head">
      <h3 class="card-title">${esc(block.title || tpl.name)}</h3>
      <button class="del block-del" data-del-block="${p}" title="Remove this page">×</button>
    </div>
    ${fields}
  </section>`;
}

function blocksSection(where, key) {
  const store = blockStore(where, key);
  const base = blocksBase(where, key);
  const list = Array.isArray(store.blocks) ? store.blocks : [];
  const label = where === 'day' ? 'day' : where === 'week' ? 'week' : 'month';
  return `<div class="blocks">
    ${list.map((b, i) => blockHTML(b, base, i)).join('')}
    <button class="add-page" data-open-picker="${where}" data-key="${key}">+ Add a template page to this ${label}</button>
  </div>`;
}

function renderTemplates() {
  const cards = TEMPLATES.filter((t) => !t.retired).map((t) => {
    const targetKey = t.where === 'day' ? todayKey()
      : t.where === 'week' ? dkey(startOfWeek(new Date())) : mkey(new Date());
    const whereLabel = t.where === 'day' ? 'today' : t.where === 'week' ? 'this week' : 'this month';
    const prompts = t.fields.filter((f) => f.label).map((f) => f.label);
    return `<section class="card tpl-card">
      <h3 class="card-title">${esc(t.name)}</h3>
      <p class="tpl-blurb">${esc(t.blurb)}</p>
      <ul class="tpl-prompts">${prompts.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    </section>`;
  }).join('');

  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Templates</h2>
        <p class="page-sub">Pages you can drop into any day, week or month</p>
      </div>
    </div>
    <div class="tpl-grid">${cards}</div>
    <p class="empty-hint">These are the pages you can add. To use one, open a day, week or month and press "Add a template page". Each page you add is yours to fill in and keeps its own answers. The pages themselves are fixed, so there is nothing here to edit.</p>`;
}

function dayHasContent(key) {
  const d = state.doc.days[key];
  if (d) {
    if ((d.notes || '').trim() || (d.plan || '').trim() || (d.gratitude || '').trim() || (d.pad || '').trim()) return true;
    if (d.journal && (d.journal.text || '').trim()) return true;
    if ((d.evening || '').trim()) return true;
    if (Array.isArray(d.top) && d.top.some((t) => t && (t.text || '').trim())) return true;
  }
  return state.doc.habits.some((h) => h.checks && h.checks[key]);
}

function dayPreview(key) {
  const d = state.doc.days[key];
  if (!d) return '';
  return (d.plan || '').trim() || (d.notes || '').trim();
}

/* --------------------------------- saving -------------------------------- */

function setSave(mode) {
  els.save.dataset.state = mode;
  els.save.textContent = mode === 'saved' ? 'Saved'
    : mode === 'saving' ? 'Saving…'
      : 'Not saved, retrying';
}

function mirror() {
  if (state.dek) {
    try { localStorage.removeItem('planner:doc'); } catch (err) { /* nothing cached */ }
    return;
  }
  try {
    localStorage.setItem('planner:doc', JSON.stringify({ email: state.email, at: Date.now(), doc: state.doc }));
  } catch (err) { /* storage full or blocked - the server copy still has it */ }
}

function readMirror() {
  try {
    const raw = localStorage.getItem('planner:doc');
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.doc ? parsed : null;
  } catch (err) { return null; }
}

// A change that has not reached the server yet, kept on this device so a lost
// connection or a closed tab cannot lose it. It is stored the same way it is
// sent: encrypted with the key that only her passphrase opens, never readable.
function pendingKey() { return 'planner:pending'; }

function savePending(sealed) {
  if (!sealed) return;
  try {
    localStorage.setItem(pendingKey(), JSON.stringify({ email: state.email, at: Date.now(), sealed }));
  } catch (err) { /* storage full or blocked: the in-memory copy still exists */ }
}

function readPending() {
  try {
    const raw = localStorage.getItem(pendingKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.sealed ? parsed : null;
  } catch (err) { return null; }
}

function clearPending() {
  try { localStorage.removeItem(pendingKey()); } catch (err) { /* nothing cached */ }
}

function touch() {
  state.dirty = true;
  setSave('saving');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => flush(), 700);
}

async function flush(keepalive) {
  clearTimeout(state.saveTimer);
  if (!state.dirty || state.inflight || !state.doc) return;
  // One guard against the worst loss there is: an empty planner that looks
  // saved. If almost everything has vanished since this tab opened, ask before
  // sending, because the server copy is about to be replaced.
  const docLen = JSON.stringify(state.doc).length;
  const emptied = state.baselineSize > 8000 && docLooksEmpty(state.doc);
  if (state.dek && !state.shrinkOk && (emptied || (state.baselineSize > 8000 && docLen < state.baselineSize * 0.25))) {
    state.paused = true;
    setSave('error');
    const goOn = window.confirm('This would replace almost everything in your planner with an almost empty one.\n\nIf that is not what you meant, choose Cancel: nothing will be saved and the planner on the server stays as it is.\n\nSave it anyway?');
    if (!goOn) {
      showBannerAction('Not saved: this copy is almost empty compared with the planner on the server, so it was left alone. Reload to bring the full copy back.', 'Reload', () => { location.reload(); });
      return;
    }
    state.shrinkOk = true;
    state.paused = false;
  }
  state.inflight = true;
  setSave('saving');
  let sealedBody = null;
  try {
    const body = state.dek
      ? { sealed: await cryptoLib().encryptDoc(state.dek, state.doc), baseSavedAt: state.baseSavedAt || 0 }
      : { doc: state.doc };
    sealedBody = state.dek ? body.sealed : null;
    const res = await fetch(state.dek ? '/api/sealed' : '/api/doc', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      keepalive: Boolean(keepalive),
      body: JSON.stringify(body),
    });
    if (res.status === 409 && state.dek) {
      // Another tab or another device saved after this one loaded. Nothing is
      // overwritten and nothing is thrown away: she picks which copy wins.
      const info = await res.json().catch(() => null);
      if (info && info.code === 'stale') {
        state.paused = true;
        setSave('error');
        savePending(sealedBody);
        conflictBanner(info.savedAt);
        return;
      }
    }
    if (!res.ok) {
      const failed = new Error('save failed');
      failed.status = res.status;
      throw failed;
    }
    const answer = await res.json().catch(() => null);
    if (answer && answer.savedAt) state.baseSavedAt = answer.savedAt;
    state.dirty = false;
    state.paused = false;
    state.baselineSize = Math.max(state.baselineSize, docLen);
    if (state.dek) clearPending();
    setSave('saved');
    if (state.bannerKind === 'toolarge') { state.bannerKind = null; hideBanner(); }
    mirror();
    try { localStorage.setItem('planner:saved', String(Date.now())); } catch (err) { /* private mode */ }
  } catch (err) {
    // A change that never reached the server is kept on this device, encrypted,
    // so a dropped connection or a closed tab cannot lose it. A change that is
    // on its way is not written again on every keystroke.
    if (sealedBody) savePending(sealedBody);
    setSave('error');
    clearTimeout(state.retryTimer);
    const status = err && err.status;
    if (status === 401) {
      // The session ended under her. Retrying cannot work, and a silent loop
      // would lose the change, so say it and offer the way back in.
      state.paused = true;
      showBannerAction('You were signed out, so your last change is not saved. Sign in again and it will be.', 'Sign in again', () => { state.paused = false; leaveAccount(); });
      return;
    }
    if (status === 413) {
      state.paused = true;
      state.bannerKind = 'toolarge';
      showBannerAction('That change is too large to save. Nothing was lost that was already saved, but the newest change did not go in.', 'Dismiss', () => { state.paused = false; state.bannerKind = null; hideBanner(); });
      return;
    }
    state.retryTimer = setTimeout(() => flush(), 4000);
  } finally {
    state.inflight = false;
    if (state.dirty && !state.paused) {
      clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(() => flush(), 700);
    }
  }
}

/* ---------------------------------- api ---------------------------------- */

async function api(method, url, body, opts) {
  // A request that never comes back must not leave a button dead: every call
  // gives up after a fixed time and says so, and auth waits longer because a
  // free instance can take half a minute to wake up.
  const ms = (opts && opts.timeoutMs) || 25000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      credentials: 'same-origin',
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.name === 'TypeError')) {
      throw new Error('The server did not answer in time. Check your connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch (err) { data = null; }
  if (!res.ok) {
    const error = new Error((data && data.error) || 'Something went wrong.');
    error.status = res.status;
    throw error;
  }
  return data;
}

/* ---------------------------------- auth --------------------------------- */

let authMode = 'login';

function bindAuth() {
  document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      authMode = btn.dataset.authMode;
      document.querySelectorAll('[data-auth-mode]').forEach((b) => b.classList.toggle('is-on', b === btn));
      const pw = document.getElementById('auth-password');
      pw.autocomplete = authMode === 'signup' ? 'new-password' : 'current-password';
      document.getElementById('auth-submit').textContent = authMode === 'signup' ? 'Create account' : 'Sign in';
      document.getElementById('auth-error').hidden = true;
    });
  });
  document.getElementById('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('auth-email').value.trim();
    const password = document.getElementById('auth-password').value;
    const errorEl = document.getElementById('auth-error');
    const submit = document.getElementById('auth-submit');
    errorEl.hidden = true;
    if (!email) {
      errorEl.textContent = 'Type your email address.';
      errorEl.hidden = false;
      return;
    }
    if (!password) {
      errorEl.textContent = 'Type your password.';
      errorEl.hidden = false;
      return;
    }
    if (authMode === 'signup' && password.length < 8) {
      errorEl.textContent = 'Use a password with at least 8 characters.';
      errorEl.hidden = false;
      return;
    }
    submit.disabled = true;
    submit.textContent = authMode === 'signup' ? 'Creating…' : 'Signing in…';
    try {
      await api('POST', authMode === 'signup' ? '/api/signup' : '/api/login', { email, password }, { timeoutMs: 60000 });
      state.email = email.toLowerCase();
      document.getElementById('auth-password').value = '';
      await openPlanner();
    } catch (err) {
      errorEl.textContent = (err && err.message) || 'Something went wrong. Try again.';
      errorEl.hidden = false;
    } finally {
      // Whatever happened, the button comes back.
      submit.disabled = false;
      submit.textContent = authMode === 'signup' ? 'Create account' : 'Sign in';
    }
  });
}

function showAuth() {
  els.app.classList.add('hidden');
  if (els.lock) els.lock.classList.add('hidden');
  if (els.setup) els.setup.classList.add('hidden');
  els.auth.classList.remove('hidden');
  // Always arrive on the sign-in side. Landing on "Create account" after a
  // sign-out means her own email comes back as "there is already an account",
  // which reads like a broken account instead of a wrong tab.
  authMode = 'login';
  document.querySelectorAll('[data-auth-mode]').forEach((b) => b.classList.toggle('is-on', b.dataset.authMode === 'login'));
  const pw = document.getElementById('auth-password');
  if (pw) pw.autocomplete = 'current-password';
  const submit = document.getElementById('auth-submit');
  if (submit) submit.textContent = 'Sign in';
  const errorEl = document.getElementById('auth-error');
  if (errorEl) { errorEl.hidden = true; errorEl.textContent = ''; }
}

function showBanner(text) {
  els.banner.textContent = text;
  els.banner.classList.remove('hidden');
}
function hideBanner() { els.banner.classList.add('hidden'); }
function showBannerAction(text, label, action) {
  els.banner.textContent = '';
  const span = document.createElement('span');
  span.textContent = text;
  els.banner.appendChild(span);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'banner-btn';
  btn.textContent = label;
  btn.addEventListener('click', action);
  els.banner.appendChild(btn);
  els.banner.classList.remove('hidden');
}

// Two copies of the planner exist: this tab's and the one the server holds.
// Neither is discarded. "Keep this tab" saves over the other, and the copy it
// replaces goes into Earlier saves, so even that choice can be undone.
function conflictBanner(serverSavedAt) {
  els.banner.textContent = '';
  const span = document.createElement('span');
  span.textContent = 'This planner was changed somewhere else since this tab opened it. Your change here is on this device and has not been sent.';
  els.banner.appendChild(span);
  const keep = document.createElement('button');
  keep.type = 'button';
  keep.className = 'banner-btn';
  keep.textContent = 'Keep this tab';
  keep.addEventListener('click', () => {
    state.baseSavedAt = Number(serverSavedAt) || 0;
    state.paused = false;
    hideBanner();
    state.dirty = true;
    flush();
  });
  const load = document.createElement('button');
  load.type = 'button';
  load.className = 'banner-btn';
  load.textContent = 'Load the other copy';
  load.addEventListener('click', () => { location.reload(); });
  els.banner.appendChild(keep);
  els.banner.appendChild(load);
  els.banner.classList.remove('hidden');
}

// Re-reads which version the server holds, for the "keep this tab" choice.
async function syncBase() {
  try {
    const live = await api('GET', '/api/sealed');
    if (live && live.savedAt) state.baseSavedAt = live.savedAt;
  } catch (err) { /* the next save will say the same thing again */ }
}

function cryptoLib() {
  return window.PlannerCrypto;
}

function showLock() {
  if (els.rekey) els.rekey.classList.add('hidden');
  els.auth.classList.add('hidden');
  els.setup.classList.add('hidden');
  els.app.classList.add('hidden');
  els.lock.classList.remove('hidden');
  const field = document.getElementById('lock-pass');
  if (field) field.focus();
}

function showSetup() {
  els.auth.classList.add('hidden');
  els.lock.classList.add('hidden');
  els.app.classList.add('hidden');
  els.setup.classList.remove('hidden');
}

function enterApp() {
  els.auth.classList.add('hidden');
  els.lock.classList.add('hidden');
  els.setup.classList.add('hidden');
  els.app.classList.remove('hidden');
  els.accountEmail.textContent = state.email;
  // Days that were written before this history existed get their record now,
  // so the chart has a month to show on the first day.
  if (backfillProgress()) touch();
  armIdleLock();
  refreshReminders().then(reminderBanner).catch(() => { /* reminders are optional */ });
  if (!location.hash) {
    location.hash = `#/day/${todayKey()}`;
  } else {
    route();
  }
}

// Writes the document as ciphertext, reads it straight back, decrypts it and
// compares. Only then is the readable copy retired. If any step fails the
// readable copy stays exactly where it was.
async function migrateToSealed(preferred) {
  let plainDoc = null;
  try { plainDoc = (await api('GET', '/api/doc')).doc; } catch (err) { plainDoc = null; }
  const source = normaliseDoc(preferred || plainDoc || emptyDoc());
  const sealed = await cryptoLib().encryptDoc(state.dek, source);
  await api('PUT', '/api/sealed', { sealed, baseSavedAt: state.baseSavedAt || 0 });
  const check = await api('GET', '/api/sealed');
  const round = await cryptoLib().decryptDoc(state.dek, check.sealed);
  if (JSON.stringify(round) !== JSON.stringify(source)) {
    throw new Error('The encrypted copy did not read back, so nothing was removed. Try again.');
  }
  await api('DELETE', '/api/plaintext');
  state.sealed = check.sealed;
  state.baseSavedAt = check.savedAt || state.baseSavedAt || 0;
  state.legacyPlaintext = false;
  return round;
}

async function openWithKey(unlocked) {
  state.dek = unlocked.dek;
  state.dekRaw = unlocked.dekRaw;
  let doc = null;
  if (!state.sealed) {
    const enc = await api('GET', '/api/sealed');
    state.sealed = (enc && enc.sealed) || null;
    if (enc && enc.keyring) state.keyring = enc.keyring;
    if (enc && enc.savedAt) state.baseSavedAt = enc.savedAt;
  }
  if (state.sealed) doc = await cryptoLib().decryptDoc(state.dek, state.sealed);
  if (state.legacyPlaintext) doc = await migrateToSealed(doc);
  state.doc = normaliseDoc(doc || emptyDoc());
  state.baselineSize = JSON.stringify(state.doc).length;
  state.shrinkOk = false;
  const unsent = await takePending();
  if (unsent) state.doc = unsent;
  mirror();
  enterApp();
}

// A change that never reached the server is offered back rather than thrown
// away, and she is told what each copy holds before choosing.
async function takePending() {
  const pending = readPending();
  if (!pending || !state.dek || (pending.email && state.email && pending.email !== state.email)) return null;
  let doc = null;
  try {
    doc = await cryptoLib().decryptDoc(state.dek, pending.sealed);
  } catch (err) {
    clearPending();
    return null;
  }
  if (!doc) { clearPending(); return null; }
  const when = new Date(pending.at || Date.now());
  const ok = window.confirm(
    `A change made on ${when.toLocaleString()} never reached the server.\n\nOn the server: ${backupSummary(state.doc)}.\nThat change: ${backupSummary(doc)}.\n\nRestore that change now? Choosing Cancel keeps the server copy and drops the unsent one.`
  );
  clearPending();
  if (!ok) return null;
  state.dirty = true;
  return normaliseDoc(doc);
}

async function openPlanner() {
  let enc = null;
  try { enc = await api('GET', '/api/sealed'); } catch (err) { enc = null; }
  if (enc && enc.keyring) {
    state.keyring = enc.keyring;
    state.sealed = enc.sealed;
    state.baseSavedAt = enc.savedAt || 0;
    state.legacyPlaintext = !!enc.legacyPlaintext;
    showLock();
    return;
  }
  let doc = null;
  try {
    const result = await api('GET', '/api/doc');
    doc = result.doc;
    hideBanner();
  } catch (err) {
    const cached = readMirror();
    if (cached && cached.email === state.email) {
      doc = cached.doc;
      showBanner('Showing the copy saved on this device. Changes will sync when the connection is back.');
    } else {
      showAuth();
      return;
    }
  }
  state.doc = normaliseDoc(doc);
  state.baselineSize = JSON.stringify(state.doc).length;
  state.shrinkOk = false;
  mirror();
  if (!cryptoLib() || !cryptoLib().available) {
    enterApp();
    showBanner('This browser cannot encrypt, so nothing new will be saved from here. Open the planner in Safari or Chrome over https.');
    return;
  }
  showSetup();
}

// True when there is nothing of hers left in the document: no habits, no money
// rows, no year goals, and no day with a single word on it.
function docLooksEmpty(doc) {
  if (!doc) return true;
  const days = doc.days || {};
  const anyDay = Object.keys(days).some((k) => {
    const d = days[k] || {};
    const j = d.journal || {};
    return String(d.plan || '').trim() || String(d.pad || '').trim()
      || String(d.gratitude || '').trim() || String(d.evening || '').trim()
      || String(j.text || '').trim() || String(j.mood || '').trim()
      || (Array.isArray(d.top) && d.top.some((t) => t && String(t.text || '').trim()))
      || (Array.isArray(d.blocks) && d.blocks.some((b) => b && (String(b.text || '').trim() || String(b.title || '').trim())));
  });
  if (anyDay) return false;
  if (Array.isArray(doc.habits) && doc.habits.length) return false;
  const finance = doc.finance || {};
  // A money month always carries one blank row per kind, so only a row with a
  // word or a number in it counts as something of hers.
  const moneyRow = (row) => row && (String(row.label || '').trim() || String(row.other || '').trim() || String(row.amount == null ? '' : row.amount).trim());
  const hasMoney = Object.keys(finance).some((monthKey) => {
    const m = finance[monthKey];
    if (!m || typeof m !== 'object') return false;
    if (String(m.notes || '').trim()) return true;
    return ['income', 'bills', 'expenses'].some((kind) => Array.isArray(m[kind]) && m[kind].some(moneyRow));
  });
  if (hasMoney) return false;
  const years = doc.years || {};
  if (Object.keys(years).some((k) => Array.isArray(years[k] && years[k].goals) && years[k].goals.length)) return false;
  const months = doc.months || {};
  if (Object.keys(months).some((k) => {
    const m = months[k] || {};
    return String(m.focus || '').trim() || String(m.notes || '').trim() || (Array.isArray(m.goals) && m.goals.length);
  })) return false;
  if (String(doc.notes || '').trim()) return false;
  return true;
}

function sizeLabel(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return 'empty';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// How much of the room a save has is worth knowing before a big paste fails.
async function refreshAccountMeta() {
  const el = document.getElementById('acct-size');
  if (!el) return;
  if (!state.dek) { el.textContent = ''; return; }
  try {
    const live = await api('GET', '/api/sealed');
    const used = (live && live.size) || 0;
    el.textContent = used ? `Planner size ${sizeLabel(used)} of 8 MB` : '';
  } catch (err) { el.textContent = ''; }
}

// The last ten saves, newest first. Restoring one is undoable: the copy being
// replaced is kept in this same list.
async function openVersions() {
  els.accountMenu.classList.add('hidden');
  els.accountBtn.setAttribute('aria-expanded', 'false');
  state.picker = null;
  pickerEls.title.textContent = 'Earlier saves';
  pickerEls.body.innerHTML = '<p class="tpl-blurb">Loading…</p>';
  pickerEls.sheet.classList.remove('hidden');
  let versions = [];
  try {
    const out = await api('GET', '/api/sealed/history');
    versions = (out && out.versions) || [];
  } catch (err) {
    pickerEls.body.innerHTML = '<p class="tpl-blurb">Could not read the earlier saves just now. Try again in a moment.</p>';
    return;
  }
  if (!versions.length) {
    pickerEls.body.innerHTML = '<p class="tpl-blurb">No earlier saves yet. One is kept each time the planner changes, up to the last ten.</p>';
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'version-list';
  versions.forEach((v) => {
    const row = document.createElement('div');
    row.className = 'version-row';
    const when = document.createElement('span');
    when.className = 'version-when';
    when.textContent = new Date(v.savedAt).toLocaleString();
    const size = document.createElement('span');
    size.className = 'version-size';
    size.textContent = sizeLabel(v.size);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost version-btn';
    btn.textContent = 'Restore';
    btn.addEventListener('click', () => restoreVersion(v, btn));
    row.appendChild(when);
    row.appendChild(size);
    row.appendChild(btn);
    wrap.appendChild(row);
  });
  pickerEls.body.innerHTML = '';
  pickerEls.body.appendChild(wrap);
}

async function restoreVersion(version, btn) {
  const when = new Date(version.savedAt).toLocaleString();
  if (!window.confirm(`Open the save from ${when}?

What is in the planner now is kept in this list first, so this can be undone.`)) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Opening…'; }
  try {
    // Prove the passphrase in use today opens that version before anything is
    // replaced on the server.
    const look = await api('POST', '/api/sealed/restore', { savedAt: version.savedAt, dryRun: true });
    let doc = null;
    try {
      doc = await cryptoLib().decryptDoc(state.dek, look.sealed);
    } catch (err) {
      throw new Error('That save was made with a different passphrase, so it cannot be opened now. Nothing was changed.');
    }
    if (!doc) throw new Error('That save could not be opened. Nothing was changed.');
    const out = await api('POST', '/api/sealed/restore', { savedAt: version.savedAt });
    state.doc = normaliseDoc(doc);
    state.sealed = out.sealed;
    state.baseSavedAt = out.savedAt || 0;
    state.dirty = false;
    clearPending();
    setSave('saved');
    mirror();
    closePicker();
    route();
    showBanner(`Opened the save from ${when}.`);
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = 'Restore'; }
    window.alert((err && err.message) || 'That save could not be opened. Nothing was changed.');
  }
}

function saveJsonFile(name, payload) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// The readable backup is a real, unencrypted copy of everything she wrote. It
// is offered, but never quietly: the warning is the point of the button.
function exportData() {
  if (state.dek) {
    const ok = window.confirm('This backup is not encrypted. Anyone who opens the file can read every word in your planner.\n\nUse "Encrypted backup" if you want a copy that stays locked. Continue with the readable one?');
    if (!ok) return;
  }
  try {
    const payload = {
      app: 'planner',
      version: 1,
      exportedAt: new Date().toISOString(),
      email: state.email,
      doc: state.doc,
    };
    saveJsonFile(`planner-backup-${todayKey()}.json`, payload);
  } catch (err) {
    window.alert('Could not build the file just now.');
  }
}

// A backup that stays locked: the keyring plus the ciphertext. Restoring it
// needs the passphrase or the recovery key, so the file itself is harmless.
async function exportEncrypted() {
  const btn = document.getElementById('export-enc-btn');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Preparing...';
  try {
    const live = await api('GET', '/api/sealed');
    if (!live || !live.sealed || !live.keyring) {
      window.alert('This account is not encrypted yet, so there is nothing to back up that way.');
      return;
    }
    saveJsonFile(`planner-encrypted-${todayKey()}.json`, {
      app: 'planner',
      version: 1,
      kind: 'planner-encrypted-backup',
      exportedAt: new Date().toISOString(),
      email: state.email,
      keyring: live.keyring,
      sealed: live.sealed,
    });
    showBanner('Encrypted backup saved. It opens with your planner passphrase, or the recovery key that came with it.');
  } catch (err) {
    window.alert('Could not build the file just now.');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

// The PDF is the browser's own print path. A Latin-only PDF writer could not
// encode an emoji, a Devanagari or a Telugu character and threw the whole
// export away for one of them; the print path draws the page with the fonts the
// machine already has, so every script and every emoji comes out as itself.
function printDayBlock(key) {
  const day = state.doc.days[key] || {};
  const d = fromKey(key);
  const bits = [];
  const top = (day.top || []).filter((t) => t && (t.text || '').trim());
  if (top.length) bits.push(`<h3>Three things</h3><ul>${top.map((t) => `<li>${t.done ? '&#9745;' : '&#9744;'} ${esc(t.text)}</li>`).join('')}</ul>`);
  if ((day.plan || '').trim()) bits.push(`<h3>Plan</h3><p>${esc(day.plan)}</p>`);
  const kept = habits().filter((h) => h.checks && h.checks[key]);
  if (kept.length) bits.push(`<h3>Habits kept</h3><ul>${kept.map((h) => `<li>${esc(h.name)}</li>`).join('')}</ul>`);
  if (day.mood) bits.push(`<h3>Mood</h3><p>${esc(day.mood)}</p>`);
  if (day.journal && (day.journal.text || '').trim()) bits.push(`<h3>Journal</h3><p>${esc(day.journal.text)}</p>`);
  if ((day.gratitude || '').trim()) bits.push(`<h3>One good thing</h3><p>${esc(day.gratitude)}</p>`);
  if ((day.evening || '').trim()) bits.push(`<h3>Evening, one line</h3><p>${esc(day.evening)}</p>`);
  if ((day.pad || '').trim()) bits.push(`<h3>Plain notes</h3><p>${esc(day.pad)}</p>`);
  if ((day.notes || '').trim()) bits.push(`<h3>Notes</h3><p>${esc(day.notes)}</p>`);
  return `<article class="p-day">
    <h2>${d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</h2>
    ${bits.join('') || '<p class="p-empty">Nothing written on this day.</p>'}
  </article>`;
}

function printAtoms() {
  const d = state.cursor;
  const start = startOfWeek(d);
  const weekDays = Array.from({ length: 7 }, (_, i) => { const x = new Date(start); x.setDate(start.getDate() + i); return dkey(x); });
  // A week print full of "nothing written" is noise; only the days that hold
  // something print. The Day section still prints its day even when empty.
  const weekFilled = weekDays.filter((k) => dayHasContent(k));
  const mKey = mkey(d);
  const monthName = `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  const monthDays = Object.keys(state.doc.days || {})
    .filter((k) => k.startsWith(mKey) && dayHasContent(k)).sort();
  const entries = journalEntries();
  const notes = state.doc.notes || '';
  const atoms = [];
  const sec = (title) => atoms.push({ kind: 'sec', html: `<h2 class="p-sec-title">${title}</h2>` });
  const day = (html) => atoms.push({ kind: 'day', html });
  const none = (text) => atoms.push({ kind: 'day', html: `<p class="p-empty">${text}</p>` });

  atoms.push({ kind: 'head', html: `<header class="p-head">
      <h1>${d.getFullYear()} Planner</h1>
      <p>${esc(state.email || '')} &middot; printed ${new Date().toLocaleDateString()}</p>
    </header>` });

  sec('Day');
  day(printDayBlock(dkey(d)));

  sec('Week');
  if (weekFilled.length) weekFilled.forEach((k) => day(printDayBlock(k)));
  else none('Nothing written this week.');

  sec(`Month &middot; ${monthName}`);
  if (monthDays.length) monthDays.forEach((k) => day(printDayBlock(k)));
  else none('Nothing written this month.');

  sec('Journal');
  if (entries.length) {
    entries.forEach((e) => day(`<article class="p-day"><h2>${esc(fromKey(e.k).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))}</h2><p>${esc(e.text)}</p>${e.evening ? `<p>${esc(e.evening)}</p>` : ''}</article>`));
  } else none('No journal entries yet.');

  sec('Notes');
  if (notes.trim()) day(`<p>${esc(notes)}</p>`);
  else none('Nothing on the notes page.');

  return atoms;
}

function printHTML() {
  return printAtoms().map((a) => a.html).join('');
}

// Sheets are built here, not left to the browser's own page breaking: a
// section heading must never be the last thing on a page, and a printed second
// sheet needs the planner's name and its page number on it.
function buildPrintPages() {
  const atoms = printAtoms();
  const MM = 96 / 25.4;
  const pageInner = (297 - 32) * MM;
  const widthMm = 210 - 28;
  let measure = document.getElementById('print-measure');
  if (!measure) {
    measure = document.createElement('div');
    measure.id = 'print-measure';
    measure.className = 'p-scope';
    measure.setAttribute('aria-hidden', 'true');
    document.body.appendChild(measure);
  }
  measure.style.cssText = `position:fixed;left:-10000px;top:0;width:${widthMm}mm;display:block;`;
  const runYear = state.cursor.getFullYear();
  measure.innerHTML = `<div class="p-run"><span>${runYear} Planner</span><span>page 2 of 2</span></div>` +
    atoms.map((a) => a.html).join('');
  const kids = [...measure.children];
  const outer = (el) => {
    const cs = getComputedStyle(el);
    return el.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
  };
  const runH = outer(kids[0]);
  const heights = kids.slice(1).map(outer);
  measure.innerHTML = '';
  measure.style.display = 'none';

  const pages = [];
  const overflow = new Set();
  let cur = [];
  let used = 0;
  let i = 0;
  while (i < atoms.length) {
    const cap = pages.length === 0 ? pageInner : pageInner - runH;
    let need = heights[i];
    // A heading travels with the first block under it.
    if (atoms[i].kind === 'sec' && i + 1 < atoms.length) need += heights[i + 1];
    if (cur.length && used + need > cap) { pages.push(cur); cur = []; used = 0; continue; }
    if (!cur.length && heights[i] > cap) overflow.add(pages.length);
    cur.push(i);
    used += heights[i];
    i += 1;
  }
  if (cur.length) pages.push(cur);

  const total = pages.length;
  return pages.map((idxs, pi) => {
    const run = pi === 0 ? '' :
      `<div class="p-run"><span>${runYear} Planner</span><span>page ${pi + 1} of ${total}</span></div>`;
    const cls = 'p-page' + (overflow.has(pi) ? ' p-overflow' : '');
    return `<div class="${cls}">${run}${idxs.map((j) => atoms[j].html).join('')}</div>`;
  }).join('');
}

function downloadPdf() {
  const out = document.getElementById('print-doc');
  if (!out) return;
  out.innerHTML = buildPrintPages();
  window.print();
}
// What is actually in a planner, in words, so an import can say what it is
// about to put in and what it is about to replace.
function backupSummary(doc) {
  const d = doc || {};
  const days = d.days && typeof d.days === 'object' ? d.days : {};
  const keys = Object.keys(days);
  const written = keys.filter((k) => {
    const day = days[k];
    if (!day) return false;
    const three = Array.isArray(day.top) && day.top.some((t) => t && (t.text || '').trim());
    return three || (day.notes || '').trim() || (day.evening || '').trim();
  }).length;
  const journals = keys.filter((k) => days[k] && days[k].journal && (days[k].journal.text || '').trim()).length;
  const habits = Array.isArray(d.habits) ? d.habits.length : 0;
  const months = d.finance && typeof d.finance === 'object' ? Object.keys(d.finance).length : 0;
  const parts = [`${written} day${written === 1 ? '' : 's'} with something written`];
  if (journals) parts.push(`${journals} journal entr${journals === 1 ? 'y' : 'ies'}`);
  if (habits) parts.push(`${habits} habit${habits === 1 ? '' : 's'}`);
  if (months) parts.push(`${months} month${months === 1 ? '' : 's'} of money`);
  return parts.join(', ');
}

// Puts an encrypted backup back. The file carries its own keyring, so it opens
// with the passphrase (or recovery key) that was set when it was made, which is
// not necessarily the one in use now. Once open, the pages are saved again
// under the passphrase this account uses today.
async function importEncryptedBackup(parsed) {
  const keyring = parsed && parsed.keyring ? parsed.keyring : null;
  const sealed = parsed && parsed.sealed ? parsed.sealed
    : (parsed && parsed.iv && parsed.ct ? { iv: parsed.iv, ct: parsed.ct } : null);
  if (!keyring || !sealed) {
    throw new Error('That encrypted backup is missing either the locked pages or the key that opens them, so it cannot be restored.');
  }
  if (!state.dek) {
    throw new Error('This planner is not locked with a passphrase, so it cannot hold an encrypted backup. Set a passphrase first.');
  }
  const answer = window.prompt('This is an encrypted backup.\n\nType the passphrase that was set when this file was made, or the recovery key that came with it.', '');
  if (answer === null) return;
  const text = String(answer || '').trim();
  if (!text) throw new Error('Nothing was typed, so nothing was restored.');
  let opened = null;
  try {
    opened = await cryptoLib().unwrapWithPassphrase(text, keyring);
  } catch (err) {
    try {
      opened = await cryptoLib().unwrapWithRecovery(text, keyring);
    } catch (err2) {
      throw new Error('That passphrase does not open this backup file. It has to be the passphrase that was set when the backup was made, which can be different from the one you use now, and it is case sensitive. The recovery key from the backup works here too.');
    }
  }
  let incoming = null;
  try {
    incoming = await cryptoLib().decryptDoc(opened.dek, sealed);
  } catch (err) {
    throw new Error('That backup opened but its pages could not be read, so nothing was changed.');
  }
  const theirs = backupSummary(incoming);
  const mine = backupSummary(state.doc);
  const ok = window.confirm(
    `The file has ${theirs}.\n\nRestoring it replaces everything in the planner now, which has ${mine}.\n\nA copy of your current planner will be saved to your computer first. Continue?`
  );
  if (!ok) return;
  try {
    saveJsonFile(`planner-before-import-${todayKey()}.json`, {
      app: 'planner', version: 1, exportedAt: new Date().toISOString(), email: state.email, doc: state.doc,
    });
  } catch (err) { /* the copy is a courtesy */ }
  state.doc = normaliseDoc(incoming);
  touch();
  await flush();
  route();
  window.alert('Backup restored. Your previous planner was saved to a file called planner-before-import-' + todayKey() + '.json.');
}

async function importData(event) {
  const input = event.target;
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error('That file is not a planner backup: it does not read as JSON.');
    }
    // An encrypted backup holds the keyring and the ciphertext, not the pages.
    // Reading it as pages would empty the planner, so it is refused in words.
    const looksSealed = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && (parsed.sealed || (parsed.keyring && !parsed.doc) || (parsed.v && parsed.iv && parsed.ct));
    if (looksSealed) {
      await importEncryptedBackup(parsed);
      input.value = '';
      return;
    }
    const incoming = parsed && parsed.doc ? parsed.doc : parsed;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      throw new Error('That file does not look like a planner backup.');
    }
    const theirs = backupSummary(incoming);
    const mine = backupSummary(state.doc);
    const ok = window.confirm(
      `The file has ${theirs}.\n\nRestoring it replaces everything in the planner now, which has ${mine}.\n\nA copy of your current planner will be saved to your computer first. Continue?`
    );
    if (!ok) { input.value = ''; return; }
    // A safety copy of exactly what is about to be replaced.
    try {
      saveJsonFile(`planner-before-import-${todayKey()}.json`, {
        app: 'planner', version: 1, exportedAt: new Date().toISOString(), email: state.email, doc: state.doc,
      });
    } catch (err) { /* she asked for the import; the copy is a courtesy */ }
    state.doc = normaliseDoc(incoming);
    touch();
    await flush();
    input.value = '';
    route();
    window.alert('Backup restored. Your previous planner was saved to a file called planner-before-import-' + todayKey() + '.json.');
  } catch (err) {
    input.value = '';
    window.alert(err.message || 'Could not read that file.');
  }
}

// Leaves the account without trying to save anything: for the screens where
// there is nothing open to save, such as a lock screen whose passphrase she
// cannot remember. The cookie is cleared so a refresh cannot bring her back.
async function leaveAccount() {
  try { await api('POST', '/api/logout'); } catch (err) { /* nothing to clear */ }
  state.doc = null;
  state.email = null;
  state.dek = null;
  state.dekRaw = null;
  state.keyring = null;
  state.sealed = null;
  state.legacyPlaintext = false;
  state.recoveryText = null;
  state.dirty = false;
  state.paused = false;
  hideBanner();
  els.accountMenu.classList.add('hidden');
  showAuth();
}

async function signOut() {
  try { await flush(); } catch (err) { /* ignore */ }
  try { await api('POST', '/api/logout'); } catch (err) { /* ignore */ }
  state.doc = null;
  state.email = null;
  state.dek = null;
  state.dekRaw = null;
  state.keyring = null;
  state.sealed = null;
  state.legacyPlaintext = false;
  state.recoveryText = null;
  els.accountMenu.classList.add('hidden');
  showAuth();
}

/* -------------------------------- routing -------------------------------- */

const VIEWS = ['year', 'month', 'week', 'day', 'journal', 'habits', 'notes', 'templates', 'money', 'progress'];

function keyFor(view, cursor) {
  if (view === 'year') return String(cursor.getFullYear());
  // money was missing here, so its arrows fell back to an empty key and jumped
  // back to today's month every time.
  if (view === 'month' || view === 'habits' || view === 'progress' || view === 'money') return mkey(cursor);
  if (view === 'week' || view === 'day') return dkey(cursor);
  return '';
}

// Her words: a red underline under "happyyy" is just noise. Every field she
// writes in turns the browser's spelling and autocorrect off, and keeps
// sentence capitalisation on so she is not fighting that instead.
function relaxSpelling(root) {
  if (!root) return;
  const fields = root.querySelectorAll('textarea, input');
  for (const el of fields) {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type !== 'text' && type !== 'search') continue;
    el.setAttribute('spellcheck', 'false');
    el.setAttribute('autocorrect', 'off');
    el.setAttribute('autocapitalize', 'sentences');
    el.setAttribute('autocomplete', 'off');
  }
}

// Long writing grows downwards instead of running off to the side. Every field
// that can hold a sentence is a textarea that sizes itself to what is in it.
function autoGrow(el) {
  if (!el || !el.classList || !el.classList.contains('grow')) return;
  // Measure from nothing: a box that already has a height reports that height
  // back, which left rows taller than their words after a resize.
  el.style.height = '0px';
  const next = el.scrollHeight;
  el.style.height = next ? `${next}px` : '';
}

// The ruled boxes put their rule on the text baseline. Where that baseline
// sits inside a line depends on the platform's font, so it is measured rather
// than guessed: half the leading plus the font's own ascent.
function applyRuleMetrics(root) {
  const scope = root || document;
  const boxes = scope.querySelectorAll ? scope.querySelectorAll('.lined, .week-col textarea') : [];
  if (!boxes.length) return;
  const ctx = document.createElement('canvas').getContext('2d');
  boxes.forEach((el) => {
    const cs = getComputedStyle(el);
    const pitch = parseFloat(cs.lineHeight) || 30;
    const size = parseFloat(cs.fontSize) || 15.5;
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${size}px ${cs.fontFamily}`;
    const m = ctx.measureText('Hxg');
    const asc = m.fontBoundingBoxAscent;
    const desc = m.fontBoundingBoxDescent;
    const baseline = (asc != null && desc != null)
      ? (pitch - (asc + desc)) / 2 + asc
      : pitch - size * 0.26;
    el.style.setProperty('--pitch', `${pitch}px`);
    el.style.setProperty('--rule-y', `${Math.round(baseline * 10) / 10}px`);
  });
}

function growAll(root) {
  const scope = root || els.view;
  if (!scope || !scope.querySelectorAll) return;
  scope.querySelectorAll('textarea.grow').forEach(autoGrow);
}

// A quiet cue that a box holds more than it shows: a soft shade at the edge
// where the writing continues.
function refreshScrollCues(root) {
  const scope = root || els.view;
  if (!scope || !scope.querySelectorAll) return;
  scope.querySelectorAll('.scroll-list').forEach((el) => {
    // The box ends on a whole row: a row sliced by the card edge reads as a
    // fault, so the cap is rounded down to the row pitch of this list.
    if (!el.dataset.cap) el.dataset.cap = getComputedStyle(el).maxHeight;
    const capPx = parseFloat(el.dataset.cap);
    const kids = Array.from(el.children).slice(0, 3);
    if (capPx > 0 && kids.length) {
      const rowH = Math.max(...kids.map((k) => {
        const st = getComputedStyle(k);
        return k.getBoundingClientRect().height + parseFloat(st.marginTop || 0) + parseFloat(st.marginBottom || 0);
      }));
      if (rowH > 4) {
        const fit = Math.max(1, Math.floor(capPx / rowH));
        el.style.maxHeight = `${Math.round(fit * rowH)}px`;
      }
    }
    const more = el.scrollHeight > el.clientHeight + 1;
    el.classList.toggle('is-scrollable', more);
    el.classList.toggle('is-at-bottom', el.scrollTop + el.clientHeight >= el.scrollHeight - 2);
  });
  scope.querySelectorAll('textarea.notes-area, textarea.journal-area, textarea.month-notes, textarea.block-area').forEach((el) => {
    el.classList.toggle('is-scrollable', el.scrollHeight > el.clientHeight + 1);
    el.classList.toggle('is-scrolled', el.scrollTop > 2);
  });
}

// A narrower window means different line breaks, so the boxes are measured again.
let growTimer = null;
let refitWaiting = false;

function typingNow() {
  const el = document.activeElement;
  return Boolean(el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'));
}

// A chart drawn for a desk width cannot just be squeezed into a phone: the
// lettering inside it shrinks with the box, so it is drawn again at the new
// width. That never happens while she is in a field, because redrawing the page
// would take the caret out of the sentence she is writing; it waits for her to
// leave the field instead.
function refitCharts() {
  if (!state.doc) return;
  if (Math.abs(chartWidth(true) - lastChartW) <= 24) return;
  if (typingNow()) { refitWaiting = true; return; }
  refitWaiting = false;
  route();
}

window.addEventListener('resize', () => {
  clearTimeout(growTimer);
  growTimer = setTimeout(() => {
    growAll(els.view);
    applyRuleMetrics(els.view);
    refitCharts();
  }, 120);
});
window.addEventListener('orientationchange', () => {
  setTimeout(() => { refitCharts(); }, 260);
});
document.addEventListener('focusout', () => {
  if (!refitWaiting) return;
  setTimeout(() => { if (!typingNow()) refitCharts(); }, 80);
});

// Keep the tab row pinned to its start whenever every tab already fits, so a
// click never leaves the first label clipped by a pixel or two.
/* The cover year: the postmark in the corner and the year on the login and
   lock screens follow whatever year the planner is showing, so none of the
   decoration carries a year of its own. */
function setCoverYear(year) {
  const y = String(year);
  if (document.body.dataset.year !== y) document.body.dataset.year = y;
  document.querySelectorAll('.auth-mark').forEach((el) => {
    if (el.textContent !== y) el.textContent = y;
  });
}

function settleTabs() {
  requestAnimationFrame(() => {
    const bar = els.tabs;
    if (!bar) return;
    if (bar.scrollWidth <= bar.clientWidth + 1) bar.scrollLeft = 0;
  });
}

function nav(view, key) {
  const target = `#/${view}${key ? `/${key}` : ''}`;
  if (location.hash === target) route();
  else location.hash = target;
}

// A date has to be a date. 31 February is not quietly turned into 3 March: it
// becomes the last day of that month and the page says so.
function validYear(y) { return Number.isInteger(y) && y >= 1900 && y <= 2200; }

function parseDayKey(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!validYear(y) || mo < 1 || mo > 12 || d < 1) return null;
  const dim = daysInMonth(y, mo - 1);
  const day = Math.min(d, dim);
  return {
    date: new Date(y, mo - 1, day),
    snapped: d > dim,
    asked: `${d} ${MONTHS[mo - 1]} ${y}`,
    shown: `${day} ${MONTHS[mo - 1]} ${y}`,
  };
}

function route() {
  // A hash can change before the planner has been read and unlocked - a tap on
  // a tab during the load, or a link opened straight to a month. Drawing then
  // used to throw on an empty document and leave the page blank, so wait for
  // the document and let enterApp() draw it.
  if (!state.doc) return;
  closeHabitPalette();
  // A template sheet belongs to the page it was opened on. Leaving that page
  // with it still up used to write the template into the page she had left.
  if (pickerEls.sheet && !pickerEls.sheet.classList.contains('hidden')) closePicker();
  const raw = decodeURIComponent(String(location.hash || '').replace(/^#\/?/, ''));
  const parts = raw.split('/').filter(Boolean);
  const view = VIEWS.includes(parts[0]) ? parts[0] : 'day';
  const key = parts[1] || '';
  // Re-drawing the page she is already on must not move her: the scroll only
  // goes back to the top when she has actually gone somewhere else.
  const where = `${view}/${key}`;
  const sameView = state.lastWhere === where;
  state.lastWhere = where;
  state.view = view;

  state.routeNote = '';
  if (view === 'day' || view === 'week') {
    const asked = key ? parseDayKey(key) : null;
    if (!key) state.cursor = new Date();
    else if (!asked) { state.cursor = new Date(); state.routeNote = 'That is not a real date, so here is today.'; }
    else {
      state.cursor = asked.date;
      if (asked.snapped) state.routeNote = `${asked.asked} does not exist, so this is ${asked.shown}.`;
    }
  } else if (view === 'month' || view === 'habits' || view === 'money' || view === 'progress') {
    const asked = key ? parseDayKey(`${key}-01`) : null;
    if (!key) state.cursor = new Date();
    else if (!asked) { state.cursor = new Date(); state.routeNote = 'That is not a real month, so here is this one.'; }
    else state.cursor = asked.date;
  } else if (view === 'year') {
    const y = Number(key);
    if (!key) state.cursor = new Date();
    else if (validYear(y)) state.cursor = new Date(y, 0, 1);
    else { state.cursor = new Date(); state.routeNote = 'That is not a year, so here is this one.'; }
  } else {
    state.cursor = new Date();
  }

  Array.from(els.tabs.children).forEach((a) => {
    a.classList.toggle('is-on', a.dataset.tab === view);
  });
  if (state.keepTabScroll) state.keepTabScroll = false;
  else els.tabs.scrollLeft = 0;
  settleTabs();
  els.brandYear.textContent = state.cursor.getFullYear();
  setCoverYear(state.cursor.getFullYear());

  if (view === 'year') renderYear();
  else if (view === 'month') renderMonth();
  else if (view === 'week') renderWeek();
  else if (view === 'day') renderDay();
  else if (view === 'journal') renderJournal();
  else if (view === 'habits') renderHabits();
  else if (view === 'templates') renderTemplates();
  else if (view === 'money') renderMoney();
  else if (view === 'progress') renderProgress();
  else renderNotes();

  relaxSpelling(els.view);
  growAll(els.view);
  applyRuleMetrics(els.view);
  refreshScrollCues(els.view);
  lastChartW = chartWidth(true);
  if (state.routeNote) {
    const note = document.createElement('p');
    note.className = 'page-note';
    note.textContent = state.routeNote;
    els.view.prepend(note);
  }
  if (!sameView) window.scrollTo({ top: 0 });
}

/* ------------------------------- fragments ------------------------------- */

function goalRow(listPath, index, goal) {
  const textPath = `${listPath}.${index}.text`;
  const donePath = `${listPath}.${index}.done`;
  return `<div class="goal ${goal.done ? 'done' : ''}" data-goal-list="${listPath}" data-goal-index="${index}">
    <input type="checkbox" data-check="${donePath}" ${goal.done ? 'checked' : ''} aria-label="Done">
    <textarea class="grow goal-text" rows="1" data-bind="${textPath}" placeholder="Write it down">${esc(goal.text || '')}</textarea>
    <button class="del" data-del="${listPath}.${index}" title="Remove" aria-label="Remove">×</button>
  </div>`;
}

function goalsBlock(listPath, list, placeholder) {
  return `<div class="goals scroll-list">${list.map((g, i) => goalRow(listPath, i, g)).join('')}</div>
    <div class="add-row">
      <textarea class="grow add-input" rows="1" data-add-input="${listPath}" placeholder="${esc(placeholder)}"></textarea>
      <button data-add="${listPath}">Add</button>
    </div>`;
}

function periodNav(unit, back, forward) {
  return `<div class="period-nav">
    <button data-step="-1" data-unit="${unit}" title="${esc(back)}">‹</button>
    <button data-step="1" data-unit="${unit}" title="${esc(forward)}">›</button>
  </div>`;
}

/* --------------------------------- views --------------------------------- */

function renderYear() {
  const y = state.cursor.getFullYear();
  const goals = ensureYear(String(y)).goals;
  const goalsPath = `years.${y}.goals`;

  const minis = MONTHS.map((name, mi) => {
    const first = new Date(y, mi, 1);
    const startPad = (first.getDay() + 6) % 7;
    const total = daysInMonth(y, mi);
    let cells = '';
    for (let i = 0; i < startPad; i += 1) cells += '<span class="mini-day is-out"></span>';
    for (let day = 1; day <= total; day += 1) {
      const k = `${y}-${pad(mi + 1)}-${pad(day)}`;
      const cls = ['mini-day'];
      if (dayHasContent(k)) cls.push('has');
      if (k === todayKey()) cls.push('is-today');
      cells += `<button class="${cls.join(' ')}" data-goto="day" data-key="${k}">${day}</button>`;
    }
    return `<div class="mini">
      <h4><button data-goto="month" data-key="${y}-${pad(mi + 1)}">${name}</button></h4>
      <div class="mini-grid">${DOW_LETTER.map((l) => `<div class="mini-dow">${l}</div>`).join('')}${cells}</div>
    </div>`;
  }).join('');

  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>${y}</h2>
        <p class="page-sub">The whole year on one page</p>
      </div>
      ${periodNav('year', 'Previous year', 'Next year')}
    </div>
    <div class="grid-2">
      <section class="card">
        <h3 class="card-title">Goals for the year</h3>
        ${goalsBlock(goalsPath, goals, 'Add a goal for the year')}
      </section>
      <section class="card">
        <div class="year-grid">${minis}</div>
      </section>
    </div>`;
}

function renderMonth() {
  const d = state.cursor;
  const y = d.getFullYear();
  const m = d.getMonth();
  const key = `${y}-${pad(m + 1)}`;
  const month = ensureMonth(key);

  const startPad = (new Date(y, m, 1).getDay() + 6) % 7;
  const total = daysInMonth(y, m);
  const prevTotal = daysInMonth(y, m - 1);

  let cells = DOW_SHORT.map((w) => `<div class="cal-head">${w}</div>`).join('');
  for (let i = 0; i < startPad; i += 1) {
    cells += `<div class="cal-cell is-out"><span class="num">${prevTotal - startPad + i + 1}</span></div>`;
  }
  for (let day = 1; day <= total; day += 1) {
    const k = `${key}-${pad(day)}`;
    const preview = dayPreview(k);
    const has = dayHasContent(k);
    cells += `<button class="cal-cell ${k === todayKey() ? 'is-today' : ''}" data-goto="day" data-key="${k}">
      <span class="num">${day}</span>
      ${preview ? `<span class="preview">${esc(preview)}</span>` : ''}
      ${has ? '<span class="dot"></span>' : ''}
    </button>`;
  }
  const trailing = (7 - ((startPad + total) % 7)) % 7;
  for (let i = 1; i <= trailing; i += 1) {
    cells += `<div class="cal-cell is-out"><span class="num">${i}</span></div>`;
  }

  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>${MONTHS[m]} ${y}</h2>
        <p class="page-sub">Month ${m + 1} of 12</p>
      </div>
      ${periodNav('month', 'Previous month', 'Next month')}
    </div>
    <section class="card" style="margin-bottom:22px">
      <div class="cal">${cells}</div>
    </section>
    <div class="grid-2">
      <section class="card">
        <h3 class="card-title">This month</h3>
        <textarea class="grow single-line" rows="1" data-bind="months.${key}.focus" placeholder="The one thing this month is about" style="margin-bottom:16px">${esc(month.focus || '')}</textarea>
        ${goalsBlock(`months.${key}.goals`, month.goals, 'Add a goal for this month')}
      </section>
      <section class="card">
        <h3 class="card-title">Notes for the month</h3>
        <textarea class="lined" data-bind="months.${key}.notes" placeholder="Anything worth keeping for this month">${esc(month.notes || '')}</textarea>
      </section>
    </div>
    ${blocksSection('month', key)}`;
}

function renderWeek() {
  const start = startOfWeek(state.cursor);
  remember('week', dkey(start));
  const end = addDays(start, 6);
  const today = todayKey();
  const cols = DOW_SHORT.map((label, i) => {
    const day = addDays(start, i);
    const k = dkey(day);
    const entry = state.doc.days[k] || {};
    return `<div class="week-col ${k === today ? 'is-today' : ''}">
      <button class="week-day" data-goto="day" data-key="${k}">
        <span class="dow">${label}</span>
        <span class="d">${day.getDate()}</span>
      </button>
      <textarea class="lined" data-bind="days.${k}.plan" placeholder="…">${esc(entry.plan || '')}</textarea>
    </div>`;
  }).join('');

  const sameMonth = start.getMonth() === end.getMonth();
  const label = sameMonth
    ? `${MONTHS[start.getMonth()]} ${start.getDate()}–${end.getDate()}`
    : `${MONTHS[start.getMonth()].slice(0, 3)} ${start.getDate()} – ${MONTHS[end.getMonth()].slice(0, 3)} ${end.getDate()}`;

  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>${label}</h2>
        <p class="page-sub">${start.getDate()} ${MONTHS[start.getMonth()]} ${start.getFullYear()} – ${end.getDate()} ${MONTHS[end.getMonth()]} ${end.getFullYear()}</p>
      </div>
      ${periodNav('week', 'Previous week', 'Next week')}
    </div>
    <div class="week">${cols}</div>
    <p class="empty-hint">Click a day number to open that day's page.</p>
    ${blocksSection('week', dkey(start))}`;
}

function renderDay() {
  const d = state.cursor;
  const k = dkey(d);
  const day = ensureDay(k);
  remember('day', k);
  const weekday = d.toLocaleDateString(undefined, { weekday: 'long' });
  const habitList = habits();

  const rows = day.top.map((item, i) => `<div class="three-row ${item.done ? 'done' : ''}">
      <input type="checkbox" data-check="days.${k}.top.${i}.done" ${item.done ? 'checked' : ''} aria-label="Done">
      <textarea class="grow three-text" rows="1" data-bind="days.${k}.top.${i}.text" placeholder="${i === 0 ? 'First thing' : i === 1 ? 'Second thing' : i === 2 ? 'Third thing' : 'Next thing'}">${esc(item.text || '')}</textarea>
      <button class="del" data-del="days.${k}.top.${i}" title="Remove" aria-label="Remove">×</button>
    </div>`).join('');

  const habitRows = habitList.length
    ? habitList.map((h, hi) => `<label class="habit-row" data-habit="${h.id}" data-date="${k}" style="--dot:${habitInk(h, hi)};--tick:${tickInk(habitInk(h, hi))}">
        <input type="checkbox" data-habit="${h.id}" data-date="${k}" ${h.checks && h.checks[k] ? 'checked' : ''}>
        <i class="hdot" aria-hidden="true"></i>
        <span>${esc(h.name)}</span>
      </label>`).join('')
    : '<p class="empty-hint">No habits yet. Add them on the Habits tab.</p>';

  els.view.innerHTML = `
    <div class="day-head">
      <div>
        <h2>${weekday}, ${d.getDate()} ${MONTHS[d.getMonth()]}</h2>
        <p class="page-sub">Day ${dayOfYear(d)} of ${daysInYear(d.getFullYear())} in ${d.getFullYear()}</p>
      </div>
      ${periodNav('day', 'Previous day', 'Next day')}
    </div>
    <div class="day-grid">
      <div class="stack">
        <section class="card">
          <div class="card-head-row">
            <h3 class="card-title">Three things for today</h3>
            <span class="card-count" data-three-count="${k}">${day.top.filter((t) => t.done && String(t.text || '').trim()).length} of ${day.top.filter((t) => String(t.text || '').trim()).length}</span>
          </div>
          <div class="three scroll-list">${rows}</div>
          <button class="add-thing" data-add-top="${k}">+ Add a thing</button>
        </section>
        <section class="card journal-card">
          <h3 class="card-title">Journal</h3>
          <p class="prompt">${esc(journalPrompt(k))}</p>
          <textarea class="lined journal-area" data-bind="days.${k}.journal.text" placeholder="Write the day out">${esc(day.journal.text || '')}</textarea>
          <div class="mood-row">
            <span class="mood-label">Mood</span>
            ${MOODS.map(([v, label]) => `<button type="button" class="mood ${day.journal.mood === v ? 'on' : ''}" data-mood="${v}" data-date="${k}">${label}</button>`).join('')}
          </div>
          <div class="journal-foot">
            <label class="good-line">
              <span>One good thing</span>
              <textarea class="grow single-line" rows="1" data-bind="days.${k}.gratitude" placeholder="Something worth keeping">${esc(day.gratitude || '')}</textarea>
            </label>
            <label class="good-line">
              <span>Evening, one line</span>
              <textarea class="grow single-line" rows="1" data-bind="days.${k}.evening" placeholder="Before you close the day">${esc(day.evening || '')}</textarea>
            </label>
          </div>
        </section>
      </div>
      <div class="stack">
        <section class="card">
          <div class="card-head-row">
            <h3 class="card-title">Habits</h3>
            <span class="card-count" data-habit-count="${k}">${habitList.length ? `${habitList.filter((h) => h.checks && h.checks[k]).length} of ${habitList.length}` : 'None yet'}</span>
          </div>
          <div class="habit-list">${habitRows}</div>
        </section>
        <section class="card pad-card">
          <h3 class="card-title">Plain notes</h3>
          <textarea class="lined pad-area" data-bind="days.${k}.pad" aria-label="Plain notes for this day">${esc(day.pad || '')}</textarea>
        </section>
      </div>
    </div>
    ${blocksSection('day', k)}`;
}


function journalListHTML(entries, query) {
  const q = (query || '').trim();
  if (!entries.length) {
    // A search that finds nothing is not an empty journal, and saying so would
    // tell her she never wrote the thing she is looking at.
    if (q) return `<p class="empty-hint">No entries match &ldquo;${esc(q)}&rdquo;. Search looks at the journal line, the evening line and the plain notes of each day. It does not search the Notes tab, the week plan or habits.</p>`;
    return '<p class="empty-hint">Nothing written yet. Open a day and write in its Journal card.</p>';
  }
  return entries.map((e) => {
    if (e.pad) {
      const body = e.text;
      const label = fromKey(e.k).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
      return `<section class="card jentry" data-goto="day" data-key="${e.k}">
      <div class="jentry-head"><span class="jdate">${esc(label)}</span><span class="jmood">plain notes</span></div>
      <p class="jtext">${esc(body.slice(0, 360))}${body.length > 360 ? '…' : ''}</p>
    </section>`;
    }
    const d = fromKey(e.k);
    const label = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
    const body = e.text || e.evening;
    return `<section class="card jentry" data-goto="day" data-key="${e.k}">
      <div class="jentry-head">
        <span class="jdate">${esc(label)}</span>
        ${e.mood ? `<span class="jmood">${esc(e.mood)}</span>` : ''}
      </div>
      <p class="jtext">${esc(body.slice(0, 360))}${body.length > 360 ? '…' : ''}</p>
    </section>`;
  }).join('');
}

function renderJournal() {
  const entries = journalEntries();
  const streak = journalStreak();
  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Journal</h2>
        <p class="page-sub">${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}${streak ? ` · ${streak} day${streak === 1 ? '' : 's'} in a row${dayWritten(todayKey()) ? ' so far' : ''}` : ''}</p>
      </div>
    </div>
    <div class="add-row" style="margin:0 0 18px">
      <input type="text" data-journal-search placeholder="Search journal, evening line and plain notes" />
    </div>
    <div id="journal-list" class="stack">${journalListHTML(entries)}</div>`;
}

// Ten muted inks, each clearly its own colour, so no two habits read as one
// and the set never repeats itself on a page of seven.
// One set of inks, chosen so no two of them sit next to each other in hue or
// in depth: every one is a different family, and the families that share a
// neighbourhood are far apart in lightness. Measured as they appear in the
// grid, the closest two are still a clear step apart, and she can change any
// habit's ink from its own palette.
const HABIT_COLORS = [
  '#926045', // sienna
  '#4ea2a6', // sea teal
  '#464672', // indigo
  '#3a5f3a', // moss
  '#a66e8a', // dusty rose
  '#5f8ab4', // faded blue
  '#98925d', // old gold
  '#316068', // deep teal
  '#759f81', // sage
  '#6c4b52', // wine
  '#7f759f', // faded violet
  '#685d31', // dark ochre
  '#9f8875', // warm stone
  '#72466d', // plum
];
const HEX_COLOUR = /^#[0-9a-fA-F]{6}$/;

function habitColor(i) { return HABIT_COLORS[i % HABIT_COLORS.length]; }

// Each habit keeps the colour it was given, so adding or removing one never
// repaints the others, and two habits on screen never share an ink.
function nextHabitColor() {
  const used = new Set(habits().map((h) => h.color).filter(Boolean));
  const free = HABIT_COLORS.find((c) => !used.has(c));
  return free || HABIT_COLORS[habits().length % HABIT_COLORS.length];
}

// One source of truth: h.color. Anything drawn for a habit - its row, its
// cells, the Day page list, the graph, the legend, the Progress page - reads
// that field and nothing else.
function habitInk(h, i) { return (h && h.color) || habitColor(i || 0); }

function assignHabitColours(d) {
  const seen = new Set();
  (d.habits || []).forEach((h, i) => {
    const valid = h.color && HEX_COLOUR.test(h.color);
    // A colour she picked herself is never overruled, even if it matches
    // another habit. Only a missing colour, or a collision between two habits
    // that were coloured automatically, gets a fresh ink.
    const clash = valid && seen.has(h.color);
    if (!valid || (clash && !h.colorPicked)) {
      const free = HABIT_COLORS.find((c) => !seen.has(c));
      h.color = free || HABIT_COLORS[i % HABIT_COLORS.length];
    }
    seen.add(h.color);
  });
}

/* ---- the habit's own palette -------------------------------------------
   A small row of inks under the habit's dot. Picking one sets that habit's
   colour and saves; everything that shows the habit follows on the next
   draw, because it all reads h.color. */

// A small bar with one job: put back what was just deleted. It goes away on
// its own, and nothing else on the page moves for it.
function showUndo(text, undo) {
  const old = document.getElementById('undo-bar');
  if (old) old.remove();
  const bar = document.createElement('div');
  bar.id = 'undo-bar';
  bar.className = 'undo-bar';
  bar.setAttribute('role', 'status');
  bar.innerHTML = `<span>${esc(text)}</span><button type="button" id="undo-go">Undo</button>`;
  document.body.appendChild(bar);
  let timer = 0;
  const kill = () => {
    clearTimeout(timer);
    const el = document.getElementById('undo-bar');
    if (el) el.remove();
  };
  timer = setTimeout(kill, 12000);
  const btn = bar.querySelector('#undo-go');
  if (btn) btn.addEventListener('click', () => { kill(); undo(); });
}

// Deleting a habit asks which of two things she means, and the safe answer is
// the one already under her thumb: keep the days she did, or take it all.
function askHabitDelete(habit, onKeep, onWipe) {
  const old = document.getElementById('ask-bar');
  if (old) old.remove();
  const bar = document.createElement('div');
  bar.id = 'ask-bar';
  bar.className = 'undo-bar ask-bar';
  bar.setAttribute('role', 'dialog');
  bar.setAttribute('aria-label', `Remove ${habit.name}`);
  bar.innerHTML = `
    <strong class="ask-title">Remove “${esc(habit.name)}”?</strong>
    <button type="button" id="ask-keep" class="ask-choice ask-primary">
      <b>Keep the days you did</b>
      <i>the habit leaves the list, the days stay in your graphs</i>
    </button>
    <button type="button" id="ask-wipe" class="ask-choice ask-wipe">
      <b>Delete it all</b>
      <i>the habit and every day you ticked go with it</i>
    </button>
    <div class="ask-foot"><button type="button" id="ask-cancel" class="ask-cancel">Cancel</button></div>`;
  document.body.appendChild(bar);
  const kill = () => { const el = document.getElementById('ask-bar'); if (el) el.remove(); };
  bar.querySelector('#ask-keep').addEventListener('click', () => { kill(); onKeep(); });
  bar.querySelector('#ask-wipe').addEventListener('click', () => { kill(); onWipe(); });
  bar.querySelector('#ask-cancel').addEventListener('click', kill);
  document.addEventListener('keydown', function esc(e) {
    if (e.key === 'Escape') { kill(); document.removeEventListener('keydown', esc); }
  });
  const keep = bar.querySelector('#ask-keep');
  if (keep) keep.focus();
}

function closeHabitPalette() {
  const old = document.getElementById('habit-palette');
  if (old) old.remove();
}

function openHabitPalette(habitId, anchor) {
  closeHabitPalette();
  const list = habits();
  const h = list.find((x) => x.id === habitId);
  if (!h || !anchor) return;
  const pop = document.createElement('div');
  pop.id = 'habit-palette';
  pop.className = 'habit-palette';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Colour for this habit');
  pop.innerHTML = HABIT_COLORS.map((c) => {
    const on = String(h.color || '').toLowerCase() === c.toLowerCase();
    return `<button type="button" class="sw${on ? ' on' : ''}" data-set-habit-color="${esc(habitId)}" data-color="${c}" aria-label="${c}" aria-pressed="${on ? 'true' : 'false'}" style="--dot:${c}"></button>`;
  }).join('');
  // The palette lives outside the page body, so it carries its own click
  // handling rather than relying on the view's delegated listener.
  pop.addEventListener('click', (ev) => {
    const sw = ev.target.closest ? ev.target.closest('.sw') : null;
    if (!sw) return;
    ev.preventDefault();
    ev.stopPropagation();
    setHabitColor(sw.getAttribute('data-set-habit-color'), sw.getAttribute('data-color'));
  });
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth || 180;
  const hh = pop.offsetHeight || 80;
  const left = Math.max(10, Math.min(window.innerWidth - w - 10, r.left - 10));
  let top = r.bottom + 8;
  if (top + hh > window.innerHeight - 10) top = Math.max(10, r.top - hh - 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function setHabitColor(habitId, colour) {
  if (!HEX_COLOUR.test(colour || '')) return;
  const h = habits().find((x) => x.id === habitId);
  if (!h) return;
  h.color = colour;
  h.colorPicked = true;
  closeHabitPalette();
  touch();
  route();
}


// Ticks on days that have not arrived yet are ignored here: the grid lets her
// tick ahead, but a day that has not happened cannot be "kept", and counting it
// pushed the share over 100%.
function habitTicksIn(habit, monthKey) {
  const checks = (habit && habit.checks) || {};
  const parts = String(monthKey || '').split('-').map(Number);
  const limit = parts.length === 2 ? daysCountedIn(parts[0], parts[1] - 1) : 0;
  return Object.keys(checks).filter((k) => {
    if (!checks[k] || k.indexOf(monthKey) !== 0) return false;
    const day = Number(k.slice(8, 10));
    return Number.isFinite(day) && day >= 1 && day <= limit;
  }).length;
}

function habitCount(habit, monthKey, total) {
  let done = 0;
  for (let i = 1; i <= total; i += 1) if (habit.checks && habit.checks[`${monthKey}-${pad(i)}`]) done += 1;
  return done;
}

function habitsLine(points) {
  if (!points.length) return '';
  const W = chartWidth(true), H = 196, L = 48, R = 24, T = 14, B = 42;
  const step = points.length > 1 ? (W - L - R) / (points.length - 1) : 0;
  const py = (v) => T + (1 - Math.min(100, Math.max(0, v)) / 100) * (H - T - B);
  const xy = points.map((p, i) => [L + i * step, p.value == null ? null : py(p.value)]);
  const grid = [0, 50, 100].map((v) => `<line x1="${L}" y1="${py(v).toFixed(1)}" x2="${W - R}" y2="${py(v).toFixed(1)}" stroke="currentColor" stroke-opacity="${v === 0 ? '0.22' : '0.09'}" /><text x="${L - 7}" y="${(py(v) + 3).toFixed(1)}" class="axis" text-anchor="end">${v}%</text>`).join('');
  // A month with nothing recorded is a gap in the line, not a zero.
  let d = '';
  let pen = false;
  xy.forEach((p, i) => {
    if (p[1] == null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)} `;
    pen = true;
  });
  const dots = xy.map((p, i) => (p[1] == null ? '' : `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3.4" style="fill:var(--accent)"><title>${esc(points[i].full || points[i].label)}: ${Math.round(points[i].value)}% of the days you kept${points[i].partial ? ' (so far this month)' : ''}</title></circle>`)).join('');
  const labels = points.map((p, i) => `<text x="${xy[i][0].toFixed(1)}" y="${(H - B + 16).toFixed(1)}" class="axis" text-anchor="middle">${esc(p.label)}</text>`).join('');
  return `<svg class="habit-lines" viewBox="0 0 ${W} ${H}" role="img" aria-label="Share of habit days kept, month by month">
    ${grid}
    <path d="${d}" fill="none" style="stroke:var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
    ${dots}${labels}
  </svg>
  <p class="chart-axis">Up: share of that month's habit days you kept, 0% to 100%. Along the bottom: month. A month with nothing recorded is a gap, not a zero; the month you are in is counted to today.</p>`;
}

function habitsGraph(habitList, y, m, key, total) {
  const monthNames = MONTHS.map((n) => n.slice(0, 3));
  if (!habitList.length) {
    return `<section class="card"><p class="empty-hint">Add a habit and its graph appears here.</p></section>`;
  }
  // Each habit is measured against the days it could actually have been kept:
  // from the day it was added, and only up to today when the month is this one.
  const rows = habitList.map((h, i) => {
    const counted = habitCountedDays(h, y, m);
    const done = habitTicksIn(h, key);
    const pct = counted ? Math.min(100, Math.round((done / counted) * 100)) : 0;
    return { label: h.name, value: pct, display: `${pct}%`, color: habitInk(h, i), done, counted };
  });
  const totalDone = rows.reduce((t, r) => t + r.done, 0);
  const totalCounted = rows.reduce((t, r) => t + r.counted, 0);
  const overall = totalCounted ? Math.min(100, Math.round((totalDone / totalCounted) * 100)) : 0;
  const months = [];
  for (let back = 5; back >= 0; back -= 1) {
    const dt = new Date(y, m - back, 1);
    const k = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}`;
    let ticks = 0;
    let possible = 0;
    habitList.forEach((h) => {
      const c = habitCountedDays(h, dt.getFullYear(), dt.getMonth());
      if (!c) return;
      possible += c;
      ticks += habitTicksIn(h, k);
    });
    const full = daysInMonth(dt.getFullYear(), dt.getMonth());
    const counted = daysCountedIn(dt.getFullYear(), dt.getMonth());
    months.push({
      label: monthNames[dt.getMonth()],
      full: `${monthNames[dt.getMonth()]} ${dt.getFullYear()}`,
      value: possible ? Math.min(100, (ticks / possible) * 100) : null,
      partial: counted > 0 && counted < full,
    });
  }
  const monthsWithData = months.filter((x) => x.value != null);
  const avg = monthsWithData.length ? Math.round(monthsWithData.reduce((t, x) => t + x.value, 0) / monthsWithData.length) : 0;
  const detail = rows.map((r) => `${r.done} of ${r.counted} days`).join(', ');
  return `<div class="habit-graph">
    <section class="card">
      <div class="card-head-row"><h3 class="card-title">Completion this month</h3><span class="card-count">${overall}% of all habit days kept</span></div>
      <p class="chart-sub">How many of the days you kept, one bar per habit, counted over ${esc(countedPhrase(y, m))} (${esc(detail)}).</p>
      ${moneyBars(rows, { max: 100, caption: `Bar length: share of that habit's days you kept, from 0% to 100% of the days counted above. The figure at the end of each bar is that share.` })}
    </section>
    <section class="card money-wide">
      <div class="card-head-row"><h3 class="card-title">The last six months</h3><span class="card-count">${avg}% average across the ${monthsWithData.length} month${monthsWithData.length === 1 ? '' : 's'} with data</span></div>
      <p class="chart-sub">Share of all habit days you kept, month by month, from ${months[0].full} to ${months[months.length - 1].full}. Months before a habit existed are left out.</p>
      ${monthsWithData.length > 1
        ? habitsLine(months)
        : `<div class="chart-single"><p class="single-value">${Math.round(monthsWithData[0].value)}%</p><p class="single-label">of the days you kept in ${esc(monthsWithData[0].full)}${monthsWithData[0].partial ? ', counted to today' : ''}. A line appears here once there are two months to compare.</p></div>`}
    </section>
  </div>`;
}

// The rows are built from the saved list every time, so what is on screen and
// what is saved can never drift apart after a drag.
function habitRowsHTML(habitList, y, m, key, total) {
  return habitList.map((h, hi) => {
    let done = 0;
    // The habit's own ink, on every day box and beside the name, so a row is
    // one colour even before anything is ticked.
    const color = habitInk(h, hi);
    const cells = Array.from({ length: total }, (_, i) => {
      const k = `${key}-${pad(i + 1)}`;
      const on = Boolean(h.checks && h.checks[k]);
      if (on) done += 1;
      const dow = new Date(y, m, i + 1).getDay();
      return `<button class="cell dot ${on ? 'on' : ''} ${dow === 0 || dow === 6 ? 'weekend' : ''}" style="--dot:${color}" data-habit="${h.id}" data-date="${k}" aria-label="${esc(h.name)} ${i + 1}"></button>`;
    }).join('');
    return `<div class="hg-row" data-habit-row="${h.id}" style="--dot:${color};--tick:${tickInk(color)}">
      <div class="hg-name"><button class="hdot" type="button" data-habit-color="${h.id}" title="Change colour" aria-label="Colour for ${esc(h.name)}"></button><input class="hname hname-edit" type="text" value="${esc(h.name)}" data-habit-name="${h.id}" aria-label="Habit name" title="Click to rename"><button class="del" data-del-habit="${h.id}" title="Remove habit">×</button></div>
      <div class="hg-days">${cells}</div>
      <div class="hg-total" data-count="${h.id}">${done}</div>
    </div>`;
  }).join('');
}

function renderHabits() {
  const d = state.cursor;
  const y = d.getFullYear();
  const m = d.getMonth();
  const key = `${y}-${pad(m + 1)}`;
  const total = daysInMonth(y, m);
  const habitList = habits();
  const mode = state.habitsMode || 'list';

  const head = `
    <div class="page-head">
      <div>
        <h2>Habits</h2>
        <p class="page-sub">${MONTHS[m]} ${y}</p>
      </div>
      ${periodNav('month', 'Previous month', 'Next month')}
    </div>
    <div class="money-toggle" role="tablist">
      <button class="${mode === 'list' ? 'on' : ''}" data-habits-mode="list" type="button">List</button>
      <button class="${mode === 'graph' ? 'on' : ''}" data-habits-mode="graph" type="button">Graph</button>
    </div>`;

  if (mode === 'graph') {
    els.view.innerHTML = head + habitsGraph(chartHabits(), y, m, key, total);
    return;
  }

  // On a phone the columns are narrow, so only every fifth day keeps its
  // number; the rest are there as a count of cells she can still tap.
  const headCells = Array.from({ length: total }, (_, i) => {
    const day = i + 1;
    const dow = new Date(y, m, day).getDay();
    const quiet = day % 5 === 0 || day === 1 ? '' : ' quiet';
    return `<span class="hg-day ${dow === 0 || dow === 6 ? 'weekend' : ''}${quiet}">${day}</span>`;
  }).join('');

  const body = habitRowsHTML(habitList, y, m, key, total);

  els.view.innerHTML = `${head}
    <section class="card">
      <div class="add-row" style="margin:0 0 14px">
        <textarea class="grow add-input" rows="1" data-add-input="habits" placeholder="Add a habit, like read 10 pages"></textarea>
        <button data-add="habits">Add</button>
      </div>
      ${habitList.length
    ? `<div class="scroll-list habit-scroll">
          <div class="habit-grid">
            <div class="hg-row hg-head"><div class="hg-name"></div><div class="hg-days">${headCells}</div><div class="hg-total">kept</div></div>
            ${body}
          </div>
        </div>`
    : '<p class="empty-hint">Add your first habit above. Every day of the month gets a box to tick.</p>'}
      ${archivedBlock()}
    </section>`;
}

// The quiet home for habits whose days were kept when the habit was removed.
// One link at the foot of the tab, closed until she opens it.
function archivedBlock() {
  const list = archivedHabits();
  if (!list.length) return '';
  const rows = list.map((h) => {
    const days = Object.keys(h.checks || {}).length;
    return `<div class="arch-row" data-arch-row="${h.id}">
      <span class="arch-dot" style="--dot:${esc(h.color || 'var(--accent)')}"></span>
      <span class="arch-name">${esc(h.name)}</span>
      <span class="arch-days">${days} day${days === 1 ? '' : 's'} kept</span>
      <button type="button" class="arch-del" data-arch-remove="${h.id}">Remove for good</button>
    </div>`;
  }).join('');
  return `<div class="archived-block">
    <button type="button" class="arch-toggle" data-arch-toggle aria-expanded="false">Archived habits (${list.length})</button>
    <div class="arch-list" hidden>${rows}</div>
  </div>`;
}

/* -------------------------------- progress -------------------------------- */

const MOOD_SCORE = { low: 1, flat: 2, okay: 3, good: 4, great: 5 };
const MOOD_WORD = ['', 'Low', 'Flat', 'Okay', 'Good', 'Great'];

// The width the last render was drawn at, so a window change can be noticed.
let lastChartW = 0;

// A chart is drawn in the width it will actually be shown at. A drawing made
// at 640 wide and squeezed into a phone shrinks its own numbers to a smudge;
// drawn at the phone's own width, a 10px number is 10px on the glass.
function chartWidth(full) {
  const vw = (els.view && els.view.clientWidth) || window.innerWidth || 640;
  const inner = Math.max(240, vw - 52);
  return Math.round(full ? inner : Math.max(240, (inner - 20) / 2));
}

/* --------------------------- chart helpers -------------------------------- */
// How much of a month has actually happened: all of a past month, the days so
// far of this one, none of a month still to come. Nothing is divided by days
// that have not happened.
function daysCountedIn(y, m) {
  const now = new Date();
  const first = new Date(y, m, 1);
  const cur = new Date(now.getFullYear(), now.getMonth(), 1);
  if (first > cur) return 0;
  if (first.getTime() === cur.getTime()) return now.getDate();
  return daysInMonth(y, m);
}

function countedPhrase(y, m) {
  const n = daysCountedIn(y, m);
  const now = new Date();
  const isCurrent = now.getFullYear() === y && now.getMonth() === m;
  if (!n) return 'no days yet';
  if (isCurrent) return `the ${n} day${n === 1 ? '' : 's'} so far this month`;
  return `all ${n} days of ${MONTHS[m]}`;
}

// A round step for a count axis, so it reads 0, 5, 10 and not 0, 7, 14.
function niceStep(top) {
  const steps = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
  return steps.find((st) => top / st <= 4) || 1000;
}

// Evenly spaced day numbers: 1, 5, 9 ... never 1, 2, 4, 6.
function dayTicks(days, W) {
  const n = W < 420 ? 5 : 8;
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(Math.round(1 + (i * (days - 1)) / (n - 1)));
  return Array.from(new Set(out)).filter((d) => d >= 1 && d <= days);
}

// The month a habit starts counting from: when it was added, or failing that
// the first day it was ever ticked.
function habitSinceMonth(h) {
  if (h && h.since) return String(h.since).slice(0, 7);
  const keys = Object.keys((h && h.checks) || {}).filter((k) => h.checks[k]).sort();
  return keys.length ? keys[0].slice(0, 7) : null;
}

// Days of that month the habit could have been kept: from the day it was added,
// and only up to today when the month is this one.
function habitEndMonth(h) {
  if (!h || !h.archivedAt) return null;
  const d = new Date(h.archivedAt);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

function habitCountedDays(h, y, m) {
  const key = `${y}-${pad(m + 1)}`;
  const end = daysCountedIn(y, m);
  if (!end) return 0;
  const since = habitSinceMonth(h);
  if (since && since > key) return 0;
  // A habit she deleted stops counting from the month she deleted it, so it
  // cannot pull the six-month average down after it is gone.
  const until = habitEndMonth(h);
  if (until && until < key) return 0;
  let start = 1;
  if (since === key) {
    const d = Number(String((h && h.since) || `${key}-01`).slice(8, 10));
    if (d >= 1) start = d;
  }
  let stop = end;
  if (until === key) {
    const d = new Date(h.archivedAt).getDate();
    if (d >= 1) stop = Math.min(end, d);
  }
  return Math.max(0, stop - start + 1);
}

function lastDays(n) {
  const out = [];
  const today = new Date();
  for (let i = n - 1; i >= 0; i -= 1) out.push(addDays(today, -i));
  return out;
}

function dayEntry(date) {
  return state.doc.days[dkey(date)] || {};
}

function moodOf(date) {
  const day = dayEntry(date);
  const mood = day.journal && day.journal.mood;
  return MOOD_SCORE[mood] || null;
}

function wroteOn(date) {
  const day = dayEntry(date);
  return Boolean(day.journal && (day.journal.text || '').trim());
}

function tasksDoneOn(date) {
  const day = dayEntry(date);
  if (!Array.isArray(day.top)) return 0;
  return day.top.filter((t) => t && t.done && (t.text || '').trim()).length;
}

function tasksOpenOn(date) {
  const day = dayEntry(date);
  if (!Array.isArray(day.top)) return 0;
  return day.top.filter((t) => t && !t.done && (t.text || '').trim()).length;
}

function habitChecked(habit, date) {
  return Boolean(habit.checks && habit.checks[dkey(date)]);
}

function habitStreakNow(habit) {
  let count = 0;
  let cursor = new Date();
  for (;;) {
    if (!habitChecked(habit, cursor)) break;
    count += 1;
    cursor = addDays(cursor, -1);
    if (count > 3000) break;
  }
  return count;
}

function journalStreakNow() {
  let count = 0;
  let cursor = new Date();
  for (;;) {
    if (!wroteOn(cursor)) break;
    count += 1;
    cursor = addDays(cursor, -1);
    if (count > 3000) break;
  }
  return count;
}

function sparkline(values, width, height, min, max, colour) {
  const usable = values.filter((v) => v !== null && v !== undefined);
  if (!usable.length) return '';
  const span = Math.max(1, values.length - 1);
  const points = [];
  values.forEach((v, i) => {
    if (v === null || v === undefined) return;
    const x = (i / span) * width;
    const y = height - ((v - min) / (max - min || 1)) * height;
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  const line = `M${points.join(' L')}`;
  const dots = points.length <= 45
    ? points.map((p) => {
      const [x, y] = p.split(',');
      return `<circle cx="${x}" cy="${y}" r="2.4" fill="${colour}" />`;
    }).join('')
    : '';
  return `<path d="${line}" fill="none" stroke="${colour}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" />${dots}`;
}

function barChart(values, width, height, colour, labels) {
  const max = Math.max(1, ...values);
  const gap = 3;
  const barW = Math.max(3, (width - gap * (values.length - 1)) / values.length);
  const bars = values.map((v, i) => {
    const h = v === 0 ? 0 : Math.max(2, (v / max) * height);
    const x = i * (barW + gap);
    return `<rect x="${x.toFixed(1)}" y="${(height - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${colour}" opacity="${v ? 1 : 0.25}" />`;
  }).join('');
  const marks = labels
    ? labels.map((l, i) => `<text x="${(i * (barW + gap) + barW / 2).toFixed(1)}" y="${height + 12}" font-size="8" text-anchor="middle" fill="currentColor" opacity="0.55">${esc(l)}</text>`).join('')
    : '';
  return `${bars}${marks}`;
}

function sectionCard(title, body, note) {
  return `<section class="card progress-card">
    <div class="progress-head">
      <h3 class="card-title">${esc(title)}</h3>
      ${note ? `<span class="progress-note">${esc(note)}</span>` : ''}
    </div>
    ${body}
  </section>`;
}

function emptyChart(message) {
  const guides = [22, 48, 74].map((y) => `<line x1="0" y1="${y}" x2="320" y2="${y}" stroke="currentColor" stroke-opacity="0.07" />`).join('');
  return `<div class="progress-empty">
    <svg viewBox="0 0 320 90" class="chart" aria-hidden="true">
      ${guides}
      <line x1="0" y1="90" x2="320" y2="90" stroke="currentColor" stroke-opacity="0.22" />
    </svg>
    <p>${esc(message)}</p>
  </div>`;
}


/* --------------------------------- money --------------------------------- */

const MONEY_CATEGORIES = ['Bills', 'Food', 'Travel', 'Study', 'Fun', 'Other'];

// A money row is an object, never a list of cells. Rows added by the "+ Add"
// button used to be pushed as cell arrays, and an array silently drops any
// named property when it is turned into JSON, so the name and the amount she
// typed were lost on every save. This builds the real row shape.
function blankMoneyRow(kind) {
  return kind === 'expenses'
    ? { label: '', category: 'Food', other: '', amount: '' }
    : { label: '', amount: '' };
}

function blankMoneyRowCheck(kind, row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return blankMoneyRow(kind);
  if (typeof row.label !== 'string') row.label = '';
  if (row.amount == null) row.amount = '';
  if (kind === 'expenses') {
    if (typeof row.category !== 'string' || !row.category) row.category = 'Food';
    if (typeof row.other !== 'string') row.other = '';
  }
  return row;
}

// Older saves can hold the broken cell-array rows. Turn them back into real
// rows and drop the empty tail they left behind, keeping one row to type in.
function repairFinance(d) {
  const f = d && d.finance;
  if (!f || typeof f !== 'object') return;
  Object.keys(f).forEach((key) => {
    const m = f[key];
    if (!m || typeof m !== 'object') { delete f[key]; return; }
    if (typeof m.notes !== 'string') m.notes = '';
    ['income', 'bills', 'expenses'].forEach((kind) => {
      const list = m[kind];
      if (!Array.isArray(list)) { m[kind] = [blankMoneyRow(kind)]; return; }
      const rows = list.map((row) => blankMoneyRowCheck(kind, row));
      while (rows.length > 1) {
        const last = rows[rows.length - 1];
        const empty = !String(last.label || '').trim() && !String(last.amount == null ? '' : last.amount).trim() && !String(last.other || '').trim();
        if (!empty) break;
        rows.pop();
      }
      m[kind] = rows.length ? rows : [blankMoneyRow(kind)];
    });
  });
}

function moneyMonth(key) {
  const f = state.doc.finance;
  if (!f[key] || typeof f[key] !== 'object') {
    f[key] = {
      income: [blankMoneyRow('income')],
      bills: [blankMoneyRow('bills')],
      expenses: [blankMoneyRow('expenses')],
      notes: '',
    };
  }
  const m = f[key];
  ['income', 'bills', 'expenses'].forEach((list) => {
    if (!Array.isArray(m[list]) || !m[list].length) m[list] = [blankMoneyRow(list)];
    else m[list] = m[list].map((row) => blankMoneyRowCheck(list, row));
  });
  if (typeof m.notes !== 'string') m.notes = '';
  return m;
}

// Only a plain number counts. "abc", "1e5" and a 21-digit string are not
// quietly read as something else: they come back as NaN and the row says so.
function moneyNumber(v) {
  const raw = String(v == null ? '' : v).trim().replace(/,/g, '');
  if (!raw) return 0;
  if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(raw)) return NaN;
  const digits = raw.replace(/[^0-9]/g, '').replace(/^0+/, '');
  if (digits.length > 15) return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function moneySum(list) {
  return (list || []).reduce((t, r) => {
    const n = moneyNumber(r.amount);
    return Number.isFinite(n) ? t + n : t;
  }, 0);
}

// Marks every amount that is not a number and says how many were left out.
function moneyProblems() {
  let bad = 0;
  document.querySelectorAll('.money-row .money-amount').forEach((el) => {
    const wrong = el.value.trim() !== '' && !Number.isFinite(moneyNumber(el.value));
    el.classList.toggle('money-bad', wrong);
    el.setAttribute('aria-invalid', wrong ? 'true' : 'false');
    if (wrong) bad += 1;
  });
  const note = document.querySelector('.money-bad-note');
  if (note) {
    note.hidden = bad === 0;
    note.textContent = bad === 1
      ? '1 amount is not a number, so it is not counted.'
      : `${bad} amounts are not numbers, so they are not counted.`;
  }
  return bad;
}

function moneyTotals(m) {
  const income = moneySum(m.income);
  const bills = moneySum(m.bills);
  const expenses = moneySum(m.expenses);
  return { income, bills, expenses, out: bills + expenses, left: income - bills - expenses };
}

function money(amount) {
  const n = Math.round(amount * 100) / 100;
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const str = abs % 1 === 0 ? String(abs) : abs.toFixed(2);
  return `${sign}${str}`;
}

/* A plain four-function calculator that shows the whole sum while she types it:
   the expression on the top line, the answer underneath. */
const calcState = { expr: '', lastExpr: '', result: '0', justEvaluated: false };

function calcDisplay() {
  if (calcState.justEvaluated) return calcState.result;
  const preview = calcPreview();
  if (preview != null) return preview;
  return calcState.expr || '0';
}
function calcExpression() { return calcState.justEvaluated ? calcState.lastExpr : calcState.expr; }

function calcRound(v) {
  return String(Math.round(v * 1e10) / 1e10);
}

// Works the sum out from what is on screen, with the usual order of operations.
function calcEval(text) {
  const tokens = String(text || '').replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').match(/(\d+\.?\d*|\.\d+|[+\-*/])/g);
  if (!tokens) return null;
  const out = [];
  const ops = [];
  const prec = { '+': 1, '-': 1, '*': 2, '/': 2 };
  let lastWasOp = true;
  tokens.forEach((t) => {
    if (prec[t]) {
      if (t === '-' && lastWasOp) out.push('0');
      while (ops.length && prec[ops[ops.length - 1]] >= prec[t]) out.push(ops.pop());
      ops.push(t);
      lastWasOp = true;
    } else {
      out.push(t);
      lastWasOp = false;
    }
  });
  while (ops.length) out.push(ops.pop());
  const stack = [];
  for (let i = 0; i < out.length; i += 1) {
    const t = out[i];
    if (prec[t]) {
      const b = Number(stack.pop());
      const a = Number(stack.pop());
      if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
      let v;
      if (t === '+') v = a + b;
      else if (t === '-') v = a - b;
      else if (t === '*') v = a * b;
      else { if (b === 0) return 'Error'; v = a / b; }
      stack.push(v);
    } else {
      stack.push(Number(t));
    }
  }
  const value = stack.pop();
  return Number.isFinite(value) ? calcRound(value) : null;
}

function calcPreview() {
  const text = calcState.expr;
  if (!/[+\-*/]/.test(text.replace(/^-/, ''))) return null;
  const v = calcEval(text);
  return v === 'Error' ? 'Error' : v;
}

function calcPaint() {
  const screen = document.getElementById('calc-screen');
  if (screen) screen.textContent = calcDisplay();
  const line = document.getElementById('calc-expr');
  if (line) {
    line.textContent = calcExpression() || '0';
    line.classList.toggle('is-empty', !calcExpression());
  }
}

function calcPress(key) {
  const c = calcState;
  const isOp = key === '+' || key === '-' || key === '*' || key === '/';
  if (key === 'clear') {
    c.expr = ''; c.lastExpr = ''; c.result = '0'; c.justEvaluated = false;
  } else if (key === 'back') {
    if (c.justEvaluated) { c.expr = ''; c.lastExpr = ''; c.justEvaluated = false; c.result = '0'; }
    else { c.expr = c.expr.slice(0, -1); if (c.expr === '-' || c.expr === '') c.result = '0'; }
  } else if (key === '=') {
    if (!c.expr) return;
    const v = calcEval(c.expr);
    if (v == null) return;
    c.lastExpr = c.expr;
    c.result = String(v);
    c.justEvaluated = true;
  } else if (isOp) {
    if (c.justEvaluated) { c.expr = c.result; c.justEvaluated = false; }
    if (!c.expr) c.expr = '0';
    if (/[+\-*/]$/.test(c.expr)) c.expr = c.expr.slice(0, -1);
    c.expr += key;
  } else if (key === '.') {
    if (c.justEvaluated) { c.expr = ''; c.justEvaluated = false; }
    const tail = c.expr.split(/[+\-*/]/).pop();
    if (tail.indexOf('.') === -1) c.expr += tail === '' ? '0.' : '.';
  } else {
    if (c.justEvaluated) { c.expr = ''; c.justEvaluated = false; }
    const tail = c.expr.split(/[+\-*/]/).pop();
    if (tail.replace('.', '').length >= 12) return;
    if (tail === '0') c.expr = c.expr.slice(0, -1) + key;
    else c.expr += key;
  }
  calcPaint();
}

function calcCardHTML() {
  const key = (k) => `<button type="button" class="calc-key${k.cls ? ' ' + k.cls : ''}" data-calc="${k.v}">${k.label}</button>`;
  const keys = [
    { v: 'clear', label: 'C', cls: 'fn' }, { v: 'back', label: '⌫', cls: 'fn' },
    { v: '/', label: '÷', cls: 'op' }, { v: '*', label: '×', cls: 'op' },
    { v: '7', label: '7' }, { v: '8', label: '8' }, { v: '9', label: '9' }, { v: '-', label: '−', cls: 'op' },
    { v: '4', label: '4' }, { v: '5', label: '5' }, { v: '6', label: '6' }, { v: '+', label: '+', cls: 'op' },
    { v: '1', label: '1' }, { v: '2', label: '2' }, { v: '3', label: '3' }, { v: '=', label: '=', cls: 'eq' },
    { v: '0', label: '0', cls: 'zero' }, { v: '.', label: '.' },
  ];
  return `<section class="card calc-card">
    <div class="card-head-row"><h3 class="card-title">Calculator</h3><span class="card-count">basic</span></div>
    <div class="calc-screen">
      <div class="calc-expr" id="calc-expr">${esc(calcExpression() || '0')}</div>
      <div class="calc-answer" id="calc-screen">${esc(calcDisplay())}</div>
    </div>
    <div class="calc-keys">${keys.map(key).join('')}</div>
  </section>`;
}

function moneyRows(list, key, kind, monthKey) {
  return list.map((row, i) => {
    const base = `finance.${monthKey}.${kind}.${i}`;
    const cat = kind === 'expenses'
      ? `<select class="money-cat" data-bind="${base}.category">${MONEY_CATEGORIES.map((c) => `<option value="${c}"${(row.category || 'Other') === c ? ' selected' : ''}>${c}</option>`).join('')}</select>`
      : '';
    // Picking Other asks what it was, and that name is what the category chart shows.
    const other = kind === 'expenses' && (row.category || 'Other') === 'Other'
      ? `<input type="text" class="money-other" data-bind="${base}.other" value="${esc(row.other || '')}" placeholder="What was it?" aria-label="What the other expense was">`
      : '';
    return `<div class="money-row${kind === 'expenses' ? ' money-row-cat' : ''}">
      <textarea class="grow money-label" rows="1" data-bind="${base}.label" placeholder="${kind === 'income' ? 'Where it came from' : kind === 'bills' ? 'Which bill' : 'What you spent on'}">${esc(row.label || '')}</textarea>
      ${cat || other ? `<div class="money-cat-cell">${cat}${other}</div>` : ''}
      <input type="text" class="money-amount" inputmode="decimal" data-bind="${base}.amount" value="${esc(row.amount == null ? '' : String(row.amount))}" placeholder="0">
      <button class="del" data-del-row="${base}" title="Remove" aria-label="Remove">×</button>
    </div>`;
  }).join('');
}

function moneyTable(title, list, key, kind, monthKey, total) {
  return `<section class="card money-card">
    <div class="card-head-row">
      <h3 class="card-title">${title}</h3>
      <span class="card-count">${total == null ? '' : money(total)}</span>
    </div>
    <div class="scroll-list">${moneyRows(list, key, kind, monthKey)}</div>
    <div class="add-row">
      <button class="ghost" data-add-row="finance.${monthKey}.${kind}">+ Add ${kind === 'income' ? 'income' : kind === 'bills' ? 'bill' : 'expense'}</button>
    </div>
  </section>`;
}

function moneyBars(pairs, opts) {
  // Hand-drawn bars: no chart library, and it stays legible at phone width.
  const o = opts || {};
  const top = o.max != null ? o.max : Math.max(1, ...pairs.map((p) => Math.abs(p.value)));
  const rows = pairs.map((p) => {
    const share = Math.min(100, (Math.abs(p.value) / top) * 100);
    const w = p.value === 0 ? 0 : Math.max(1.5, share);
    return `<div class="bar-row">
      <span class="bar-label"><i class="bar-dot" style="background:${p.color || 'var(--accent)'}"></i>${esc(p.label)}</span>
      <span class="bar-track"><span class="bar-fill" style="width:${w}%;background:${p.color || 'var(--accent)'}"></span></span>
      <span class="bar-value">${esc(p.display != null ? p.display : money(p.value))}</span>
    </div>`;
  }).join('');
  const scale = o.scale === false ? '' : `<p class="chart-axis">${esc(o.caption || `Bar length: ${o.measure || 'amount in rupees'}, from ${money(0)} to ${money(top)} (the full width). The figure at the end of each bar is that amount.`)}</p>`;
  return `<div class="bars">${rows}</div>${scale}`;
}

// A round step for a money axis: 0, 2000, 4000 rather than 0, 3250, 6500.
function moneyStep(top) {
  const steps = [100, 200, 250, 500, 1000, 2000, 2500, 5000, 10000, 20000, 25000, 50000, 100000, 250000, 500000];
  return steps.find((st) => top / st <= 4) || 1000000;
}

function moneyLine(points, opts) {
  const o = opts || {};
  if (!points.length) return '';
  // Rupee labels are wide, so the side gets room for them; the whole drawing is
  // made at the width of the card it sits in.
  const W = chartWidth(true), H = 236, T = 14, B = 42;
  const peak = Math.max(1, ...points.filter((p) => p.value != null).map((p) => p.value));
  // Round money on the side too: a tick reading 3,250 is not a scale anyone
  // wants to read off a chart.
  const mStep = moneyStep(peak);
  const max = Math.ceil(peak / mStep) * mStep;
  const tickVals = [];
  for (let v = 0; v <= max; v += mStep) tickVals.push(v);
  const L = Math.max(46, 12 + Math.max(...tickVals.map((v) => money(v).length)) * 5.8);
  const R = 18;
  const px = (i) => L + (points.length > 1 ? (i / (points.length - 1)) * (W - L - R) : 0);
  const py = (v) => T + (1 - v / max) * (H - T - B);
  const grid = tickVals.map((v) => `<line x1="${L}" y1="${py(v).toFixed(1)}" x2="${W - R}" y2="${py(v).toFixed(1)}" stroke="currentColor" stroke-opacity="${v === 0 ? '0.22' : '0.09'}" /><text x="${L - 7}" y="${(py(v) + 3).toFixed(1)}" class="axis" text-anchor="end">${esc(money(v))}</text>`).join('');
  let d = '';
  let pen = false;
  points.forEach((p, i) => {
    if (p.value == null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${px(i).toFixed(1)},${py(p.value).toFixed(1)} `;
    pen = true;
  });
  const dots = points.map((p, i) => (p.value == null ? '' : `<circle cx="${px(i).toFixed(1)}" cy="${py(p.value).toFixed(1)}" r="3.4" style="fill:${p.partial ? 'none' : 'var(--accent)'};stroke:var(--accent)" stroke-width="${p.partial ? 1.6 : 0}"><title>${esc(p.full || p.label)}: ${money(p.value)} spent${p.partial ? ' so far this month' : ''}</title></circle>`)).join('');
  const labels = points.map((p, i) => `<text x="${px(i).toFixed(1)}" y="${(H - B + 16).toFixed(1)}" class="axis" text-anchor="middle">${esc(p.label)}</text>`).join('');
  return `<p class="chart-sub">${esc(o.sub || '')}</p>
  <svg class="money-line" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.label || 'Spending month by month')}">${grid}
    <path d="${d}" fill="none" style="stroke:var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
    ${dots}${labels}
  </svg>
  <p class="chart-axis">Up: rupees spent that month, from ${esc(money(0))} to ${esc(money(max))}. Along the bottom: month. A hollow dot is the month you are in, which is not over yet.</p>`;
}


// Keeps the four totals and the "left" line honest while she types, without
// re-rendering the page and stealing the caret.
function refreshMoneySummary(monthKey) {
  const box = document.querySelector('.money-summary');
  if (!box || !monthKey || !state.doc.finance[monthKey]) return;
  const t = moneyTotals(moneyMonth(monthKey));
  const cells = box.querySelectorAll('.sum-value');
  if (cells.length === 4) {
    cells[0].textContent = money(t.income);
    cells[1].textContent = money(t.bills);
    cells[2].textContent = money(t.expenses);
    cells[3].textContent = money(t.left);
    cells[3].className = `sum-value ${t.left < 0 ? 'neg' : 'pos'}`;
  }
  // The card headers show the same numbers, so they move in the same keystroke.
  const heads = document.querySelectorAll('.money-card .card-count');
  if (heads.length >= 3) {
    heads[0].textContent = money(t.income);
    heads[1].textContent = money(t.bills);
    heads[2].textContent = money(t.expenses);
  }
  moneyProblems();
}

function renderMoney() {
  const d = state.cursor;
  const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  const m = moneyMonth(key);
  const t = moneyTotals(m);
  const label = `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  const mode = state.moneyMode || 'list';

  const head = `<div class="page-head">
      <div>
        <h2>Money</h2>
        <p class="page-sub">${label}</p>
      </div>
      ${periodNav('month', 'Previous month', 'Next month')}
    </div>
    <div class="money-toggle" role="tablist">
      <button class="${mode === 'list' ? 'on' : ''}" data-money-mode="list" type="button">List</button>
      <button class="${mode === 'graph' ? 'on' : ''}" data-money-mode="graph" type="button">Graph</button>
    </div>`;

  if (mode === 'graph') {
    // Every row gets its own ink, in the order they are drawn, so no two rows
    // can end up the same colour and the dot beside each name is its key.
    const CAT_INKS = ['var(--dot-1)', 'var(--dot-2)', 'var(--dot-4)', 'var(--dot-3)', 'var(--dot-6)', 'var(--dot-8)', 'var(--dot-9)', 'var(--dot-5)'];
    const catTotals = new Map();
    // Bills belong in this chart too: they are money that went out, and leaving
    // them out made the graph disagree with the totals above it.
    m.bills.forEach((r) => {
      const amount = moneyNumber(r.amount);
      if (!amount) return;
      const label = r.label && r.label.trim() ? r.label.trim() : 'Bills';
      catTotals.set(label, (catTotals.get(label) || 0) + amount);
    });
    m.expenses.forEach((r) => {
      const amount = moneyNumber(r.amount);
      if (!amount) return;
      const cat = r.category || 'Other';
      const label = cat === 'Other' && r.other && r.other.trim() ? r.other.trim() : cat;
      catTotals.set(label, (catTotals.get(label) || 0) + amount);
    });
    const byCat = [...catTotals.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([label, value], i) => ({ label, value, color: CAT_INKS[i % CAT_INKS.length] }));

    const months = [];
    for (let i = 5; i >= 0; i -= 1) {
      const dt = new Date(d.getFullYear(), d.getMonth() - i, 1);
      const k = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}`;
      const entry = state.doc.finance[k];
      const tt = entry ? moneyTotals(entry) : { out: 0, income: 0, left: 0 };
      // A month with nothing recorded is a gap in the line, not a zero.
      const hasRows = Boolean(entry) && (tt.out > 0 || tt.income > 0);
      const full = daysInMonth(dt.getFullYear(), dt.getMonth());
      const counted = daysCountedIn(dt.getFullYear(), dt.getMonth());
      months.push({
        label: MONTHS[dt.getMonth()].slice(0, 3),
        full: `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`,
        value: hasRows ? tt.out : null,
        key: k,
        partial: counted > 0 && counted < full,
      });
    }

    els.view.innerHTML = `${head}
      <div class="money-grid">
        <section class="card">
          <div class="card-head-row"><h3 class="card-title">In and out this month</h3><span class="card-count">${label}</span></div>
          <p class="chart-sub">Money in, bills, expenses and what is left, for ${esc(label)}.</p>
          ${moneyBars([
            { label: 'In', value: t.income, color: 'var(--dot-8)' },
            { label: 'Bills', value: t.bills, color: 'var(--dot-2)' },
            { label: 'Expenses', value: t.expenses, color: 'var(--dot-1)' },
            { label: 'Out', value: t.out, color: 'var(--dot-9)' },
            { label: 'Left', value: t.left, color: 'var(--dot-3)' },
          ], { max: (() => { const peak = Math.max(t.income, t.bills, t.expenses, t.out, Math.abs(t.left), 1); const st = moneyStep(peak); return Math.ceil(peak / st) * st; })() })}
          <p class="money-note">${t.left < 0 ? `You are ${money(Math.abs(t.left))} over this month.` : `${money(t.left)} left of ${money(t.income)}.`}</p>
        </section>
        <section class="card">
          <div class="card-head-row"><h3 class="card-title">Where the money went</h3><span class="card-count">${money(t.out)} spent in total this month</span></div>
          <p class="chart-sub">What you spent this month, one bar per bill or expense category, longest first.</p>
          ${byCat.length ? moneyBars(byCat, { measure: 'amount in rupees' }) : '<p class="empty-hint">Nothing spent yet this month. Add expenses on the List tab and they appear here.</p>'}
        </section>
        <section class="card money-wide">
          <div class="card-head-row"><h3 class="card-title">Total spend, last six months</h3><span class="card-count">${money(months.reduce((t, x) => t + (x.value || 0), 0))} spent across those months</span></div>
          ${months.some((x) => x.value != null) ? moneyLine(months, { sub: `What you spent in each of the last six months, ${months[0].full} to ${months[months.length - 1].full}. Months with nothing recorded are gaps.` }) : '<p class="empty-hint">No spending recorded yet. The line appears once a month has entries.</p>'}
        </section>
      </div>`;
    relaxSpelling(els.view);
    growAll(els.view);
    refreshScrollCues(els.view);
    return;
  }

  els.view.innerHTML = `${head}
    <div class="money-summary card">
      <div><span class="sum-label">In</span><span class="sum-value">${money(t.income)}</span></div>
      <div><span class="sum-label">Bills</span><span class="sum-value">${money(t.bills)}</span></div>
      <div><span class="sum-label">Expenses</span><span class="sum-value">${money(t.expenses)}</span></div>
      <div><span class="sum-label">Left</span><span class="sum-value ${t.left < 0 ? 'neg' : 'pos'}">${money(t.left)}</span></div>
      <p class="money-bad-note" hidden></p>
    </div>
    <div class="money-grid">
      ${moneyTable('Income', m.income, 'income', 'income', key, t.income)}
      ${moneyTable('Bills', m.bills, 'bills', 'bills', key, t.bills)}
      ${moneyTable('Expenses', m.expenses, 'expenses', 'expenses', key, t.expenses)}
      ${calcCardHTML()}
      <section class="card money-wide">
        <div class="card-head-row"><h3 class="card-title">Notes</h3><span class="card-count">${label}</span></div>
        <textarea class="lined month-notes" data-bind="finance.${key}.notes" placeholder="What you want to remember about this month">${esc(m.notes)}</textarea>
      </section>
    </div>`;
  relaxSpelling(els.view);
  growAll(els.view);
  applyRuleMetrics(els.view);
  refreshScrollCues(els.view);
  moneyProblems();
}

// One line per habit across the month: the line is the number of days she has
// kept it so far, so it climbs when she keeps it and stays flat when she
// misses. No shading, just the lines. The latest number is printed at the end
// of each line, so nothing has to be hovered to be read.
function habitLineChart(habitList, y, m) {
  if (!habitList.length) return emptyChart('No habits yet. Add one on the Habits tab and the lines appear here.');
  const days = daysInMonth(y, m);
  const key = `${y}-${pad(m + 1)}`;
  const W = chartWidth(true), H = 236, T = 14, B = 42;
  const series = habitList.map((h, i) => {
    let kept = 0;
    const pts = [];
    for (let d = 1; d <= days; d += 1) {
      if (h.checks && h.checks[`${key}-${pad(d)}`]) kept += 1;
      pts.push({ d, v: kept });
    }
    return { name: h.name, color: habitInk(h, i), pts, total: kept };
  }).sort((a, b) => a.total - b.total);
  const top = Math.max(1, ...series.map((sr) => sr.total));
  const st = niceStep(top);
  const yTop = Math.ceil(top / st) * st;
  const ticks = [];
  for (let v = 0; v <= yTop; v += st) ticks.push(v);
  const L = Math.max(34, 12 + Math.max(...ticks.map((v) => String(v).length)) * 5.8);
  const R = 34;
  const px = (d) => L + ((d - 1) / Math.max(1, days - 1)) * (W - L - R);
  const py = (v) => T + (1 - v / yTop) * (H - T - B);
  const grid = ticks.map((v) => `<line x1="${L}" y1="${py(v).toFixed(1)}" x2="${W - R}" y2="${py(v).toFixed(1)}" stroke="currentColor" stroke-opacity="${v === 0 ? '0.22' : '0.09'}" /><text x="${L - 7}" y="${(py(v) + 3).toFixed(1)}" class="axis" text-anchor="end">${v}</text>`).join('');
  const shapes = series.map((sr) => {
    const line = sr.pts.map((p, i) => `${i ? 'L' : 'M'}${px(p.d).toFixed(1)},${py(p.v).toFixed(1)}`).join(' ');
    const last = sr.pts[sr.pts.length - 1];
    const dots = sr.pts.map((p) => `<circle cx="${px(p.d).toFixed(1)}" cy="${py(p.v).toFixed(1)}" r="2" style="fill:${sr.color}"><title>${esc(sr.name)} · day ${p.d}: ${p.v} kept</title></circle>`).join('');
    return `<path d="${line}" fill="none" style="stroke:${sr.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
      ${dots}
      <text x="${(W - R + 6).toFixed(1)}" y="${(py(last.v) + 3.5).toFixed(1)}" class="end-label" style="fill:${sr.color}">${last.v}</text>`;
  }).join('');
  const xLabels = dayTicks(days, W).map((d) => `<text x="${px(d).toFixed(1)}" y="${(H - B + 16).toFixed(1)}" class="axis" text-anchor="middle">${d}</text>`).join('');
  const legend = series.map((sr) => `<span class="legend-item"><i style="background:${sr.color}"></i>${esc(sr.name)} <b>${sr.total}</b></span>`).join('');
  const readout = esc(JSON.stringify(series.map((sr) => ({ n: sr.name, vs: sr.pts.map((p) => String(p.v)) }))));
  return `<p class="chart-sub">Days you kept each habit, counted up day by day through ${MONTHS[m]} ${y}.</p>
  <div class="habit-lines-wrap">
    <svg viewBox="0 0 ${W} ${H}" class="habit-lines" data-readout="${readout}" data-days="${days}" data-pad="${L},${R}" role="img" aria-label="Days kept so far this month, one line per habit">${grid}${shapes}${xLabels}</svg>
    <p class="chart-axis">Up: days kept so far this month. Along the bottom: day of the month. Each line across is ${st} day${st === 1 ? '' : 's'}.</p>
    <p class="chart-readout" hidden></p>
    <div class="legend">${legend}</div>
  </div>`;
}

// The one chart shape the whole Progress page uses: lines only, points joined,
// light horizontal grid, day numbers along the bottom, and the latest value
// printed at the end of each line. No shading anywhere.
function progressLineChart(cfg) {
  const days = cfg.days;
  const series = cfg.series;
  const W = chartWidth(false), H = 236, T = 14, B = 42;
  const values = [];
  series.forEach((sr) => sr.pts.forEach((v) => { if (v != null) values.push(v); }));
  let yTop = Math.max(1, cfg.yTop || Math.max(1, ...values));
  let ticks;
  let stepNote = '';
  if (cfg.integer) {
    const st = niceStep(yTop);
    yTop = Math.ceil(yTop / st) * st;
    ticks = [];
    for (let v = 0; v <= yTop; v += st) ticks.push(v);
    const word = cfg.unitWord || '';
    stepNote = ` Each line across is ${st} ${st === 1 ? (cfg.unitWordOne || word) : word}.`;
  } else {
    ticks = cfg.ticks || [0, Math.round(yTop / 2), yTop];
  }
  const unit = cfg.unit || '';
  const tickLabel = cfg.tickLabel || ((v) => `${v}${unit}`);
  const tickTexts = ticks.map((v) => String(tickLabel(v)));
  const L = Math.max(34, 12 + Math.max(...tickTexts.map((t) => t.length)) * 5.8);
  const R = 34;
  const px = (d) => L + ((d - 1) / Math.max(1, days - 1)) * (W - L - R);
  const py = (v) => T + (1 - v / yTop) * (H - T - B);
  const grid = ticks.map((v, i) => `<line x1="${L}" y1="${py(v).toFixed(1)}" x2="${W - R}" y2="${py(v).toFixed(1)}" stroke="currentColor" stroke-opacity="${v === 0 ? '0.22' : '0.09'}" /><text x="${L - 7}" y="${(py(v) + 3).toFixed(1)}" class="axis" text-anchor="end">${esc(tickTexts[i])}</text>`).join('');
  const lines = series.map((sr) => {
    let d = '';
    let pen = false;
    sr.pts.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${px(i + 1).toFixed(1)},${py(v).toFixed(1)} `;
      pen = true;
    });
    const dots = sr.pts.map((v, i) => (v == null ? '' : `<circle cx="${px(i + 1).toFixed(1)}" cy="${py(v).toFixed(1)}" r="2" style="fill:${sr.color}"><title>${esc(sr.name)} · day ${i + 1}: ${esc(String(cfg.valueLabel ? cfg.valueLabel(v) : `${v}${unit}`))}</title></circle>`)).join('');
    let lastIdx = -1;
    sr.pts.forEach((v, i) => { if (v != null) lastIdx = i; });
    const end = lastIdx >= 0 ? `<text x="${(W - R + 6).toFixed(1)}" y="${(py(sr.pts[lastIdx]) + 3.5).toFixed(1)}" class="end-label" style="fill:${sr.color}">${esc(String(cfg.valueLabel ? cfg.valueLabel(sr.pts[lastIdx]) : `${sr.pts[lastIdx]}${unit}`))}</text>` : '';
    return `<path d="${d}" fill="none" style="stroke:${sr.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />${dots}${end}`;
  }).join('');
  const xLabels = dayTicks(days, W).map((d) => `<text x="${px(d).toFixed(1)}" y="${(H - B + 16).toFixed(1)}" class="axis" text-anchor="middle">${d}</text>`).join('');
  const axes = cfg.axes ? `<p class="chart-axis">${esc(cfg.axes + stepNote)}</p>` : '';
  const legend = cfg.legend === false ? '' : `<div class="legend">${series.map((sr) => `<span class="legend-item"><i style="background:${sr.color}"></i>${esc(sr.name)}${sr.total != null ? ` <b>${esc(String(sr.total))}</b>` : ''}</span>`).join('')}</div>`;
  const readout = esc(JSON.stringify(series.map((sr) => ({
    n: sr.name,
    vs: sr.pts.map((v) => (v == null ? null : String(cfg.valueLabel ? cfg.valueLabel(v) : `${v}${unit}`))),
  }))));
  return `<p class="chart-sub">${esc(cfg.sub || '')}</p>
  <div class="habit-lines-wrap">
    <svg viewBox="0 0 ${W} ${H}" class="habit-lines" data-readout="${readout}" data-days="${days}" data-pad="${L},${R}" role="img" aria-label="${esc(cfg.label || 'Progress chart')}">${grid}${lines}${xLabels}</svg>
    ${axes}
    <p class="chart-readout" hidden></p>
    ${legend}
  </div>`;
}

/* ------------------------- progress history ------------------------------ */
/* What a day came to, written down as it happens. The numbers are stored, not
   recomputed later: a day that ended at 2 of 3 stays 2 of 3 even after the
   things on it are edited or the habit list changes. Habits are kept in the
   same record so a habit line can be added later without rebuilding history. */

function progressCountsFor(key) {
  const day = state.doc && state.doc.days ? state.doc.days[key] : null;
  const top = day && Array.isArray(day.top) ? day.top : [];
  const written = top.filter((t) => t && String(t.text || '').trim());
  const done = written.filter((t) => t && t.done).length;
  const total = written.length;
  const list = habits();
  const hTotal = list.length;
  const hDone = list.filter((h) => h.checks && h.checks[key]).length;
  return {
    done,
    total,
    hDone,
    hTotal,
    pct: total ? Math.round((done / total) * 100) : null,
  };
}

function recordProgress(key) {
  if (!key || !state.doc || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
  if (!state.doc.progress || typeof state.doc.progress !== 'object') state.doc.progress = {};
  state.doc.progress[key] = Object.assign(progressCountsFor(key), { at: Date.now(), src: 'live' });
}

// A day that was written before this history existed is filled in from what is
// saved on it, and marked so the page can say where the number came from.
function backfillProgress() {
  const doc = state.doc;
  if (!doc) return 0;
  if (!doc.progress || typeof doc.progress !== 'object' || Array.isArray(doc.progress)) doc.progress = {};
  const keys = new Set(Object.keys(doc.days || {}));
  habits().forEach((h) => {
    const checks = (h && h.checks) || {};
    Object.keys(checks).forEach((k) => { if (checks[k]) keys.add(k); });
  });
  let made = 0;
  keys.forEach((k) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || doc.progress[k]) return;
    const c = progressCountsFor(k);
    if (!c.total && !c.hDone) return;
    doc.progress[k] = Object.assign(c, { at: Date.now(), src: 'derived' });
    made += 1;
  });
  return made;
}

function progressMonthSeries(y, m) {
  const days = daysInMonth(y, m);
  const key = `${y}-${pad(m + 1)}`;
  const today = todayKey();
  const pts = [];
  let planned = 0;
  let nothing = 0;
  let derived = 0;
  for (let d = 1; d <= days; d += 1) {
    const k = `${key}-${pad(d)}`;
    const rec = state.doc.progress ? state.doc.progress[k] : null;
    const label = `${d} ${MONTHS[m]}`;
    if (rec && rec.total) {
      pts.push({ d, pct: rec.pct, label: `${label}: ${rec.done} of ${rec.total} things (${rec.pct}%)` });
      planned += 1;
      if (rec.src === 'derived') derived += 1;
    } else if (rec && rec.hDone > 0 && rec.hTotal > 0) {
      // No three things written, but habits kept: that is a real day, drawn as
      // its own square rather than the hollow ring that means nothing planned.
      const hpct = Math.round((rec.hDone / rec.hTotal) * 100);
      pts.push({ d, pct: hpct, habitOnly: true, label: `${label}: ${rec.hDone} of ${rec.hTotal} habits kept, nothing written in three things (${hpct}%)` });
      planned += 1;
      if (rec.src === 'derived') derived += 1;
    } else if (k > today) {
      pts.push({ d, pct: null, future: true, label: `${label}: still to come` });
    } else {
      pts.push({ d, pct: null, label: `${label}: nothing planned` });
      nothing += 1;
    }
  }
  const vals = pts.filter((p) => p.pct != null).map((p) => p.pct);
  const avg = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
  return {
    pts,
    days,
    avg,
    count: vals.length,
    planned,
    nothing,
    derived,
    best: vals.length ? Math.max(...vals) : null,
    low: vals.length ? Math.min(...vals) : null,
  };
}

// One point per day, the share of that day's things that got done. A hollow
// ring above the line is a day with nothing planned, which is not the same as
// a day where nothing was done: that one is a dot on the line.
function progressScatter(cfg) {
  const days = cfg.days;
  const W = chartWidth(true), H = 236, L = 44, R = 44, T = 14, B = 42;
  const px = (d) => L + ((d - 1) / Math.max(1, days - 1)) * (W - L - R);
  const py = (v) => T + (1 - v / 100) * (H - T - B);
  const grid = [0, 25, 50, 75, 100].map((v) => `<line x1="${L}" y1="${py(v).toFixed(1)}" x2="${W - R}" y2="${py(v).toFixed(1)}" stroke="currentColor" stroke-opacity="${v === 0 ? '0.22' : '0.09'}" /><text x="${L - 7}" y="${(py(v) + 3).toFixed(1)}" class="axis" text-anchor="end">${v}%</text>`).join('');
  const marks = cfg.pts.map((p) => {
    const x = px(p.d).toFixed(1);
    if (p.pct != null && p.habitOnly) {
      // A day she kept habits but wrote no three things is not an empty day.
      const side = 6;
      return `<rect x="${(px(p.d) - side / 2).toFixed(1)}" y="${(py(p.pct) - side / 2).toFixed(1)}" width="${side}" height="${side}" rx="1" style="fill:var(--sage)" fill-opacity="0.9"><title>${esc(p.label)}</title></rect>`;
    }
    if (p.pct != null) {
      return `<circle cx="${x}" cy="${py(p.pct).toFixed(1)}" r="3.2" style="fill:var(--accent)" fill-opacity="0.85"><title>${esc(p.label)}</title></circle>`;
    }
    if (p.future) return '';
    return `<circle cx="${x}" cy="${(py(0) - 7).toFixed(1)}" r="2.6" fill="none" stroke="currentColor" stroke-opacity="0.3" stroke-width="1.1"><title>${esc(p.label)}</title></circle>`;
  }).join('');
  const avgLine = cfg.avg == null ? '' : `<line x1="${L}" y1="${py(cfg.avg).toFixed(1)}" x2="${W - R}" y2="${py(cfg.avg).toFixed(1)}" stroke="currentColor" stroke-opacity="0.34" stroke-dasharray="4 4" /><text x="${(W - R + 6).toFixed(1)}" y="${(py(cfg.avg) + 3.5).toFixed(1)}" class="avg-label">avg ${cfg.avg}%</text>`;
  const xLabels = dayTicks(days, W).map((d) => `<text x="${px(d).toFixed(1)}" y="${(H - B + 16).toFixed(1)}" class="axis" text-anchor="middle">${d}</text>`).join('');
  return `<p class="chart-sub">${esc(cfg.sub || '')}</p>
  <div class="habit-lines-wrap">
    <svg viewBox="0 0 ${W} ${H}" class="progress-scatter" role="img" aria-label="${esc(cfg.label || 'How much of each day got done')}">${grid}${avgLine}${marks}${xLabels}</svg>
    <p class="chart-axis">Up: how much of that day you got through, 0% to 100% — the share of that day's things you ticked, or the share of habits you kept when nothing was written in three things. Along the bottom: day of the month.</p>
    <div class="legend">
      <span class="legend-item"><i style="background:var(--accent)"></i>things done that day</span>
      <span class="legend-item"><i style="background:var(--sage)"></i>habits kept, no three things written</span>
      <span class="legend-item"><i class="ring"></i>nothing planned</span>
    </div>
  </div>`;
}

function renderProgress() {
  const year = state.cursor.getFullYear();
  const monthIndex = state.cursor.getMonth();
  const monthDays = Array.from({ length: daysInMonth(year, monthIndex) }, (_, i) => new Date(year, monthIndex, i + 1));
  const monthRecorded = monthDays.filter((dt) => moodOf(dt) !== null).length;

  const moodPts = monthDays.map((dt) => moodOf(dt));
  const moodBody = monthRecorded
    ? progressLineChart({
      days: monthDays.length,
      series: [{ name: 'Mood', color: 'var(--accent)', pts: moodPts }],
      yTop: 5,
      ticks: [1, 2, 3, 4, 5],
      tickLabel: (v) => MOOD_WORD[v],
      valueLabel: (v) => MOOD_WORD[v],
      legend: false,
      sub: `How each day felt, from Low to Great, across ${MONTHS[monthIndex]} ${year}. One dot per day you picked a mood.`,
      axes: 'Up: the mood you picked, Low to Great. Along the bottom: day of the month.',
      label: 'Mood through the month',
    })
    : emptyChart('No mood recorded yet. Pick a mood on a day page and this fills in.');

  const habitList = state.doc.habits || [];
  const drawnHabits = chartHabits();
  const habitBody = habitLineChart(drawnHabits, year, monthIndex);

  const writtenDays = monthDays.filter((dt) => {
    const day = dayEntry(dt);
    return day && day.journal && (day.journal.text || '').trim();
  }).length;
  let jRun = 0;
  const journalPts = monthDays.map((dt) => {
    const day = dayEntry(dt);
    if (day && day.journal && (day.journal.text || '').trim()) jRun += 1;
    return jRun;
  });
  const journalBody = writtenDays
    ? progressLineChart({
      days: monthDays.length,
      series: [{ name: 'Days written', color: 'var(--sage)', pts: journalPts, total: writtenDays }],
      integer: true,
      unitWord: 'days',
      unitWordOne: 'day',
      sub: `Days with a journal entry, counted up day by day through ${MONTHS[monthIndex]} ${year}.`,
      axes: 'Up: days written so far this month, a count of days. Along the bottom: day of the month.',
      label: 'Days written through the month',
    })
    : emptyChart('No entries yet. Write on a day page and this fills in.');

  let tRun = 0;
  const tasksPts = monthDays.map((dt) => {
    tRun += tasksDoneOn(dt);
    return tRun;
  });
  const tasksBody = tRun
    ? progressLineChart({
      days: monthDays.length,
      series: [{ name: 'Things done', color: 'var(--accent)', pts: tasksPts, total: tRun }],
      integer: true,
      unitWord: 'things',
      unitWordOne: 'thing',
      sub: `Things you ticked off, counted up day by day through ${MONTHS[monthIndex]} ${year}.`,
      axes: 'Up: things ticked off so far this month, a count. Along the bottom: day of the month.',
      label: 'Things finished through the month',
    })
    : emptyChart('Nothing ticked off yet. The three-things checklist on a day page feeds this.');

  const series = progressMonthSeries(year, monthIndex);
  const scatterBody = series.count
    ? `${progressScatter({
      days: series.days,
      pts: series.pts,
      avg: series.avg,
      sub: `How much of each day you got through: the share of that day's things you ticked, or the share of habits you kept on a day with nothing written in three things. One mark per day, across ${MONTHS[monthIndex]} ${year}. A hollow ring is a day with nothing planned.`,
      label: `How much of each day got done in ${MONTHS[monthIndex]} ${year}`,
    })}
      <p class="chart-readout">Average ${series.avg}% · best ${series.best}% · lowest ${series.low}% · ${series.planned} day${series.planned === 1 ? '' : 's'} with something planned · ${series.nothing} with nothing planned${series.derived ? ` · ${series.derived} filled in from what was already written` : ''}</p>`
    : emptyChart('No days to chart yet this month. Tick something off on a day page and each day lands here as a dot.');

  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Progress</h2>
        <p class="page-sub">${MONTHS[monthIndex]} ${esc(String(year))} · what the days add up to</p>
      </div>
      ${periodNav('month', 'Previous month', 'Next month')}
    </div>
    <div class="progress-grid">
      <div class="progress-wide">${sectionCard('How each day went', scatterBody, series.count ? `${series.count} day${series.count === 1 ? '' : 's'} with something planned` : '')}</div>
      ${sectionCard('Mood', moodBody, monthRecorded ? `${monthRecorded} of ${monthDays.length} days ${monthRecorded === 1 ? 'has' : 'have'} a mood` : '')}
      ${sectionCard('Journal', journalBody, writtenDays ? `${writtenDays} of ${monthDays.length} days written` : '')}
      ${sectionCard('Tasks finished', tasksBody, tRun ? `${tRun} thing${tRun === 1 ? '' : 's'} ticked off` : '')}
      <div class="progress-wide">${sectionCard('Habits through the month', habitBody, drawnHabits.length ? `${drawnHabits.length} habit${drawnHabits.length === 1 ? '' : 's'} drawn, kept days counted up` : '')}</div>
    </div>`;
}

function renderNotes() {
  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Notes</h2>
        <p class="page-sub">One free page for anything without a date</p>
      </div>
    </div>
    <section class="card notes-page" id="notes-card">
      <p class="notes-hint">Start a line with - for a list</p>
      <textarea class="lined notes-area" data-bind="notes" placeholder="Lists, ideas, things to remember">${esc(state.doc.notes || '')}</textarea>
    </section>`;
}

/* ------------------------------ notes lists ------------------------------ */
/* The typing does the work: "- " or "* " at the start of a line becomes a
   bullet, Enter carries it on, Tab indents, Shift+Tab outdents, Backspace on
   the bullet removes it, and Enter on an empty bullet ends the list.        */

function noteLineInfo(value, caret) {
  const lineStart = value.lastIndexOf('\n', caret - 1) + 1;
  const before = value.slice(lineStart, caret);
  const m = /^(\s*)(•|\d+\.)\s/.exec(before);
  if (!m) return { lineStart, indent: '', marker: '', full: '', body: before };
  return { lineStart, indent: m[1], marker: m[2], full: m[0], body: before.slice(m[0].length) };
}

function syncNoteField(el) {
  setPath(state.doc, 'notes', el.value);
  // A new line made by Enter has to grow the box in the same breath, or the
  // last line sits below the edge until she types again.
  autoGrow(el);
  touch();
}

function noteTyped(el) {
  const pos = el.selectionStart;
  const value = el.value;
  const lineStart = value.lastIndexOf('\n', pos - 1) + 1;
  const line = value.slice(lineStart, pos);
  const m = /^(\s*)[-*]\s$/.exec(line);
  if (!m) return false;
  const replacement = `${m[1]}• `;
  el.value = value.slice(0, lineStart) + replacement + value.slice(pos);
  const at = lineStart + replacement.length;
  el.setSelectionRange(at, at);
  return true;
}

function noteKey(e, el) {
  const value = el.value;
  const start = el.selectionStart;
  const end = el.selectionEnd;
  const info = noteLineInfo(value, start);

  if (e.key === 'Enter' && !e.shiftKey && info.marker) {
    e.preventDefault();
    if (!info.body.trim()) {
      el.value = value.slice(0, info.lineStart) + value.slice(end);
      el.setSelectionRange(info.lineStart, info.lineStart);
    } else {
      const next = info.marker === '•' ? '• ' : `${Number(info.marker.replace('.', '')) + 1}. `;
      const insert = `\n${info.indent}${next}`;
      el.value = value.slice(0, start) + insert + value.slice(end);
      const at = start + insert.length;
      el.setSelectionRange(at, at);
    }
    syncNoteField(el);
    return true;
  }

  if (e.key === 'Tab') {
    e.preventDefault();
    const first = value.lastIndexOf('\n', start - 1) + 1;
    let lastEnd = value.indexOf('\n', end);
    if (lastEnd === -1) lastEnd = value.length;
    const block = value.slice(first, lastEnd);
    const nextBlock = e.shiftKey ? block.replace(/^( {1,2})/gm, '') : block.replace(/^/gm, '  ');
    el.value = value.slice(0, first) + nextBlock + value.slice(lastEnd);
    if (start === end) {
      const at = e.shiftKey ? Math.max(first, start - 2) : start + 2;
      el.setSelectionRange(at, at);
    } else {
      el.setSelectionRange(first, first + nextBlock.length);
    }
    syncNoteField(el);
    return true;
  }

  if (e.key === 'Backspace' && start === end && info.marker) {
    const markerEnd = info.lineStart + info.full.length;
    if (start === markerEnd || (start === info.lineStart && !info.body.trim())) {
      e.preventDefault();
      el.value = value.slice(0, info.lineStart) + value.slice(start);
      el.setSelectionRange(info.lineStart, info.lineStart);
      syncNoteField(el);
      return true;
    }
  }
  return false;
}

/* -------------------------------- events --------------------------------- */

function openPickerSheet(where, key) {
  state.picker = { where, key };
  pickerEls.title.textContent = where === 'day' ? 'Add to this day'
    : where === 'week' ? 'Add to this week' : 'Add to this month';
  const list = TEMPLATES.filter((t) => t.where === where);
  pickerEls.body.innerHTML = list.filter((t) => !t.retired).map((t) => `<button class="tpl-option" data-template="${t.id}">
      <strong>${esc(t.name)}</strong>
      <span>${esc(t.blurb)}</span>
    </button>`).join('');
  pickerEls.sheet.classList.remove('hidden');
}

function closePicker() {
  pickerEls.sheet.classList.add('hidden');
  state.picker = null;
}

function onInput(e) {
  const el = e.target;
  if (!el || !el.getAttribute) return;
  if (el.classList && el.classList.contains('grow')) autoGrow(el);
  if (el.classList && (el.classList.contains('notes-area') || el.classList.contains('journal-area') || el.classList.contains('month-notes') || el.classList.contains('block-area'))) refreshScrollCues(els.view);

  if (el.hasAttribute('data-journal-search')) {
    const q = el.value.trim().toLowerCase();
    const filtered = journalEntries().filter((entry) => !q
      || `${entry.text} ${entry.evening} ${entry.k}`.toLowerCase().includes(q));
    // A day's plain notes are words she wrote and must be findable, even on a day
    // whose journal line is empty.
    if (q) {
      Object.keys(state.doc.days || {}).forEach((k) => {
        const pad = ((state.doc.days[k] || {}).pad || '').trim();
        if (pad && pad.toLowerCase().includes(q) && !filtered.some((e) => e.k === k)) {
          filtered.unshift({ k, text: pad, evening: '', mood: '', pad: true });
        }
      });
      filtered.sort((a, b) => (a.k < b.k ? 1 : -1));
    }
    const list = document.getElementById('journal-list');
    if (list) list.innerHTML = journalListHTML(filtered, el.value);
    return;
  }

  if (el.classList && el.classList.contains('notes-area')) noteTyped(el);

  const nameFor = el.getAttribute('data-habit-name');
  if (nameFor) {
    const h = habits().find((x) => x.id === nameFor);
    if (h) { h.name = el.value; touch(); }
    return;
  }

  const bind = el.getAttribute('data-bind');
  if (bind) {
    setPath(state.doc, bind, el.type === 'checkbox' ? el.checked : el.value);
    if (bind.startsWith('days.')) ensureDay(bind.split('.')[1]);
    // A thing only counts once it has words in it, so the day's record follows
    // the text box as well as the tick.
    if (/^days\.[^.]+\.[^.]+\.[^.]+\.text$/.test(bind)) recordProgress(bind.split('.')[1]);
    // Changing an expense's category can add or remove the "what was it" box,
    // so the rows are drawn again rather than just the totals.
    if (bind.startsWith('finance.') && bind.endsWith('.category')) { renderMoney(); return; }
    if (bind.startsWith('finance.')) refreshMoneySummary(bind.split('.')[1]);
    touch();
    return;
  }

  const check = el.getAttribute('data-check');
  if (check) {
    setPath(state.doc, check, el.checked);
    if (check.startsWith('days.')) ensureDay(check.split('.')[1]);
    const row = el.closest('.goal, .three-row');
    if (row) row.classList.toggle('done', el.checked);
    if (check.startsWith('days.')) refreshDayCounts(check.split('.')[1]);
    if (check.startsWith('days.')) recordProgress(check.split('.')[1]);
    touch();
    return;
  }

  const habitId = el.getAttribute('data-habit');
  if (habitId && el.type === 'checkbox') {
    toggleHabit(habitId, el.getAttribute('data-date'));
  }
}

// The counters above the two day-page boxes are computed when the page is
// drawn, so a tick has to nudge them or they keep showing the old number.
function refreshDayCounts(dateKey) {
  const day = state.doc && state.doc.days && state.doc.days[dateKey];
  if (!day) return;
  const three = document.querySelector(`[data-three-count="${dateKey}"]`);
  if (three) {
    const written = day.top.filter((t) => String(t.text || '').trim());
    three.textContent = `${written.filter((t) => t.done).length} of ${written.length}`;
  }
  const counter = document.querySelector(`[data-habit-count="${dateKey}"]`);
  if (counter) {
    const list = habits();
    counter.textContent = list.length
      ? `${list.filter((h) => h.checks && h.checks[dateKey]).length} of ${list.length}`
      : 'None yet';
  }
}

function toggleHabit(habitId, dateKey) {
  const habit = habits().find((h) => h.id === habitId);
  if (!habit) return;
  if (!habit.checks) habit.checks = {};
  if (habit.checks[dateKey]) delete habit.checks[dateKey];
  else habit.checks[dateKey] = true;
  recordProgress(dateKey);
  touch();

  const on = Boolean(habit.checks[dateKey]);
  document.querySelectorAll(`[data-habit="${habitId}"][data-date="${dateKey}"]`).forEach((el) => {
    if (el.tagName === 'INPUT') el.checked = on;
    else el.classList.toggle('on', on);
  });

  const countEl = document.querySelector(`[data-count="${habitId}"]`);
  if (countEl) {
    // The number at the end of the row belongs to the month on screen, not to
    // the habit's whole life: ticking used to write the lifetime count and only
    // correct itself on the next redraw.
    const monthKey = String(dateKey).slice(0, 7);
    countEl.textContent = String(Object.keys(habit.checks).filter((k) => habit.checks[k] && k.indexOf(monthKey) === 0).length);
  }
  refreshDayCounts(dateKey);
}

function addToList(path, value) {
  const list = getPath(state.doc, path);
  if (!Array.isArray(list)) return;
  if (path.endsWith('.goals')) list.push({ text: value, done: false });
  else if (path === 'habits') {
    list.push({ id: newId(), name: value, checks: {}, color: nextHabitColor(), since: todayKey() });
    recordProgress(dkey(state.cursor));
  }
}

function onClick(e) {
  const target = e.target.closest('[data-goto],[data-step],[data-add],[data-add-top],[data-del],[data-del-habit],[data-habit],[data-open-picker],[data-template-insert],[data-add-row],[data-del-row],[data-del-block],[data-mood],[data-money-mode],[data-habits-mode],[data-calc],[data-habit-color],[data-set-habit-color],[data-arch-toggle],[data-arch-remove]');
  if (!target) return;

  const colourFor = target.getAttribute('data-habit-color');
  if (colourFor) {
    e.preventDefault();
    openHabitPalette(colourFor, target);
    return;
  }
  const colourPick = target.getAttribute('data-set-habit-color');
  if (colourPick) {
    e.preventDefault();
    setHabitColor(colourPick, target.getAttribute('data-color'));
    return;
  }

  if (target.hasAttribute('data-habit') && target.getAttribute('data-date')) {
    // One path for every habit mark, whether it is a day-page row or a Habits
    // cell. Cancelling the click stops a checkbox from toggling itself as well,
    // so a tap can never flip the mark on and straight back off.
    e.preventDefault();
    toggleHabit(target.getAttribute('data-habit'), target.getAttribute('data-date'));
    return;
  }

  const goto = target.getAttribute('data-goto');
  if (goto) {
    nav(goto, target.getAttribute('data-key'));
    return;
  }

  const step = target.getAttribute('data-step');
  if (step) {
    const unit = target.getAttribute('data-unit');
    const n = Number(step);
    let cursor = state.cursor;
    if (unit === 'day') cursor = addDays(cursor, n);
    else if (unit === 'week') cursor = addDays(cursor, 7 * n);
    else if (unit === 'month') cursor = addMonths(cursor, n);
    else if (unit === 'year') cursor = new Date(cursor.getFullYear() + n, 0, 1);
    state.cursor = cursor;
    nav(state.view, keyFor(state.view, cursor));
    return;
  }

  const addPath = target.getAttribute('data-add');
  if (addPath) {
    const input = document.querySelector(`[data-add-input="${addPath}"]`);
    const value = input ? input.value.trim() : '';
    if (!value) { if (input) input.focus(); return; }
    if (addPath === 'habits') ensureMonth(mkey(state.cursor));
    addToList(addPath, value);
    if (input) { input.value = ''; autoGrow(input); }
    touch();
    if (addPath.endsWith('.goals')) {
      const list = getPath(state.doc, addPath);
      const first = els.view.querySelector(`.goal[data-goal-list="${addPath}"]`);
      const holder = first && first.parentNode;
      if (holder && Array.isArray(list) && list.length) {
        const made = document.createElement('div');
        made.innerHTML = goalRow(addPath, list.length - 1, list[list.length - 1]);
        const row = made.firstElementChild;
        holder.appendChild(row);
        renumberGoals(addPath);
        relaxSpelling(row);
        growAll(row);
        if (input) input.focus();
        return;
      }
    }
    route();
    return;
  }

  const addTop = target.getAttribute('data-add-top');
  if (addTop) {
    const d = ensureDay(addTop);
    d.top.push({ text: '', done: false });
    recordProgress(addTop);
    touch();
    route();
    const next = els.view.querySelector(`textarea[data-bind="days.${addTop}.top.${d.top.length - 1}.text"]`);
    if (next) next.focus();
    return;
  }

  const delPath = target.getAttribute('data-del');
  if (delPath) {
    const goalEl = target.closest('.goal');
    const listPath = goalEl && goalEl.getAttribute('data-goal-list');
    deletePath(delPath);
    if (/^days\.[^.]+\.top\./.test(delPath)) recordProgress(delPath.split('.')[1]);
    touch();
    if (goalEl && listPath && goalEl.parentNode) {
      goalEl.parentNode.removeChild(goalEl);
      renumberGoals(listPath);
      return;
    }
    route();
    return;
  }

  if (target.hasAttribute('data-arch-toggle')) {
    const list = document.querySelector('.arch-list');
    const btn = target;
    if (list) {
      const open = list.hasAttribute('hidden');
      if (open) list.removeAttribute('hidden'); else list.setAttribute('hidden', '');
      btn.setAttribute('aria-expanded', String(open));
    }
    return;
  }

  const archRemove = target.getAttribute('data-arch-remove');
  if (archRemove) {
    const list = archivedHabits();
    const gone = list.find((h) => h.id === archRemove);
    if (gone) {
      const ok = window.confirm(`Remove “${gone.name}” for good? The days you kept will go too.`);
      if (ok) {
        const i = list.findIndex((h) => h.id === archRemove);
        if (i >= 0) list.splice(i, 1);
        touch();
        route();
      }
    }
    return;
  }

  const delHabit = target.getAttribute('data-del-habit');
  if (delHabit) {
    const list = habits();
    const idx = list.findIndex((h) => h.id === delHabit);
    if (idx >= 0) {
      const gone = list[idx];
      const putBack = () => {
        const back = (state.doc.habitsArchived || []).findIndex((h) => h.id === gone.id);
        if (back >= 0) state.doc.habitsArchived.splice(back, 1);
        if (!habits().some((h) => h.id === gone.id)) habits().push(gone);
        touch();
        route();
      };
      askHabitDelete(gone, () => {
        list.splice(idx, 1);
        if (!Array.isArray(state.doc.habitsArchived)) state.doc.habitsArchived = [];
        state.doc.habitsArchived.push({ ...gone, archivedAt: Date.now() });
        recordProgress(dkey(state.cursor));
        touch();
        route();
        showUndo(`"${gone.name}" is off the list. The days you did are kept.`, putBack);
      }, () => {
        list.splice(idx, 1);
        touch();
        route();
        showUndo(`"${gone.name}" and its days are gone.`, putBack);
      });
    }
    return;
  }

  const habitsMode = target.getAttribute('data-habits-mode');
  if (habitsMode) {
    state.habitsMode = habitsMode;
    renderHabits();
    return;
  }

  const calcKey = target.getAttribute('data-calc');
  if (calcKey !== null && calcKey !== undefined) {
    calcPress(calcKey);
    return;
  }

  const moneyMode = target.getAttribute('data-money-mode');
  if (moneyMode) {
    state.moneyMode = moneyMode;
    renderMoney();
    return;
  }
  const mood = target.getAttribute('data-mood');
  if (mood) {
    const key = target.getAttribute('data-date');
    const day = ensureDay(key);
    day.journal.mood = day.journal.mood === mood ? '' : mood;
    document.querySelectorAll(`[data-mood][data-date="${key}"]`).forEach((el) => {
      el.classList.toggle('on', el.getAttribute('data-mood') === day.journal.mood);
    });
    touch();
    return;
  }

  const openPicker = target.getAttribute('data-open-picker');
  if (openPicker) {
    openPickerSheet(openPicker, target.getAttribute('data-key'));
    return;
  }

  const tplInsert = target.getAttribute('data-template-insert');
  if (tplInsert) {
    const tpl = TEMPLATES.find((t) => t.id === tplInsert);
    if (tpl) {
      const key = target.getAttribute('data-target');
      insertBlock(tpl.id, tpl.where, key);
      nav(tpl.where, key);
    }
    return;
  }

  const addRow = target.getAttribute('data-add-row');
  if (addRow) {
    const rows = getPath(state.doc, addRow);
    if (Array.isArray(rows)) {
      const moneyList = /^finance\.[^.]+\.(income|bills|expenses)$/.exec(addRow);
      if (moneyList) {
        // Clicking "+ Add" and changing her mind used to leave a blank row
        // behind. If the last row is still empty, that is the row to type in.
        const last = rows[rows.length - 1];
        const lastEmpty = last && !String(last.label || '').trim()
          && !String(last.other || '').trim()
          && !String(last.amount == null ? '' : last.amount).trim();
        if (!lastEmpty) rows.push(blankMoneyRow(moneyList[1]));
      } else {
        let width = Array.isArray(rows[0]) ? rows[0].length : 0;
        if (!width) {
          const block = getPath(state.doc, addRow.replace(/\.fields\.[^.]+$/, ''));
          const tpl = block && TEMPLATES.find((t) => t.id === block.t);
          const field = tpl && tpl.fields.find((f) => addRow.endsWith(`.${f.key}`));
          width = field && field.columns ? field.columns.length : 4;
        }
        rows.push(Array.from({ length: width }, () => ''));
      }
      touch();
      route();
    }
    return;
  }

  const delRow = target.getAttribute('data-del-row');
  if (delRow) {
    const parts = delRow.split('.');
    const idx = Number(parts.pop());
    const rows = getPath(state.doc, parts.join('.'));
    if (Array.isArray(rows) && Number.isInteger(idx)) {
      // A money row is a number she typed. There is no undo for it, so ask.
      if (/^finance\./.test(parts.join('.'))) {
        const row = rows[idx] || {};
        const what = String(row.label || '').trim() || String(row.amount == null ? '' : row.amount).trim() || 'this row';
        if (!window.confirm(`Remove ${what}? This cannot be undone.`)) return;
      }
      rows.splice(idx, 1);
      touch();
      route();
    }
    return;
  }

  const delBlock = target.getAttribute('data-del-block');
  if (delBlock) {
    deletePath(delBlock);
    touch();
    route();
  }
}

function applyTheme(theme) {
  const dark = theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = document.getElementById('theme-btn');
  if (btn) btn.textContent = dark ? 'Light' : 'Dark';
  try { localStorage.setItem('planner:theme', dark ? 'dark' : 'light'); } catch (err) { /* private mode */ }
}

function initTheme() {
  let stored = null;
  try { stored = localStorage.getItem('planner:theme'); } catch (err) { stored = null; }
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  applyTheme(stored || (prefersDark ? 'dark' : 'light'));
}

function watchForUpdates() {
  const meta = document.querySelector('meta[name="build"]');
  const loaded = meta ? meta.getAttribute('content') : '';
  if (!loaded) return;
  const check = async () => {
    try {
      const res = await fetch('/api/version', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.build || data.build === loaded) return;
      // A new build is here. Reload straight away once, so the bar is never a
      // standing fixture; only if that has already been tried this session does
      // the quiet bar stay, for someone mid-sentence.
      let tried = false;
      try { tried = sessionStorage.getItem('planner:reloadedFor') === data.build; } catch (err) { tried = false; }
      if (!tried) {
        try { sessionStorage.setItem('planner:reloadedFor', data.build); } catch (err) { /* private mode */ }
        location.reload();
        return;
      }
      showUpdateBar();
    } catch (err) { /* offline, try again later */ }
  };
  setInterval(check, 120000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
  });
}

function showUpdateBar() {
  if (document.getElementById('update-bar')) return;
  const bar = document.createElement('button');
  bar.id = 'update-bar';
  bar.type = 'button';
  bar.textContent = 'The planner has been updated - tap to refresh';
  bar.addEventListener('click', () => window.location.reload());
  document.body.appendChild(bar);
}

function bindShell() {
  // Reordering goals: press anywhere on a goal, hold for a moment, and the row
  // lifts under the pointer. The others slide out of the way and a dashed gap
  // shows where it will land. A plain swipe still scrolls the page, a tap still
  // puts the cursor in the text, the tick still ticks and the x still deletes.
  let goalDrag = null;
  let holdTimer = null;
  let press = null;

  function goalRows() {
    return [...els.view.querySelectorAll('.goal')];
  }

  // The tick and the delete x keep their own jobs; anywhere else on the row drags.
  function dragOrigin(target) {
    if (!target || !target.closest) return null;
    if (target.closest('button, select')) return null;
    const goal = target.closest('.goal');
    if (goal) return goal;
    const row = target.closest('.hg-row[data-habit-row]');
    if (row) return row;
    return null;
  }

  function liftPress(held) {
    const active = document.activeElement;
    if (active && active.blur && held.row.contains(active)) active.blur();
    const sel = window.getSelection && window.getSelection();
    if (sel && sel.removeAllRanges) sel.removeAllRanges();
    if (held.row.hasAttribute && held.row.hasAttribute('data-habit-row')) beginHabitDrag(held.row, held.y);
    else beginGoalDrag(held.row, { clientY: held.y });
  }

  // A habit row slides up and down inside its own table. On the drop the saved
  // list is reordered first and the rows are rebuilt from it, so the two can
  // never disagree about which habit is where.
  function beginHabitDrag(row, y) {
    const tbody = row.parentNode;
    const rows = [...tbody.querySelectorAll('.hg-row[data-habit-row]')];
    document.body.classList.add('dragging-goal');
    row.classList.add('habit-dragging');
    goalDrag = { kind: 'habit', row, tbody, from: rows.indexOf(row), dropIndex: rows.indexOf(row) };
  }

  function moveHabitDrag(clientY) {
    const { row, tbody } = goalDrag;
    const others = [...tbody.querySelectorAll('.hg-row[data-habit-row]')].filter((r) => r !== row);
    let before = null;
    for (const r of others) {
      const b = r.getBoundingClientRect();
      if (clientY < b.top + b.height / 2) { before = r; break; }
    }
    if (before) { if (row.nextSibling !== before) tbody.insertBefore(row, before); }
    else if (tbody.lastElementChild !== row) tbody.appendChild(row);
    goalDrag.dropIndex = [...tbody.querySelectorAll('.hg-row[data-habit-row]')].indexOf(row);
    const edge = 70;
    if (clientY < edge) window.scrollBy(0, -14);
    else if (clientY > window.innerHeight - edge) window.scrollBy(0, 14);
  }

  function endHabitDrag(commit) {
    const { row, tbody, from, dropIndex } = goalDrag;
    goalDrag = null;
    document.body.classList.remove('dragging-goal');
    row.classList.remove('habit-dragging');
    const list = habits();
    if (!commit || dropIndex === from) {
      const others = [...tbody.querySelectorAll('.hg-row[data-habit-row]')].filter((r) => r !== row);
      tbody.insertBefore(row, others[from] || null);
      return;
    }
    const [item] = list.splice(from, 1);
    list.splice(dropIndex, 0, item);
    const y = state.cursor.getFullYear();
    const m = state.cursor.getMonth();
    tbody.innerHTML = habitRowsHTML(list, y, m, mkey(state.cursor), daysInMonth(y, m));
    touch();
  }

  function armDrag(row, x, y, kind) {
    clearTimeout(holdTimer);
    press = { row, x, y, kind, armed: false };
    holdTimer = setTimeout(() => {
      if (!press || goalDrag) return;
      // A finger lifts as soon as the hold is done, so she can see it picked up.
      // A mouse lifts on the first movement after the hold, so a slow click on
      // the words still lands the cursor in the text.
      if (press.kind === 'touch') {
        const held = press;
        press = null;
        liftPress(held);
        return;
      }
      press.armed = true;
    }, kind === 'touch' ? 320 : 200);
  }

  function releasePress() {
    clearTimeout(holdTimer);
    holdTimer = null;
    press = null;
  }

  function beginGoalDrag(row, startEvent) {
    const rect = row.getBoundingClientRect();
    const placeholder = document.createElement('div');
    placeholder.className = 'goal-placeholder';
    placeholder.style.height = `${rect.height}px`;
    row.parentNode.insertBefore(placeholder, row);
    row.classList.add('goal-ghost');
    row.style.width = `${rect.width}px`;
    row.style.left = `${rect.left}px`;
    row.style.top = `${rect.top}px`;
    document.body.classList.add('dragging-goal');
    goalDrag = {
      row,
      placeholder,
      path: row.getAttribute('data-goal-list'),
      from: Number(row.getAttribute('data-goal-index')),
      offsetY: Math.max(0, Math.min(rect.height, startEvent.clientY - rect.top)),
      dropIndex: Number(row.getAttribute('data-goal-index')),
    };
    if (navigator.vibrate) { try { navigator.vibrate(8); } catch (err) { /* not allowed */ } }
  }

  function moveGoalDrag(clientY) {
    if (!goalDrag) return;
    if (goalDrag.kind === 'habit') { moveHabitDrag(clientY); return; }
    const { row, placeholder } = goalDrag;
    row.style.top = `${clientY - goalDrag.offsetY}px`;
    const others = goalRows().filter((el) => el !== row);
    let target = null;
    for (const el of others) {
      const r = el.getBoundingClientRect();
      if (clientY > r.top + r.height / 2) target = el;
    }
    const parent = placeholder.parentNode;
    if (target) {
      if (target.nextSibling !== placeholder) parent.insertBefore(placeholder, target.nextSibling);
    } else if (parent.firstChild !== placeholder) {
      parent.insertBefore(placeholder, parent.firstChild);
    }
    const order = [...parent.children].filter((el) => el === placeholder || (el.classList && el.classList.contains('goal') && el !== row));
    goalDrag.dropIndex = order.indexOf(placeholder);
    const edge = 70;
    if (clientY < edge) window.scrollBy(0, -14);
    else if (clientY > window.innerHeight - edge) window.scrollBy(0, 14);
  }

  function endGoalDrag(commit) {
    releasePress();
    if (!goalDrag) return;
    if (goalDrag.kind === 'habit') { endHabitDrag(commit); return; }
    const { row, placeholder, path, from, dropIndex } = goalDrag;
    goalDrag = null;
    document.body.classList.remove('dragging-goal');
    row.classList.remove('goal-ghost');
    row.style.width = '';
    row.style.left = '';
    row.style.top = '';
    const list = getPath(state.doc, path);
    if (!commit || dropIndex === from || !Array.isArray(list)) {
      if (placeholder.parentNode) placeholder.parentNode.removeChild(placeholder);
      return;
    }
    const [item] = list.splice(from, 1);
    list.splice(dropIndex, 0, item);
    placeholder.parentNode.insertBefore(row, placeholder);
    placeholder.parentNode.removeChild(placeholder);
    renumberGoals(path);
    touch();
  }

  // Mouse and trackpad: press, hold a moment, then move.
  els.view.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || goalDrag) return;
    const row = dragOrigin(e.target);
    if (!row) return;
    armDrag(row, e.clientX, e.clientY, 'mouse');
  });
  window.addEventListener('pointermove', (e) => {
    if (goalDrag) { e.preventDefault(); moveGoalDrag(e.clientY); return; }
    if (!press) return;
    const moved = Math.abs(e.clientX - press.x) > 6 || Math.abs(e.clientY - press.y) > 6;
    if (!moved) return;
    if (press.kind === 'mouse' && !press.armed) { releasePress(); return; }
    if (press.kind === 'mouse') {
      const held = press;
      press = null;
      liftPress(held);
      moveGoalDrag(e.clientY);
      return;
    }
    releasePress();
  }, { passive: false });
  window.addEventListener('pointerup', () => { if (goalDrag) endGoalDrag(true); else releasePress(); });

  // Touch: hold still to pick a row up; moving before the hold is a scroll.
  els.view.addEventListener('touchstart', (e) => {
    if (goalDrag || e.touches.length !== 1) return;
    const row = dragOrigin(e.target);
    if (!row) return;
    armDrag(row, e.touches[0].clientX, e.touches[0].clientY, 'touch');
  }, { passive: true });
  els.view.addEventListener('touchmove', (e) => {
    if (goalDrag) {
      e.preventDefault();
      moveGoalDrag(e.touches[0].clientY);
      return;
    }
    if (press) {
      const t = e.touches[0];
      if (Math.abs(t.clientY - press.y) > 8 || Math.abs(t.clientX - press.x) > 8) releasePress();
    }
  }, { passive: false });
  els.view.addEventListener('touchend', () => { if (goalDrag) endGoalDrag(true); else releasePress(); });
  els.view.addEventListener('touchcancel', () => { if (goalDrag) endGoalDrag(false); else releasePress(); });
  els.view.addEventListener('contextmenu', (e) => {
    if (goalDrag || press) e.preventDefault();
  });

  // Enter adds a goal; Shift+Enter is a new line inside the same one.
  els.view.addEventListener('keydown', (e) => {
    const el = e.target;
    if (!el || !el.getAttribute) return;
    if (el.classList && el.classList.contains('notes-area')) {
      if (noteKey(e, el)) return;
      return;
    }
    if (!el.hasAttribute('data-add-input')) return;
    if (e.key !== 'Enter' || e.shiftKey) return;
    e.preventDefault();
    const btn = document.querySelector(`[data-add="${el.getAttribute('data-add-input')}"]`);
    if (btn) btn.click();
  });
  els.view.addEventListener('input', onInput);
  // Tapping a chart reads out every line's value for that day, so a phone gets
  // the same answer a desktop gets by hovering.
  els.view.addEventListener('click', (e) => {
    const svg = e.target.closest ? e.target.closest('svg.habit-lines[data-readout]') : null;
    if (!svg) return;
    const box = svg.getBoundingClientRect();
    const view = svg.viewBox.baseVal;
    const [padL, padR] = (svg.dataset.pad || '38,40').split(',').map(Number);
    const x = ((e.clientX - box.left) / box.width) * view.width;
    const days = Number(svg.dataset.days) || 1;
    const ratio = (x - padL) / Math.max(1, view.width - padL - padR);
    const day = Math.min(days, Math.max(1, Math.round(ratio * (days - 1)) + 1));
    let data = [];
    try { data = JSON.parse(svg.dataset.readout || '[]'); } catch (err) { data = []; }
    const parts = data.map((s) => `${s.n} ${s.vs[day - 1] == null ? '-' : s.vs[day - 1]}`).join(' · ');
    const out = svg.parentNode.querySelector('.chart-readout');
    if (out) {
      out.textContent = `Day ${day} · ${parts}`;
      out.hidden = false;
    }
  });
  // Scroll events do not bubble, so they are caught on the way down.
  els.view.addEventListener('scroll', (e) => {
    const el = e.target;
    if (el && el.classList && el.classList.contains('is-scrollable')) {
      el.classList.toggle('is-scrolled', el.scrollTop > 2);
    }
  }, true);
  els.view.addEventListener('change', onInput);
  els.view.addEventListener('click', onClick);

  els.tabs.addEventListener('click', (e) => {
    const link = e.target.closest('a[data-tab]');
    if (!link) return;
    e.preventDefault();
    state.keepTabScroll = true;
    settleTabs();
    const tab = link.dataset.tab;
    let key = keyFor(tab, state.cursor);
    if (tab === 'week' && recall('week')) key = recall('week');
    if (tab === 'day' && recall('day')) key = recall('day');
    nav(tab, key);
  });

  document.getElementById('today-btn').addEventListener('click', () => nav('day', todayKey()));

  els.accountBtn.addEventListener('click', () => {
    const open = els.accountMenu.classList.toggle('hidden');
    els.accountBtn.setAttribute('aria-expanded', String(!open));
    if (!open) refreshAccountMeta();
  });

  const versionsBtn = document.getElementById('acct-versions');
  if (versionsBtn) versionsBtn.addEventListener('click', openVersions);

  // Another tab saving is not a reason to lose this one. The event carries no
  // data, only the fact that something was written.
  window.addEventListener('storage', (e) => {
    if (!e || e.key !== 'planner:saved') return;
    if (!state.doc || !state.dek) return;
    if (state.dirty) {
      state.paused = true;
      syncBase().then(() => conflictBanner(state.baseSavedAt));
      return;
    }
    showBannerAction('This planner was changed in another tab. Reload to see that copy.', 'Reload', () => { location.reload(); });
  });

  document.getElementById('signout').addEventListener('click', signOut);
  const remindBtn = document.getElementById('remind-btn');
  if (remindBtn) {
    remindBtn.addEventListener('click', () => {
      const action = remindBtn.dataset.action || 'on';
      if (action === 'open') openReminders();
      else if (action === 'off') turnOffReminders();
      else turnOnReminders();
    });
  }
  const remindMaster = document.getElementById('remind-master');
  if (remindMaster) {
    remindMaster.addEventListener('click', () => {
      if (remindMaster.dataset.action === 'off') turnOffReminders();
      else turnOnReminders();
    });
  }
  const remindAdd = document.getElementById('remind-add');
  if (remindAdd) {
    remindAdd.addEventListener('click', () => {
      const list = (state.push && Array.isArray(state.push.reminders)) ? state.push.reminders : [];
      if (!list.length || list.length >= 8) return;
      const last = list[list.length - 1];
      const hour = Math.min(23, Number(last.hour) + 3);
      state.push.reminders = list.concat([{ id: 't' + Date.now().toString(36), hour, minute: 0, enabled: true }]);
      saveReminders();
    });
  }
  const remindClose = document.getElementById('remind-close');
  if (remindClose) remindClose.addEventListener('click', closeReminders);
  const remindSheet = document.getElementById('remind-sheet');
  if (remindSheet) {
    remindSheet.addEventListener('click', (e) => {
      if (e.target === remindSheet) closeReminders();
    });
  }
  const installBtn = document.getElementById('install-btn');
  if (installBtn) installBtn.addEventListener('click', installApp);
  document.getElementById('theme-btn').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
  document.getElementById('export-btn').addEventListener('click', exportData);
  document.getElementById('export-enc-btn').addEventListener('click', exportEncrypted);
  document.getElementById('pdf-btn').addEventListener('click', downloadPdf);
  document.getElementById('import-file').addEventListener('change', importData);

  document.addEventListener('click', (e) => {
    if (!els.accountMenu.contains(e.target) && e.target !== els.accountBtn) {
      els.accountMenu.classList.add('hidden');
    }
    const pop = document.getElementById('habit-palette');
    if (pop && !pop.contains(e.target) && !(e.target.closest && e.target.closest('[data-habit-color]'))) {
      pop.remove();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeHabitPalette();
  });

  pickerEls.body.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-template]');
    if (!btn || !state.picker) return;
    const { where, key } = state.picker;
    insertBlock(btn.getAttribute('data-template'), where, key);
    closePicker();
    nav(where, key);
  });
  pickerEls.close.addEventListener('click', closePicker);
  pickerEls.sheet.addEventListener('click', (e) => {
    if (e.target === pickerEls.sheet) closePicker();
  });

  // A rename is committed when she leaves the field: the page is drawn again
  // from the saved name, so no copy of the old one can linger anywhere.
  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el && el.getAttribute && el.getAttribute('data-habit-name')) route();
  });
  document.addEventListener('keydown', (e) => {
    const el = e.target;
    if (e.key === 'Enter' && el && el.getAttribute && el.getAttribute('data-habit-name')) { el.blur(); }
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(true);
  });
  window.addEventListener('pagehide', () => {
    flush(true);
    // A tab closing mid-keystroke gets one last encrypted copy on this device,
    // so the next visit can offer it back instead of losing it.
    if (state.dek && state.doc && state.dirty && !state.inflight) {
      cryptoLib().encryptDoc(state.dek, state.doc).then((sealed) => savePending(sealed)).catch(() => { /* nothing else to do */ });
    }
  });
  window.addEventListener('beforeunload', () => flush(true));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      els.accountMenu.classList.add('hidden');
      closePicker();
    }
  });
}

/* --------------------------------- boot ---------------------------------- */



function showRekey() {
  els.app.classList.add('hidden');
  els.rekey.classList.remove('hidden');
  const f = document.getElementById('rekey-current');
  if (f) f.focus();
}

function hideRekey() {
  els.rekey.classList.add('hidden');
  els.app.classList.remove('hidden');
}

// Drops the key from memory and puts the lock screen up. The document stays
// encrypted on the server, so nothing is lost by locking.
function lockNow() {
  if (!state.keyring) return;
  state.dek = null;
  state.dekRaw = null;
  state.doc = null;
  state.dirty = false;
  // Keep the ciphertext in memory: it is already encrypted, and dropping it
  // made the next unlock open an empty document instead of her own.
  document.getElementById('lock-pass').value = '';
  const err = document.getElementById('lock-error');
  if (err) err.hidden = true;
  showLock();
}

const IDLE_LOCK_MS = 30 * 60 * 1000;
let idleTimer = null;

function armIdleLock() {
  clearTimeout(idleTimer);
  if (!state.keyring || !state.dek) return;
  idleTimer = setTimeout(() => { lockNow(); }, IDLE_LOCK_MS);
}

function bindLockUi() {
  document.getElementById('lock-now-btn').addEventListener('click', () => {
    els.accountMenu.classList.add('hidden');
    lockNow();
  });
  document.getElementById('change-pass-btn').addEventListener('click', () => {
    els.accountMenu.classList.add('hidden');
    showRekey();
  });
  document.getElementById('rekey-cancel').addEventListener('click', hideRekey);
  document.getElementById('rekey-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('rekey-error');
    errEl.hidden = true;
    const current = document.getElementById('rekey-current').value;
    const next = document.getElementById('rekey-new').value;
    const next2 = document.getElementById('rekey-new2').value;
    if (!current) {
      errEl.textContent = 'Type your current passphrase.';
      errEl.hidden = false;
      return;
    }
    if (next.length < 12) {
      errEl.textContent = 'Use a passphrase with at least 12 characters. Three or four words you can remember is easier than a short scramble, and much stronger.';
      errEl.hidden = false;
      return;
    }
    if (next !== next2) {
      errEl.textContent = 'Those two new passphrases are not the same.';
      errEl.hidden = false;
      return;
    }
    const btn = document.getElementById('rekey-go');
    btn.disabled = true;
    btn.textContent = 'Changing...';
    try {
      const opened = await cryptoLib().unwrapWithPassphrase(current, state.keyring);
      const nextKeyring = await cryptoLib().rewrapPassphrase(opened.dekRaw, next, state.keyring);
      await api('PUT', '/api/key', { keyring: nextKeyring, replace: true });
      state.keyring = nextKeyring;
      state.dek = opened.dek;
      state.dekRaw = opened.dekRaw;
      hideRekey();
      document.getElementById('rekey-form').reset();
    } catch (err) {
      errEl.textContent = err.message || 'Could not change the passphrase.';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Change it';
    }
  });
  // Any real interaction resets the idle clock.
  ['keydown', 'pointerdown', 'input'].forEach((evt) => {
    document.addEventListener(evt, armIdleLock, { passive: true });
  });
}

/* -------------------------------- encryption ------------------------------ */

async function createKey(pass) {
  const made = await cryptoLib().createKeyring(pass);
  await api('PUT', '/api/key', { keyring: made.keyring });
  state.keyring = made.keyring;
  state.dek = made.dek;
  state.dekRaw = made.dekRaw;
  state.recoveryText = made.recoveryText;
  document.getElementById('recovery-key').textContent = made.recoveryText;
  document.getElementById('setup-form').classList.add('hidden');
  document.getElementById('setup-recovery').classList.remove('hidden');
}

async function finishSetup() {
  const sealed = await cryptoLib().encryptDoc(state.dek, state.doc);
  await api('PUT', '/api/sealed', { sealed, baseSavedAt: state.baseSavedAt || 0 });
  const check = await api('GET', '/api/sealed');
  state.baseSavedAt = check.savedAt || 0;
  const round = await cryptoLib().decryptDoc(state.dek, check.sealed);
  if (JSON.stringify(round) !== JSON.stringify(state.doc)) {
    throw new Error('The encrypted copy did not read back, so nothing was removed. Try again.');
  }
  state.sealed = check.sealed;
  try { await api('DELETE', '/api/plaintext'); } catch (err) { /* nothing readable left */ }
  state.legacyPlaintext = false;
  state.recoveryText = null;
  enterApp();
}

function bindCrypto() {
  const lockErr = document.getElementById('lock-error');
  document.getElementById('lock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    lockErr.hidden = true;
    const btn = document.getElementById('lock-go');
    btn.disabled = true;
    btn.textContent = 'Unlocking...';
    try {
      const pass = document.getElementById('lock-pass').value;
      if (!pass) {
        lockErr.textContent = 'Type your passphrase.';
        lockErr.hidden = false;
        return;
      }
      await openWithKey(await cryptoLib().unwrapWithPassphrase(pass, state.keyring));
    } catch (err) {
      lockErr.textContent = err.message || 'Could not unlock.';
      lockErr.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Unlock';
    }
  });

  document.getElementById('lock-signout').addEventListener('click', () => {
    leaveAccount();
  });

  document.getElementById('lock-recovery-toggle').addEventListener('click', () => {
    document.getElementById('lock-form').classList.add('hidden');
    document.getElementById('lock-recovery-form').classList.remove('hidden');
  });
  document.getElementById('lock-back').addEventListener('click', () => {
    document.getElementById('lock-recovery-form').classList.add('hidden');
    document.getElementById('lock-form').classList.remove('hidden');
  });
  document.getElementById('lock-recovery-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('lock-recovery-error');
    errEl.hidden = true;
    try {
      const text = document.getElementById('lock-recovery').value;
      await openWithKey(await cryptoLib().unwrapWithRecovery(text, state.keyring));
    } catch (err) {
      errEl.textContent = err.message || 'Could not open with that key.';
      errEl.hidden = false;
    }
  });

  document.getElementById('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('setup-error');
    errEl.hidden = true;
    const pass = document.getElementById('setup-pass').value;
    const pass2 = document.getElementById('setup-pass2').value;
    if (pass.length < 12) {
      errEl.textContent = 'Use a passphrase with at least 12 characters. Three or four words you can remember is easier than a short scramble, and much stronger.';
      errEl.hidden = false;
      return;
    }
    if (pass !== pass2) {
      errEl.textContent = 'Those two passphrases are not the same.';
      errEl.hidden = false;
      return;
    }
    const btn = document.getElementById('setup-go');
    btn.disabled = true;
    btn.textContent = 'Creating...';
    try {
      await createKey(pass);
    } catch (err) {
      errEl.textContent = err.message || 'Could not create your key.';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Create my key';
    }
  });

  document.getElementById('copy-recovery').addEventListener('click', async () => {
    const b = document.getElementById('copy-recovery');
    try { await navigator.clipboard.writeText(state.recoveryText || ''); } catch (err) { /* she can still read it off the screen */ }
    b.textContent = 'Copied';
    setTimeout(() => { b.textContent = 'Copy recovery key'; }, 1600);
  });

  const confirm = document.getElementById('recovery-confirm');
  const go = document.getElementById('recovery-go');
  const tail = () => (state.recoveryText || '').replace(/-/g, '').slice(-4);
  confirm.addEventListener('input', () => {
    go.disabled = confirm.value.trim().toUpperCase() !== tail();
  });
  go.addEventListener('click', async () => {
    const errEl = document.getElementById('recovery-error');
    if (confirm.value.trim().toUpperCase() !== tail()) {
      errEl.textContent = 'Those four characters do not match the end of the key.';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    go.disabled = true;
    go.textContent = 'Locking...';
    try {
      await finishSetup();
    } catch (err) {
      errEl.textContent = err.message || 'Could not finish. Nothing was removed, try again.';
      errEl.hidden = false;
      go.disabled = false;
      go.textContent = 'Finish and open my planner';
    }
  });
}

/* ------------------------------- reminders -------------------------------- */
// Reminders are hers to set: a list of times in her timezone, stored on the
// account. Every one of them says the same fixed line and nothing about her
// day, so the server never needs to read what she wrote.

// Reminders are switched off for now: she dropped notifications, so the planner
// must not offer her a reminder that cannot arrive. The whole feature stays
// behind this flag, unused, so it can come back the day she asks for it.
const REMINDERS_VISIBLE = false;

const REMINDER_TZ_FALLBACK = 'Asia/Kolkata';

function pushSupported() {
  return ('serviceWorker' in navigator) && ('PushManager' in window) && ('Notification' in window);
}

function registerReminderWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!REMINDERS_VISIBLE) {
    // Nothing to receive, so nothing should be listening. A worker left over
    // from before is removed rather than left running.
    navigator.serviceWorker.getRegistration()
      .then((reg) => { if (reg) return reg.unregister(); return null; })
      .catch(() => { /* nothing registered */ });
    return;
  }
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* no reminders here */ });
}

function keyBytes(base64) {
  const text = String(base64 || '');
  const padded = (text + '='.repeat((4 - (text.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

function browserTz() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || REMINDER_TZ_FALLBACK;
  } catch (err) {
    return REMINDER_TZ_FALLBACK;
  }
}

async function localSubscription() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || !reg.pushManager) return null;
    return await reg.pushManager.getSubscription();
  } catch (err) {
    return null;
  }
}

function reminderDate(ms) {
  if (!ms) return 'this device';
  try {
    return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  } catch (err) {
    return 'this device';
  }
}

function clockLabel(reminder) {
  const hour = Number(reminder.hour);
  const minute = Number(reminder.minute);
  const suffix = hour < 12 ? 'am' : 'pm';
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve}:${String(minute).padStart(2, '0')} ${suffix}`;
}

function timesLabel(list) {
  const on = (list || []).filter((r) => r.enabled !== false).map(clockLabel);
  if (!on.length) return 'no times switched on';
  if (on.length === 1) return on[0];
  return `${on.slice(0, -1).join(', ')} and ${on[on.length - 1]}`;
}

function paintReminderSummary() {
  const note = document.getElementById('remind-note');
  const btn = document.getElementById('remind-btn');
  const info = state.push;
  if (!note || !btn) return;
  if (!info) {
    note.textContent = 'Could not check reminders just now.';
    btn.classList.add('hidden');
    return;
  }
  if (!info.ready) {
    note.textContent = 'Reminders are not switched on for this planner yet.';
    btn.classList.add('hidden');
    return;
  }
  if (!pushSupported()) {
    note.textContent = 'This browser cannot show reminders.';
    btn.classList.add('hidden');
    return;
  }
  if (('Notification' in window) && Notification.permission === 'denied') {
    note.textContent = 'Notifications are blocked for this site, so reminders cannot arrive. In Chrome, tap the padlock next to the address, open Permissions, allow Notifications, then reload this page.';
    btn.classList.add('hidden');
    return;
  }
  if (info.state === 'dead') {
    note.textContent = `Stopped reaching this device on ${reminderDate(info.deadAt)}.`;
    btn.textContent = 'Turn them back on';
    btn.dataset.action = 'on';
    btn.classList.remove('hidden');
    return;
  }
  if (info.state === 'on') {
    note.textContent = `On for this device: ${timesLabel(info.reminders)}.`;
    btn.textContent = 'Change times';
    btn.dataset.action = 'open';
    btn.classList.remove('hidden');
    return;
  }
  note.textContent = `Off. ${timesLabel(info.reminders)} when on.`;
  btn.textContent = 'Turn reminders on';
  btn.dataset.action = 'on';
  btn.classList.remove('hidden');
}

async function refreshReminders() {
  if (!REMINDERS_VISIBLE) return;
  let info = null;
  try {
    info = await api('GET', '/api/push');
  } catch (err) {
    info = null;
  }
  state.push = info || null;
  paintReminderSummary();
  paintReminderSheet();
}

function paintReminderSheet() {
  const sheet = document.getElementById('remind-sheet');
  if (!sheet || sheet.classList.contains('hidden')) return;
  const info = state.push;
  const lead = document.getElementById('remind-lead');
  const list = document.getElementById('remind-list');
  const addBtn = document.getElementById('remind-add');
  const master = document.getElementById('remind-master');
  const foot = document.getElementById('remind-foot');
  if (!lead || !list || !master || !foot) return;

  const reminders = (info && Array.isArray(info.reminders)) ? info.reminders : [];
  const tz = (info && info.tz) || REMINDER_TZ_FALLBACK;

  if (!info || !info.ready) {
    lead.textContent = 'Reminders are not switched on for this planner yet.';
  } else if (!pushSupported()) {
    lead.textContent = 'This browser cannot show reminders.';
  } else if (('Notification' in window) && Notification.permission === 'denied') {
    lead.textContent = 'Notifications are blocked for this site, so reminders cannot arrive. In Chrome, tap the padlock next to the address, open Permissions, allow Notifications, then reload this page.';
  } else if (info.state === 'dead') {
    lead.textContent = `Reminders stopped reaching this device on ${reminderDate(info.deadAt)}. Turn them back on below.`;
  } else if (info.state === 'on') {
    lead.textContent = `On for this device. Times are in ${tz}.`;
  } else {
    lead.textContent = `Off on this device. These times are saved and ready: times are in ${tz}.`;
  }

  list.textContent = '';
  reminders.forEach((reminder) => {
    const row = document.createElement('div');
    row.className = 'remind-row' + (reminder.enabled === false ? ' is-off' : '');
    row.dataset.id = reminder.id;

    const input = document.createElement('input');
    input.type = 'time';
    input.className = 'remind-time';
    input.value = `${String(reminder.hour).padStart(2, '0')}:${String(reminder.minute).padStart(2, '0')}`;
    input.setAttribute('aria-label', 'Reminder time');
    input.addEventListener('change', () => {
      const bits = String(input.value || '').split(':');
      if (bits.length !== 2) return;
      reminder.hour = Number(bits[0]);
      reminder.minute = Number(bits[1]);
      saveReminders();
    });

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'ghost remind-toggle';
    toggle.textContent = reminder.enabled === false ? 'Off' : 'On';
    toggle.setAttribute('aria-label', reminder.enabled === false ? 'Switch this reminder on' : 'Switch this reminder off');
    toggle.addEventListener('click', () => {
      reminder.enabled = reminder.enabled === false;
      saveReminders();
    });

    row.appendChild(input);
    row.appendChild(toggle);
    if (reminders.length > 1) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del remind-del';
      del.textContent = '×';
      del.setAttribute('aria-label', 'Remove this reminder');
      del.addEventListener('click', () => {
        state.push.reminders = reminders.filter((r) => r.id !== reminder.id);
        saveReminders();
      });
      row.appendChild(del);
    }
    list.appendChild(row);
  });

  if (addBtn) {
    const full = reminders.length >= 8;
    addBtn.classList.toggle('hidden', full);
    addBtn.textContent = 'Add a time';
  }

  if (info && info.state === 'on') {
    master.textContent = 'Turn reminders off on this device';
    master.dataset.action = 'off';
  } else if (info && info.state === 'dead') {
    master.textContent = 'Turn them back on';
    master.dataset.action = 'on';
  } else {
    master.textContent = 'Turn reminders on';
    master.dataset.action = 'on';
  }

  const sentLine = (info && info.lastOkAt)
    ? `Last reminder sent ${reminderDate(info.lastOkAt)}.`
    : 'No reminder has been sent yet.';
  foot.textContent = `Each reminder says one line, "Your planner is waiting." Nothing from your pages is sent. ${sentLine}`;
}

async function saveReminders() {
  const list = (state.push && Array.isArray(state.push.reminders)) ? state.push.reminders : [];
  if (!list.length) return;
  try {
    const saved = await api('POST', '/api/push/reminders', {
      reminders: list.map((r) => ({ id: r.id, hour: r.hour, minute: r.minute, enabled: r.enabled !== false })),
      tz: browserTz(),
    });
    if (state.push) {
      state.push.reminders = saved.reminders;
      state.push.tz = saved.tz;
    }
  } catch (err) {
    showBanner('Those times could not be saved. ' + ((err && err.message) || 'Try again in a moment.'));
  }
  paintReminderSummary();
  paintReminderSheet();
}

async function openReminders() {
  const sheet = document.getElementById('remind-sheet');
  if (!sheet) return;
  els.accountMenu.classList.add('hidden');
  els.accountBtn.setAttribute('aria-expanded', 'false');
  sheet.classList.remove('hidden');
  await refreshReminders();
}

function closeReminders() {
  const sheet = document.getElementById('remind-sheet');
  if (sheet) sheet.classList.add('hidden');
}

async function turnOnReminders() {
  if (!pushSupported()) return;
  const master = document.getElementById('remind-master');
  if (master) master.disabled = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return;
    const key = state.push && state.push.publicKey;
    if (!key) throw new Error('Reminders are not switched on for this planner yet.');
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
    }
    const saved = await api('POST', '/api/push/subscribe', { subscription: sub.toJSON(), tz: browserTz() });
    if (state.push) {
      state.push.state = saved.state;
      state.push.reminders = saved.reminders;
      state.push.tz = saved.tz;
      state.push.deadAt = null;
    }
    hideBanner();
  } catch (err) {
    showBanner('Reminders could not be turned on. ' + ((err && err.message) || 'Try again in a moment.'));
  } finally {
    if (master) master.disabled = false;
    await refreshReminders();
  }
}

async function turnOffReminders() {
  const master = document.getElementById('remind-master');
  if (master) master.disabled = true;
  try {
    const sub = await localSubscription();
    if (sub) await sub.unsubscribe();
    const saved = await api('POST', '/api/push/unsubscribe');
    if (state.push) {
      state.push.state = saved.state;
      state.push.reminders = saved.reminders;
    }
    hideBanner();
  } catch (err) {
    showBanner('Reminders could not be turned off. Try again in a moment.');
  } finally {
    if (master) master.disabled = false;
    await refreshReminders();
  }
}

// A reminder that stopped arriving must never look like one that is still on.
function reminderBanner() {
  if (!REMINDERS_VISIBLE) return;
  if (!state.push || state.push.state !== 'dead') return;
  showBannerAction(
    `Reminders stopped reaching this device on ${reminderDate(state.push.deadAt)}.`,
    'Turn them back on',
    turnOnReminders
  );
}

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  const btn = document.getElementById('install-btn');
  if (btn) btn.classList.remove('hidden');
});

async function installApp() {
  const btn = document.getElementById('install-btn');
  if (!installPrompt) {
    if (btn) btn.classList.add('hidden');
    return;
  }
  installPrompt.prompt();
  try { await installPrompt.userChoice; } catch (err) { /* dismissed */ }
  installPrompt = null;
  if (btn) btn.classList.add('hidden');
}

async function boot() {
  initTheme();
  // Before anyone is signed in there is no cursor yet, so the cover shows the
  // year we are actually in.
  setCoverYear(new Date().getFullYear());
  watchForUpdates();
  bindAuth();
  bindCrypto();
  bindLockUi();
  try {
    const cfg = await api('GET', '/api/config');
    if (cfg && cfg.private) {
      const tab = document.querySelector('[data-auth-mode="signup"]');
      if (tab) tab.classList.add('hidden');
    }
  } catch (err) { /* older server, leave both tabs */ }
  bindShell();
  registerReminderWorker();
  try {
    const me = await api('GET', '/api/me');
    state.email = me.email;
    await openPlanner();
  } catch (err) {
    showAuth();
  }
}

boot();
