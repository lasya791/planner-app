'use strict';
(function () {

// Builds a printable planner PDF from one account's data:
// cover -> year -> months -> weeks -> days, with internal links both ways
// and fillable text fields on the day pages.

const { PDFDocument, StandardFonts, rgb, PDFName, PDFArray, PDFNull } = window.PDFLib;

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN = 48;

const INK = rgb(0.102, 0.082, 0.071);
const SOFT = rgb(0.29, 0.251, 0.22);
const MUTED = rgb(0.541, 0.506, 0.467);
const LINE = rgb(0.85, 0.85, 0.80);
const PAPER = rgb(0.965, 0.965, 0.941);
const ACCENT = rgb(0.424, 0.235, 0.235); // wine, matching the planner's palette

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const pad = (n) => String(n).padStart(2, '0');
const dkey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysInMonth = (y, m) => new Date(y, m + 1, 0).getDate();
const startOfWeek = (d) => {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  return x;
};
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const isoWeek = (d) => {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  t.setDate(t.getDate() - ((t.getDay() + 6) % 7) + 3);
  const first = new Date(t.getFullYear(), 0, 4);
  return 1 + Math.round(((t - first) / 86400000 - 3 + ((first.getDay() + 6) % 7)) / 7);
};
const dayOfYear = (d) => Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(d.getFullYear(), 0, 1)) / 86400000) + 1;

