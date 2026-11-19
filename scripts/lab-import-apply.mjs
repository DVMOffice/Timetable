// Writes a parsed lab-schedule model to the database through a minimal
// REST-shaped client: call(method, path, body, headers) → rows. The import
// script passes the real Supabase REST client; tests pass a local one.
const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const norm = s => clean(s).toLowerCase();
const colorText = c => (c == null ? null : typeof c === 'string' ? c : JSON.stringify(c));
const uniqBy = (xs, key) => [...new Map(xs.map(x => [key(x), x])).values()];
const RET = { Prefer: 'return=representation' };

// The sheet's week-level colours (grey Date column, red Hours column, group backgrounds…).
export async function applyWeekDecor(db, weekDecor = []) {
  for (const w of weekDecor) await db.call('PATCH', `academic_weeks?week_start=eq.${w.week_start}`, { style: w.style || {} });
  return weekDecor.length;
}

export async function applyImport(db, model, { replace = false, log = () => {} } = {}) {
  const { labs, courses, missingCourses, knownCourses, people, spaces, resources, weekEvents, years } = model;
  const existing = await db.call('GET', 'clinical_sessions?select=id&limit=1');
  if (existing.length) {
    if (!replace) throw new Error('Lab tables already hold data. Re-run with --replace to unlink and re-import (timetable rows are kept).');
    await db.call('POST', 'rpc/lab_reset_import', {});
  }

  // New courses (e.g. the new-curriculum 4xx codes); already-added ones are left alone on a re-run.
  for (const c of missingCourses) {
    await db.call('POST', 'courses?on_conflict=code', { code: c.code, dept: c.dept, name: c.name, program_year: c.program_year, coordinators_note: c.coordinators_note },
      { Prefer: 'resolution=ignore-duplicates,return=minimal' });
  }
  for (const c of courses.filter(c => knownCourses.has(c.code) && c.coordinators_note)) {
    await db.call('PATCH', `courses?code=eq.${c.code}`, { coordinators_note: c.coordinators_note });
  }
  const personRows = people.length ? await db.call('POST', 'people',
    uniqBy(people, p => p.name).map(p => ({ name: p.name, short_name: p.short_name, kind: p.kind, email: p.email || null, notes: p.notes || null })), RET) : [];
  const personId = new Map(personRows.map(p => [p.name, p.id]));
  const coordRows = uniqBy(courses.flatMap(c => (c.coordinatorPeople || []).map((n, i) => ({ course_code: c.code, person_id: personId.get(n), position: i }))),
    r => `${r.course_code}|${r.person_id}`).filter(r => r.person_id);
  if (coordRows.length) await db.call('POST', 'course_coordinators', coordRows);
  const spaceRows = spaces.length ? await db.call('POST', 'spaces', spaces.map(name => ({ name })), RET) : [];
  const spaceId = new Map(spaceRows.map(s => [s.name, s.id]));
  const resRows = resources.length ? await db.call('POST', 'resources', resources, RET) : [];
  const resId = new Map(resRows.map(r => [r.name, r.id]));
  await applyWeekDecor(db, model.weekDecor || []);
  if (weekEvents.length) await db.call('POST', 'week_events', weekEvents.map((e, i) => ({ week_start: e.week_start, text: e.text, style: e.style || {}, position: e.position ?? 0 })));

  for (const y of years.filter(y => y.cohort?.class_of)) {
    const [cohort] = await db.call('POST', 'cohorts', y.cohort, RET);
    const students = uniqBy(y.students, s => norm(`${s.first_name} ${s.last_name}`));
    const sRows = students.length ? await db.call('POST', 'students', students.map(s => ({ ...s, cohort_id: cohort.id })), RET) : [];
    const sId = new Map(sRows.map(s => [norm(`${s.first_name} ${s.last_name}`), s.id]));
    for (const set of y.groupSets) {
      const [gs] = await db.call('POST', 'group_sets', { cohort_id: cohort.id, name: set.name }, RET);
      for (const [i, grp] of set.groups.entries()) {
        const [sg] = await db.call('POST', 'student_groups', { group_set_id: gs.id, label: grp.label, time_pattern: grp.time_pattern, position: i }, RET);
        const members = [...new Set(grp.memberRefs || [])].map((k, j) => ({ student_id: sId.get(k), student_group_id: sg.id, position: j })).filter(m => m.student_id);
        if (members.length) await db.call('POST', 'student_group_members', members);
      }
    }
  }

  const courseOk = code => code && (knownCourses.has(code) || missingCourses.some(c => c.code === code));
  let done = 0, linked = 0;
  for (const lab of labs) {
    const staff = uniqBy(lab.staff.filter(s => personId.has(s.person)), s => `${s.person}|${s.role}`)
      .map(s => ({ person_id: personId.get(s.person), role: s.role, text_color: colorText(s.color) }));
    const payload = {
      date: lab.date, day_group: lab.day_group, sheet_row: lab.sheet_row, row_span: lab.row_span,
      course_code: courseOk(lab.course) ? lab.course : null, topic: lab.topic, hours: lab.hours,
      style: lab.times?.length ? { ...lab.style, masterTimes: lab.times } : lab.style,
      staff,
      spaces: uniqBy(lab.spaces, s => s.name).filter(s => spaceId.has(s.name)).map(s => ({ space_id: spaceId.get(s.name), text_color: colorText(s.color) })),
      resources: uniqBy(lab.resources, r => r.name).filter(r => resId.has(r.name)).map(r => ({ resource_id: resId.get(r.name), quantity: r.quantity, text_color: colorText(r.color) })),
      link_only: true, sync_instructors: false,
    };
    if (lab.match) { payload.blocks = lab.match.station.rows.map(r => ({ session_id: r.id })); linked += payload.blocks.length; }
    await db.call('POST', 'rpc/save_clinical_session', { p: payload });
    if (++done % 50 === 0) log(`  ${done}/${labs.length} labs`);
  }
  return { labs: done, linkedRows: linked, people: personRows.length, spaces: spaceRows.length, resources: resRows.length };
}
