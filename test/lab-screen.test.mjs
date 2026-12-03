// Boots lab-scheduling.html in a simulated browser against real Postgres
// (both migrations), signed in as Melanie, and drives it by clicking.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { startLocalSupabase } from './helpers/local-supabase.mjs';

const MELANIE = { role: 'authenticated', uid: randomUUID(), email: 'melanie.frank@ucalgary.ca' };
const OTHER = { role: 'authenticated', uid: randomUUID(), email: 'dvm@ucalgary.ca' };
const SERVICE = { role: 'service_role' };
let pg;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what) {
  for (let i = 0; i < 500; i++) { const v = check(); if (v) return v; await sleep(10); }
  throw new Error(`Timed out waiting for ${what}`);
}
function asIdentity(identity, sql, params = []) {
  return pg.transaction(async tx => {
    const claims = identity.uid ? JSON.stringify({ sub: identity.uid, email: identity.email }) : '';
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [claims]);
    await tx.exec(`set local role ${identity.role}`);
    return (await tx.query(sql, params)).rows;
  });
}
const plain = rows => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) =>
  [k, v instanceof Date ? (k === 'date' || k === 'week_start' ? v.toISOString().slice(0, 10) : v.toISOString()) : v])));
const q = id => `"${id}"`;

// The part of supabase-js the lab screen uses, answered by Postgres as `identity`.
function fakeSupabase(identity) {
  const run = (sql, params) => asIdentity(identity, sql, params).then(rows => ({ data: plain(rows), error: null }), err => ({ data: null, error: { message: err.message, code: err.code } }));
  class Query {
    constructor(table, kind, payload) { Object.assign(this, { table, kind, payload, where: [], orders: [], win: null, one: false, ret: false }); }
    select(cols = '*') { if (this.kind === 'select') this.cols = cols; else this.ret = true; return this; }
    eq(c, v) { this.where.push([c, '=', v]); return this; }
    in(c, vs) { this.where.push([c, 'in', vs]); return this; }
    not(c, op, v) { if (op === 'is' && v === null) this.where.push([c, 'is not null']); return this; }
    order(c) { this.orders.push(q(c)); return this; }
    range(a, b) { this.win = [a, b]; return this; }
    single() { this.one = true; return this; }
    maybeSingle() { this.one = true; return this; }
    then(ok, bad) {
      const params = [];
      const where = this.where.map(([c, op, v]) => (op === '=' ? (params.push(v), `${q(c)} = $${params.length}`)
        : op === 'in' ? (params.push(v), `${q(c)}::text = any($${params.length}::text[])`) : `${q(c)} ${op}`));
      const w = where.length ? ` where ${where.join(' and ')}` : '';
      let sql;
      if (this.kind === 'select') {
        const cols = this.cols === '*' ? '*' : this.cols.split(',').map(c => q(c.trim())).join(',');
        sql = `select ${cols} from public.${q(this.table)}${w}${this.orders.length ? ` order by ${this.orders.join(',')}` : ''}`
          + (this.win ? ` limit ${this.win[1] - this.win[0] + 1} offset ${this.win[0]}` : '');
      } else if (this.kind === 'insert') {
        const keys = Object.keys(this.payload);
        keys.forEach(k => params.push(this.payload[k] !== null && typeof this.payload[k] === 'object' ? JSON.stringify(this.payload[k]) : this.payload[k]));
        sql = `insert into public.${q(this.table)} (${keys.map(q).join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')}) returning *`;
      } else if (this.kind === 'update') {
        const keys = Object.keys(this.payload), base = params.length;
        const set = keys.map((k, i) => `${q(k)} = $${i + 1}`).join(', ');
        const vals = keys.map(k => (this.payload[k] !== null && typeof this.payload[k] === 'object' ? JSON.stringify(this.payload[k]) : this.payload[k]));
        const w2 = this.where.map(([c], i) => `${q(c)} = $${keys.length + i + 1}`).join(' and ');
        sql = `update public.${q(this.table)} set ${set}${w2 ? ` where ${w2}` : ''} returning *`;
        params.splice(0, params.length, ...vals, ...this.where.map(x => x[2]));
      } else {
        sql = `delete from public.${q(this.table)}${w} returning *`;
      }
      return run(sql, params).then(r => (this.one && !r.error ? { data: r.data[0] ?? null, error: null } : r)).then(ok, bad);
    }
  }
  return {
    from: table => ({
      select: cols => new Query(table, 'select').select(cols),
      insert: row => new Query(table, 'insert', row),
      update: vals => new Query(table, 'update', vals),
      delete: () => new Query(table, 'delete'),
    }),
    rpc: (name, args = {}) => {
      if (args.p) return run(`select public.${name}($1::jsonb) as v`, [JSON.stringify(args.p)]).then(r => ({ data: r.data?.[0]?.v ?? null, error: r.error }));
      if (args.cs) return run(`select public.${name}($1::uuid) as v`, [args.cs]).then(r => ({ data: null, error: r.error }));
      return run(`select public.${name}() as v`, []).then(r => ({ data: r.data?.[0]?.v ?? null, error: r.error }));
    },
    auth: { getSession: async () => ({ data: { session: identity.uid ? { user: { id: identity.uid, email: identity.email } } : null } }) },
  };
}

