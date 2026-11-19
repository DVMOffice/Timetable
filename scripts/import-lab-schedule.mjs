#!/usr/bin/env node
// Imports the Spy Hill lab schedule (the master) and the year workbooks into
// the Lab Scheduling tables, linking each lab to the timetable rows that
// already exist for it.
//
//   node scripts/import-lab-schedule.mjs --dir "<folder with the workbooks>" [--staff-list <xlsx>]
//        (dry run: reads only, writes a review report to db/lab-import/)
//   node scripts/import-lab-schedule.mjs --dir ... --apply --confirm-target <project-ref> [--replace]
//
// The first import never changes a timetable row: matched rows are linked as
// they are (link_only). Differences between the master and the timetable are
// listed in the report for Melanie to settle on the lab screen.
import { readFileSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { loadSupabaseEnv } from './supabase-admin.mjs';
import { applyImport, applyWeekDecor } from './lab-import-apply.mjs';
import {
  DAY_GROUPS, clean, isPlaceholder, parseTimes, parseInstructors, parseTechs, parseSpaces, parseResources,
  splitCoursePrefix, groupStations, assignStations, renderInstructors, renderTechs,
  renderList, renderResourcesText, findKnownNames, squash, colorOf,
} from './lab-import-lib.mjs';

const args = process.argv.slice(2);
const arg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const flag = name => args.includes(name);
const DIR = arg('--dir');
if (!DIR) { console.error('Usage: --dir <folder with Spy Hill + Year 1/2/3 workbooks> [--staff-list <xlsx>] [--apply --confirm-target <ref>] [--replace]'); process.exit(1); }
const APPLY = flag('--apply');
const OUT = path.resolve('db/lab-import');

// ── Reading a sheet into plain cells, colours included ─────────────────
function colorVal(c, { textDefault } = {}) {
  if (!c) return null;
  if (c.argb) {
    const rgb = c.argb.slice(-6).toUpperCase();
    if (textDefault && rgb === '000000') return null;
    return rgb;
  }
  if (c.theme != null) {
    if (textDefault && c.theme === 1 && !c.tint) return null;
    return c.tint ? { theme: c.theme, tint: c.tint } : { theme: c.theme };
  }
  return null;
}
function cellInfo(cell) {
  const v = cell.value;
  let text = '', runs = null, date = null;
  if (v && typeof v === 'object' && Array.isArray(v.richText)) {
    runs = v.richText.map(r => ({ text: r.text, color: colorVal(r.font?.color, { textDefault: true }) }));
    text = runs.map(r => r.text).join('');
  } else if (v instanceof Date) { date = v.toISOString().slice(0, 10); text = date; }
  else if (v && typeof v === 'object' && 'result' in v) text = String(v.result ?? '');
  else if (v && typeof v === 'object' && 'text' in v) text = String(v.text);
  else if (v != null) text = String(v);
  const fill = cell.fill?.type === 'pattern' && cell.fill.pattern === 'solid' ? colorVal(cell.fill.fgColor) : null;
  return { text, runs, date, color: colorVal(cell.font?.color, { textDefault: true }), fill: fill === 'FFFFFF' ? null : fill, bold: !!cell.font?.bold };
}
function sheetGrid(ws) {
  const merges = new Map(); // "r,c" -> { r, c, r2, c2 } of its range
  for (const ref of ws.model.merges || []) {
    const [a, b] = ref.split(':').map(x => ws.getCell(x));
    for (let r = a.row; r <= b.row; r++) for (let c = a.col; c <= b.col; c++) merges.set(`${r},${c}`, { r: a.row, c: a.col, r2: b.row, c2: b.col });
  }
  const master = (r, c) => merges.get(`${r},${c}`) || { r, c, r2: r, c2: c };
  const cache = new Map();
  const at = (r, c) => { const k = `${r},${c}`; if (!cache.has(k)) cache.set(k, cellInfo(ws.getCell(r, c))); return cache.get(k); };
  return { ws, master, at, rows: ws.rowCount, cols: ws.columnCount };
}
const styleOf = c => { const s = {}; if (c.color) s.color = c.color; if (c.fill) s.fill = c.fill; if (c.bold) s.bold = true; return Object.keys(s).length ? s : null; };

// ── Spy Hill master ────────────────────────────────────────────────────
function parseSpyHill(wb, warnings) {
  const g = sheetGrid(wb.getWorksheet('Lab Schedule'));
  const HEADER = 2;
  const header = c => clean(g.at(HEADER, c).text).toLowerCase();
  const starts = [];
  for (let c = 3; c <= g.cols; c++) if (header(c) === 'date') starts.push(c);
  if (starts.length !== DAY_GROUPS.length) throw new Error(`Expected ${DAY_GROUPS.length} day groups in the Lab Schedule header, found ${starts.length}`);
  const groups = starts.map((start, i) => {
    const end = (starts[i + 1] || g.cols + 1) - 1;
    const cols = { date: start };
    for (let c = start + 1; c <= end; c++) {
      const h = header(c);
      if (/course$/.test(h)) cols.course = c;
      else if (h === 'time') cols.time = c;
      else if (h.startsWith('inst')) cols.instructors = c;
      else if (h.startsWith('tech')) cols.tech = c;
      else if (h === 'space') cols.space = c;
      else if (h.startsWith('animals')) cols.resources = c;
      else if (h === 'hours') cols.hours = c;
      else if (!cols.lab) cols.lab = c;
    }
    return { key: DAY_GROUPS[i], cols, offset: [0, 1, 1, 2, 3, 4][i] };
  });

  const weekRows = [];
  for (let r = HEADER + 1; r <= g.rows; r++) {
    const m = g.master(r, 1);
    if (m.r === r && g.at(r, 1).date) weekRows.push(r);
  }
  const labs = [], weekEvents = [], weekDecor = [];
  const fillAt = (r, c) => { const m = g.master(r, c); return g.at(m.r, m.c).fill || null; };
  weekRows.forEach((r0, wi) => {
    const r1 = (weekRows[wi + 1] || g.rows + 1) - 1;
    const weekStart = g.at(r0, 1).date;
    // Colours that belong to the week rather than a lab: Week of, events, and per
    // day group the Date / Course / Hours columns plus the background of empty cells.
    const decor = { week: fillAt(r0, 1), events: fillAt(r0, 2), groups: {} };
    for (const grp of groups) {
      const tally = new Map();
      for (let r = r0; r <= r1; r++) for (const c of [grp.cols.lab, grp.cols.time, grp.cols.instructors, grp.cols.tech, grp.cols.space, grp.cols.resources].filter(Boolean)) {
        const m = g.master(r, c);
        if (m.r !== r || m.c !== c) continue;
        const k = JSON.stringify(g.at(r, c).fill || null);
        tally.set(k, (tally.get(k) || 0) + 1);
      }
      const bg = JSON.parse([...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'null');
      decor.groups[grp.key] = compact({ date: fillAt(r0, grp.cols.date), course: grp.cols.course ? fillAt(r0, grp.cols.course) : null,
        hours: grp.cols.hours ? fillAt(r0, grp.cols.hours) : null, bg });
    }
    weekDecor.push({ week_start: weekStart, style: compact(decor) });
    const ev = g.at(g.master(r0, 2).r, 2);
    if (clean(ev.text)) weekEvents.push({ week_start: weekStart, text: clean(ev.text), style: { runs: ev.runs, ...styleOf(ev) } });

    for (const grp of groups) {
      for (let r = r0; r <= r1; r++) {
        const lm = g.master(r, grp.cols.lab);
        if (lm.r !== r || lm.c !== grp.cols.lab) continue;
        const labCell = g.at(r, grp.cols.lab);
        if (!clean(labCell.text)) continue;
        const spansDay = lm.c2 > lm.c;
        const read = name => {
          const c = grp.cols[name];
          if (!c) return { text: '' };
          const m = g.master(r, c);
          if (spansDay && m.r === lm.r && m.c === lm.c) return { text: '' };
          return { ...g.at(m.r, m.c), shared: m.r < r };
        };
        const dateCell = read('date');
        const date = dateCell.date || addDays(weekStart, grp.offset);
        const courseCell = read('course');
        let course = clean(courseCell.text).match(/\b(\d{3})\b/)?.[1] || null;
        let topic = clean(labCell.text);
        if (!grp.cols.course || !course) { const sp = splitCoursePrefix(topic); if (sp.course) { course = course || sp.course; topic = sp.topic; } }
        const timeCell = read('time'), instCell = read('instructors'), techCell = read('tech');
        const spaceCell = read('space'), resCell = read('resources'), hoursCell = read('hours');
        const times = parseTimes(timeCell.text);
        const inst = parseInstructors(instCell), techs = parseTechs(techCell);
        const spaces = parseSpaces(spaceCell), res = parseResources(resCell);
        // A cell is stored as structure only if it redraws word-for-word from it;
        // otherwise its text is kept exactly as written (people in it are still linked).
        const asShort = ps => ps.map(p => ({ ...p, short: p.name }));
        const free = {};
        const instDrawn = inst.placeholder || renderInstructors(asShort(inst.people), inst.format);
        const notAName = p => /\d|\btb[ad]\b|if needed|new hire|^[A-Z]{1,3}-/i.test(p.name);
        if (clean(instCell.text) && (inst.leftover || inst.people.some(notAName) || squash(instDrawn) !== squash(instCell.text))) free.instructors = instCell;
        const techDrawn = techs.placeholder || renderTechs(asShort(techs.people), techs.format, techs.suffix);
        if (clean(techCell.text) && squash(techDrawn) !== squash(techCell.text)) free.tech = techCell;
        const spaceDrawn = spaces.placeholder || renderList(spaces.items.map(i => i.name), spaces.format, spaces.notes);
        if (clean(spaceCell.text) && squash(spaceDrawn) !== squash(spaceCell.text)) free.space = spaceCell;
        const resDrawn = res.placeholder || renderResourcesText(res.items, res.format, res.notes);
        if (clean(resCell.text) && squash(resDrawn) !== squash(resCell.text)) free.resources = resCell;
        if (times.unparsed.length) free.time = timeCell;
        const lab = {
          ref: `${grp.key}:${date}:${r}`, sheetCell: `${colName(grp.cols.lab)}${r}`,
          date, week_start: weekStart, day_group: grp.key, sheet_row: r - r0, row_span: lm.r2 - lm.r + 1,
          course, courseText: clean(courseCell.text), topic, hours: clean(hoursCell.text) ? Number(hoursCell.text) : null,
          times: times.times, free,
          staff: [...(free.instructors ? [] : inst.people), ...(free.tech ? [] : techs.people)],
          spaces: spaces.items, resources: res.items,
          raw: { time: clean(timeCell.text), instructors: clean(instCell.text), tech: clean(techCell.text), space: clean(spaceCell.text), resources: clean(resCell.text) },
          style: compact({
            cells: compact({ lab: styleOf(labCell), time: styleOf(timeCell), instructors: styleOf(instCell), tech: styleOf(techCell),
              space: styleOf(spaceCell), resources: styleOf(resCell), hours: styleOf(hoursCell), course: styleOf(courseCell) }),
            formats: compact({ instructors: inst.format, tech: techs.format, space: spaces.format, resources: res.format }),
            techSuffix: techs.suffix, instructorsExtra: inst.leftover,
            // How many technicians come before the brackets; the rest are written "(…)".
            techMain: free.tech ? null : techs.people.filter(p => !p.bracketed).length || null,
            placeholders: compact({ instructors: inst.placeholder, tech: techs.placeholder, space: spaces.placeholder, resources: res.placeholder }),
            notes: compact({ space: spaces.notes.length ? spaces.notes.join('\n') : null, resources: res.notes.length ? res.notes.join('\n') : null }),
            unparsedTime: times.unparsed.length ? times.unparsed.join('\n') : null,
            shared: ['time', 'instructors', 'tech', 'space', 'resources', 'hours'].filter(n => ({ time: timeCell, instructors: instCell, tech: techCell, space: spaceCell, resources: resCell, hours: hoursCell })[n].shared),
            spansDay: spansDay || null, courseLabel: course ? null : clean(courseCell.text) || null,
            placeholder: inst.placeholder || (spansDay ? 'span' : null),
            // Cells kept exactly as written, with their coloured pieces.
            text: compact(Object.fromEntries(Object.entries(free).map(([k, c]) => [k, compact({ text: clean(c.text), runs: c.runs })]))),
          }),
        };
        labs.push(lab);
      }
    }
  });
  return { labs, weekEvents, weekDecor };
}
const colName = c => { let s = ''; while (c) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = Math.floor((c - 1) / 26); } return s; };
const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function compact(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (v == null || v === '' || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)) continue;
    out[k] = v;
  }
  return out;
}