function wrap(text, font, size, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

async function buildPlannerPdf(doc, options = {}) {
  const year = Number(options.year) || new Date().getFullYear();
  const owner = options.owner || '';
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Planner ${year}`);
  pdf.setCreator('Planner');

  const serif = await pdf.embedFont(StandardFonts.TimesRoman);
  const serifBold = await pdf.embedFont(StandardFonts.TimesRomanBold);
  const sans = await pdf.embedFont(StandardFonts.Helvetica);
  const sansBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const form = pdf.getForm();
  const pages = { cover: null, year: null, months: new Map(), weeks: new Map(), days: new Map() };
  const linkQueue = []; // { page, rect, target }

  function sheet() {
    const page = pdf.addPage([PAGE_W, PAGE_H]);
    page.drawRectangle({ x: 0, y: 0, width: PAGE_W, height: PAGE_H, color: PAPER });
    return page;
  }

  function header(page, title, subtitle, right) {
    page.drawText(title, { x: MARGIN, y: PAGE_H - MARGIN - 24, size: 24, font: serif, color: INK });
    if (subtitle) {
      page.drawText(subtitle, { x: MARGIN, y: PAGE_H - MARGIN - 44, size: 9, font: sans, color: MUTED });
    }
    if (right) {
      page.drawText(right, { x: PAGE_W - MARGIN - sans.widthOfTextAtSize(right, 9), y: PAGE_H - MARGIN - 24, size: 9, font: sans, color: MUTED });
    }
    page.drawLine({ start: { x: MARGIN, y: PAGE_H - MARGIN - 62 }, end: { x: PAGE_W - MARGIN, y: PAGE_H - MARGIN - 62 }, thickness: 0.7, color: LINE });
  }

  function linkButton(page, rect, label, target, opts = {}) {
    page.drawRectangle({
      x: rect.x, y: rect.y, width: rect.w, height: rect.h,
      borderColor: LINE, borderWidth: 0.7, color: opts.fill || rgb(1, 1, 1),
    });
    const size = opts.size || 10;
    const textWidth = (opts.bold ? sansBold : sans).widthOfTextAtSize(label, size);
    page.drawText(label, {
      x: rect.x + (rect.w - textWidth) / 2,
      y: rect.y + (rect.h - size) / 2 + 1.5,
      size,
      font: opts.bold ? sansBold : sans,
      color: opts.color || SOFT,
    });
    if (target) linkQueue.push({ page, rect, target });
  }

  function bodyText(page, text, x, y, width, opts = {}) {
    const size = opts.size || 9.5;
    const font = opts.font || sans;
    const lines = wrap(text, font, size, width).slice(0, opts.maxLines || 6);
    lines.forEach((line, i) => {
      page.drawText(line, { x, y: y - i * (size + 3.5), size, font, color: opts.color || SOFT });
    });
    return y - lines.length * (size + 3.5);
  }

  /* ------------------------------- pages -------------------------------- */

  pages.cover = sheet();
  pages.year = sheet();
  for (let m = 0; m < 12; m += 1) pages.months.set(`${year}-${pad(m + 1)}`, sheet());

  const weeks = new Map();
  let cursor = startOfWeek(new Date(year, 0, 1));
  const yearEnd = new Date(year, 11, 31);
  while (cursor <= yearEnd) {
    const key = dkey(cursor);
    weeks.set(key, { start: new Date(cursor) });
    pages.weeks.set(key, sheet());
    cursor = addDays(cursor, 7);
  }

  const total = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 366 : 365;
  for (let i = 0; i < total; i += 1) {
    const d = addDays(new Date(year, 0, 1), i);
    pages.days.set(dkey(d), sheet());
  }

  /* ------------------------------- cover -------------------------------- */

  const cover = pages.cover;
  cover.drawText(String(year), { x: MARGIN, y: PAGE_H - 230, size: 84, font: serif, color: ACCENT });
  cover.drawText('planner', { x: MARGIN + 4, y: PAGE_H - 262, size: 15, font: sans, color: MUTED });
  cover.drawLine({ start: { x: MARGIN, y: PAGE_H - 292 }, end: { x: PAGE_W - MARGIN, y: PAGE_H - 292 }, thickness: 0.7, color: LINE });
  if (owner) cover.drawText(owner, { x: MARGIN, y: PAGE_H - 316, size: 10, font: sans, color: SOFT });
  cover.drawText('Everything in this planner is yours. The tabs below are links -', { x: MARGIN, y: 210, size: 9.5, font: sans, color: MUTED });
  cover.drawText('click them in Preview, Chrome or on your phone to move around.', { x: MARGIN, y: 196, size: 9.5, font: sans, color: MUTED });

  let bx = MARGIN;
  let by = 150;
  linkButton(cover, { x: bx, y: by, w: 96, h: 30 }, 'Year overview', pages.year, { bold: true });
  bx += 104;
  for (let m = 0; m < 12; m += 1) {
    if (bx > PAGE_W - MARGIN - 96) { bx = MARGIN; by -= 38; }
    linkButton(cover, { x: bx, y: by, w: 96, h: 30 }, MONTHS[m].slice(0, 3), pages.months.get(`${year}-${pad(m + 1)}`));
    bx += 104;
  }

  /* -------------------------------- year -------------------------------- */

  const yearPage = pages.year;
  header(yearPage, String(year), 'The whole year on one page', `${total} days`);
  yearPage.drawText('GOALS FOR THE YEAR', { x: MARGIN, y: PAGE_H - 160, size: 9, font: sansBold, color: ACCENT });
  const goals = Array.isArray(doc.yearGoals) ? doc.yearGoals.filter((g) => g && (g.text || '').trim()) : [];
  let gy = PAGE_H - 182;
  if (goals.length) {
    goals.slice(0, 18).forEach((g) => {
      yearPage.drawText(`${g.done ? 'x' : '-'}  ${g.text}`.slice(0, 46), { x: MARGIN, y: gy, size: 9.5, font: sans, color: g.done ? MUTED : SOFT });
      gy -= 15;
    });
  } else {
    yearPage.drawText('No goals written yet.', { x: MARGIN, y: gy, size: 9.5, font: sans, color: MUTED });
  }

  const gx = 250;
  const cellW = 96;
  const cellH = 30;
  let col = 0;
  let row = 0;
  for (let m = 0; m < 12; m += 1) {
    const x = gx + col * (cellW + 8);
    const y = PAGE_H - 160 - row * (cellH + 8);
    linkButton(yearPage, { x, y, w: cellW, h: cellH }, MONTHS[m], pages.months.get(`${year}-${pad(m + 1)}`));
    col += 1;
    if (col > 2) { col = 0; row += 1; }
  }
  linkButton(yearPage, { x: MARGIN, y: MARGIN, w: 90, h: 26 }, 'Cover', pages.cover);

  /* ------------------------------- months ------------------------------- */

  for (let m = 0; m < 12; m += 1) {
    const key = `${year}-${pad(m + 1)}`;
    const page = pages.months.get(key);
    const monthData = (doc.months && doc.months[key]) || {};
    header(page, `${MONTHS[m]} ${year}`, `Month ${m + 1} of 12`, `${daysInMonth(year, m)} days`);

    let y = PAGE_H - 128;
    if ((monthData.focus || '').trim()) {
      page.drawText('FOCUS', { x: MARGIN, y, size: 8.5, font: sansBold, color: ACCENT });
      y = bodyText(page, monthData.focus, MARGIN, y - 14, 230, { maxLines: 3 });
      y -= 12;
    }
    const mGoals = Array.isArray(monthData.goals) ? monthData.goals.filter((g) => g && (g.text || '').trim()) : [];
    page.drawText('GOALS', { x: MARGIN, y, size: 8.5, font: sansBold, color: ACCENT });
    y -= 14;
    if (mGoals.length) {
      mGoals.slice(0, 8).forEach((g) => {
        page.drawText(`${g.done ? 'x' : '-'}  ${g.text}`.slice(0, 40), { x: MARGIN, y, size: 9, font: sans, color: g.done ? MUTED : SOFT });
        y -= 13;
      });
    } else {
      page.drawText('No goals yet.', { x: MARGIN, y, size: 9, font: sans, color: MUTED });
      y -= 13;
    }

    // day grid
    const gridX = 300;
    const gridY = PAGE_H - 126;
    const cw = 34;
    const ch = 30;
    const firstDow = (new Date(year, m, 1).getDay() + 6) % 7;
    for (let i = 0; i < 7; i += 1) {
      page.drawText(['M', 'T', 'W', 'T', 'F', 'S', 'S'][i], { x: gridX + i * cw + (cw - 4) / 2 - 2.5, y: gridY, size: 7.5, font: sans, color: MUTED });
    }
    for (let day = 1; day <= daysInMonth(year, m); day += 1) {
      const idx = firstDow + day - 1;
      const cx = gridX + (idx % 7) * cw;
      const cy = gridY - 14 - Math.floor(idx / 7) * ch;
      const dayPage = pages.days.get(`${key}-${pad(day)}`);
      linkButton(page, { x: cx, y: cy, w: cw - 4, h: ch - 5 }, String(day), dayPage, { size: 9 });
    }

    // week links
    let wy = gridY - 14 - 6 * ch - 34;
    page.drawText('WEEKS', { x: gridX, y: wy, size: 8.5, font: sansBold, color: ACCENT });
    wy -= 30;
    const monthWeeks = Array.from(weeks.values()).filter((w) => {
      const end = addDays(w.start, 6);
      return w.start.getMonth() === m || end.getMonth() === m;
    });
    monthWeeks.forEach((w, i) => {
      const label = `${w.start.getDate()} ${MONTHS[w.start.getMonth()].slice(0, 3)} - ${addDays(w.start, 6).getDate()} ${MONTHS[addDays(w.start, 6).getMonth()].slice(0, 3)}`;
      linkButton(page, { x: gridX, y: wy - i * 26, w: 160, h: 22 }, label, pages.weeks.get(dkey(w.start)), { size: 8.5 });
    });

    if ((monthData.notes || '').trim()) {
      page.drawText('NOTES', { x: MARGIN, y: 300, size: 8.5, font: sansBold, color: ACCENT });
      bodyText(page, monthData.notes, MARGIN, 284, 220, { maxLines: 10 });
    }
    linkButton(page, { x: MARGIN, y: MARGIN, w: 70, h: 26 }, 'Year', pages.year);
    linkButton(page, { x: MARGIN + 78, y: MARGIN, w: 70, h: 26 }, 'Cover', pages.cover);
  }

  /* -------------------------------- weeks ------------------------------- */

  for (const [key, week] of weeks) {
    const page = pages.weeks.get(key);
    const end = addDays(week.start, 6);
    const label = `${week.start.getDate()} ${MONTHS[week.start.getMonth()].slice(0, 3)} - ${end.getDate()} ${MONTHS[end.getMonth()].slice(0, 3)} ${end.getFullYear()}`;
    header(page, label, `Week ${isoWeek(week.start)}`, '');
    let y = PAGE_H - 96;
    for (let i = 0; i < 7; i += 1) {
      const day = addDays(week.start, i);
      const k = dkey(day);
      const entry = (doc.days && doc.days[k]) || {};
      page.drawText(`${DOW[i].slice(0, 3)} ${day.getDate()}`, { x: MARGIN, y: y + 3, size: 10, font: sansBold, color: INK });
      const plan = (entry.plan || '').trim();
      if (plan) bodyText(page, plan, MARGIN + 70, y + 4, 300, { size: 9, maxLines: 2 });
      const target = pages.days.get(k);
      if (target) linkButton(page, { x: PAGE_W - MARGIN - 60, y: y - 3, w: 60, h: 20 }, 'Open day', target, { size: 8 });
      page.drawLine({ start: { x: MARGIN, y: y - 10 }, end: { x: PAGE_W - MARGIN, y: y - 10 }, thickness: 0.5, color: LINE });
      y -= 92;
    }
    const monthPage = pages.months.get(`${week.start.getFullYear()}-${pad(week.start.getMonth() + 1)}`);
    if (monthPage) linkButton(page, { x: MARGIN, y: MARGIN, w: 90, h: 26 }, 'Back to month', monthPage, { size: 8.5 });
    linkButton(page, { x: MARGIN + 98, y: MARGIN, w: 70, h: 26 }, 'Year', pages.year, { size: 8.5 });
  }

  /* --------------------------------- days ------------------------------- */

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
  ];

  for (const [k, page] of pages.days) {
    const [yy, mm, dd] = k.split('-').map(Number);
    const date = new Date(yy, mm - 1, dd);
    const entry = (doc.days && doc.days[k]) || {};
    const journal = entry.journal || {};
    header(page, `${DOW[(date.getDay() + 6) % 7]}, ${dd} ${MONTHS[mm - 1]}`, `Day ${dayOfYear(date)} of ${total} · Week ${isoWeek(date)}`, String(yy));

    const addField = (name, value, x, y, w, h, multiline = true) => {
      const field = form.createTextField(name);
      field.setText(String(value || ''));
      if (multiline) field.enableMultiline();
      field.addToPage(page, {
        x, y, width: w, height: h,
        borderWidth: 0.6,
        borderColor: LINE,
        backgroundColor: rgb(1, 1, 1),
        textColor: INK,
      });
      try { field.setFontSize(9); } catch (err) { /* keep default size */ }
      return field;
    };

    let y = PAGE_H - 128;
    page.drawText('THREE THINGS', { x: MARGIN, y, size: 8.5, font: sansBold, color: ACCENT });
    y -= 8;
    const topText = Array.isArray(entry.top)
      ? entry.top.filter((t) => t && (t.text || '').trim()).map((t) => `${t.done ? '[x]' : '[ ]'} ${t.text}`).join('\n')
      : '';
    addField(`three_${k}`, topText, MARGIN, y - 56, PAGE_W - MARGIN * 2, 52);

    y -= 78;
    page.drawText('JOURNAL', { x: MARGIN, y, size: 8.5, font: sansBold, color: ACCENT });
    const prompt = PROMPTS[(dayOfYear(date) + yy) % PROMPTS.length];
    page.drawText(prompt, { x: MARGIN, y: y - 14, size: 9, font: serif, color: MUTED });
    addField(`journal_${k}`, (journal.text || '').trim(), MARGIN, y - 118, PAGE_W - MARGIN * 2, 96);

    y -= 142;
    page.drawText('NOTES', { x: MARGIN, y, size: 8.5, font: sansBold, color: ACCENT });
    addField(`notes_${k}`, (entry.notes || '').trim(), MARGIN, y - 106, PAGE_W - MARGIN * 2, 92);

    y -= 130;
    page.drawText('ONE GOOD THING', { x: MARGIN, y, size: 8.5, font: sansBold, color: ACCENT });
    addField(`good_${k}`, (entry.gratitude || '').trim(), MARGIN, y - 34, PAGE_W - MARGIN * 2, 28, false);

    if ((entry.evening || '').trim()) {
      page.drawText('Evening', { x: MARGIN, y: y - 58, size: 8.5, font: sansBold, color: ACCENT });
      bodyText(page, entry.evening, MARGIN, y - 72, PAGE_W - MARGIN * 2, { maxLines: 2 });
    }

    const weekPage = pages.weeks.get(dkey(startOfWeek(date)));
    const monthPage = pages.months.get(`${yy}-${pad(mm)}`);
    if (weekPage) linkButton(page, { x: MARGIN, y: MARGIN, w: 70, h: 26 }, 'Week', weekPage, { size: 8.5 });
    if (monthPage) linkButton(page, { x: MARGIN + 78, y: MARGIN, w: 80, h: 26 }, 'Month', monthPage, { size: 8.5 });
    linkButton(page, { x: MARGIN + 166, y: MARGIN, w: 60, h: 26 }, 'Year', pages.year, { size: 8.5 });
  }

  /* -------------------------------- links ------------------------------- */

  const ctx = pdf.context;
  for (const { page, rect, target } of linkQueue) {
    if (!target) continue;
    const dest = ctx.obj([target.ref, PDFName.of('XYZ'), PDFNull, PDFNull, PDFNull]);
    const annot = ctx.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: ctx.obj([rect.x, rect.y, rect.x + rect.w, rect.y + rect.h]),
      Border: ctx.obj([0, 0, 0]),
      Dest: dest,
    });
    const ref = ctx.register(annot);
    const existing = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (existing) existing.push(ref);
    else page.node.set(PDFName.of('Annots'), ctx.obj([ref]));
  }

  try { form.updateFieldAppearances(sans); } catch (err) { /* appearances are optional */ }

  return pdf.save();
}

window.buildPlannerPdf = buildPlannerPdf;
})();