async function boot(identity) {
  const html = readFileSync('lab-scheduling.html', 'utf8').replace(/<script[\s\S]*?<\/script>/g, '');
  const dom = new JSDOM(html, { url: 'https://staging.example/lab-scheduling.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.confirm = () => true;
  window.eval(readFileSync('environment.js', 'utf8'));
  window.supabase = { createClient: () => fakeSupabase(identity) };
  window.eval(`${readFileSync('lab-scheduling.js', 'utf8')}\n//# sourceURL=lab-scheduling.js`);
  // The screen opens on the current week; the test data is in the week of Nov 16 2026,
  // so go there explicitly (otherwise the tests depend on today's date).
  if (identity === MELANIE) {
    const doc = window.document;
    await until(() => !doc.getElementById('ls-toolbar').hidden, 'lab screen loaded');
    doc.getElementById('ls-week').value = '2026-11-16';
    doc.getElementById('ls-week').dispatchEvent(new window.Event('change'));
  }
  return window;
}

before(async () => {
  ({ pg } = await startLocalSupabase());
  await pg.query('update public.clinical_editor set open_for_testing = false');
  // Two timetable rows for one 505 station on Tue Nov 17 2026 (this week).
  for (const [id, start, end, grp] of [['tt-a', '08:30', '10:30', '1'], ['tt-b', '11:00', '13:00', '2']]) {
    await asIdentity(SERVICE, `insert into public.sessions (id, date, day, week, date_range, type, course, course_name, year, topic, start_time, end_time, "group", primary_instructor, lab_group_id)
      values ($1, '2026-11-17', 'Tuesday', 13, 'Nov 16-20', 'LAB', '505', 'Clinical Skills III', 3, 'Bovine Lameness', $2, $3, $4, 'Vinicius Camargo', '505Schedule_2026-11-17_A')`, [id, start, end, grp]);
  }
  const person = async (name, short, kind) => (await asIdentity(SERVICE, 'insert into public.people (name, short_name, kind) values ($1,$2,$3) returning id', [name, short, kind]))[0].id;
  const camargo = await person('Vinicius Camargo', 'Camargo', 'faculty');
  const bradley = await person('Betty-Jo Bradley', 'Bradley', 'faculty');
  const peggy = await person('Peggy', 'Peggy', 'technician');
  const intern = await person('Alex Rivera', 'Alex Rivera', 'intern');
  const [{ id: bovine }] = await asIdentity(SERVICE, `insert into public.spaces (name) values ('Bovine') returning id`);
  const [{ id: cows }] = await asIdentity(SERVICE, `insert into public.resources (name, category) values ('Cows', 'animal') returning id`);
  await asIdentity(SERVICE, `insert into public.week_events (week_start, text) values ('2026-11-16', 'Stoney Rotation-Jess M, Th, F')`);
  // The sheet's week colours: red Hours column (theme dk2), light-blue group background (accent3, 80% lighter).
  await asIdentity(SERVICE, `update public.academic_weeks set style = $1 where week_start = '2026-11-16'`,
    [JSON.stringify({ groups: { tue: { hours: { theme: 3 }, bg: { theme: 6, tint: 0.8 }, date: { theme: 0, tint: -0.15 } } } })]);
  await asIdentity(SERVICE, 'select public.save_clinical_session($1::jsonb)', [JSON.stringify({
    date: '2026-11-17', day_group: 'tue', sheet_row: 0, row_span: 3, course_code: '505', topic: 'Bovine Lameness',
    style: { formats: { instructors: 'paren' }, techMain: 1, masterTimes: [{ start: '08:30', end: '10:30' }, { start: '11:00', end: '13:00' }] },
    staff: [{ person_id: camargo, role: 'primary' }, { person_id: bradley, role: 'secondary' },
      { person_id: peggy, role: 'lead_tech' }, { person_id: intern, role: 'intern', text_color: '00B050' }],
    spaces: [{ space_id: bovine }], resources: [{ resource_id: cows, quantity: 15 }],
    link_only: true, blocks: [{ session_id: 'tt-a' }, { session_id: 'tt-b' }],
  })]);
  // A second lab the same morning in the same space, with no instructor yet.
  await asIdentity(SERVICE, 'select public.save_clinical_session($1::jsonb)', [JSON.stringify({
    date: '2026-11-17', day_group: 'y1_tue', sheet_row: 0, row_span: 2, course_code: '206', topic: 'Hoof Trimming',
    spaces: [{ space_id: bovine }], blocks: [{ start_time: '09:30', end_time: '10:30', group: 'All' }],
  })]);
});

test('someone other than the Clinical Scheduler is turned away', async () => {
  const window = await boot(OTHER);
  const msg = await until(() => /only for the Clinical Scheduler/.test(window.document.getElementById('ls-message')?.textContent || '') && window.document.getElementById('ls-message'), 'refusal');
  assert.match(msg.textContent, /dvm@ucalgary\.ca/);
  assert.equal(window.document.getElementById('ls-toolbar').hidden, true);
});

test('Melanie sees the week laid out like the sheet, with linked names and colours', async () => {
  const window = await boot(MELANIE);
  const doc = window.document;
  const lab = await until(() => doc.querySelector('td.ls-lab[data-lab]'), 'lab cell');
  assert.equal(lab.textContent.trim(), 'Bovine Lameness');
  const heads = [...doc.querySelectorAll('thead tr.ls-headrow th')].map(th => th.textContent);
  assert.deepEqual(heads.slice(0, 4), ['Week of', 'Other Weekly Events', 'Date', 'Course']);
  assert.ok(heads.includes('1st Year Tuesday Morning') && heads.includes('Instuctor'), 'headings exactly as in the sheet');
  const row = lab.closest('tr');
  const cells = [...row.querySelectorAll(`td[data-lab="${lab.dataset.lab}"]`)].map(td => td.textContent);
  assert.deepEqual(cells, ['Bovine Lameness', '8:30-10:30 · Grp 1\n11:00-1:00 · Grp 2', 'Camargo (Bradley)', 'Peggy (Alex Rivera)', 'Bovine', '15 Cows', '']);
  const green = row.querySelector('span[style*="#00B050"]');
  assert.equal(green?.textContent, 'Alex Rivera', 'the intern is green, as in the sheet');
  assert.match(doc.querySelector('td.ls-events').textContent, /Stoney Rotation/);
  // The workbook's own theme: dk2 is red; accent3 at +0.8 is a pale blue; white at -0.15 is the grey Date column.
  const fills = [...doc.querySelectorAll('tbody td[style*="background"]')].map(td => td.getAttribute('style'));
  assert.ok(fills.some(s => /background:#FF0000/i.test(s)), 'red Hours column');
  assert.ok(fills.some(s => /background:#DCEEFD/i.test(s)), 'pale blue group background on empty cells');
  assert.ok(fills.some(s => /background:#D9D9D9/i.test(s)), 'grey Date column');
  const totals = doc.querySelector('tr.ls-total');
  assert.match(totals.textContent, /15 Cows/, 'the day\'s animal total sits under the week');
});

test('clicking a name shows every lab that person is on, all year', async () => {
  const window = await boot(MELANIE);
  const doc = window.document;
  const name = await until(() => [...doc.querySelectorAll('.ls-person')].find(s => s.textContent === 'Bradley'), 'clickable name');
  name.click();
  const banner = await until(() => doc.querySelector('.ls-banner'), 'filter banner');
  assert.match(banner.textContent, /Betty-Jo Bradley.*1 labs/);
  assert.equal(doc.getElementById('ls-modal').hidden, true, 'clicking the name filters instead of opening the editor');
  banner.querySelector('[data-clear-person]').click();
  await until(() => !doc.querySelector('.ls-banner'), 'filter cleared');
});

test('changing a time on the lab screen changes the timetable row, with Latest Updates', async () => {
  const window = await boot(MELANIE);
  const doc = window.document;
  (await until(() => doc.querySelector('td.ls-lab[data-lab]'), 'lab cell')).click();
  const start = await until(() => doc.querySelector('#e-blocks .ls-row .r-start'), 'editor');
  start.value = '09:00';
  doc.getElementById('e-save').click();
  await until(() => doc.getElementById('ls-modal').hidden, 'editor closes after saving');
  const [row] = await asIdentity(SERVICE, `select start_time, primary_instructor, secondary_instructor from public.sessions where id = 'tt-a'`);
  assert.equal(row.start_time, '09:00:00');
  assert.equal(row.secondary_instructor, 'Betty-Jo Bradley', 'instructor text now comes from the people list');
  const logs = await asIdentity(SERVICE, `select f.field_label from public.change_log c join public.change_log_fields f on f.change_log_id = c.id where c.session_id = 'tt-a'`);
  assert.ok(logs.some(l => l.field_label === 'Start Time'));
  // The screen redraws from the database: the new time and the sheet's original side by side.
  const timeCell = await until(() => [...doc.querySelectorAll('td.ls-cell')].find(td => td.textContent.startsWith('9:00-10:30')), 'redrawn time');
  assert.ok(timeCell.querySelector('.ls-flag'), 'flags that the sheet said 8:30');
});

test('a clashing cell is coloured, and clicking it says what it clashes with', async () => {
  const window = await boot(MELANIE);
  const doc = window.document;
  await until(() => doc.querySelector('td.ls-lab[data-lab]'), 'lab cell');
  assert.equal(doc.querySelector('[data-tab="conflicts"]'), null, 'no separate Conflicts tab');
  const bovine = [...doc.querySelectorAll('td.ls-clash')].find(td => td.textContent === 'Bovine' && td.dataset.clash.endsWith('|space'));
  assert.ok(bovine, 'the Space cell itself is coloured, not the whole lab');
  bovine.click();
  const pop = await until(() => doc.querySelector('.ls-pop'), 'conflict popup');
  assert.match(pop.textContent, /Bovine is also booked 9:30-10:30 by "Hoof Trimming" \(206\) in the 1st Year Tuesday Morning column/);
  assert.equal(doc.getElementById('ls-modal').hidden, true, 'the popup opens instead of the editor');
  pop.querySelector('[data-show]').click();
  const other = await until(() => doc.querySelector('td.ls-flash'), 'the other lab flashes');
  assert.ok(other.closest('tr'));
  const missing = [...doc.querySelectorAll('td.ls-clash')].find(td => td.dataset.clash.endsWith('|instructors'));
  missing.click();
  assert.match((await until(() => doc.querySelector('.ls-pop'), 'second popup')).textContent, /No instructor is assigned/);
  doc.getElementById('ls-f-clash').checked = true;
  doc.getElementById('ls-f-clash').dispatchEvent(new window.Event('change'));
  await until(() => doc.querySelectorAll('td.ls-lab').length === 2, 'only labs with conflicts');
  assert.equal(doc.getElementById('ls-clash-count').textContent, '2');
});

test('other tabs: Courses and Coordinators, the generated 505 sheet', async () => {
  const window = await boot(MELANIE);
  const doc = window.document;
  await until(() => doc.querySelector('td.ls-lab[data-lab]'), 'lab cell');
  doc.querySelector('[data-tab="courses"]').click();
  await until(() => doc.querySelector('.ls-sheet-title')?.textContent === 'Courses and Coordinators', 'courses tab');
  assert.ok([...doc.querySelectorAll('td')].some(td => td.textContent === 'VETM 505'));
  doc.querySelector('[data-tab="year3"]').click();
  (await until(() => [...doc.querySelectorAll('.ls-tab-pop button')].find(b => b.textContent === '505 Schedule'), 'year 3 menu')).click();
  await until(() => doc.querySelector('.ls-sheet-title')?.textContent === '505 Schedule', '505 sheet');
  const tds = [...doc.querySelectorAll('tbody td')].map(td => td.textContent);
  assert.ok(tds.includes('1') && tds.includes('2'), 'group of each block, from the timetable rows');
});

test('Other Weekly Events and lab notes can be edited in place', async () => {
  const window = await boot(MELANIE);
  const doc = window.document;
  (await until(() => doc.querySelector('td[data-events="2026-11-16"]'), 'events cell')).click();
  const box = await until(() => doc.getElementById('t-text'), 'events editor');
  assert.match(box.value, /Stoney Rotation/);
  box.value = 'Stoney Rotation-Jess M, Th, F\nCanwest (Heidi)';
  doc.getElementById('t-save').click();
  await until(() => doc.getElementById('ls-modal').hidden, 'events saved');
  const [ev] = await asIdentity(SERVICE, `select text from public.week_events where week_start = '2026-11-16'`);
  assert.equal(ev.text, 'Stoney Rotation-Jess M, Th, F\nCanwest (Heidi)');

  const before = (await asIdentity(SERVICE, `select start_time, primary_instructor, updated_at from public.sessions where id = 'tt-a'`))[0];
  doc.querySelector('[data-tab="year3"]').click();
  (await until(() => [...doc.querySelectorAll('.ls-tab-pop button')].find(b => b.textContent === '505 Schedule'), 'year 3 menu')).click();
  (await until(() => doc.querySelector('td[data-notes]'), 'notes cell')).click();
  const notes = await until(() => doc.getElementById('t-text'), 'notes editor');
  notes.value = 'Live cows - check with Peggy';
  doc.getElementById('t-save').click();
  await until(() => doc.getElementById('ls-modal').hidden, 'note saved');
  const [lab] = await asIdentity(SERVICE, `select notes from public.clinical_sessions where topic = 'Bovine Lameness'`);
  assert.equal(lab.notes, 'Live cows - check with Peggy');
  const after = (await asIdentity(SERVICE, `select start_time, primary_instructor, updated_at from public.sessions where id = 'tt-a'`))[0];
  assert.deepEqual(after, before, 'a note change leaves the timetable row alone');
  assert.match(await until(() => doc.querySelector('td[data-notes]')?.textContent, 'redrawn note'), /check with Peggy/);
});

test('the admin sees the lab schedule in view-only mode and can change nothing', async () => {
  const ADMIN = { role: 'authenticated', uid: randomUUID(), email: 'dvmprogram@ucalgary.ca' };
  const window = await boot(ADMIN);
  const doc = window.document;
  await until(() => !doc.getElementById('ls-toolbar').hidden, 'lab screen loads for the admin');
  assert.match(doc.querySelector('.ls-viewonly').textContent, /View only/);
  doc.getElementById('ls-week').value = '2026-11-16';
  doc.getElementById('ls-week').dispatchEvent(new window.Event('change'));
  (await until(() => doc.querySelector('td.ls-lab[data-lab]'), 'lab cell')).click();
  await until(() => !doc.getElementById('ls-modal').hidden, 'lab opens');
  assert.equal(doc.querySelector('#ls-modal header h2').textContent, 'View lab');
  assert.equal(doc.getElementById('e-save'), null, 'no Save');
  assert.equal(doc.getElementById('e-delete'), null, 'no Delete');
  assert.ok([...doc.querySelectorAll('#ls-modal input, #ls-modal textarea')].every(el => el.disabled), 'every field is locked');
  doc.getElementById('e-cancel').click();
  doc.querySelector('td[data-events]').click();
  await sleep(50);
  assert.equal(doc.getElementById('ls-modal').hidden, true, 'weekly events cannot be edited');
  // And the database refuses a save even if someone bypasses the page.
  const { error } = await window.supabase.createClient().rpc('save_clinical_session', { p: { date: '2026-11-17', day_group: 'tue', topic: 'x' } });
  assert.match(error.message, /Only the Clinical Scheduler/);
});

test('open for testing: a signed-out visitor gets the schedule, with student names hidden', async () => {
  await pg.query('update public.clinical_editor set open_for_testing = true');
  try {
    const window = await boot({ role: 'anon' });
    const doc = window.document;
    await until(() => !doc.getElementById('ls-toolbar').hidden, 'schedule loads without signing in');
    assert.equal(doc.querySelector('.ls-testing'), null, 'no testing banner');
    doc.getElementById('ls-week').value = '2026-11-16';
    doc.getElementById('ls-week').dispatchEvent(new window.Event('change'));
    await until(() => doc.querySelector('td.ls-lab[data-lab]'), 'labs shown');
    doc.querySelector('[data-tab="year3"]').click();
    (await until(() => [...doc.querySelectorAll('.ls-tab-pop button')].find(b => b.textContent === 'Class list'), 'year 3 menu')).click();
    assert.match(await until(() => doc.getElementById('ls-main').textContent.match(/hidden/) && doc.getElementById('ls-main').textContent, 'hidden message'), /Student names and emails are hidden/);
  } finally {
    await pg.query('update public.clinical_editor set open_for_testing = false');
  }
});
