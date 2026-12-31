'use strict';

/* ------------------------------- constants ------------------------------- */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const DOW_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DOW_LETTER = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];

const els = {
  auth: document.getElementById('auth'),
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
  view: 'day',
  cursor: new Date(),
  dirty: false,
  inflight: false,
  saveTimer: null,
  retryTimer: null,
  picker: null,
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
function isoWeek(d) {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = (t.getDay() + 6) % 7;
  t.setDate(t.getDate() - day + 3);
  const first = new Date(t.getFullYear(), 0, 4);
  return 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getDay() + 6) % 7)) / 7);
}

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
  if (!Array.isArray(d.yearGoals)) d.yearGoals = [];
  if (!d.months || typeof d.months !== 'object') d.months = {};
  if (!d.days || typeof d.days !== 'object') d.days = {};
  if (!Array.isArray(d.habits)) d.habits = [];
  if (!d.weeks || typeof d.weeks !== 'object') d.weeks = {};
  if (!Array.isArray(d.templates) || !d.templates.length) {
    d.templates = BUILTIN_TEMPLATES.map((t) => JSON.parse(JSON.stringify({ ...t, builtin: true })));
  }
  ['days', 'weeks', 'months'].forEach((bucket) => {
    Object.values(d[bucket] || {}).forEach((entry) => {
      if (!Array.isArray(entry.blocks)) return;
      entry.blocks = entry.blocks.map((b) => (b && b.tplId
        ? b
        : { id: (b && b.id) || newId(), tplId: (b && b.t) || '', values: (b && b.fields) || {} }));
    });
  });
  if (typeof d.notes !== 'string') d.notes = '';
  d.habits.forEach((h) => {
    if (!h.id) h.id = newId();
    if (!h.checks || typeof h.checks !== 'object') h.checks = {};
  });
  return d;
}

function ensureMonth(key) {
  if (!state.doc.months[key]) state.doc.months[key] = { focus: '', goals: [], notes: '' };
  const m = state.doc.months[key];
  if (!Array.isArray(m.goals)) m.goals = [];
  return m;
}

function ensureDay(key) {
  if (!state.doc.days[key]) state.doc.days[key] = { plan: '', top: [], notes: '', gratitude: '' };
  const d = state.doc.days[key];
  if (!Array.isArray(d.top)) d.top = [];
  while (d.top.length < 3) d.top.push({ text: '', done: false });
  if (typeof d.plan !== 'string') d.plan = '';
  if (typeof d.notes !== 'string') d.notes = '';
  if (typeof d.gratitude !== 'string') d.gratitude = '';
  if (!Array.isArray(d.blocks)) d.blocks = [];
  if (!d.journal || typeof d.journal !== 'object') d.journal = { text: '', mood: '' };
  if (typeof d.journal.text !== 'string') d.journal.text = '';
  if (typeof d.journal.mood !== 'string') d.journal.mood = '';
  if (typeof d.evening !== 'string') d.evening = '';
  return d;
}

function habits() { return state.doc.habits; }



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

function journalStreak() {
  let count = 0;
  let cursor = new Date();
  for (;;) {
    const day = state.doc.days[dkey(cursor)];
    const text = day && day.journal && day.journal.text ? day.journal.text.trim() : '';
    if (!text) break;
    count += 1;
    cursor = addDays(cursor, -1);
    if (count > 2000) break;
  }
  return count;
}

/* ------------------------------- templates -------------------------------- */

