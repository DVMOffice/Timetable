// Lab Scheduling back end: runs both migrations in real Postgres (PGlite) and
// acts as each kind of user, so row-level security is genuinely enforced.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startLocalSupabase } from './helpers/local-supabase.mjs';

const MELANIE = { role: 'authenticated', uid: randomUUID(), email: 'melanie.frank@ucalgary.ca' };
const ADMIN = { role: 'authenticated', uid: randomUUID(), email: 'dvmprogram@ucalgary.ca' };
const INSTRUCTOR = { role: 'authenticated', uid: randomUUID(), email: 'someone@ucalgary.ca' };
const SERVICE = { role: 'service_role' };

let pg;
before(async () => {
  ({ pg } = await startLocalSupabase());
  // These tests check the designed restrictions; the testing switch is covered at the end.
  await pg.query('update public.clinical_editor set open_for_testing = false');
});

async function as(identity, sql, params = []) {
  return pg.transaction(async tx => {
    const claims = identity.uid ? JSON.stringify({ sub: identity.uid, email: identity.email, role: identity.role }) : '';
    await tx.query(`select set_config('request.jwt.claims', $1, true)`, [claims]);
    await tx.exec(`set local role ${identity.role}`);
    return (await tx.query(sql, params)).rows;
  });
}
const save = (identity, payload) => as(identity, 'select public.save_clinical_session($1::jsonb) as id', [JSON.stringify(payload)]).then(r => r[0].id);
async function denied(promise, code = '42501') {
  await assert.rejects(promise, err => { assert.equal(err.code, code, err.message); return true; });
}

