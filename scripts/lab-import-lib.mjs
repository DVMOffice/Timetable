// Parsing for the Spy Hill lab schedule and the year workbooks. Pure functions
// over a small "cell" shape so they can be tested without the real files:
//   cell = { text, runs: [{ text, color }], color, fill, bold }
// colors are 'RRGGBB' strings or { theme, tint } objects, exactly as stored.

export const DAY_GROUPS = ['mon', 'tue', 'y1_tue', 'y1_wed', 'y2_thu', 'y1_fri'];
export const PLACEHOLDERS = new Set(['--', '—', '-', 'all', 'tbd', 'tba', 'n/a', 'na', 'waiting on info', 'self directed']);
// Compare a redrawn cell with the sheet, ignoring spacing only.
export const squash = s => String(s ?? '').replace(/\s+/g, '').toLowerCase();
export const INTERN_GREEN = '00B050';

export const clean = s => String(s ?? '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
export const isPlaceholder = s => PLACEHOLDERS.has(clean(s).toLowerCase());

// ── Times ────────────────────────────────────────────────────────────────
// "8:30-9:15 / 9:45-10:30", "8:30-10:30\n11:00-1:00", "830-900", "1:30-4:30".
// Afternoon is implied the way the sheet writes it: 1:00-7:59 means pm.
function toMinutes(token) {
  const m = /^(\d{1,2})(?::?(\d{2}))?$/.exec(token.replace(/\s/g, ''));
  if (!m) return null;
  let h = Number(m[1]), min = Number(m[2] || 0);
  if (!m[2] && token.length >= 3) { h = Number(token.slice(0, -2)); min = Number(token.slice(-2)); }
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
const pm = mins => (mins < 8 * 60 ? mins + 12 * 60 : mins);
const hhmm = mins => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

export function parseTimes(text) {
  const out = [], unparsed = [];
  for (const part of clean(text).split(/\n|\/|;|,(?=\s*\d)/).map(s => s.trim()).filter(Boolean)) {
    const m = /^(\d{1,2}(?::\d{2})?|\d{3,4})\s*[-–]\s*(\d{1,2}(?::\d{2})?|\d{3,4})\s*(am|pm)?$/i.exec(part);
    if (!m) { unparsed.push(part); continue; }
    let a = toMinutes(m[1]), b = toMinutes(m[2]);
    if (a == null || b == null) { unparsed.push(part); continue; }
    a = pm(a); b = pm(b);
    if (b <= a) b += 12 * 60;
    if (b > 24 * 60) { unparsed.push(part); continue; }
    out.push({ start: hhmm(a), end: hhmm(b) });
  }
  return { times: out, unparsed };
}

// ── Splitting helpers that keep each name's own colour ─────────────────
// Runs are the coloured pieces of one cell. Returns the colour of the run that
// holds most of `name` (so a green intern stays green).
export function colorOf(name, runs, fallback) {
  if (!runs || !runs.length) return fallback ?? null;
  let pos = 0; const spans = runs.map(r => { const s = { from: pos, to: pos + r.text.length, color: r.color ?? fallback ?? null }; pos = s.to; return s; });
  const full = runs.map(r => r.text).join('');
  const at = full.indexOf(name);
  if (at < 0) return fallback ?? null;
  const tally = new Map();
  for (const s of spans) {
    const overlap = Math.min(s.to, at + name.length) - Math.max(s.from, at);
    if (overlap > 0) tally.set(JSON.stringify(s.color), (tally.get(JSON.stringify(s.color)) || 0) + overlap);
  }
  const best = [...tally.entries()].sort((x, y) => y[1] - x[1])[0];
  return best ? JSON.parse(best[0]) : fallback ?? null;
}
const isGreen = c => typeof c === 'string' && c.toUpperCase().endsWith(INTERN_GREEN);
const splitNames = s => s.split(/\s*(?:,|\/|\n|&|\band\b|\bor\b)\s*/i).map(clean).filter(Boolean);

// ── Instructor cell ─────────────────────────────────────────────────────
// "Olchowy (Stover, Dias, Camargo)" → primary + secondaries, format 'paren'
// "McCorkell\nRicard\nBrazeau"      → first primary, rest secondary, 'lines'
// "Cork, Niu, Checkley"             → 'comma';  "McCorkell / Ricard" → 'slash'
export function parseInstructors(cell) {
  const text = clean(cell?.text);
  const res = { people: [], format: null, placeholder: null, leftover: null };
  if (!text) return res;
  if (isPlaceholder(text)) { res.placeholder = text; return res; }
  const paren = /^([^()]+?)\s*\((.*)\)\s*(.*)$/s.exec(text);
  let primary, secondary = [];
  if (paren && !paren[1].includes('\n')) {
    res.format = 'paren';
    primary = splitNames(paren[1]);
    secondary = splitNames(paren[2].replace(/[()]/g, ' '));
    if (paren[3]) res.leftover = paren[3];
  } else {
    res.format = text.includes('\n') ? 'lines' : text.includes('/') ? 'slash' : text.includes(',') ? 'comma' : 'single';
    const names = splitNames(text.replace(/[()]/g, ' '));
    primary = names.slice(0, 1); secondary = names.slice(1);
    if (res.format !== 'single' && primary.length) { /* first listed leads, as on the sheet */ }
  }
  primary.forEach((n, i) => res.people.push({ name: n, role: 'primary', color: colorOf(n, cell.runs, cell.color), position: i }));
  secondary.forEach((n, i) => res.people.push({ name: n, role: 'secondary', color: colorOf(n, cell.runs, cell.color), position: primary.length + i }));
  return res;
}

// ── Tech (Intern) cell ──────────────────────────────────────────────────
// "Kate/Jolinda (Alex Rivera)" with the bracket green → techs + intern.
// The first technician is the lead, as written in the sheet.
export function parseTechs(cell) {
  const text = clean(cell?.text);
  const res = { people: [], format: null, placeholder: null, suffix: null };
  if (!text) return res;
  if (isPlaceholder(text)) { res.placeholder = text; return res; }
  let main = text, bracket = '';
  const m = /^([^()]*?)\s*\((.*)\)\s*$/s.exec(text);
  if (m) { main = m[1]; bracket = m[2].replace(/[()]/g, ' '); }
  const suffix = /\s+(assist(?:ing)?|support|tbc|tbd)$/i.exec(main);
  if (suffix) { res.suffix = suffix[1]; main = main.slice(0, suffix.index); }
  res.format = main.includes('\n') ? 'lines' : main.includes('/') ? 'slash' : main.includes(',') ? 'comma' : 'single';
  const techs = splitNames(main), extra = splitNames(bracket);
  techs.forEach((n, i) => res.people.push({ name: n, role: i === 0 ? 'lead_tech' : 'tech', color: colorOf(n, cell.runs, cell.color), position: i }));
  extra.forEach((n, i) => {
    const color = colorOf(n, cell.runs, cell.color);
    // Interns are written in green; a bracketed name in another colour is a second technician.
    res.people.push({ name: n, role: isGreen(color) || /\s/.test(n) ? 'intern' : 'tech', color, position: techs.length + i, bracketed: true });
  });
  return res;
}

// ── Space and Animals/Resources cells ───────────────────────────────────
const NOTE_LIKE = /(\d{1,2}:\d{2})|^open\b|^only\b|^no\b|\bonly$|support/i;
export function parseSpaces(cell) {
  const text = clean(cell?.text);
  const res = { items: [], notes: [], placeholder: null, format: null };
  if (!text) return res;
  if (isPlaceholder(text)) { res.placeholder = text; return res; }
  res.format = text.includes('\n') ? 'lines' : text.includes(' / ') ? 'slash' : text.includes(',') ? 'comma' : 'single';
  for (const part of text.split(/\n|\s\/\s|,/).map(clean).filter(Boolean)) {
    if (NOTE_LIKE.test(part)) res.notes.push(part);
    else res.items.push({ name: part, color: colorOf(part, cell.runs, cell.color) });
  }
  return res;
}

const ANIMALS = /\b(cows?|cattle|calves|calf|horses?|ponies|pony|sheep|goats?|pigs?|dogs?|cats?|pp|birds?|chickens?|llamas?|alpacas?|rabbits?|rats?|mice)\b/i;
export function resourceCategory(name) {
  const n = name.toLowerCase();
  if (/cadaver/.test(n)) return 'cadaver';
  if (/\bsim(ulator)?s?\b|model|skin/.test(n)) return 'simulator';
  if (ANIMALS.test(n)) return 'animal';
  return 'other';
}
export function canonicalResource(name) {
  const n = clean(name).replace(/\s+/g, ' ');
  if (/^sims?$|^simulators?$/i.test(n)) return 'Simulators';
  if (/^cadavers?$/i.test(n)) return 'Cadaver';
  return n.charAt(0).toUpperCase() + n.slice(1);
}
export function parseResources(cell) {
  const text = clean(cell?.text);
  const res = { items: [], notes: [], placeholder: null, format: null };
  if (!text) return res;
  if (isPlaceholder(text)) { res.placeholder = text; return res; }
  res.format = text.includes('\n') ? 'lines' : text.includes(' / ') || text.includes('/') ? 'slash' : text.includes(',') ? 'comma' : 'single';
  for (const part of text.split(/\n|\/|,/).map(clean).filter(Boolean)) {
    if (/^no\b/i.test(part) || /\bonly$/i.test(part) || NOTE_LIKE.test(part) && !/^\d+\s/.test(part)) { res.notes.push(part); continue; }
    const q = /^(\d+)\s*(?:x\s*)?(.+)$/i.exec(part);
    const name = canonicalResource(q ? q[2] : part);
    res.items.push({ name, quantity: q ? Number(q[1]) : null, color: colorOf(part, cell.runs, cell.color), category: resourceCategory(name) });
  }
  return res;
}

// "304 Lab - Asepsis and Suture Patterns" → course 304, topic "Asepsis and Suture Patterns"
export function splitCoursePrefix(text) {
  const m = /^(\d{3})\s*(?:lab|lec|srl)?\s*[-–:]\s*(.+)$/is.exec(clean(text));
  return m ? { course: m[1], topic: clean(m[2]) } : { course: null, topic: clean(text) };
}

// ── Rendering a cell back the way the sheet writes it ─────────────────
export function renderInstructors(people, format) {
  const p = people.filter(x => x.role === 'primary').map(x => x.short);
  const s = people.filter(x => x.role === 'secondary').map(x => x.short);
  if (format === 'paren') return s.length ? `${p.join(', ')} (${s.join(', ')})` : p.join(', ');
  const all = [...p, ...s];
  return all.join(format === 'lines' ? '\n' : format === 'slash' ? ' / ' : ', ');
}
export function renderTechs(people, format, suffix) {
  const t = people.filter(x => x.role === 'lead_tech' || (x.role === 'tech' && !x.bracketed)).map(x => x.short);
  const b = people.filter(x => x.role === 'intern' || (x.role === 'tech' && x.bracketed)).map(x => x.short);
  let s = t.join(format === 'lines' ? '\n' : format === 'comma' ? ', ' : '/');
  if (suffix) s += ` ${suffix}`;
  if (b.length) s += ` (${b.join(', ')})`;
  return s;
}

const SEP = { lines: '\n', slash: ' / ', comma: ', ', single: '' };
export function renderList(items, format, notes = []) {
  return [items.join(SEP[format] ?? ', '), ...notes].filter(Boolean).join('\n');
}
export function renderResourcesText(items, format, notes = []) {
  return renderList(items.map(r => (r.quantity != null ? `${r.quantity} ${r.name}` : r.name)), format, notes);
}

// Names already known (faculty surnames, technicians from clean cells) found
// inside a cell that is kept as written. Longest first, whole words only.
export function findKnownNames(text, known) {
  const found = []; let rest = ` ${clean(text)} `;
  for (const k of [...known.keys()].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(^|[^A-Za-z'-])(${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?=[^A-Za-z'-]|$)`, 'i');
    const m = re.exec(rest);
    if (!m) continue;
    found.push({ written: m[2], person: known.get(k), at: m.index });
    rest = rest.slice(0, m.index + m[1].length) + ' '.repeat(m[2].length) + rest.slice(m.index + m[1].length + m[2].length);
  }
  return found.sort((a, b) => a.at - b.at);
}

// ── Matching a Spy Hill lab to the timetable's existing rows ───────────
const ABBREV = {
  hndlg: 'handling', rstrnt: 'restraint', eq: 'equine', sa: 'small animal', sx: 'surgery', pe: 'physical exam',
  'u/s': 'ultrasound', us: 'ultrasound', rad: 'radiology', anest: 'anesthesia', analges: 'analgesia',
  clin: 'clinical', path: 'pathology', bov: 'bovine', resp: 'respiratory', mgmt: 'management', trtmt: 'treatment',
  diag: 'diagnosis', exam: 'exam', intro: 'introduction', lab: '', srl: 'srl', and: '', the: '', of: '', to: '', a: '',
};
export function topicTokens(text) {
  return clean(text).toLowerCase().replace(/\bu\/s\b/g, 'ultrasound').replace(/[^a-z0-9+ ]+/g, ' ').split(/\s+/)
    .flatMap(t => (ABBREV[t] !== undefined ? ABBREV[t].split(' ') : [t])).filter(t => t.length > 1);
}
export function topicSimilarity(a, b) {
  const x = new Set(topicTokens(a)), y = new Set(topicTokens(b));
  if (!x.size || !y.size) return 0;
  let both = 0; for (const t of x) if (y.has(t) || [...y].some(u => u.length > 3 && t.length > 3 && (u.startsWith(t) || t.startsWith(u)))) both++;
  return both / Math.min(x.size, y.size);
}
const surnames = s => clean(s).toLowerCase().split(/[^a-z'-]+/).filter(t => t.length > 2);

// stations: timetable rows on the lab's date grouped by (course, topic, primary instructor).
export function groupStations(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = `${r.date}||${r.course}||${clean(r.topic).toLowerCase()}||${clean(r.primary_instructor).toLowerCase()}`;
    if (!map.has(key)) map.set(key, { key, course: r.course, topic: r.topic, type: r.type, rows: [] });
    map.get(key).rows.push(r);
  }
  return [...map.values()];
}

// How alike a Spy Hill lab and a timetable station are: topic words (both ways,
// so "Bovine…" vs "Equine…" scores below an exact match), plus shared instructor surnames.
export function scoreStation(lab, st) {
  if (lab.course && st.course && lab.course !== st.course) return 0;
  const a = topicSimilarity(lab.topic, st.topic), b = topicSimilarity(st.topic, lab.topic);
  const x = new Set(topicTokens(lab.topic)), y = new Set(topicTokens(st.topic));
  const exactish = x.size && y.size ? [...x].filter(t => y.has(t)).length / Math.max(x.size, y.size) : 0;
  let score = (Math.min(a, b) + exactish) / 2;
  const ours = new Set(lab.instructorNames.flatMap(surnames));
  const theirs = st.rows.flatMap(r => surnames(`${r.primary_instructor} ${r.secondary_instructor}`));
  if (ours.size && theirs.some(t => ours.has(t))) score += 0.35;
  return score;
}

// Assigns stations to labs for one day, best pair first, each used once.
// Returns Map(lab -> { station, score }).
export function assignStations(labs, stations, threshold = 0.5) {
  const pairs = [];
  for (const lab of labs) for (const st of stations) {
    const score = scoreStation(lab, st);
    if (score >= threshold) pairs.push({ lab, station: st, score });
  }
  pairs.sort((p, q) => q.score - p.score);
  const usedLab = new Set(), usedSt = new Set(), out = new Map();
  for (const p of pairs) {
    if (usedLab.has(p.lab) || usedSt.has(p.station.key)) continue;
    usedLab.add(p.lab); usedSt.add(p.station.key);
    out.set(p.lab, { station: p.station, score: p.score });
  }
  return out;
}