const BUILTIN_TEMPLATES = [
  {
    id: 'daily',
    name: 'Daily page',
    where: 'day',
    blurb: 'The whole day on one page: what it is for, three things that matter, and how it went.',
    fields: [
      { key: 'intention', label: 'Today is about', type: 'text', placeholder: 'one sentence' },
      { key: 'three', label: 'Three things that matter today', type: 'area', placeholder: '1. ' },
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
  {
    id: 'notes',
    name: 'Notes page',
    where: 'day',
    blurb: 'A clean lined page for a lecture, a chapter or a meeting.',
    fields: [
      { key: 'topic', label: 'Topic', type: 'text' },
      { key: 'notes', label: '', type: 'area', placeholder: 'Notes' },
      { key: 'follow', label: 'Follow up', type: 'area' },
    ],
  },
  {
    id: 'blank',
    name: 'Blank page',
    where: 'day',
    blurb: 'A title and a lined page. Nothing else.',
    fields: [
      { key: 'title', label: 'Title', type: 'text' },
      { key: 'body', label: '', type: 'area' },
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

function templates() { return state.doc.templates; }

function templateById(id) { return templates().find((t) => t.id === id); }

function newFieldKey() { return `f${Math.random().toString(36).slice(2, 7)}`; }

function templateUsage(templateId) {
  let count = 0;
  ['days', 'weeks', 'months'].forEach((bucket) => {
    Object.values(state.doc[bucket] || {}).forEach((entry) => {
      if (Array.isArray(entry.blocks)) count += entry.blocks.filter((b) => b.tplId === templateId).length;
    });
  });
  return count;
}

function insertBlock(templateId, where, key) {
  const tpl = templateById(templateId);
  if (!tpl) return;
  const store = blockStore(where, key);
  const values = {};
  tpl.fields.forEach((f) => {
    if (f.type === 'rows') values[f.key] = Array.from({ length: 3 }, () => f.columns.map(() => ''));
    else if (f.type === 'check') values[f.key] = false;
    else values[f.key] = '';
  });
  store.blocks.push({ id: newId(), tplId: tpl.id, values });
  touch();
}

function blockHTML(block, basePath, index) {
  const tpl = templateById(block.tplId);
  const p = `${basePath}.${index}`;
  if (!tpl) {
    return `<section class="card block">
      <div class="block-head">
        <h3 class="card-title">Page from a deleted template</h3>
        <button class="del block-del" data-del-block="${p}" title="Remove this page">×</button>
      </div>
    </section>`;
  }
  const values = block.values || {};
  const fields = tpl.fields.map((f) => {
    const fieldPath = `${p}.values.${f.key}`;
    const value = values[f.key];
    if (f.type === 'area') {
      return `<div class="bfield">
        ${f.label ? `<span>${esc(f.label)}</span>` : ''}
        <textarea class="lined small" data-bind="${fieldPath}" placeholder="${esc(f.placeholder || '')}">${esc(value || '')}</textarea>
      </div>`;
    }
    if (f.type === 'rows') {
      const rows = Array.isArray(value) ? value : [];
      const cols = f.columns.map((c) => c.width || '1fr').join(' ');
      const head = f.columns.map((c) => `<span>${esc(c.label)}</span>`).join('');
      const body = rows.map((row, ri) => {
        const cells = f.columns.map((c, ci) => (c.type === 'check'
          ? `<input type="checkbox" data-bind="${fieldPath}.${ri}.${ci}" ${row && row[ci] ? 'checked' : ''} aria-label="${esc(c.label)}">`
          : `<input type="text" data-bind="${fieldPath}.${ri}.${ci}" value="${esc(row ? row[ci] : '')}" placeholder="${esc(c.placeholder || '')}">`)).join('');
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
      <input class="single-line" type="text" data-bind="${fieldPath}" value="${esc(value || '')}" placeholder="${esc(f.placeholder || '')}">
    </div>`;
  }).join('');

  return `<section class="card block">
    <div class="block-head">
      <h3 class="card-title">${esc(tpl.name)}</h3>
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

function scopeLabel(where) {
  return where === 'day' ? 'day pages' : where === 'week' ? 'week pages' : 'month pages';
}

function targetFor(where) {
  if (where === 'day') return todayKey();
  if (where === 'week') return dkey(startOfWeek(new Date()));
  return mkey(new Date());
}

function renderTemplates() {
  const list = templates();
  const cards = list.map((t) => {
    const prompts = t.fields.filter((f) => f.label).map((f) => f.label);
    const used = templateUsage(t.id);
    const whereLabel = t.where === 'day' ? 'today' : t.where === 'week' ? 'this week' : 'this month';
    return `<section class="card tpl-card">
      <div class="tpl-card-head">
        <h3 class="card-title">${esc(t.name)}</h3>
        ${t.builtin ? '<span class="tpl-tag">built in</span>' : ''}
      </div>
      <p class="tpl-blurb">For ${esc(scopeLabel(t.where))}${used ? ` · used ${used} ${used === 1 ? 'time' : 'times'}` : ''}</p>
      ${prompts.length ? `<ul class="tpl-prompts">${prompts.slice(0, 6).map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      <div class="tpl-actions">
        <button class="mini-btn" data-template-insert="${t.id}" data-target="${targetFor(t.where)}">Add to ${whereLabel}</button>
        <button class="mini-btn quiet" data-edit-template="${t.id}">Edit</button>
        <button class="mini-btn quiet" data-copy-template="${t.id}">Duplicate</button>
        ${t.builtin ? '' : `<button class="mini-btn quiet" data-delete-template="${t.id}">Delete</button>`}
      </div>
    </section>`;
  }).join('');

  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Templates</h2>
        <p class="page-sub">Pages you can drop into any day, week or month</p>
      </div>
      <button class="mini-btn" data-new-template="1">New template</button>
    </div>
    <div class="tpl-grid">${cards}</div>
    <p class="empty-hint">Editing a template changes every page made from it. A page you add keeps its own answers.</p>`;
}

function renderNotes() {
  els.view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Notes</h2>
        <p class="page-sub">One free page for anything without a date</p>
      </div>
    </div>
    <section class="card notes-page">
      <textarea class="lined" data-bind="notes" placeholder="Lists, ideas, things to remember">${esc(state.doc.notes || '')}</textarea>
    </section>`;
}

/* -------------------------------- events --------------------------------- */

let editingTemplateId = null;

function renderFieldRows(fields) {
  const wrap = document.getElementById('tpl-fields');
  wrap.innerHTML = fields.map((f, i) => `
    <div class="field-row" data-key="${esc(f.key)}">
      <input type="text" class="field-label" value="${esc(f.label || '')}" placeholder="Prompt or label">
      <select class="field-type">
        <option value="text" ${f.type === 'text' ? 'selected' : ''}>One line</option>
        <option value="area" ${f.type === 'area' ? 'selected' : ''}>Writing space</option>
      </select>
      <button type="button" class="del" data-remove-field="${i}">×</button>
    </div>`).join('');
  wrap.querySelectorAll('[data-remove-field]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rows = collectFieldRows();
      rows.splice(Number(btn.getAttribute('data-remove-field')), 1);
      renderFieldRows(rows);
    });
  });
}

function collectFieldRows() {
  const wrap = document.getElementById('tpl-fields');
  if (!wrap) return [];
  return Array.from(wrap.querySelectorAll('.field-row')).map((row) => ({
    key: row.dataset.key || newFieldKey(),
    label: row.querySelector('.field-label').value,
    type: row.querySelector('.field-type').value,
  }));
}

function openTemplateEditor(id) {
  const tpl = id ? templateById(id) : null;
  editingTemplateId = tpl ? tpl.id : null;
  state.picker = { mode: 'editor' };
  pickerEls.title.textContent = tpl ? 'Edit template' : 'New template';
  const fields = tpl && tpl.fields.length
    ? tpl.fields.map((f) => ({ ...f }))
    : [{ key: newFieldKey(), label: 'What is this page for?', type: 'text' }];
  pickerEls.body.innerHTML = `
    <div class="editor">
      <label class="bfield"><span>Name</span>
        <input id="tpl-name" class="single-line" type="text" value="${esc(tpl ? tpl.name : '')}" placeholder="Weekly review">
      </label>
      <label class="bfield"><span>Where it can be added</span>
        <select id="tpl-where" class="select">
          <option value="day" ${tpl && tpl.where === 'day' ? 'selected' : ''}>Day pages</option>
          <option value="week" ${tpl && tpl.where === 'week' ? 'selected' : ''}>Week pages</option>
          <option value="month" ${tpl && tpl.where === 'month' ? 'selected' : ''}>Month pages</option>
        </select>
      </label>
      <div class="bfield">
        <span>Prompts</span>
        <div id="tpl-fields"></div>
        <button class="mini-btn" type="button" id="tpl-add-field">Add a prompt</button>
      </div>
      <button class="btn-primary" type="button" id="tpl-save">Save template</button>
    </div>`;
  renderFieldRows(fields);
  document.getElementById('tpl-add-field').addEventListener('click', () => {
    const rows = collectFieldRows();
    rows.push({ key: newFieldKey(), label: '', type: 'text' });
    renderFieldRows(rows);
  });
  document.getElementById('tpl-save').addEventListener('click', saveTemplate);
  pickerEls.sheet.classList.remove('hidden');
}

function saveTemplate() {
  const name = document.getElementById('tpl-name').value.trim() || 'Untitled page';
  const where = document.getElementById('tpl-where').value;
  const fields = collectFieldRows()
    .map((f) => ({ key: f.key, label: f.label.trim(), type: f.type }))
    .filter((f) => f.label);
  if (!fields.length) {
    window.alert('Add at least one prompt so the page has something on it.');
    return;
  }
  if (editingTemplateId) {
    const tpl = templateById(editingTemplateId);
    if (tpl) {
      tpl.name = name;
      tpl.where = where;
      tpl.fields = fields;
      tpl.builtin = tpl.builtin;
    }
  } else {
    templates().push({ id: `tpl-${newId()}`, name, where, fields, builtin: false });
  }
  touch();
  closePicker();
  route();
}

function copyTemplate(id) {
  const tpl = templateById(id);
  if (!tpl) return;
  templates().push({
    id: `tpl-${newId()}`,
    name: `${tpl.name} copy`,
    where: tpl.where,
    fields: tpl.fields.map((f) => ({ ...f })),
    builtin: false,
  });
  touch();
  route();
}

function deleteTemplate(id) {
  const tpl = templateById(id);
  if (!tpl) return;
  const used = templateUsage(id);
  const message = used
    ? `Delete "${tpl.name}"? ${used} page${used === 1 ? '' : 's'} made from it will be removed too.`
    : `Delete "${tpl.name}"?`;
  if (!window.confirm(message)) return;
  state.doc.templates = templates().filter((t) => t.id !== id);
  ['days', 'weeks', 'months'].forEach((bucket) => {
    Object.values(state.doc[bucket] || {}).forEach((entry) => {
      if (Array.isArray(entry.blocks)) entry.blocks = entry.blocks.filter((b) => b.tplId !== id);
    });
  });
  touch();
  route();
}

function openPickerSheet(where, key) {
  state.picker = { where, key };
  pickerEls.title.textContent = where === 'day' ? 'Add to this day'
    : where === 'week' ? 'Add to this week' : 'Add to this month';
  const list = templates().filter((t) => t.where === where);
  pickerEls.body.innerHTML = list.map((t) => `<button class="tpl-option" data-template="${t.id}">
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

  if (el.hasAttribute('data-journal-search')) {
    const q = el.value.trim().toLowerCase();
    const filtered = journalEntries().filter((entry) => !q
      || `${entry.text} ${entry.evening} ${entry.k}`.toLowerCase().includes(q));
    const list = document.getElementById('journal-list');
    if (list) list.innerHTML = journalListHTML(filtered);
    return;
  }

  const bind = el.getAttribute('data-bind');
  if (bind) {
    setPath(state.doc, bind, el.type === 'checkbox' ? el.checked : el.value);
    if (bind.startsWith('days.')) ensureDay(bind.split('.')[1]);
    touch();
    return;
  }

  const check = el.getAttribute('data-check');
  if (check) {
    setPath(state.doc, check, el.checked);
    if (check.startsWith('days.')) ensureDay(check.split('.')[1]);
    const row = el.closest('.goal, .three-row');
    if (row) row.classList.toggle('done', el.checked);
    touch();
    return;
  }

  const habitId = el.getAttribute('data-habit');
  if (habitId && el.type === 'checkbox') {
    toggleHabit(habitId, el.getAttribute('data-date'));
  }
}

function toggleHabit(habitId, dateKey) {
  const habit = habits().find((h) => h.id === habitId);
  if (!habit) return;
  if (!habit.checks) habit.checks = {};
  if (habit.checks[dateKey]) delete habit.checks[dateKey];
  else habit.checks[dateKey] = true;
  touch();

  const on = Boolean(habit.checks[dateKey]);
  document.querySelectorAll(`[data-habit="${habitId}"][data-date="${dateKey}"]`).forEach((el) => {
    if (el.tagName === 'INPUT') el.checked = on;
    else el.classList.toggle('on', on);
  });

  const countEl = document.querySelector(`[data-count="${habitId}"]`);
  if (countEl) countEl.textContent = String(Object.keys(habit.checks).length);
}

function addToList(path, value) {
  const list = getPath(state.doc, path);
  if (!Array.isArray(list)) return;
  if (path === 'yearGoals') list.push({ text: value, done: false });
  else if (path.endsWith('.goals')) list.push({ text: value, done: false });
  else if (path === 'habits') list.push({ id: newId(), name: value, checks: {} });
}

function onClick(e) {
  const target = e.target.closest('[data-goto],[data-step],[data-add],[data-del],[data-del-habit],[data-habit],[data-open-picker],[data-template-insert],[data-add-row],[data-del-row],[data-del-block],[data-mood],[data-new-template],[data-edit-template],[data-copy-template],[data-delete-template]');
  if (!target) return;

  if (target.hasAttribute('data-habit') && target.tagName !== 'INPUT') {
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
    if (input) input.value = '';
    touch();
    route();
    return;
  }

  const delPath = target.getAttribute('data-del');
  if (delPath) {
    deletePath(delPath);
    touch();
    route();
    return;
  }

  const delHabit = target.getAttribute('data-del-habit');
  if (delHabit) {
    const list = habits();
    const idx = list.findIndex((h) => h.id === delHabit);
    if (idx >= 0) list.splice(idx, 1);
    touch();
    route();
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

  if (target.hasAttribute('data-new-template')) { openTemplateEditor(null); return; }
  if (target.hasAttribute('data-edit-template')) { openTemplateEditor(target.getAttribute('data-edit-template')); return; }
  if (target.hasAttribute('data-copy-template')) { copyTemplate(target.getAttribute('data-copy-template')); return; }
  if (target.hasAttribute('data-delete-template')) { deleteTemplate(target.getAttribute('data-delete-template')); return; }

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
      let width = rows[0] ? rows[0].length : 0;
      if (!width) {
        const block = getPath(state.doc, addRow.replace(/\.fields\.[^.]+$/, ''));
        const tpl = block && TEMPLATES.find((t) => t.id === block.t);
        const field = tpl && tpl.fields.find((f) => addRow.endsWith(`.${f.key}`));
        width = field && field.columns ? field.columns.length : 4;
      }
      rows.push(Array.from({ length: width }, () => ''));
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
      if (data && data.build && data.build !== loaded) showUpdateBar();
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
  els.view.addEventListener('input', onInput);
  els.view.addEventListener('click', onClick);

  els.tabs.addEventListener('click', (e) => {
    const link = e.target.closest('a[data-tab]');
    if (!link) return;
    e.preventDefault();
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
  });

  document.getElementById('signout').addEventListener('click', signOut);
  document.getElementById('theme-btn').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
  document.getElementById('export-btn').addEventListener('click', exportData);
  document.getElementById('pdf-btn').addEventListener('click', downloadPdf);
  document.getElementById('import-file').addEventListener('change', importData);

  document.addEventListener('click', (e) => {
    if (!els.accountMenu.contains(e.target) && e.target !== els.accountBtn) {
      els.accountMenu.classList.add('hidden');
    }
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

  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush(true);
  });
  window.addEventListener('pagehide', () => flush(true));
  window.addEventListener('beforeunload', () => flush(true));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      els.accountMenu.classList.add('hidden');
      closePicker();
    }
  });
}

/* --------------------------------- boot ---------------------------------- */

async function boot() {
  initTheme();
  watchForUpdates();
  bindAuth();
  try {
    const cfg = await api('GET', '/api/config');
    if (cfg && cfg.private) {
      const tab = document.querySelector('[data-auth-mode="signup"]');
      if (tab) tab.classList.add('hidden');
    }
  } catch (err) { /* older server, leave both tabs */ }
  bindShell();
  try {
    const me = await api('GET', '/api/me');
    state.email = me.email;
    await openPlanner();
  } catch (err) {
    showAuth();
  }
}

boot();