// A timetable lab row as the year-workbook import left it.
async function timetableRow(id, extra = {}) {
  const row = { id, date: '2026-09-01', day: 'Tuesday', week: 2, date_range: 'Aug 31 - Sep 4', academic_cycle: '2026-2027',
    start_time: '08:30', end_time: '10:30', year: 3, type: 'LAB', course: '505', course_name: 'Clinical Skills III',
    course_dept: 'VETM', topic: 'Bovine Lameness', group: '1', lab_group_id: '505Schedule_2026-09-01_A', lab_column: 'A',
    primary_instructor: 'Vinicius Camargo', secondary_instructor: 'Betty-Jo Bradley', sort_order: '1', ...extra };
  const cols = Object.keys(row);
  await as(SERVICE, `insert into public.sessions (${cols.map(c => `"${c}"`).join(',')}) values (${cols.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
}
async function person(name, extra = {}) {
  const [r] = await as(MELANIE, 'insert into public.people (name, short_name, kind) values ($1, $2, $3) returning id',
    [name, extra.short || name.split(' ').pop(), extra.kind || 'faculty']);
  return r.id;
}
async function space(name) {
  const [r] = await as(MELANIE, 'insert into public.spaces (name) values ($1) returning id', [name]);
  return r.id;
}
const sessionRow = id => as(SERVICE, 'select * from public.sessions where id = $1', [id]).then(r => r[0]);

test('setup: weeks are seeded and Melanie is the editor', async () => {
  const [{ n }] = await as(SERVICE, 'select count(*)::int as n from public.academic_weeks');
  assert.equal(n, 36);
  const [w] = await as(SERVICE, `select semester, week_no from public.academic_weeks where week_start = '2027-01-11'`);
  assert.deepEqual(w, { semester: 'winter', week_no: 2 });
  const [e] = await as(SERVICE, 'select email from public.clinical_editor');
  assert.equal(e.email, 'melanie.frank@ucalgary.ca');
});

test('only Melanie can see or change lab data', async () => {
  await person('Lab Test Person');
  assert.equal((await as(MELANIE, `select * from public.people where name = 'Lab Test Person'`)).length, 1);
  assert.ok((await as(ADMIN, 'select * from public.people')).length > 0, 'the admin can view');
  assert.equal((await as(ADMIN, `update public.people set name = 'Changed' where name = 'Lab Test Person' returning *`)).length, 0, 'but not change');
  assert.equal((await as(INSTRUCTOR, 'select * from public.people')).length, 0, 'others see nothing');
  await denied(as(ADMIN, `insert into public.people (name) values ('Sneaky')`));
  assert.equal((await as({ role: 'anon' }, 'select * from public.people')).length, 0, 'signed-out visitors see nothing (unless open for testing)');
  await denied(save(ADMIN, { date: '2026-09-01', day_group: 'tue', topic: 'x' }));
  await denied(save(INSTRUCTOR, { date: '2026-09-01', day_group: 'tue', topic: 'x' }));
});

test('only the admin chooses the editor', async () => {
  await denied(as(MELANIE, `update public.clinical_editor set email = 'other@ucalgary.ca' returning *`).then(r => { if (!r.length) { const e = new Error('no rows'); e.code = '42501'; throw e; } }));
  await as(ADMIN, `update public.clinical_editor set email = 'other@ucalgary.ca', set_by = 'admin'`);
  assert.equal((await as(MELANIE, 'select * from public.people')).length, 0, 'Melanie loses access once replaced');
  await as(ADMIN, `update public.clinical_editor set email = 'melanie.frank@ucalgary.ca'`);
  assert.ok((await as(MELANIE, 'select * from public.people')).length > 0);
});

test('a lab shares the timetable row: edits here change the timetable, with Latest Updates and history', async () => {
  await timetableRow('tt-1');
  const camargo = await person('Vinicius Camargo', { short: 'Camargo' });
  const bradley = await person('Betty-Jo Bradley', { short: 'Bradley' });
  const olchowy = await person('Timothy Olchowy', { short: 'Olchowy' });
  const bovine = await space('Bovine');

  const id = await save(MELANIE, {
    date: '2026-09-01', day_group: 'tue', sheet_row: 0, course_code: '505', topic: 'Bovine Lameness',
    staff: [{ person_id: camargo, role: 'primary' }, { person_id: bradley, role: 'secondary' }, { person_id: olchowy, role: 'secondary' }],
    spaces: [{ space_id: bovine }],
    blocks: [{ session_id: 'tt-1', start_time: '09:00', end_time: '11:00', group: '1' }],
  });
  const row = await sessionRow('tt-1');
  assert.equal(row.clinical_session_id, id);
  assert.equal(row.start_time, '09:00:00', 'the timetable shows the new time');
  assert.equal(row.secondary_instructor, 'Betty-Jo Bradley, Timothy Olchowy', 'instructor text comes from the people list');

  const logs = await as(SERVICE, `select f.field_label, f.old_value, f.new_value from public.change_log c
    join public.change_log_fields f on f.change_log_id = c.id where c.session_id = 'tt-1' order by f.position`);
  assert.deepEqual(logs.map(l => l.field_label), ['Start Time', 'End Time', 'Secondary Instructor']);
  assert.equal(logs[0].old_value, '08:30'); assert.equal(logs[0].new_value, '09:00');
  const [hist] = await as(SERVICE, `select snapshot from public.sessions_history where session_id = 'tt-1'`);
  assert.equal(hist.snapshot.startTime, '09:00');
  const [v] = await as(SERVICE, `select updated_at from public.settings where id = 'sessionsVersion'`);
  assert.ok(v.updated_at, 'open timetables are told to refresh');

  const changes = await as(MELANIE, 'select by_email, table_name from public.clinical_changes where clinical_session_id = $1', [id]);
  assert.ok(changes.some(c => c.table_name === 'sessions' && c.by_email === 'melanie.frank@ucalgary.ca'));
});

test('renaming a person once updates every timetable row they teach', async () => {
  const [{ id }] = await as(MELANIE, `select id from public.people where name = 'Timothy Olchowy'`);
  await as(MELANIE, `update public.people set name = 'Tim Olchowy' where id = $1`, [id]);
  assert.equal((await sessionRow('tt-1')).secondary_instructor, 'Betty-Jo Bradley, Tim Olchowy');
});

test('admin edits in the timetable keep the link and flag the lab for Melanie', async () => {
  const ops = [{ op: 'replace', table: 'sessions', key: { id: 'tt-1' }, cols: {
    date: '2026-09-01', start_time: '09:00', end_time: '11:00', type: 'LAB', course: '505', topic: 'Bovine Lameness (moved)',
  }, extra_set: {} }];
  await as(ADMIN, 'select public.apply_writes($1::jsonb)', [JSON.stringify(ops)]);
  const row = await sessionRow('tt-1');
  assert.ok(row.clinical_session_id, 'a full overwrite does not unlink the row');
  assert.equal(row.topic, 'Bovine Lameness (moved)', 'the admin still edits labs in the timetable');
  const [lab] = await as(MELANIE, 'select needs_review from public.clinical_sessions where id = $1', [row.clinical_session_id]);
  assert.match(lab.needs_review, /topic/);
  assert.match(lab.needs_review, /dvmprogram@ucalgary\.ca/);
});

test('new time blocks become timetable rows with the timetable\'s own date fields', async () => {
  const id = await save(MELANIE, {
    date: '2027-01-12', day_group: 'tue', course_code: '505', topic: 'Surgery Review',
    blocks: [{ start_time: '08:30', end_time: '10:30', group: '1' }, { start_time: '11:00', end_time: '13:00', group: '2' }],
  });
  const rows = await as(SERVICE, 'select * from public.sessions where clinical_session_id = $1 order by start_time', [id]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].day, 'Tuesday'); assert.equal(rows[0].week, 2); assert.equal(rows[0].date_range, 'Jan 11-15');
  assert.equal(rows[0].type, 'LAB'); assert.equal(rows[0].year, 3); assert.equal(rows[0].course_name, 'Clinical Skills III');
  const [aug] = await as(SERVICE, `select * from public.lab_week_info('2026-08-31')`);
  assert.deepEqual(aug, { week: 2, date_range: 'Aug 31 - Sep 4', day: 'Monday', academic_cycle: '2026-2027' });

  // Dropping a block removes that timetable row; deleting the lab removes the rest.
  await save(MELANIE, { id, date: '2027-01-12', day_group: 'tue', course_code: '505', topic: 'Surgery Review',
    blocks: [{ session_id: rows[0].id, start_time: '08:30', end_time: '10:30', group: '1' }] });
  assert.equal((await as(SERVICE, 'select id from public.sessions where clinical_session_id = $1', [id])).length, 1);
  await as(MELANIE, 'select public.delete_clinical_session($1)', [id]);
  assert.equal((await as(SERVICE, 'select id from public.sessions where id = $1', [rows[0].id])).length, 0);
});

test('a row already in another lab cannot be taken; import can link without changing the row', async () => {
  await timetableRow('tt-2', { topic: 'SA Rad Positioning', start_time: '08:30', end_time: '10:30' });
  const a = await save(SERVICE, { date: '2026-09-01', day_group: 'tue', course_code: '505', topic: 'SA Rad Positioning (Spy Hill)',
    link_only: true, blocks: [{ session_id: 'tt-2' }] });
  const row = await sessionRow('tt-2');
  assert.equal(row.clinical_session_id, a);
  assert.equal(row.topic, 'SA Rad Positioning', 'link-only leaves the timetable text alone');
  await assert.rejects(save(MELANIE, { date: '2026-09-01', day_group: 'tue', course_code: '505', topic: 'x', blocks: [{ session_id: 'tt-2' }] }),
    err => err.code === '23505');
});

test('links cannot break: people and spaces in use cannot be deleted', async () => {
  const [{ id }] = await as(MELANIE, `select id from public.people where name = 'Vinicius Camargo'`);
  const inUse = err => ['23001', '23503'].includes(err.code); // restrict / foreign-key violation
  await assert.rejects(as(MELANIE, 'delete from public.people where id = $1', [id]), inUse);
  const [{ id: sp }] = await as(MELANIE, `select id from public.spaces where name = 'Bovine'`);
  await assert.rejects(as(MELANIE, 'delete from public.spaces where id = $1', [sp]), inUse);
});

test('conflicts name both labs and the shared space or person', async () => {
  const bovine = (await as(MELANIE, `select id from public.spaces where name = 'Bovine'`))[0].id;
  const camargo = (await as(MELANIE, `select id from public.people where name = 'Vinicius Camargo'`))[0].id;
  const other = await save(MELANIE, { date: '2026-09-01', day_group: 'tue', course_code: '505', topic: 'Clashing lab',
    staff: [{ person_id: camargo, role: 'primary' }], spaces: [{ space_id: bovine }],
    blocks: [{ start_time: '10:00', end_time: '12:00', group: '2' }] });
  const rows = await as(MELANIE, `select kind, detail, cs_a, cs_b from public.lab_conflicts where $1 in (cs_a, cs_b) and kind <> 'missing'`, [other]);
  assert.deepEqual(rows.map(r => `${r.kind}:${r.detail}`).sort(), ['person:Vinicius Camargo', 'space:Bovine']);
  assert.ok((await as(ADMIN, 'select * from public.lab_conflicts')).length > 0, 'the admin sees them too (view only)');
  assert.equal((await as(INSTRUCTOR, 'select * from public.lab_conflicts')).length, 0, 'nobody else does');
});

test('open for testing: no sign-in needed for the lab schedule, but student names stay hidden; one switch restricts it again', async () => {
  const ANON = { role: 'anon' };
  await as(SERVICE, `insert into public.cohorts (class_of, year_level) values (2099, 1)`);
  await as(SERVICE, `insert into public.students (cohort_id, first_name, last_name) select id, 'Test', 'Student' from public.cohorts where class_of = 2099`);
  await pg.query('update public.clinical_editor set open_for_testing = true');
  try {
    assert.equal((await as(ANON, 'select public.lab_open_for_testing() as v'))[0].v, true);
    assert.ok((await as(ANON, 'select * from public.people')).length > 0, 'a visitor can view');
    const id = await save(ANON, { date: '2026-09-01', day_group: 'tue', course_code: '505', topic: 'Tried without signing in' });
    const [c] = await as(SERVICE, `select by_email from public.clinical_changes where clinical_session_id = $1 and table_name = 'clinical_sessions'`, [id]);
    assert.equal(c.by_email, 'not signed in (testing)', 'the history says who (nobody) made it');
    assert.equal((await as(ANON, 'select * from public.students').catch(() => [])).length, 0, 'student names hidden from visitors');
    assert.equal((await as(INSTRUCTOR, 'select * from public.students')).length, 0, 'and from other signed-in people');
    assert.ok((await as(MELANIE, 'select * from public.students')).length > 0, 'Melanie still sees them');
  } finally {
    await pg.query('update public.clinical_editor set open_for_testing = false');
  }
  assert.equal((await as(ANON, 'select public.lab_open_for_testing() as v'))[0].v, false);
  await denied(as(ANON, 'select * from public.people').then(r => { if (!r.length) { const e = new Error('no rows'); e.code = '42501'; throw e; } }));
  await denied(save(ANON, { date: '2026-09-01', day_group: 'tue', topic: 'x' }));
});
