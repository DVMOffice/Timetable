// The import's write step, run against real Postgres with both migrations,
// through a small stand-in for the Supabase REST API (as the service role).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { startLocalSupabase } from './helpers/local-supabase.mjs';
import { applyImport } from '../scripts/lab-import-apply.mjs';

let pg, db;
const asService = work => pg.transaction(async tx => { await tx.exec('set local role service_role'); return work(tx); });
const val = v => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);

before(async () => {
  ({ pg } = await startLocalSupabase());
  db = {
    async call(method, path, body, headers = {}) {
      const [target, query = ''] = path.split('?');
      const ignoreDuplicates = /ignore-duplicates/.test(headers.Prefer || '');
      return asService(async tx => {
        if (target.startsWith('rpc/')) {
          const fn = target.slice(4);
          return (await tx.query(body && body.p ? `select public.${fn}($1::jsonb) as r` : `select public.${fn}() as r`, body && body.p ? [JSON.stringify(body.p)] : [])).rows;
        }
        if (method === 'GET') return (await tx.query(`select id from public."${target}" limit 1`)).rows;
        if (method === 'PATCH') {
          const [col, eq] = query.split('=eq.');
          const keys = Object.keys(body);
          await tx.query(`update public."${target}" set ${keys.map((k, i) => `"${k}" = $${i + 1}`).join(', ')} where "${col}" = $${keys.length + 1}`, [...keys.map(k => val(body[k])), eq]);
          return [];
        }
        const rows = Array.isArray(body) ? body : [body];
        const out = [];
        for (const row of rows) {
          const keys = Object.keys(row);
          out.push(...(await tx.query(`insert into public."${target}" (${keys.map(k => `"${k}"`).join(',')}) values (${keys.map((_, i) => `$${i + 1}`).join(',')}) ${ignoreDuplicates ? 'on conflict do nothing' : ''} returning *`,
            keys.map(k => val(row[k])))).rows);
        }
        return out;
      });
    },
  };
  // One timetable lab row the import should link without changing.
  await asService(tx => tx.query(`insert into public.sessions (id, date, day, week, type, course, year, topic, start_time, end_time, "group", primary_instructor, lab_group_id)
    values ('tt-505', '2026-09-01', 'Tuesday', 2, 'LAB', '505', 3, 'Bovine Lameness', '08:30', '10:30', '1', 'Vinicius Camargo', '505Schedule_2026-09-01_A')`));
});

const model = () => ({
  knownCourses: new Set(['505', '206']),
  missingCourses: [{ code: '420', dept: 'VTMD', name: 'Sick Animals-Integument, MSK', program_year: 3, coordinators_note: null, coordinatorPeople: ['Alanna Zantingh'] }],
  courses: [{ code: '505', coordinators_note: null, coordinatorPeople: ['Nanci Bond', 'Timothy Olchowy'] },
    { code: '420', coordinators_note: null, coordinatorPeople: ['Alanna Zantingh'] }],
  people: [
    { name: 'Vinicius Camargo', short_name: 'Camargo', kind: 'faculty', email: 'vinicius.camargo@ucalgary.ca' },
    { name: 'Nanci Bond', short_name: 'Bond', kind: 'faculty' }, { name: 'Timothy Olchowy', short_name: 'Olchowy', kind: 'faculty' },
    { name: 'Alanna Zantingh', short_name: 'Zantingh', kind: 'faculty' },
    { name: 'Peggy', short_name: 'Peggy', kind: 'technician' }, { name: 'Alex Rivera', short_name: 'Alex Rivera', kind: 'intern' },
  ],
  spaces: ['Bovine', 'Radiology'],
  resources: [{ name: 'Cadaver', category: 'cadaver' }],
  weekEvents: [{ week_start: '2026-08-31', text: 'Anest and Analges Rotation (Hordle)', style: { runs: null } }],
  years: [{ cohort: { class_of: 2028, year_level: 3, class_size: 2, mailing_list: null },
    students: [{ first_name: 'Test', last_name: 'Student', email: 'a@x' }, { first_name: 'Sample', last_name: 'Learner', email: 'e@x' }],
    groupSets: [{ name: '3 Groups', groups: [{ label: 'Group 1', time_pattern: '8:30 - 10:30 & 11:00 - 1:00', memberRefs: ['test student'] }] }] }],
  labs: [
    { date: '2026-09-01', day_group: 'tue', sheet_row: 0, row_span: 5, course: '505', topic: 'Bovine Lameness', hours: null,
      times: [{ start: '08:30', end: '10:30' }], style: { cells: { tech: { color: 'FF0000' } } },
      staff: [{ person: 'Vinicius Camargo', role: 'primary' }, { person: 'Timothy Olchowy', role: 'secondary' },
        { person: 'Peggy', role: 'lead_tech' }, { person: 'Alex Rivera', role: 'intern', color: '00B050' }],
      spaces: [{ name: 'Bovine' }], resources: [{ name: 'Cadaver', quantity: null }],
      match: { station: { rows: [{ id: 'tt-505' }] } } },
    { date: '2026-09-07', day_group: 'mon', sheet_row: 0, row_span: 10, course: null, topic: 'Labour Day', hours: null,
      times: [], style: { spansDay: true, placeholder: 'span' }, staff: [], spaces: [], resources: [] },
  ],
});
const q = (sql, p) => asService(tx => tx.query(sql, p)).then(r => r.rows);

test('import links existing timetable rows without changing them', async () => {
  const r = await applyImport(db, model());
  assert.deepEqual(r, { labs: 2, linkedRows: 1, people: 6, spaces: 2, resources: 1 });
  const [row] = await q(`select * from public.sessions where id = 'tt-505'`);
  assert.ok(row.clinical_session_id, 'linked');
  assert.equal(row.topic, 'Bovine Lameness');
  assert.equal(row.primary_instructor, 'Vinicius Camargo', 'timetable text untouched');
  assert.equal(row.secondary_instructor, null, 'not synced on import');
  const staff = await q(`select p.name, s.role, s.text_color from public.session_staff s join public.people p on p.id = s.person_id
    where s.clinical_session_id = $1 order by s.position`, [row.clinical_session_id]);
  assert.deepEqual(staff.map(s => `${s.role}:${s.name}`), ['primary:Vinicius Camargo', 'secondary:Timothy Olchowy', 'lead_tech:Peggy', 'intern:Alex Rivera']);
  assert.equal(staff[3].text_color, '00B050');
  const [{ n }] = await q(`select count(*)::int as n from public.clinical_changes where table_name <> 'clinical_editor'`);
  assert.equal(n, 0, 'loading the spreadsheets is not a change: History starts empty');
  const [c] = await q(`select name, program_year from public.courses where code = '420'`);
  assert.equal(c.program_year, 3);
  assert.equal((await q(`select * from public.course_coordinators where course_code = '505'`)).length, 2);
  assert.equal((await q(`select * from public.student_group_members`)).length, 1);
  assert.equal((await q(`select * from public.settings where id = 'sessionsVersion'`)).length, 0, 'link-only import leaves open timetables alone');
});

test('re-importing needs --replace, which unlinks first so timetable rows survive', async () => {
  await assert.rejects(applyImport(db, model()), /already hold data/);
  await applyImport(db, model(), { replace: true });
  const rows = await q(`select clinical_session_id from public.sessions where id = 'tt-505'`);
  assert.equal(rows.length, 1, 'the timetable row was not deleted by the reset');
  assert.ok(rows[0].clinical_session_id, 'and is linked to the new import');
  assert.equal((await q('select * from public.clinical_sessions')).length, 2);
});