function parseCourses(wb) {
  const ws = wb.getWorksheet('Courses and Coordinators');
  const out = []; let programYear = null;
  ws.eachRow(row => {
    const [code, name, coords] = [1, 2, 3].map(i => clean(cellInfo(row.getCell(i)).text));
    if (!code && /3rd year/i.test(name)) { programYear = 3; return; }
    const m = /^(VTMD|VETM)\s*(\d{3})$/i.exec(code);
    if (!m) return;
    const num = m[2];
    const coordNames = coords.replace(/\(.*?\)/g, ' ').split(/,|\//).map(clean).filter(Boolean);
    out.push({ code: num, dept: m[1].toUpperCase(), name, program_year: programYear || Math.min(3, Number(num[0]) - 1) || 1,
      coordinators: coordNames, coordinators_note: /\(.*\)/.exec(coords)?.[0] || null });
  });
  return out;
}

// ── Year workbooks: class lists and group sheets ───────────────────────
function parseYearWorkbook(wb, yearLevel, warnings) {
  const result = { cohort: null, students: [], groupSets: [] };
  for (const ws of wb.worksheets) {
    const g = sheetGrid(ws);
    const all = [];
    for (let r = 1; r <= Math.min(g.rows, 200); r++) for (let c = 1; c <= Math.min(g.cols, 30); c++) {
      const m = g.master(r, c);
      if (m.r !== r || m.c !== c) continue;            // a merged cell counts once, at its top-left
      const t = clean(g.at(r, c).text); if (t) all.push({ r, c, t });
    }
    const firstNameHdr = all.find(x => /^first name$/i.test(x.t));
    if (firstNameHdr && /class|student list/i.test(ws.name)) {
      const info = all.map(x => x.t).join('\n');
      result.cohort = {
        class_of: Number(/Class of (\d{4})/i.exec(info)?.[1]), year_level: yearLevel,
        class_size: Number(/No\. of students:\s*(\d+)/i.exec(info)?.[1]) || null,
        mailing_list: /Mailman list:\s*(\S+)/i.exec(info)?.[1] || null,
      };
      for (let r = firstNameHdr.r + 1; r <= g.rows; r++) {
        const first = clean(g.at(r, firstNameHdr.c).text), last = clean(g.at(r, firstNameHdr.c + 1).text);
        if (!first && !last) continue;
        result.students.push({ first_name: first, last_name: last, email: clean(g.at(r, firstNameHdr.c + 2).text).toLowerCase() || null });
      }
      continue;
    }
    if (/assessment|a-z/i.test(ws.name)) continue;                 // generated from the group sheets
    if (!/group/i.test(ws.name)) continue;                          // schedule sheets come from the master
    const byRow = new Map();
    all.filter(x => /group\b/i.test(x.t) && x.t.length < 20).forEach(x => byRow.set(x.r, [...(byRow.get(x.r) || []), x]));
    const labelRow = [...byRow.entries()].find(([, xs]) => xs.length >= 2);
    if (!labelRow) continue;
    const [lr, labels] = labelRow;
    const set = { name: clean(ws.name), groups: [] };
    labels.sort((a, b) => a.c - b.c).forEach((lab, i) => {
      const nextC = labels[i + 1]?.c ?? lab.c + 3;
      const grp = { label: lab.t, time_pattern: null, members: [] };
      let r = lr + 1;
      const maybeTime = clean(g.at(r, lab.c).text);
      if (/\d:\d\d/.test(maybeTime)) { grp.time_pattern = maybeTime; r++; }
      for (; r <= g.rows; r++) {
        const a = clean(g.at(r, lab.c).text), b = lab.c + 1 < nextC ? clean(g.at(r, lab.c + 1).text) : '';
        if (!a) continue;
        grp.members.push(b ? `${a} ${b}` : a);
      }
      set.groups.push(grp);
    });
    result.groupSets.push(set);
  }
  if (!result.cohort) warnings.push({ kind: 'no class list found', where: `Year ${yearLevel} workbook` });
  return result;
}

// ── People: one record per person, full names from the staff list ─────
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function buildPeople(labs, courses, faculty, warnings) {
  // Faculty by surname, including each word of two-word surnames ("De Buck", "Hernandez Medrano").
  const byLast = new Map();
  const addKey = (k, f) => byLast.set(k, [...new Set([...(byLast.get(k) || []), f])]);
  for (const f of faculty) {
    const last = f.last.toLowerCase();
    addKey(last, f);
    if (last.includes(' ')) last.split(' ').filter(w => w.length > 2).forEach(w => addKey(w, f));
  }
  const people = new Map(); // name -> person
  const resolved = new Map(); // `${kind}|${written}` -> name
  const facultyPerson = (f, written) => ({ name: `${f.first} ${f.last}`, short_name: written, kind: 'faculty', email: f.email });
  function add(person) {
    const existing = people.get(person.name);
    if (!existing) people.set(person.name, person);
    else if (person.kind === 'faculty') existing.kind = 'faculty';
    return person.name;
  }
  function resolve(written, role) {
    const isFaculty = ['primary', 'secondary', 'coordinator'].includes(role);
    const key = `${isFaculty ? 'faculty' : role}|${written.toLowerCase()}`;
    if (resolved.has(key)) return resolved.get(key);
    let person;
    if (isFaculty) {
      const lower = written.toLowerCase(), parts = lower.split(/\s+/);
      let hits = byLast.get(lower) || byLast.get(parts[parts.length - 1]) || [];
      if (parts.length > 1 && hits.length > 1) hits = hits.filter(f => f.first.toLowerCase().startsWith(parts[0].slice(0, 3)));
      let how = 'exact';
      if (!hits.length && lower.length > 5) {
        const near = faculty.filter(f => lev(f.last.toLowerCase(), lower) === 1);
        if (near.length === 1) { hits = near; how = 'spelling'; }
      }
      if (hits.length === 1) {
        person = facultyPerson(hits[0], written);
        if (how === 'spelling') warnings.push({ kind: 'name spelled differently from the staff list', text: `"${written}" → ${person.name}` });
      } else {
        person = { name: written, short_name: written, kind: hits.length > 1 ? 'unknown' : 'external', email: null,
          notes: hits.length > 1 ? `Could be: ${hits.map(h => `${h.first} ${h.last}`).join(' or ')}` : 'Not on the faculty list' };
        warnings.push({ kind: hits.length > 1 ? 'instructor name matches more than one person' : 'instructor not on the faculty list', text: `${written}${person.notes ? ` (${person.notes})` : ''}` });
      }
    } else {
      person = { name: written, short_name: written, kind: role === 'intern' ? 'intern' : 'technician', email: null };
    }
    resolved.set(key, add(person));
    return person.name;
  }
  for (const lab of labs) for (const s of lab.staff) { s.person = resolve(s.name, s.role); s.short = s.name; }
  for (const c of courses) c.coordinatorPeople = c.coordinators.map(n => resolve(n, 'coordinator'));

  // Cells kept as written: link the people we can recognise in them.
  const knownInstructors = new Map(), knownTechs = new Map();
  for (const [k, fs] of byLast) if (fs.length === 1 && k.length > 2) knownInstructors.set(k, { faculty: fs[0] });
  for (const p of people.values()) {
    if (p.kind === 'technician' || p.kind === 'intern') knownTechs.set(p.short_name.toLowerCase(), { name: p.name });
    else if (p.kind !== 'faculty' && p.kind !== 'unknown') knownInstructors.set(p.short_name.toLowerCase(), { name: p.name });
  }
  let linkedInFree = 0;
  for (const lab of labs) {
    const seen = new Set(lab.staff.map(s => `${s.person}|${s.role}`));
    const push = s => { const k = `${s.person}|${s.role}`; if (!seen.has(k)) { seen.add(k); lab.staff.push(s); linkedInFree++; } };
    if (lab.free.instructors) {
      findKnownNames(lab.free.instructors.text, knownInstructors).forEach((h, i) => {
        const person = h.person.faculty ? add(facultyPerson(h.person.faculty, h.written)) : h.person.name;
        push({ name: h.written, short: h.written, person, role: i === 0 ? 'primary' : 'secondary', position: i, color: colorOf(h.written, lab.free.instructors.runs, lab.free.instructors.color), fromText: true });
      });
    }
    if (lab.free.tech) {
      findKnownNames(lab.free.tech.text, knownTechs).forEach((h, i) => {
        const color = colorOf(h.written, lab.free.tech.runs, lab.free.tech.color);
        const kind = people.get(h.person.name)?.kind;
        push({ name: h.written, short: h.written, person: h.person.name, role: kind === 'intern' ? 'intern' : i === 0 ? 'lead_tech' : 'tech', position: i, color, fromText: true });
      });
    }
  }
  warnings.push({ kind: 'people linked inside cells kept as written', text: String(linkedInFree) });
  return [...people.values()];
}

async function readFaculty(file) {
  if (!file) return [];
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
  const ws = wb.getWorksheet('Faculty'); const out = [];
  ws.eachRow((row, i) => { if (i === 1) return; const [last, first, email] = [1, 2, 3].map(c => clean(cellInfo(row.getCell(c)).text)); if (last && first) out.push({ last, first, email: email.toLowerCase() || null }); });
  return out;
}

// ── Supabase (service key; only --apply writes) ────────────────────────
function supa() {
  const { url, secretKey } = loadSupabaseEnv();
  const headers = { apikey: secretKey, Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' };
  async function call(method, p, body, extra = {}) {
    const r = await fetch(`${url}/rest/v1/${p}`, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${text}`);
    return text ? JSON.parse(text) : null;
  }
  async function selectAll(p) {
    let out = [];
    for (let from = 0; ; from += 1000) {
      const page = await call('GET', p, undefined, { Range: `${from}-${from + 999}` });
      out = out.concat(page); if (page.length < 1000) return out;
    }
  }
  return { url, call, selectAll };
}

function assertTarget(url) {
  const ref = new URL(url).hostname.split('.')[0];
  const env = readFileSync('environment.js', 'utf8');
  if (!env.includes(`${ref}.supabase.co`)) throw new Error(`Refusing: ${ref} is not the project in environment.js`);
  if (arg('--confirm-target') !== ref) throw new Error(`Refusing: pass --confirm-target ${ref} to write to it`);
  return ref;
}

// ── Main ───────────────────────────────────────────────────────────────
const files = readdirSync(DIR).filter(f => f.endsWith('.xlsx'));
const pick = re => { const f = files.find(x => re.test(x)); if (!f) throw new Error(`No workbook matching ${re} in ${DIR}`); return path.join(DIR, f); };
const load = async f => { const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(f); return wb; };

const warnings = [];
const spy = await load(pick(/^Spy Hill/i));
const { labs, weekEvents, weekDecor } = parseSpyHill(spy, warnings);
const courses = parseCourses(spy);
const years = [];
for (const [lvl, re] of [[1, /^Year 1/i], [2, /^Year 2/i], [3, /^Year 3/i]]) years.push(parseYearWorkbook(await load(pick(re)), lvl, warnings));
const faculty = await readFaculty(arg('--staff-list'));
const people = buildPeople(labs, courses, faculty, warnings);

// Students in group sheets are matched to the class list by name.
const norm = s => clean(s).toLowerCase().replace(/\s+/g, ' ');
for (const y of years) {
  const index = new Map(y.students.map(s => [norm(`${s.first_name} ${s.last_name}`), s]));
  for (const set of y.groupSets) for (const grp of set.groups) {
    grp.memberRefs = grp.members.map(m => {
      const s = index.get(norm(m));
      if (!s) warnings.push({ kind: 'group member not on the class list', where: `Year ${y.cohort?.year_level} · ${set.name} · ${grp.label}`, text: m });
      return s ? norm(`${s.first_name} ${s.last_name}`) : null;
    }).filter(Boolean);
  }
}

// Spaces and resources: one record each.
const spaces = [...new Set(labs.flatMap(l => l.spaces.map(s => s.name)))].sort();
const resources = new Map();
labs.flatMap(l => l.resources).forEach(r => { if (!resources.has(r.name)) resources.set(r.name, { name: r.name, category: r.category }); });

// Match to the timetable (read-only).
const db = supa();
const ttRows = await db.selectAll('sessions?select=id,date,type,course,topic,start_time,end_time,group,room,primary_instructor,secondary_instructor,lab_group_id&order=id');
const ttCourses = await db.selectAll('courses?select=code,name');
const byDate = new Map();
ttRows.filter(r => r.type !== 'LEC').forEach(r => byDate.set(r.date, [...(byDate.get(r.date) || []), r]));
const stationsByDate = new Map([...byDate.entries()].map(([d, rows]) => [d, groupStations(rows)]));
for (const lab of labs) lab.instructorNames = lab.staff.filter(s => s.role === 'primary' || s.role === 'secondary').map(s => s.name);
const labsByDate = new Map();
labs.filter(l => !l.style.spansDay).forEach(l => labsByDate.set(l.date, [...(labsByDate.get(l.date) || []), l]));
for (const [date, dayLabs] of labsByDate) {
  for (const [lab, m] of assignStations(dayLabs, stationsByDate.get(date) || [])) {
    lab.match = m;
    if (!lab.course) lab.course = m.station.course;
  }
}
const linkedIds = new Set(labs.flatMap(l => l.match ? l.match.station.rows.map(r => r.id) : []));
const unmatchedTimetable = ttRows.filter(r => r.type === 'LAB' && !linkedIds.has(r.id));
const knownCourses = new Set(ttCourses.map(c => c.code));
const missingCourses = courses.filter(c => !knownCourses.has(c.code));
const labCoursesUnknown = [...new Set(labs.map(l => l.course).filter(c => c && !knownCourses.has(c) && !missingCourses.some(m => m.code === c)))];

// Differences between master and timetable for linked labs.
const diffs = [];
for (const lab of labs.filter(l => l.match)) {
  const rows = lab.match.station.rows;
  const ttTimes = [...new Set(rows.map(r => `${(r.start_time || '').slice(0, 5)}-${(r.end_time || '').slice(0, 5)}`))].sort();
  const ourTimes = [...new Set(lab.times.map(t => `${t.start}-${t.end}`))].sort();
  if (ourTimes.length && ourTimes.join(',') !== ttTimes.join(',')) diffs.push({ lab, field: 'time', master: ourTimes.join(', '), timetable: ttTimes.join(', ') });
  if (clean(lab.topic).toLowerCase() !== clean(rows[0].topic).toLowerCase()) diffs.push({ lab, field: 'topic', master: lab.topic, timetable: rows[0].topic });
}

// Cells kept exactly as written (they don't redraw word-for-word from structure).
const COLUMN = { instructors: 'Instructor', tech: 'Tech (Intern)', space: 'Space', resources: 'Animals/Resources', time: 'Time' };
const keptAsWritten = labs.flatMap(lab => Object.entries(lab.free).map(([k, c]) => ({
  lab, field: COLUMN[k], text: c.text,
  linked: k === 'instructors' || k === 'tech'
    ? lab.staff.filter(s => s.fromText && (k === 'instructors' ? ['primary', 'secondary'] : ['lead_tech', 'tech', 'intern']).includes(s.role)).map(s => s.person).join(', ')
    : k === 'space' ? lab.spaces.map(s => s.name).join(', ') : k === 'resources' ? lab.resources.map(r => r.name).join(', ') : '',
})));

// ── Report ─────────────────────────────────────────────────────────────
mkdirSync(OUT, { recursive: true });
const where = l => `${l.date} ${l.day_group} (${l.sheetCell})`;
const lines = [];
const P = (...s) => lines.push(...s);
P(`# Lab schedule import: ${APPLY ? 'APPLY' : 'dry run'} (${new Date().toISOString().slice(0, 16)})`, '');
P('## Summary', '');
P(`| | Count |`, `|---|---|`);
P(`| Labs found in the Spy Hill master | ${labs.length} |`);
P(`| ...linked to existing timetable rows | ${labs.filter(l => l.match).length} (${linkedIds.size} timetable rows) |`);
P(`| ...with no timetable rows yet | ${labs.filter(l => !l.match).length} |`);
P(`| Timetable LAB rows not matched to any master lab | ${unmatchedTimetable.length} |`);
P(`| Weeks / weekly-event notes | ${new Set(labs.map(l => l.week_start)).size} / ${weekEvents.length} |`);
P(`| People (faculty / technicians / interns / other) | ${people.length} (${['faculty', 'technician', 'intern'].map(k => people.filter(p => p.kind === k).length).join(' / ')} / ${people.filter(p => !['faculty', 'technician', 'intern'].includes(p.kind)).length}) |`);
P(`| Spaces / resources | ${spaces.length} / ${resources.size} |`);
P(`| Courses in Courses & Coordinators (new to the timetable) | ${courses.length} (${missingCourses.map(c => c.code).join(', ') || 'none'}) |`);
P(`| Class lists (students) | ${years.map(y => `Y${y.cohort?.year_level}: ${y.students.length}`).join(', ')} |`);
P(`| Group sheets | ${years.map(y => y.groupSets.map(s => `${s.name} (${s.groups.length})`).join(', ')).join('; ')} |`);
P(`| Master values that differ from the linked timetable rows | ${diffs.length} (kept as they are; settle on the lab screen) |`);
P(`| Cells kept exactly as written (people in them still linked) | ${keptAsWritten.length} |`);
P(`| Other warnings | ${warnings.length} |`, '');
P('**Nothing in the timetable changes on import.** Linked rows are attached as they are.', '');
if (labCoursesUnknown.length) P(`**Course codes used in the master but in no course list:** ${labCoursesUnknown.join(', ')}`, '');

P('## Labs with no timetable rows yet', '', '| Where | Course | Lab | Time | Instructor |', '|---|---|---|---|---|');
labs.filter(l => !l.match).forEach(l => P(`| ${where(l)} | ${l.course || l.courseText || ''} | ${md(l.topic)} | ${md(l.raw.time)} | ${md(l.raw.instructors)} |`));
P('', '## Timetable LAB rows with no master lab', '', '| Date | Course | Topic | Time | Group | Instructor |', '|---|---|---|---|---|---|');
unmatchedTimetable.sort((a, b) => a.date.localeCompare(b.date)).forEach(r => P(`| ${r.date} | ${r.course} | ${md(r.topic)} | ${(r.start_time || '').slice(0, 5)}-${(r.end_time || '').slice(0, 5)} | ${md(r.group)} | ${md(r.primary_instructor)} |`));
P('', '## Linked, but master and timetable differ', '', '| Where | Field | Master (Spy Hill) | Timetable |', '|---|---|---|---|');
diffs.forEach(d => P(`| ${where(d.lab)} | ${d.field} | ${md(d.master)} | ${md(d.timetable)} |`));
P('', '## Cells kept exactly as written', '', 'These redraw from their original text. The people, spaces and resources named in them are still linked.', '', '| Where | Column | Text | Linked |', '|---|---|---|---|');
keptAsWritten.forEach(d => P(`| ${where(d.lab)} | ${d.field} | ${md(d.text)} | ${md(d.linked)} |`));
P('', '## Warnings', '', '| Kind | Where | Detail |', '|---|---|---|');
warnings.forEach(w => P(`| ${w.kind} | ${md(w.where || '')} | ${md(w.text || w.topic || '')} |`));
P('', '## Every lab and its match', '', '| Where | Course | Lab (master) | Matched timetable station | Score | Rows |', '|---|---|---|---|---|---|');
labs.slice().sort((a, b) => a.date.localeCompare(b.date) || DAY_GROUPS.indexOf(a.day_group) - DAY_GROUPS.indexOf(b.day_group) || a.sheet_row - b.sheet_row)
  .forEach(l => P(`| ${where(l)} | ${l.course || ''} | ${md(l.topic)} | ${l.match ? md(l.match.station.topic) : '—'} | ${l.match ? l.match.score.toFixed(2) : ''} | ${l.match ? l.match.station.rows.length : 0} |`));
function md(s) { return clean(s).replace(/\|/g, '\\|').replace(/\n/g, ' / '); }
writeFileSync(path.join(OUT, 'report.md'), lines.join('\n'));
console.log(lines.slice(0, 22).join('\n'));
console.log(`\nFull report: ${path.join(OUT, 'report.md')}`);

// --styles-only: copy just the sheet's week-level colours, leaving every lab
// (and any edits made since the import) exactly as it is.
if (flag('--styles-only')) {
  const ref = assertTarget(db.url);
  const n = await applyWeekDecor(db, weekDecor);
  console.log(`\nColours copied for ${n} weeks in ${ref}. Nothing else changed.`);
  process.exit(0);
}
if (!APPLY) process.exit(0);

// ── Apply ──────────────────────────────────────────────────────────────
const ref = assertTarget(db.url);
console.log(`\nApplying to ${ref}…`);
const result = await applyImport(db, {
  labs, courses, missingCourses, knownCourses, people, spaces, resources: [...resources.values()], weekEvents, weekDecor, years,
}, { replace: flag('--replace'), log: console.log });
console.log(`Done: ${result.labs} labs, ${result.linkedRows} timetable rows linked, ${result.people} people, ${result.spaces} spaces, ${result.resources} resources.`);
