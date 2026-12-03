// lab-scheduling.js — the Lab Scheduling screen (Melanie only).
// Draws each workbook sheet as it looks today, from linked database tables.
// Lab time blocks ARE the timetable's own session rows, so every edit saved
// here (through save_clinical_session) is what the timetable shows.
(function () {
  'use strict';
  const env = window.TIMETABLE_ENVIRONMENT;
  const sb = window.supabase.createClient(env.supabase.url, env.supabase.publishableKey);
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ── The sheet's own layout (Spy Hill → Lab Schedule, row 2 headings) ──
  const GROUPS = [
    { key: 'mon', day: 'Monday', offset: 0, cols: ['date', 'course', 'lab', 'time', 'instructors', 'tech', 'space', 'resources', 'hours'],
      heads: ['Date', 'Course', 'Monday', 'Time', 'Instructor', 'Tech (Intern)', 'Space', 'Animals/ Resources', 'Hours'] },
    { key: 'tue', day: 'Tuesday', offset: 1, cols: ['date', 'lab', 'time', 'instructors', 'tech', 'space', 'resources', 'hours'],
      heads: ['Date', 'Tuesday', 'Time', 'Instructor', 'Tech (Intern)', 'Space', 'Animals/ Resources', 'Hours'] },
    { key: 'y1_tue', day: '1st Year Tuesday Morning', offset: 1, cols: ['date', 'course', 'lab', 'time', 'instructors', 'tech', 'space', 'resources', 'hours'],
      heads: ['Date', '1st Year Course', '1st Year Tuesday Morning', 'Time', 'Instuctor', 'Tech', 'Space', 'Animals/ Resources', 'Hours'] },
    { key: 'y1_wed', day: '1st Year Wednesday', offset: 2, cols: ['date', 'course', 'lab', 'time', 'instructors', 'tech', 'space', 'resources', 'hours'],
      heads: ['Date', '1st Year Course', '1st Year Wednesday', 'Time', 'Instuctor', 'Tech', 'Space', 'Animals/ Resources', 'Hours'] },
    { key: 'y2_thu', day: '2nd Year Thursday', offset: 3, cols: ['date', 'course', 'lab', 'time', 'instructors', 'tech', 'space', 'resources', 'hours'],
      heads: ['Date', 'Course', '2nd Year Thursday', 'Time', 'Instructor', 'Tech', 'Space', 'Animals/ Resources', 'Hours'] },
    { key: 'y1_fri', day: '1st Year Friday', offset: 4, cols: ['date', 'course', 'lab', 'time', 'instructors', 'tech', 'space', 'resources', 'hours'],
      heads: ['Date', '1st Year Course', '1st Year Friday', 'Time', 'Instuctor', 'Tech', 'Space', 'Animals/ Resources', 'Hours'] },
  ];
  const GROUP = Object.fromEntries(GROUPS.map(g => [g.key, g]));

  // Year workbooks: each tab is a view of the master (or of the groups/students).
  const YEAR_TABS = {
    1: [
      { kind: 'schedule', name: 'Block Week 200', title: 'Block Week 200 - Introduction to Veterinary Medicine', match: l => l.course_code === '200' },
      { kind: 'schedule', name: 'Year 1 Tuesday 206-217', title: 'TUESDAY SCHEDULE', match: l => l.day_group === 'y1_tue' && l.course_code !== '200' },
      { kind: 'schedule', name: 'Year 1 Wednesday 204-213', title: 'WEDNESDAY SCHEDULE', match: l => l.day_group === 'y1_wed' && l.course_code !== '200' },
      { kind: 'schedule', name: 'Year 1 Friday 206-217', title: 'FRIDAY SCHEDULE', match: l => l.day_group === 'y1_fri' && l.course_code !== '200' },
      { kind: 'groups', name: '5 Groups of 20', set: '5 Groups of 20' },
      { kind: 'groups', name: '6 Groups of 17', set: '6 Groups of 17' },
      { kind: 'az', name: 'Student Groups A-Z' },
      { kind: 'students', name: 'Student list' },
    ],
    2: [
      { kind: 'schedule', name: 'Science of What Goes Wrong', match: l => ['304', '306'].includes(l.course_code) },
      { kind: 'schedule', name: 'Sick Animals', match: l => ['315', '317', '319'].includes(l.course_code) },
      { kind: 'schedule', name: 'Fundamentals Diag, Mgmt & Trtmt', title: 'Fundamentals of Diagnosis, Management & Treatment - 308', match: l => l.course_code === '308' },
      { kind: 'schedule', name: 'Vets in Society', title: 'Vets in Society - 313', match: l => l.course_code === '313' },
      { kind: 'students', name: 'Class List' },
      { kind: 'groups', name: '4 Groups', set: '4 Groups' },
    ],
    3: [
      { kind: 'schedule', name: '505 Schedule', match: l => l.course_code === '505' },
      { kind: 'students', name: 'Class list' },
      { kind: 'groups', name: '3 Groups', set: '3 Groups' },
      { kind: 'groups', name: '2 Groups', set: '2 Groups' },
      { kind: 'assessment', name: 'Assessment 3 Groups', set: '3 Groups' },
      { kind: 'assessment', name: 'Assessments 2 Groups', set: '2 Groups' },
    ],
  };

  // The Spy Hill workbook's own colour theme (xl/theme/theme1.xml), in Excel's
  // theme-index order: lt1, dk1, lt2, dk2, accent1–6. It's a custom theme, so
  // Office's defaults would draw the wrong colours (dk2 here is red, not grey).
  const THEME = ['FFFFFF', '000000', 'F7B309', 'FF0000', 'FFFF00', '34AC8B', '4FACF3', '0D78C9', '9F5FCF', '7030A0'];
  // Excel's tint: lighten (tint > 0) or darken (tint < 0) the colour's lightness in HSL.
  function applyTint(hex, tint) {
    let [r, g, b] = hex.match(/../g).map(h => parseInt(h, 16) / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h = 0, s = 0, l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h /= 6;
    }
    l = tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint;
    const hue = (p, q, t) => { if (t < 0) t += 1; if (t > 1) t -= 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
    if (!s) { r = g = b = l; } else {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
      r = hue(p, q, h + 1 / 3); g = hue(p, q, h); b = hue(p, q, h - 1 / 3);
    }
    return [r, g, b].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  function css(color) {
    if (!color) return null;
    let c = color;
    if (typeof c === 'string' && c.startsWith('{')) { try { c = JSON.parse(c); } catch { return null; } }
    if (typeof c === 'object') {
      const base = THEME[c.theme] || '000000';
      return `#${c.tint ? applyTint(base, c.tint) : base}`;
    }
    return /^[0-9A-F]{6}$/i.test(c) ? `#${c}` : null;
  }
  const fillAttr = f => (css(f) ? ` style="background:${css(f)};color:#111827"` : '');
  const styleAttr = s => {
    if (!s) return '';
    const parts = [];
    if (css(s.color)) parts.push(`color:${css(s.color)}`);
    if (css(s.fill)) parts.push(`background:${css(s.fill)};color:${css(s.color) || '#111827'}`);
    if (s.bold) parts.push('font-weight:700');
    return parts.length ? ` style="${parts.join(';')}"` : '';
  };
  // Lucide icons (ISC licence), inline so there is nothing extra to download.
  const icon = (body, cls = 'ic') => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
  const ICONS = {
    moon: icon('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'),
    sun: icon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>'),
    sliders: icon('<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>'),
    x: icon('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
    book: icon('<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>'),
    clock: icon('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'),
    users: icon('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>'),
    pin: icon('<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0"/><circle cx="12" cy="10" r="3"/>'),
    leaf: icon('<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/>'),
    note: icon('<path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"/><path d="M15 3v6h6"/>'),
    palette: icon('<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z"/>'),
    plus: icon('<path d="M5 12h14"/><path d="M12 5v14"/>', 'ic ic-sm'),
    up: icon('<path d="m18 15-6-6-6 6"/>', 'ic ic-sm'), down: icon('<path d="m6 9 6 6 6-6"/>', 'ic ic-sm'),
  };
  const span = (text, color) => (css(color) ? `<span style="color:${css(color)}">${esc(text)}</span>` : esc(text));
  const runsHtml = (text, runs) => (runs && runs.length ? runs.map(r => span(r.text, r.color)).join('') : esc(text));

  // ── State ─────────────────────────────────────────────────────────────
  const S = {
    user: null, labs: [], labById: new Map(), people: new Map(), spaces: new Map(), resources: new Map(),
    courses: [], coord: [], weeks: [], events: [], blocks: new Map(), conflicts: [], unlinked: [],
    cohorts: [], students: [], groupSets: [], groups: [], members: [],
    tab: { kind: 'master' }, week: null, allWeeks: false,
  };

  const by = (...cols) => q => cols.reduce((acc, c) => acc.order(c), q);
  const byId = by('id');
  async function fetchAll(table, select = '*', build = q => q) {
    let out = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build(sb.from(table).select(select)).range(from, from + 999);
      if (error) throw error;
      out = out.concat(data); if (data.length < 1000) return out;
    }
  }

  async function load() {
    const [labs, staff, sspaces, sres, people, spaces, resources, courses, coord, weeks, events, rows, conflicts, unlinked,
      cohorts, students, groupSets, groups, members] = await Promise.all([
      // A stable order on every read, so paging past 1,000 rows never skips or repeats one.
      fetchAll('clinical_sessions', '*', byId), fetchAll('session_staff', '*', by('clinical_session_id', 'person_id', 'role')),
      fetchAll('session_spaces', '*', by('clinical_session_id', 'space_id')), fetchAll('session_resources', '*', by('clinical_session_id', 'resource_id')),
      fetchAll('people', '*', byId), fetchAll('spaces', '*', byId), fetchAll('resources', '*', byId), fetchAll('courses', '*', by('code')),
      fetchAll('course_coordinators', '*', by('course_code', 'person_id')), fetchAll('academic_weeks', '*', by('week_start')), fetchAll('week_events', '*', byId),
      fetchAll('sessions', 'id,clinical_session_id,date,start_time,end_time,group,room,topic,course,primary_instructor,secondary_instructor',
        q => q.not('clinical_session_id', 'is', null).order('id')),
      fetchAll('lab_conflicts', '*', by('date', 'kind', 'cs_a', 'cs_b', 'detail')), fetchAll('lab_unlinked_rows', '*', byId),
      // Student names are refused to anyone but the named Clinical Scheduler: that means "hidden", not "failed".
      fetchAll('cohorts', '*', byId), fetchAll('students', '*', byId).catch(() => []), fetchAll('group_sets', '*', byId), fetchAll('student_groups', '*', byId),
      fetchAll('student_group_members', '*', by('student_group_id', 'student_id')).catch(() => []),
    ]);
    S.people = new Map(people.map(p => [p.id, p]));
    S.spaces = new Map(spaces.map(s => [s.id, s]));
    S.resources = new Map(resources.map(r => [r.id, r]));
    S.courses = courses.sort((a, b) => a.code.localeCompare(b.code));
    S.coord = coord; S.weeks = weeks; S.events = events; S.conflicts = conflicts; S.unlinked = unlinked;
    S.cohorts = cohorts; S.students = students; S.groupSets = groupSets; S.groups = groups; S.members = members;
    S.blocks = new Map();
    rows.forEach(r => S.blocks.set(r.clinical_session_id, [...(S.blocks.get(r.clinical_session_id) || []), r]));
    const groupBy = (xs, k) => { const m = new Map(); xs.forEach(x => m.set(x[k], [...(m.get(x[k]) || []), x])); return m; };
    const st = groupBy(staff, 'clinical_session_id'), sp = groupBy(sspaces, 'clinical_session_id'), rs = groupBy(sres, 'clinical_session_id');
    const conflictIds = new Map();
    conflicts.forEach(c => [c.cs_a, c.cs_b].filter(Boolean).forEach(id => conflictIds.set(id, [...(conflictIds.get(id) || []), c])));
    S.labs = labs.map(l => ({
      ...l, style: l.style || {},
      staff: (st.get(l.id) || []).sort((a, b) => a.position - b.position),
      spacesOf: (sp.get(l.id) || []).sort((a, b) => a.position - b.position),
      resourcesOf: (rs.get(l.id) || []).sort((a, b) => a.position - b.position),
      blocks: (S.blocks.get(l.id) || []).sort((a, b) => (a.start_time || '').localeCompare(b.start_time || '') || String(a.group).localeCompare(String(b.group))),
      conflicts: conflictIds.get(l.id) || [],
    }));
    S.labById = new Map(S.labs.map(l => [l.id, l]));
    const withClash = S.labs.filter(l => l.conflicts.length).length;
    $('ls-clash-count').textContent = withClash; $('ls-clash-count').hidden = !withClash;
    $('ls-clash-count').title = `${withClash} labs have a conflict`;
    // Which cell each conflict belongs to: the shared space, the person's own
    // column (Instructor or Tech), the resource, or the empty cell that's missing.
    S.labs.forEach(l => {
      l.clash = { space: [], instructors: [], tech: [], resources: [] };
      for (const c of l.conflicts) {
        if (c.kind === 'space') l.clash.space.push(c);
        else if (c.kind === 'resource') l.clash.resources.push(c);
        else if (c.kind === 'missing') l.clash[c.detail === 'No space' ? 'space' : 'instructors'].push(c);
        else if (c.kind === 'person') {
          const roles = l.staff.filter(s => S.people.get(s.person_id)?.name === c.detail).map(s => s.role);
          if (roles.some(r => r === 'primary' || r === 'secondary')) l.clash.instructors.push(c);
          if (roles.some(r => ['lead_tech', 'tech', 'intern'].includes(r)) || !roles.length) l.clash.tech.push(c);
        }
      }
    });
    fillLists();
    const last = labs.reduce((m, l) => (l.updated_at > m ? l.updated_at : m), '');
    $('ls-updated').textContent = last ? `Last updated ${new Date(last).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' })}` : '';
  }

  function fillLists() {
    $('ls-people-list').innerHTML = [...S.people.values()].sort((a, b) => a.name.localeCompare(b.name))
      .map(p => `<option value="${esc(p.name)}">${esc(p.short_name && p.short_name !== p.name ? `${p.short_name} · ${p.kind}` : p.kind)}</option>`).join('');
    $('ls-space-list').innerHTML = [...S.spaces.values()].map(s => `<option value="${esc(s.name)}">`).join('');
    $('ls-resource-list').innerHTML = [...S.resources.values()].map(r => `<option value="${esc(r.name)}">`).join('');
    const keep = (id, opts, first) => { const el = $(id), v = el.value; el.innerHTML = `<option value="">${first}</option>` + opts; el.value = v; };
    keep('ls-f-course', S.courses.map(c => `<option value="${esc(c.code)}">${esc(c.dept)} ${esc(c.code)}</option>`).join(''), 'All courses');
    keep('ls-f-space', [...S.spaces.values()].sort((a, b) => a.name.localeCompare(b.name)).map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join(''), 'All spaces');
    keep('ls-f-resource', [...S.resources.values()].sort((a, b) => a.name.localeCompare(b.name)).map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join(''), 'All resources');
    const wk = $('ls-week'), v = wk.value;
    wk.innerHTML = S.weeks.map(w => `<option value="${w.week_start}">${w.semester === 'winter' ? 'Winter' : 'Fall'} wk ${w.week_no} · ${fmtDay(w.week_start)}</option>`).join('');
    wk.value = v || S.week || currentWeek();
    S.week = wk.value;
  }

  // ── Dates and times as the sheet writes them ──────────────────────────
  const fmtDay = iso => new Date(`${iso}T12:00:00`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric' });
  const fmtDate = iso => new Date(`${iso}T12:00:00`).toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' });
  const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const weekOf = iso => { const d = new Date(`${iso}T12:00:00Z`); const dow = (d.getUTCDay() + 6) % 7; return addDays(iso, -dow); };
  function currentWeek() {
    const today = new Date().toISOString().slice(0, 10), w = weekOf(today);
    return S.weeks.find(x => x.week_start === w)?.week_start || S.weeks[0]?.week_start;
  }
  const t12 = hhmm => { if (!hhmm) return ''; const [h, m] = hhmm.slice(0, 5).split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')}`; };
  const slotText = (a, b) => `${t12(a)}-${t12(b)}`;

  // ── Cell text for one lab, from linked data (or kept as written) ──────
  const personShort = id => { const p = S.people.get(id); return p ? (p.short_name || p.name) : '?'; };
  // A name you can click to see everything that person is on, all year.
  function personLink(s) {
    const p = S.people.get(s.person_id);
    if (!p) return '?';
    const title = [p.name, p.kind, p.email].filter(Boolean).join(' · ') + ' — click to see all their labs';
    const color = css(s.text_color);
    return `<span class="ls-person" data-person="${esc(p.name)}" title="${esc(title)}"${color ? ` style="color:${color}"` : ''}>${esc(p.short_name || p.name)}</span>`;
  }
  const SEP = { lines: '\n', slash: ' / ', comma: ', ', single: '' };
  function kept(lab, field) { const t = lab.style.text?.[field]; return t ? runsHtml(t.text, t.runs) : null; }

  // "AB" → "Grp AB", "1" → "Grp 1", "All" / "Orange" as written.
  const groupLabel = g => { const s = String(g ?? '').trim(); return !s ? '' : /^([A-Z]{1,2}|\d{1,2})$/.test(s) ? `Grp ${s}` : s; };
  // Each time block with the student group(s) in it: "8:30-10:30 · Grp 1".
  function timeHtml(lab) {
    const k = kept(lab, 'time'); if (k) return k;
    const slots = new Map();
    lab.blocks.filter(b => b.start_time).forEach(b => {
      const key = `${b.start_time}|${b.end_time}`;
      if (!slots.has(key)) slots.set(key, { a: b.start_time, b: b.end_time, groups: [] });
      if (b.group) slots.get(key).groups.push(groupLabel(b.group));
    });
    const master = lab.style.masterTimes || [];
    if (!slots.size) return esc(master.map(t => slotText(t.start, t.end)).join('\n'));
    const list = [...slots.values()];
    const ours = list.map(s => slotText(s.a, s.b));
    const sheet = master.map(t => slotText(t.start, t.end));
    const differs = sheet.length && sheet.slice().sort().join() !== ours.slice().sort().join();
    return list.map(s => `${esc(slotText(s.a, s.b))}${s.groups.length ? ` <span class="ls-grp">${esc([...new Set(s.groups)].join(' / '))}</span>` : ''}`).join('\n')
      + (differs ? `<span class="ls-flag" title="The Spy Hill sheet said ${esc(sheet.join(', '))}. The timetable (shown) says ${esc(ours.join(', '))}.">⚠</span>` : '');
  }
  function instructorsHtml(lab) {
    const k = kept(lab, 'instructors'); if (k) return k;
    const p = lab.staff.filter(s => s.role === 'primary'), s = lab.staff.filter(x => x.role === 'secondary');
    if (!p.length && !s.length) return esc(lab.style.placeholders?.instructors || '');
    const fmt = lab.style.formats?.instructors || 'paren';
    const show = personLink;
    if (fmt === 'paren') return p.map(show).join(', ') + (s.length ? ` (${s.map(show).join(', ')})` : '');
    return [...p, ...s].map(show).join(esc(SEP[fmt] ?? ', '));
  }
  function techHtml(lab) {
    const k = kept(lab, 'tech'); if (k) return k;
    const t = lab.staff.filter(s => ['lead_tech', 'tech', 'intern'].includes(s.role));
    if (!t.length) return esc(lab.style.placeholders?.tech || '');
    const nMain = lab.style.techMain ?? t.filter(x => x.role !== 'intern').length;
    const main = t.slice(0, nMain), extra = t.slice(nMain);
    const fmt = lab.style.formats?.tech;
    const show = s => (s.role === 'lead_tech' ? `<b>${personLink(s)}</b>` : personLink(s));
    let h = main.map(show).join(esc(fmt === 'lines' ? '\n' : fmt === 'comma' ? ', ' : '/'));
    if (lab.style.techSuffix) h += ` ${esc(lab.style.techSuffix)}`;
    if (extra.length) h += ` (${extra.map(show).join(', ')})`;
    return h;
  }
  function spaceHtml(lab) {
    const k = kept(lab, 'space'); if (k) return k;
    if (!lab.spacesOf.length) return esc(lab.style.placeholders?.space || lab.style.notes?.space || '');
    const sep = SEP[lab.style.formats?.space] ?? ', ';
    return lab.spacesOf.map(x => span(S.spaces.get(x.space_id)?.name || '?', x.text_color)).join(esc(sep || ', '))
      + (lab.style.notes?.space ? `\n${esc(lab.style.notes.space)}` : '');
  }
  function resourcesHtml(lab) {
    const k = kept(lab, 'resources'); if (k) return k;
    if (!lab.resourcesOf.length) return esc(lab.style.placeholders?.resources || lab.style.notes?.resources || '');
    const sep = SEP[lab.style.formats?.resources] ?? ', ';
    return lab.resourcesOf.map(x => span(`${x.quantity != null ? `${x.quantity} ` : ''}${S.resources.get(x.resource_id)?.name || '?'}`, x.text_color)).join(esc(sep || ', '))
      + (lab.style.notes?.resources ? `\n${esc(lab.style.notes.resources)}` : '');
  }
  const courseLabel = lab => esc(lab.course_code || lab.style.courseLabel || '');
  const FIELD_HTML = { time: timeHtml, instructors: instructorsHtml, tech: techHtml, space: spaceHtml, resources: resourcesHtml,
    hours: l => esc(l.hours ?? ''), course: courseLabel };

  // ── Filters ───────────────────────────────────────────────────────────
  function filtersActive() { return $('ls-f-clash').checked || ['ls-f-year', 'ls-f-course', 'ls-f-person', 'ls-f-space', 'ls-f-resource', 'ls-f-text'].some(id => $(id).value.trim()); }
  function labMatches(lab) {
    const year = $('ls-f-year').value, course = $('ls-f-course').value, person = $('ls-f-person').value.trim().toLowerCase();
    const space = $('ls-f-space').value, res = $('ls-f-resource').value, text = $('ls-f-text').value.trim().toLowerCase();
    if ($('ls-f-clash').checked && !lab.conflicts.length) return false;
    if (course && lab.course_code !== course) return false;
    if (year) { const c = S.courses.find(x => x.code === lab.course_code); if (!c || String(c.program_year) !== year) return false; }
    if (person) {
      const names = lab.staff.map(s => S.people.get(s.person_id)).filter(Boolean).flatMap(p => [p.name, p.short_name]).join(' ').toLowerCase()
        + ' ' + Object.values(lab.style.text || {}).map(t => t.text).join(' ').toLowerCase();
      if (!names.includes(person)) return false;
    }
    if (space && !lab.spacesOf.some(s => s.space_id === space)) return false;
    if (res && !lab.resourcesOf.some(r => r.resource_id === res)) return false;
    if (text && !`${lab.topic} ${lab.notes || ''}`.toLowerCase().includes(text)) return false;
    return true;
  }

  // ── Master tab: the Lab Schedule sheet ────────────────────────────────
  // Phones get the week as cards: the sheet's columns don't fit a narrow screen.
  const PHONE = window.matchMedia ? window.matchMedia('(max-width: 700px)') : { matches: false };
  function renderMaster() {
    if (PHONE.matches) return renderMasterCards();
    const weeks = S.allWeeks || filtersActive() ? S.weeks : S.weeks.filter(w => w.week_start === S.week);
    const VG = visibleGroups();
    const dayRow = `<tr class="ls-dayrow"><th colspan="2"></th>${VG.map(g => `<th colspan="${g.cols.length}">${esc(g.day)}</th>`).join('')}</tr>`;
    const headRow = `<tr class="ls-headrow"><th>Week of</th><th>Other Weekly Events</th>${VG.map(g => g.heads.map((h, i) => `<th${i === 0 ? ' class="ls-group-start"' : ''}>${esc(h)}</th>`).join('')).join('')}</tr>`;
    let body = '', shown = 0;
    for (const w of weeks) {
      const html = weekBlock(w);
      if (html) { body += html; shown++; }
    }
    const who = $('ls-f-person').value.trim();
    const banner = who ? `<div class="ls-banner">Showing every lab with <b>${esc(who)}</b>, all year (${countFor(who)} labs). <button class="ls-btn" data-clear-person>Show everyone</button></div>` : '';
    $('ls-main').innerHTML = banner + `<div class="ls-sheet-wrap"><table class="ls-sheet ls-master"><thead>${dayRow}${headRow}</thead><tbody>${body}</tbody></table></div>`
      + (shown ? '' : `<p class="ls-message">No labs match these filters.</p>`);
    wireLabCells();
  }

  const countFor = () => S.labs.filter(labMatches).length;

  function renderMasterCards() {
    const weeks = S.allWeeks || filtersActive() ? S.weeks : S.weeks.filter(w => w.week_start === S.week);
    const who = $('ls-f-person').value.trim();
    let html = who ? `<div class="ls-banner">Showing every lab with <b>${esc(who)}</b>, all year (${countFor(who)} labs). <button class="ls-btn" data-clear-person>Show everyone</button></div>` : '';
    let shown = 0;
    for (const w of weeks) {
      const end = addDays(w.week_start, 6);
      let labs = S.labs.filter(l => l.date >= w.week_start && l.date <= end);
      if (filtersActive()) labs = labs.filter(labMatches);
      const ev = S.events.filter(e => e.week_start === w.week_start).sort((a, b) => a.position - b.position);
      if (!labs.length && (filtersActive() || weeks.length > 1)) continue;
      shown++;
      if (weeks.length > 1) html += `<h2 class="ls-card-week">Week of ${esc(fmtDay(w.week_start))}</h2>`;
      html += `<div class="ls-weekstrip ls-editable" data-events="${w.week_start}" title="Click to edit this week's events"><b>Other weekly events</b>${ev.length ? ev.map(e => runsHtml(e.text, e.style?.runs)).join('<br>') : '<span class="ls-empty">None</span>'}</div>`;
      for (const g of visibleGroups()) {
        const gl = labs.filter(l => l.day_group === g.key).sort((a, b) => a.sheet_row - b.sheet_row);
        if (!gl.length) continue;
        const courses = [...new Set(gl.map(l => l.course_code || l.style.courseLabel).filter(Boolean))];
        html += `<div class="ls-card-day"><span>${esc(g.day)} · ${esc(fmtDay(gl[0].date))}</span>${courses.map(c => `<span class="ls-card-course">${esc(c)}</span>`).join('')}</div>`;
        for (const lab of gl) {
          const rows = [['Time', 'time'], ['Instructor', 'instructors'], ['Tech', 'tech'], ['Space', 'space'], ['Animals', 'resources'], ['Hours', 'hours']]
            .map(([label, f]) => [label, f, FIELD_HTML[f](lab)]).filter(([, , h]) => String(h).trim());
          const clashField = Object.keys(lab.clash).find(f => lab.clash[f].length);
          const fill = css(lab.style.cells?.lab?.fill) || css(decorFill(w, g.key));
          html += `<article class="ls-card${clashField ? ' ls-card-clash' : ''}" data-lab="${lab.id}"${fill ? ` style="border-left-color:${fill}"` : ''}>
            <h3>${esc(lab.topic)}${lab.needs_review ? `<span class="ls-flag" title="${esc(lab.needs_review)}">⚑</span>` : ''}
              ${clashField ? `<button class="ls-clash-badge" data-lab="${lab.id}" data-clash="${lab.id}|${clashField}">⚠ ${lab.conflicts.length} conflict${lab.conflicts.length > 1 ? 's' : ''}</button>` : ''}</h3>
            <dl>${rows.map(([label, , h]) => `<dt>${label}</dt><dd>${h}</dd>`).join('')}</dl></article>`;
        }
        const tot = totalsText(totals(gl));
        if (tot) html += `<div class="ls-card-total"><b>Animals / resources</b> ${tot}</div>`;
      }
    }
    $('ls-main').innerHTML = html + (shown ? '' : `<p class="ls-message">No labs match these filters.</p>`);
    wireLabCells();
  }
  // The sheet's background colour for a day's lab column that week (used for the card's edge).
  const decorFill = (w, key) => (w.style?.groups?.[key] || {}).bg;
  // The Day dropdown: one column group, or all six as in the sheet.
  const visibleGroups = () => { const k = $('ls-day').value; return k ? GROUPS.filter(g => g.key === k) : GROUPS; };

  // ── Daily animal / resource totals (a row under each week) ────────────
  // Quantities add up; resources listed without a number are counted by lab.
  function totals(labs) {
    const m = new Map();
    labs.forEach(l => l.resourcesOf.forEach(x => {
      const r = S.resources.get(x.resource_id); if (!r) return;
      const t = m.get(r.id) || { r, qty: 0, unquantified: 0 };
      if (x.quantity != null) t.qty += x.quantity; else t.unquantified += 1;
      m.set(r.id, t);
    }));
    return [...m.values()].sort((a, b) => (a.r.category === 'animal' ? 0 : 1) - (b.r.category === 'animal' ? 0 : 1) || a.r.name.localeCompare(b.r.name));
  }
  function totalsText(list) {
    return list.map(t => {
      const over = t.r.quantity_available != null && t.qty > t.r.quantity_available;
      const parts = [t.qty ? `${t.qty} ${t.r.name}` : t.r.name];
      if (t.unquantified && t.qty) parts.push(`+ ${t.unquantified} lab${t.unquantified > 1 ? 's' : ''} without a number`);
      else if (t.unquantified > 1) parts[0] += ` (${t.unquantified} labs)`;
      const text = esc(parts.join(' '));
      return t.r.category === 'animal' || over
        ? `<span class="${over ? 'ls-over' : 'ls-animal'}"${over ? ` title="Only ${t.r.quantity_available} available"` : ''}>${text}${over ? ' ⚠' : ''}</span>` : text;
    }).join(' · ');
  }
  function totalsRow(w, labs) {
    const byDate = new Map(); labs.forEach(l => byDate.set(l.date, [...(byDate.get(l.date) || []), l]));
    const cells = visibleGroups().map(g => {
      const gl = labs.filter(l => l.day_group === g.key);
      const date = gl[0]?.date || addDays(w.week_start, g.offset);
      const mine = totalsText(totals(gl));
      const sameDayElsewhere = GROUPS.some(o => o !== g && o.offset === g.offset && labs.some(l => l.day_group === o.key && l.resourcesOf.length));
      const whole = sameDayElsewhere && mine ? totalsText(totals(byDate.get(date) || [])) : '';
      return `<td class="ls-group-start" colspan="${g.cols.length}">${mine || '<span class="ls-empty">—</span>'}${whole ? `<div class="ls-whole">Whole ${esc(fmtDate(date).split(',')[0])}: ${whole}</div>` : ''}</td>`;
    }).join('');
    return `<tr class="ls-total"><td colspan="2">${filtersActive() ? 'Totals (shown labs)' : 'Animals / resources'}</td>${cells}</tr>`;
  }

  function weekBlock(w) {
    const end = addDays(w.week_start, 6);
    let labs = S.labs.filter(l => l.date >= w.week_start && l.date <= end);
    if (filtersActive()) { labs = labs.filter(labMatches); if (!labs.length) return ''; }
    const R = Math.max(1, ...labs.map(l => l.sheet_row + l.row_span));
    const cols = [{ kind: 'week' }, { kind: 'events' }];
    const VG = visibleGroups();
    VG.forEach(g => g.cols.forEach((c, i) => cols.push({ kind: c, group: g, first: i === 0 })));
    const grid = Array.from({ length: R }, () => Array(cols.length).fill(null));
    const place = (r, c, cell) => {
      grid[r][c] = cell;
      for (let rr = r; rr < r + (cell.rowspan || 1); rr++) for (let cc = c; cc < c + (cell.colspan || 1); cc++) if (rr !== r || cc !== c) grid[rr][cc] = 'covered';
    };
    const ev = S.events.filter(e => e.week_start === w.week_start).sort((a, b) => a.position - b.position);
    const decor = w.style || {}, gdec = key => decor.groups?.[key] || {};
    // A lab's own cell colour wins; otherwise the cell keeps the sheet's colour for that column.
    const withDecor = (own, key, f) => { const d = gdec(key); const fill = f === 'hours' ? d.hours : f === 'course' ? d.course : d.bg;
      return own?.fill || !fill ? own || null : { ...(own || {}), fill }; };
    place(0, 0, { rowspan: R, cls: 'ls-week', style: decor.week ? { fill: decor.week } : null, html: esc(fmtDay(w.week_start)) });
    place(0, 1, { rowspan: R, cls: 'ls-events ls-editable', events: w.week_start, title: 'Click to edit this week\'s events', style: decor.events ? { fill: decor.events } : null,
      html: ev.map(e => runsHtml(e.text, e.style?.runs)).join('\n') });
    let c0 = 2;
    for (const g of VG) {
      const gl = labs.filter(l => l.day_group === g.key).sort((a, b) => a.sheet_row - b.sheet_row);
      const colOf = name => c0 + g.cols.indexOf(name);
      place(0, colOf('date'), { rowspan: R, cls: 'ls-date ls-group-start', style: gdec(g.key).date ? { fill: gdec(g.key).date } : null, html: esc(fmtDay(gl[0]?.date || addDays(w.week_start, g.offset))) });
      const courses = [...new Set(gl.map(l => l.course_code || l.style.courseLabel || ''))];
      const oneCourse = g.cols.includes('course') && courses.length === 1;
      if (oneCourse) place(0, colOf('course'), { rowspan: R, cls: 'ls-cell', html: courseLabel(gl[0]),
        style: gl[0].style.cells?.course || (gdec(g.key).course ? { fill: gdec(g.key).course } : null) });
      const prevCell = {};
      for (const lab of gl) {
        const r = Math.min(lab.sheet_row, R - 1), span = Math.max(1, Math.min(lab.row_span, R - r));
        if (grid[r][colOf('lab')]) continue; // overlapping rows in the sheet: keep the first
        const flags = (lab.needs_review ? `<span class="ls-flag" title="${esc(lab.needs_review)}">⚑</span>` : '');
        const labCls = `ls-lab ls-click${lab.style.spansDay ? ' ls-span' : ''}`;
        const labCell = { rowspan: span, cls: labCls, lab: lab.id, style: withDecor(lab.style.cells?.lab, g.key, 'lab'), html: esc(lab.topic) + flags };
        if (lab.style.spansDay) {
          labCell.colspan = colOf('resources') - colOf('lab') + 1;
          place(r, colOf('lab'), labCell);
        } else {
          place(r, colOf('lab'), labCell);
          for (const f of ['time', 'instructors', 'tech', 'space', 'resources', 'hours']) {
            const html = FIELD_HTML[f](lab);
            const prev = prevCell[f];
            if (prev && (lab.style.shared || []).includes(f) && prev.html === html && prev.r + prev.cell.rowspan === r) {
              prev.cell.rowspan += span;
              for (let rr = r; rr < r + span; rr++) grid[rr][colOf(f)] = 'covered';
              continue;
            }
            const clashes = lab.clash[f] || [];
            const cell = { rowspan: span, cls: `ls-cell ls-click${f === 'hours' ? ' ls-hours' : ''}${clashes.length ? ' ls-clash' : ''}`, lab: lab.id, style: withDecor(lab.style.cells?.[f], g.key, f), html,
              clash: clashes.length ? `${lab.id}|${f}` : null, title: clashes.length ? 'Conflict: click to see where' : null };
            place(r, colOf(f), cell);
            prevCell[f] = { cell, html, r };
          }
        }
        if (g.cols.includes('course') && !oneCourse && !grid[r][colOf('course')]) place(r, colOf('course'), { rowspan: span, cls: 'ls-cell', html: courseLabel(lab), style: withDecor(lab.style.cells?.course, g.key, 'course') });
        if (lab.style.spansDay && !grid[r][colOf('hours')]) place(r, colOf('hours'), { rowspan: span, cls: 'ls-cell ls-hours ls-click', lab: lab.id, style: lab.style.cells?.hours, html: esc(lab.hours ?? '') });
      }
      c0 += g.cols.length;
    }
    let html = '';
    for (let r = 0; r < R; r++) {
      html += `<tr${r === 0 ? ' class="ls-week-sep"' : ''}>`;
      for (let c = 0; c < cols.length; c++) {
        const cell = grid[r][c];
        if (cell === 'covered') continue;
        const first = cols[c].first ? ' ls-group-start' : '';
        if (!cell) {
          // Empty cells keep the sheet's colour: the group background, or its Course / Hours column colour.
          const d = cols[c].group ? gdec(cols[c].group.key) : {};
          const fill = cols[c].kind === 'hours' ? d.hours : cols[c].kind === 'course' ? d.course : cols[c].kind === 'date' ? d.date : d.bg;
          html += `<td class="${first.trim()}"${cols[c].group ? ` data-add="${cols[c].group.key}|${w.week_start}|${r}"` : ''}${fillAttr(fill)}></td>`; continue;
        }
        html += `<td class="${cell.cls || ''}${first && !String(cell.cls).includes('ls-group-start') ? first : ''}"`
          + `${cell.rowspan > 1 ? ` rowspan="${cell.rowspan}"` : ''}${cell.colspan > 1 ? ` colspan="${cell.colspan}"` : ''}`
          + `${cell.lab ? ` data-lab="${cell.lab}"` : ''}${cell.events ? ` data-events="${cell.events}"` : ''}${cell.clash ? ` data-clash="${cell.clash}"` : ''}`
          + `${cell.title ? ` title="${esc(cell.title)}"` : ''}${styleAttr(cell.style)}>${cell.html}</td>`;
      }
      html += '</tr>';
    }
    return html + totalsRow(w, labs);
  }

  function wireLabCells() {
    $('ls-main').querySelectorAll('[data-lab]').forEach(td => td.addEventListener('click', e => {
      if (td.dataset.clash) { e.stopPropagation(); return showClash(td); }
      openEditor(S.labById.get(td.dataset.lab));
    }));
    $('ls-main').querySelectorAll('[data-events]').forEach(td => td.addEventListener('click', () => editWeekEvents(td.dataset.events)));
    $('ls-main').querySelectorAll('[data-person]').forEach(el => el.addEventListener('click', e => {
      e.stopPropagation();                       // the name filters; the rest of the cell still opens the lab
      $('ls-f-person').value = el.dataset.person;
      if (S.tab.kind !== 'master') S.tab = { kind: 'master' };
      render();
      $('ls-main').scrollTop = 0;
    }));
    $('ls-main').querySelectorAll('[data-clear-person]').forEach(b => b.addEventListener('click', () => { $('ls-f-person').value = ''; render(); }));
    $('ls-main').querySelectorAll('[data-notes]').forEach(td => td.addEventListener('click', e => { e.stopPropagation(); editLabNotes(S.labById.get(td.dataset.notes)); }));
    $('ls-main').querySelectorAll('[data-add]').forEach(td => td.addEventListener('dblclick', () => {
      if (S.readOnly) return;
      const [g, week, row] = td.dataset.add.split('|');
      openEditor(null, { day_group: g, date: addDays(week, GROUP[g].offset), sheet_row: Number(row) });
    }));
  }

  // ── Courses and Coordinators tab ──────────────────────────────────────
  function renderCourses() {
    const rows = S.courses.map(c => {
      const cs = S.coord.filter(x => x.course_code === c.code).sort((a, b) => a.position - b.position);
      return `<tr><td>${esc(c.dept)} ${esc(c.code)}</td><td>${esc(c.name)}</td>
        <td><div class="ls-inline">${cs.map(x => `<span class="ls-chip">${esc(personShort(x.person_id))}<button title="Remove" data-uncoord="${c.code}|${x.person_id}">×</button></span>`).join('')}
          <input class="ls-input" list="ls-people-list" placeholder="Add coordinator" data-addcoord="${c.code}" style="width:150px"></div></td>
        <td><input class="ls-input" value="${esc(c.coordinators_note || '')}" data-note="${c.code}" placeholder="e.g. (new Ricard)" style="width:150px"></td></tr>`;
    }).join('');
    $('ls-main').innerHTML = `<div class="ls-sheet-title">Courses and Coordinators</div>
      <div class="ls-table-wrap"><table class="ls-table"><thead><tr><th>Course</th><th>Name</th><th>Coordinators</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    $('ls-main').querySelectorAll('[data-uncoord]').forEach(b => b.onclick = async () => {
      const [code, pid] = b.dataset.uncoord.split('|');
      await run(sb.from('course_coordinators').delete().eq('course_code', code).eq('person_id', pid), 'Coordinator removed');
    });
    $('ls-main').querySelectorAll('[data-addcoord]').forEach(inp => inp.onchange = async () => {
      const pid = await personIdFor(inp.value.trim(), 'faculty'); if (!pid) return;
      const pos = S.coord.filter(x => x.course_code === inp.dataset.addcoord).length;
      await run(sb.from('course_coordinators').insert({ course_code: inp.dataset.addcoord, person_id: pid, position: pos }), 'Coordinator added');
    });
    $('ls-main').querySelectorAll('[data-note]').forEach(inp => inp.onchange = () =>
      run(sb.from('courses').update({ coordinators_note: inp.value.trim() || null }).eq('code', inp.dataset.note), 'Note saved'));
  }

  // ── Year tabs ─────────────────────────────────────────────────────────
  function renderYearSchedule(year, tab) {
    const labs = S.labs.filter(tab.match).filter(l => !l.style.spansDay && (!filtersActive() || labMatches(l)))
      .sort((a, b) => a.date.localeCompare(b.date) || a.sheet_row - b.sheet_row);
    const byDate = new Map(); labs.forEach(l => byDate.set(l.date, [...(byDate.get(l.date) || []), l]));
    let html = '';
    for (const [date, ls] of byDate) {
      const slots = [...new Map(ls.flatMap(l => l.blocks.length ? l.blocks.map(b => [`${b.start_time}|${b.end_time}`, { a: b.start_time, b: b.end_time }])
        : (l.style.masterTimes || []).map(t => [`${t.start}:00|${t.end}:00`, { a: t.start, b: t.end }]))).values()].sort((x, y) => String(x.a).localeCompare(String(y.a)));
      html += `<tr class="ls-week-sep"><td></td><td></td><td></td>${slots.map(s => `<th>${esc(slotText(s.a, s.b))}</th>`).join('')}<th>Notes</th></tr>`;
      ls.forEach((l, i) => {
        const cells = slots.map(s => {
          const hits = l.blocks.filter(b => b.start_time === s.a && b.end_time === s.b);
          const fromSheet = !l.blocks.length && (l.style.masterTimes || []).some(t => `${t.start}` === String(s.a));
          return `<td class="ls-cell">${hits.length ? esc(hits.map(b => b.group ? (/^[A-Z]{1,2}$/.test(b.group) ? `Group${b.group.length > 1 ? 's' : ''} ${b.group}` : b.group) : '').filter(Boolean).join(' / ')) : fromSheet ? '<span class="ls-empty">(sheet)</span>' : ''}</td>`;
        }).join('');
        // Space and animals come from the lab (edit them in the lab); the note itself is edited right here.
        const linked = [
          l.clash.space.length ? `<span class="ls-clash-text" title="Space conflict: see it on the Lab Schedule">${spaceHtml(l)} ⚠</span>` : spaceHtml(l),
          l.clash.resources.length ? `<span class="ls-clash-text" title="Not enough available: see the Lab Schedule">${resourcesHtml(l)} ⚠</span>` : resourcesHtml(l),
        ].filter(Boolean).join('\n');
        html += `<tr>${i === 0 ? `<td class="ls-date" rowspan="${ls.length}">${esc(fmtDate(date))}</td>` : ''}<td class="ls-lab ls-click" data-lab="${l.id}"${styleAttr(l.style.cells?.lab)}>${esc(l.topic)}</td>
          ${(() => {
            const field = l.clash.instructors.length ? 'instructors' : l.clash.tech.length ? 'tech' : null;
            return field ? `<td class="ls-cell ls-clash" data-lab="${l.id}" data-clash="${l.id}|${field}" title="Conflict: click to see where">${instructorsHtml(l)}</td>`
              : `<td class="ls-cell">${instructorsHtml(l)}</td>`;
          })()}${cells}<td class="ls-cell ls-editable" data-notes="${l.id}" title="Click to edit the note">${linked}${linked ? '\n' : ''}${l.notes ? `<i>${esc(l.notes)}</i>` : '<span class="ls-add-hint"></span>'}</td></tr>`;
      });
    }
    $('ls-main').innerHTML = `<div class="ls-sheet-title">${esc(tab.title || tab.name)}</div>
      <div class="ls-sheet-wrap"><table class="ls-sheet"><thead><tr><th>Date</th><th>Lab</th><th>Instructor</th><th colspan="99">Time/ Group</th></tr></thead>
      <tbody>${html || '<tr><td colspan="5" class="ls-empty">No labs.</td></tr>'}</tbody></table></div>`;
    wireLabCells();
  }

  const cohortFor = year => S.cohorts.find(c => c.year_level === year);
  const studentName = id => { const s = S.students.find(x => x.id === id); return s ? `${s.first_name} ${s.last_name}` : '?'; };
  function groupsOf(year, setName) {
    const co = cohortFor(year); if (!co) return null;
    const set = S.groupSets.find(g => g.cohort_id === co.id && g.name === setName); if (!set) return null;
    return S.groups.filter(g => g.group_set_id === set.id).sort((a, b) => a.position - b.position)
      .map(g => ({ ...g, members: S.members.filter(m => m.student_group_id === g.id).sort((a, b) => a.position - b.position).map(m => m.student_id) }));
  }
  function renderGroups(year, tab, withMarks) {
    const groups = groupsOf(year, tab.set);
    if (!groups) { $('ls-main').innerHTML = `<p class="ls-message">No "${esc(tab.set)}" sheet was imported for Year ${year}.</p>`; return; }
    const co = cohortFor(year);
    const n = Math.max(...groups.map(g => g.members.length));
    const head = groups.map(g => `<th${withMarks ? ' colspan="2"' : ''}>${esc(g.label)}${g.time_pattern ? `<div class="ls-empty">${esc(g.time_pattern)}</div>` : ''}</th>`).join('');
    const sub = withMarks ? `<tr>${groups.map(() => '<th>Name</th><th>Assessment Mark</th>').join('')}</tr>` : '';
    const edit = !S.readOnly;
    const nameCell = (g, sid) => !sid ? '' : edit
      ? `<span class="ls-member">${esc(studentName(sid))}<button class="ls-member-x" data-unmember="${sid}|${g.id}" title="Remove from ${esc(g.label)} (they stay on the class list)" aria-label="Remove">${ICONS.x}</button></span>`
      : esc(studentName(sid));
    let rows = '';
    for (let i = 0; i < n; i++) rows += `<tr>${groups.map(g => `<td>${nameCell(g, g.members[i])}</td>${withMarks ? '<td></td>' : ''}`).join('')}</tr>`;
    $('ls-main').innerHTML = `<div class="ls-title-row"><div class="ls-sheet-title">${esc(tab.name)} · Class of ${co.class_of}</div>
      ${edit ? `<button class="ls-btn ls-primary" id="ls-add-student">${ICONS.plus}Add student</button>` : ''}</div>
      <div class="ls-table-wrap"><table class="ls-table"><thead><tr>${head}</tr>${sub}</thead><tbody>${rows}</tbody></table></div>`;
    if ($('ls-add-student')) $('ls-add-student').onclick = () => addToGroupDialog(co, groups);
    $('ls-main').querySelectorAll('[data-unmember]').forEach(b => b.onclick = async () => {
      const [sid, gid] = b.dataset.unmember.split('|');
      const g = groups.find(x => x.id === gid);
      if (!confirm(`Remove ${studentName(sid)} from ${g.label}? They stay on the Class of ${co.class_of} list.`)) return;
      await run(sb.from('student_group_members').delete().eq('student_id', sid).eq('student_group_id', gid), `${studentName(sid)} removed from ${g.label}`);
    });
  }
  function renderAZ(year) {
    const co = cohortFor(year); if (!co) { $('ls-main').innerHTML = '<p class="ls-message">No class list imported.</p>'; return; }
    const sets = S.groupSets.filter(g => g.cohort_id === co.id);
    const groupOf = (sid, set) => S.groups.filter(g => g.group_set_id === set.id).find(g => S.members.some(m => m.student_group_id === g.id && m.student_id === sid))?.label || '';
    const rows = S.students.filter(s => s.cohort_id === co.id).sort((a, b) => a.last_name.localeCompare(b.last_name) || a.first_name.localeCompare(b.first_name))
      .map(s => `<tr><td>${esc(`${s.first_name} ${s.last_name}`)}</td>${sets.map(set => `<td>${esc(groupOf(s.id, set))}</td>`).join('')}</tr>`).join('');
    $('ls-main').innerHTML = `<div class="ls-sheet-title">Year ${year} Labs - Student Groups Alphabetical</div>
      <div class="ls-table-wrap"><table class="ls-table"><thead><tr><th>Name</th>${sets.map(s => `<th>${esc(s.name.replace(/ of \d+$/, ''))}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  function renderStudents(year, tab) {
    const co = cohortFor(year); if (!co) { $('ls-main').innerHTML = '<p class="ls-message">No class list imported.</p>'; return; }
    const rows = S.students.filter(s => s.cohort_id === co.id).sort((a, b) => a.last_name.localeCompare(b.last_name))
      .map(s => `<tr${S.readOnly ? '' : ` class="ls-editable-row" data-student="${s.id}" title="Click to edit or remove"`}><td>${esc(s.first_name)}</td><td>${esc(s.last_name)}</td><td>${esc(s.email || '')}</td></tr>`).join('');
    $('ls-main').innerHTML = `<div class="ls-title-row"><div class="ls-sheet-title">${esc(tab.name)} · Class of ${co.class_of}</div>
      ${S.readOnly ? '' : `<button class="ls-btn ls-primary" id="ls-add-student">${ICONS.plus}Add student</button>`}</div>
      <p class="ls-note">Year ${year} Class of ${co.class_of} · Academic year: 2026-2027 · No. of students: ${co.class_size ?? '—'}${co.mailing_list ? ` · Mailman list: ${esc(co.mailing_list)}` : ''}</p>
      <div class="ls-table-wrap"><table class="ls-table"><thead><tr><th>First name</th><th>Last name</th><th>email</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    if ($('ls-add-student')) $('ls-add-student').onclick = () => studentDialog(co, null);
    $('ls-main').querySelectorAll('[data-student]').forEach(tr => tr.onclick = () => studentDialog(co, S.students.find(x => x.id === tr.dataset.student)));
  }

  // ── Adding, moving and removing students ──────────────────────────────
  // A student is stored once, on their year's class list; a group sheet only points at them.
  function formDialog({ title, sub = '', body, saveLabel = 'Save', danger = '', onSave, onDanger, wire }) {
    $('ls-modal').innerHTML = `<div class="ls-dialog" role="dialog" aria-modal="true" style="width:min(520px,100%)">
      <header><div><h2>${esc(title)}</h2><p class="ls-dialog-sub">${esc(sub)}</p></div>
        <button class="ls-btn ls-ghost ls-icon-btn" id="f-close" title="Close" aria-label="Close">${ICONS.x}</button></header>
      <div class="ls-body">${body}</div>
      <footer><div>${danger ? `<button class="ls-btn ls-danger" id="f-danger">${esc(danger)}</button>` : ''}</div>
        <div class="ls-inline"><span class="ls-status" id="f-status"></span><button class="ls-btn" id="f-cancel">Cancel</button><button class="ls-btn ls-primary" id="f-save">${esc(saveLabel)}</button></div></footer></div>`;
    $('ls-modal').hidden = false;
    const close = () => { $('ls-modal').hidden = true; $('ls-modal').innerHTML = ''; };
    $('f-close').onclick = close; $('f-cancel').onclick = close;
    const busy = async fn => {
      const st = $('f-status'); st.className = 'ls-status'; st.textContent = 'Saving…';
      try { if (await fn()) close(); else st.textContent = ''; } catch (err) { st.className = 'ls-status error'; st.textContent = err.message; }
    };
    $('f-save').onclick = () => busy(onSave);
    if (danger) $('f-danger').onclick = () => busy(onDanger);
    if (wire) wire();
    $('ls-modal').querySelector('input')?.focus();
  }
  const fullName = s => `${s.first_name} ${s.last_name}`;
  const nameKey = t => t.trim().replace(/\s+/g, ' ').toLowerCase();
  // "Mary Ann Smith" → first "Mary Ann", last "Smith" (fixable in the form before saving).
  const splitName = t => { const w = t.trim().split(/\s+/); return w.length < 2 ? [w[0] || '', ''] : [w.slice(0, -1).join(' '), w[w.length - 1]]; };
  const friendly = (error, co, name) => (error.code === '23505' ? `${name} is already on the Class of ${co.class_of} list.` : error.message);
  async function insertStudent(co, first, last, email) {
    if (!first || !last) throw new Error('A first and a last name are both needed');
    const { data, error } = await sb.from('students').insert({ cohort_id: co.id, first_name: first, last_name: last, email: email || null }).select().single();
    if (error) throw new Error(friendly(error, co, `${first} ${last}`));
    return data;
  }

  function addToGroupDialog(co, groups) {
    const set = S.groupSets.find(x => x.id === groups[0].group_set_id);
    const chosen = () => groups.find(g => g.id === $('f-group').value);
    const classList = S.students.filter(s => s.cohort_id === co.id).sort((a, b) => a.last_name.localeCompare(b.last_name));
    const groupOfStudent = sid => groups.find(g => g.members.includes(sid));
    formDialog({
      title: 'Add a student', sub: `${set?.name || ''} · Class of ${co.class_of}`, saveLabel: 'Add to group',
      body: `<div class="ls-grid2"><label class="ls-field" style="grid-column:1/-1"><span>Student</span><input id="f-name" list="f-names" autocomplete="off" placeholder="Start typing a name from the class list"></label>
        <label class="ls-field" style="grid-column:1/-1"><span>Group</span><select id="f-group">${groups.map(g => `<option value="${g.id}">${esc(g.label)}${g.time_pattern ? ` (${esc(g.time_pattern)})` : ''}</option>`).join('')}</select></label></div>
        <datalist id="f-names">${classList.map(s => `<option value="${esc(fullName(s))}">${esc(groupOfStudent(s.id)?.label || 'Not in a group yet')}</option>`).join('')}</datalist>
        <p class="ls-hint" id="f-hint">Pick someone from the Class of ${co.class_of} list, or type a new name to add them to it.</p>
        <div class="ls-grid2" id="f-new" hidden>
          <label class="ls-field"><span>First name</span><input id="f-first"></label>
          <label class="ls-field"><span>Last name</span><input id="f-last"></label>
          <label class="ls-field" style="grid-column:1/-1"><span>Email <small>(optional)</small></span><input id="f-email" type="email" placeholder="name@ucalgary.ca"></label>
        </div>`,
      wire: () => {
        const match = () => classList.find(s => nameKey(fullName(s)) === nameKey($('f-name').value));
        $('f-name').addEventListener('change', () => {
          // Picking someone who is already in a group starts the picker on another group.
          const s = match(), now = s && groupOfStudent(s.id);
          if (now && now.id === $('f-group').value) { const other = groups.find(g => g.id !== now.id); if (other) $('f-group').value = other.id; }
          $('f-name').oninput();
        });
        $('f-name').oninput = $('f-group').onchange = () => {
          const group = chosen();
          const typed = $('f-name').value.trim(), s = match(), hint = $('f-hint');
          $('f-new').hidden = !typed || !!s;
          hint.className = 'ls-hint';
          if (!typed) hint.textContent = `Pick someone from the Class of ${co.class_of} list, or type a new name to add them to it.`;
          else if (s) {
            const now = groupOfStudent(s.id);
            hint.textContent = !now ? `On the class list, not in a group yet.` : now.id === group.id ? `Already in ${group.label}.` : `Now in ${now.label}: adding moves them to ${group.label}.`;
            if (now && now.id !== group.id) hint.className = 'ls-hint ls-hint-warn';
          } else {
            const [f, l] = splitName(typed); $('f-first').value = f; $('f-last').value = l;
            hint.textContent = `Not on the Class of ${co.class_of} list yet: they'll be added to it, then to ${group.label}. Check the first and last name.`;
          }
        };
      },
      onSave: async () => {
        if (!$('f-name').value.trim()) throw new Error('Type or pick a name');
        const group = chosen();
        let student = match(), moveFrom = null;
        function match() { return classList.find(s => nameKey(fullName(s)) === nameKey($('f-name').value)); }
        if (student) {
          const now = groupOfStudent(student.id);
          if (now?.id === group.id) throw new Error(`${fullName(student)} is already in ${group.label}`);
          if (now && !confirm(`Move ${fullName(student)} from ${now.label} to ${group.label}?`)) return false;
          moveFrom = now;
        } else {
          student = await insertStudent(co, $('f-first').value.trim(), $('f-last').value.trim(), $('f-email').value.trim());
        }
        if (moveFrom) {
          const { error } = await sb.from('student_group_members').delete().eq('student_id', student.id).eq('student_group_id', moveFrom.id);
          if (error) throw new Error(error.message);
        }
        const position = Math.max(-1, ...S.members.filter(m => m.student_group_id === group.id).map(m => m.position)) + 1;
        const { error } = await sb.from('student_group_members').insert({ student_id: student.id, student_group_id: group.id, position });
        if (error) throw new Error(error.message);
        toast(moveFrom ? `${fullName(student)} moved to ${group.label}` : `${fullName(student)} added to ${group.label}`);
        await refresh();
        return true;
      },
    });
  }

  function studentDialog(co, student) {
    const inGroups = student ? S.members.filter(m => m.student_id === student.id).map(m => S.groups.find(g => g.id === m.student_group_id)).filter(Boolean)
      .map(g => `${g.label} (${S.groupSets.find(x => x.id === g.group_set_id)?.name || ''})`) : [];
    formDialog({
      title: student ? 'Edit student' : 'Add a student', sub: `Class of ${co.class_of}`, saveLabel: student ? 'Save changes' : 'Add student',
      danger: student ? 'Remove from class list' : '',
      body: `<div class="ls-grid2">
          <label class="ls-field"><span>First name</span><input id="f-first" value="${esc(student?.first_name || '')}"></label>
          <label class="ls-field"><span>Last name</span><input id="f-last" value="${esc(student?.last_name || '')}"></label>
          <label class="ls-field" style="grid-column:1/-1"><span>Email <small>(optional)</small></span><input id="f-email" type="email" value="${esc(student?.email || '')}" placeholder="name@ucalgary.ca"></label>
        </div>
        <p class="ls-hint">${student ? (inGroups.length ? `In ${esc(inGroups.join(', '))}. A change here shows on every group sheet.` : 'Not in any group yet. Add them from a group sheet.') : 'To put them in a group, use “Add student” on that group sheet.'}</p>`,
      onSave: async () => {
        const first = $('f-first').value.trim(), last = $('f-last').value.trim(), email = $('f-email').value.trim();
        if (!student) { await insertStudent(co, first, last, email); toast(`${first} ${last} added to the Class of ${co.class_of} list`); await refresh(); return true; }
        if (!first || !last) throw new Error('A first and a last name are both needed');
        const { error } = await sb.from('students').update({ first_name: first, last_name: last, email: email || null }).eq('id', student.id);
        if (error) throw new Error(friendly(error, co, `${first} ${last}`));
        toast('Saved'); await refresh(); return true;
      },
      onDanger: async () => {
        if (!confirm(`Remove ${fullName(student)} from the Class of ${co.class_of} list${inGroups.length ? ` and from ${inGroups.length} group sheet${inGroups.length > 1 ? 's' : ''}` : ''}?`)) return false;
        const { error } = await sb.from('students').delete().eq('id', student.id);
        if (error) throw new Error(error.message);
        toast(`${fullName(student)} removed`); await refresh(); return true;
      },
    });
  }

  // ── Not yet linked, Conflicts, History ────────────────────────────────
  function renderUnlinked() {
    const rows = S.unlinked.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start_time).localeCompare(String(b.start_time)));
    const body = rows.map(r => {
      const sameDay = S.labs.filter(l => l.date === r.date);
      return `<tr><td>${esc(r.date)}</td><td>${esc(r.course)}</td><td>${esc(r.topic)}</td><td>${esc(slotText(r.start_time, r.end_time))}</td><td>${esc(r.group || '')}</td><td>${esc(r.primary_instructor || '')}</td>
        <td><div class="ls-inline"><select class="ls-select" data-attach-pick="${esc(r.id)}"><option value="">Attach to a lab on this day…</option>${sameDay.map(l => `<option value="${l.id}">${esc(l.topic)}</option>`).join('')}</select>
        <button class="ls-btn" data-attach="${esc(r.id)}">Attach</button><button class="ls-btn" data-newfrom="${esc(r.id)}">New lab from row</button></div></td></tr>`;
    }).join('');
    $('ls-main').innerHTML = `<div class="ls-sheet-title">Timetable lab rows not yet linked (${rows.length})</div>
      <p class="ls-note">These LAB rows are in the timetable but not attached to any lab here: for example rows the admin added, or labs the Spy Hill sheet doesn't list. Attaching doesn't change the row; it just becomes one of that lab's time blocks.</p>
      <div class="ls-table-wrap"><table class="ls-table"><thead><tr><th>Date</th><th>Course</th><th>Topic</th><th>Time</th><th>Group</th><th>Instructor</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`;
    $('ls-main').querySelectorAll('[data-attach]').forEach(b => b.onclick = async () => {
      const labId = [...$('ls-main').querySelectorAll('[data-attach-pick]')].find(s => s.dataset.attachPick === b.dataset.attach).value;
      if (!labId) return toast('Pick a lab first', true);
      const lab = S.labById.get(labId);
      await saveLab({ ...payloadFromLab(lab), link_only: true, blocks: [{ session_id: b.dataset.attach }] }, 'Row attached');
    });
    $('ls-main').querySelectorAll('[data-newfrom]').forEach(b => b.onclick = async () => {
      const r = S.unlinked.find(x => x.id === b.dataset.newfrom);
      const dow = (new Date(`${r.date}T12:00:00Z`).getUTCDay() + 6) % 7;
      const g = (GROUPS.find(x => x.offset === dow && x.key.startsWith('y1')) || GROUPS.find(x => x.offset === dow) || GROUPS[0]).key;
      const used = S.labs.filter(l => l.date === r.date && l.day_group === g).reduce((m, l) => Math.max(m, l.sheet_row + l.row_span), 0);
      await saveLab({ date: r.date, day_group: g, sheet_row: used, row_span: 2, course_code: r.course, topic: r.topic, style: {},
        staff: [], spaces: [], resources: [], link_only: true, blocks: [{ session_id: r.id }] }, 'Lab created from the timetable row');
    });
  }
  async function renderHistory() {
    $('ls-main').innerHTML = '<p class="ls-message">Loading history…</p>';
    const { data, error } = await sb.from('clinical_changes').select('*').order('at', { ascending: false }).limit(300);
    if (error) { $('ls-main').innerHTML = `<p class="ls-message">${esc(error.message)}</p>`; return; }
    const what = c => {
      if (c.action !== 'update') return '';
      const b = c.before || {}, a = c.after || {};
      return Object.keys(a).filter(k => !['updated_at'].includes(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]))
        .map(k => `${k}: ${short(b[k])} → ${short(a[k])}`).join('\n');
    };
    const short = v => { const s = typeof v === 'object' ? JSON.stringify(v) : String(v ?? ''); return s.length > 60 ? `${s.slice(0, 57)}…` : s; };
    const rows = data.map(c => `<tr><td>${esc(new Date(c.at).toLocaleString('en-CA'))}</td><td>${esc(c.by_email || '')}</td><td>${esc(c.table_name)}</td><td>${esc(c.action)}</td>
      <td>${c.clinical_session_id && S.labById.get(c.clinical_session_id) ? `<a href="#" data-goto="${c.clinical_session_id}">${esc(S.labById.get(c.clinical_session_id).topic)}</a>` : ''}</td><td>${esc(what(c))}</td></tr>`).join('');
    if (!data.length) {
      $('ls-main').innerHTML = `<div class="ls-sheet-title">Change history</div>
        <p class="ls-message">No changes yet. From now on, every change to the lab schedule is listed here: who made it, when, and what changed.</p>`;
      return;
    }
    $('ls-main').innerHTML = `<div class="ls-sheet-title">Change history (latest 300)</div>
      <p class="ls-note">Every change to the lab schedule, its people, spaces and resources, and to the timetable rows linked to a lab — whoever made it (Melanie here, or the admin / an approved swap in the timetable).</p>
      <div class="ls-table-wrap"><table class="ls-table"><thead><tr><th>When</th><th>Who</th><th>Table</th><th>Action</th><th>Lab</th><th>What changed</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    $('ls-main').querySelectorAll('[data-goto]').forEach(a => a.onclick = e => { e.preventDefault(); openEditor(S.labById.get(a.dataset.goto)); });
  }

  // ── Tabs ──────────────────────────────────────────────────────────────
  function renderTabs() {
    const t = S.tab, flagged = S.labs.filter(l => l.needs_review).length;
    const btn = (id, label, active, extra = '') => `<button class="ls-tab${active ? ' active' : ''}" data-tab="${id}">${label}${extra}</button>`;
    $('ls-tabs').innerHTML = btn('master', 'Lab Schedule', t.kind === 'master', flagged ? `<span class="ls-badge" title="Changed in the timetable since you last saved">${flagged}</span>` : '')
      + btn('courses', 'Courses and Coordinators', t.kind === 'courses')
      + [1, 2, 3].map(y => btn(`year${y}`, `Year ${y} ▾`, t.year === y, t.year === y ? ` · ${esc(t.name)}` : '')).join('')
      + btn('unlinked', 'Not yet linked', t.kind === 'unlinked', S.unlinked.length ? `<span class="ls-badge">${S.unlinked.length}</span>` : '')
      + btn('history', 'History', t.kind === 'history');
    $('ls-tabs').querySelectorAll('[data-tab]').forEach(b => b.onclick = () => {
      const id = b.dataset.tab;
      if (id.startsWith('year')) return yearMenu(Number(id.slice(4)), b);
      S.tab = { kind: id }; render();
    });
  }
  function yearMenu(year, anchor) {
    closePops();
    const pop = document.createElement('div'); pop.className = 'ls-tab-pop';
    pop.innerHTML = YEAR_TABS[year].map((t, i) => `<button data-i="${i}">${esc(t.name)}</button>`).join('');
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.min(r.left, window.innerWidth - 240)}px`; pop.style.bottom = `${window.innerHeight - r.top + 4}px`;
    pop.querySelectorAll('button').forEach(b => b.onclick = () => { S.tab = { ...YEAR_TABS[year][b.dataset.i], year }; closePops(); render(); });
    setTimeout(() => document.addEventListener('click', closePops, { once: true }), 0);
  }
  const closePops = () => document.querySelectorAll('.ls-tab-pop').forEach(p => p.remove());

  function render() {
    renderTabs();
    const t = S.tab;
    // The week controls belong to the Lab Schedule; the filters also narrow the year schedules. Other tabs get neither.
    $('ls-toolbar').classList.toggle('ls-on-master', t.kind === 'master');
    $('ls-toolbar').classList.toggle('ls-no-filters', !['master', 'schedule'].includes(t.kind));
    if (t.kind === 'master') return renderMaster();
    if (t.kind === 'courses') return renderCourses();
    if (t.kind === 'unlinked') return renderUnlinked();
    if (t.kind === 'history') return renderHistory();
    if (t.kind === 'schedule') return renderYearSchedule(t.year, t);
    if (['groups', 'assessment', 'az', 'students'].includes(t.kind) && !S.students.length) {
      $('ls-main').innerHTML = `<div class="ls-sheet-title">${esc(t.name)}</div><div class="ls-message ls-empty-card"><b>Student names and emails are hidden.</b>
        They're shown only to the Clinical Scheduler (and the admin, view only) when signed in.
        ${S.user ? '' : '<a class="ls-btn ls-primary" href="index.html">Sign in on the timetable</a>'}</div>`;
      return;
    }
    if (t.kind === 'groups') return renderGroups(t.year, t, false);
    if (t.kind === 'assessment') return renderGroups(t.year, t, true);
    if (t.kind === 'az') return renderAZ(t.year);
    if (t.kind === 'students') return renderStudents(t.year, t);
  }

  // ── Saving ────────────────────────────────────────────────────────────
  async function run(promise, okMsg) {
    const { error } = await promise;
    if (error) { toast(error.message, true); return false; }
    toast(okMsg); await refresh(); return true;
  }
  async function refresh() { await load(); render(); }
  async function saveLab(payload, okMsg) {
    const { data, error } = await sb.rpc('save_clinical_session', { p: payload });
    if (error) { toast(error.message, true); return null; }
    toast(okMsg); await refresh(); return data;
  }
  async function personIdFor(name, kind) {
    if (!name) return null;
    const found = [...S.people.values()].find(p => p.name.toLowerCase() === name.toLowerCase() || (p.short_name || '').toLowerCase() === name.toLowerCase());
    if (found) return found.id;
    if (!confirm(`"${name}" isn't in the people list yet. Add them as a new ${kind}?`)) return null;
    const { data, error } = await sb.from('people').insert({ name, short_name: name.split(' ').pop(), kind }).select().single();
    if (error) { toast(error.message, true); return null; }
    S.people.set(data.id, data); fillLists(); return data.id;
  }
  async function namedId(table, map, name, extra = {}) {
    if (!name) return null;
    const found = [...map.values()].find(x => x.name.toLowerCase() === name.toLowerCase());
    if (found) return found.id;
    const { data, error } = await sb.from(table).insert({ name, ...extra }).select().single();
    if (error) { toast(error.message, true); return null; }
    map.set(data.id, data); return data.id;
  }
  function payloadFromLab(l) {
    return { id: l.id, date: l.date, day_group: l.day_group, sheet_row: l.sheet_row, row_span: l.row_span, course_code: l.course_code,
      topic: l.topic, notes: l.notes, hours: l.hours, style: l.style, clear_review: false,
      staff: l.staff.map(s => ({ person_id: s.person_id, role: s.role, text_color: s.text_color })),
      spaces: l.spacesOf.map(s => ({ space_id: s.space_id, text_color: s.text_color })),
      resources: l.resourcesOf.map(r => ({ resource_id: r.resource_id, quantity: r.quantity, note: r.note, text_color: r.text_color })) };
  }

  // ── Conflict popup: what clashes, with what, and when ─────────────────
  const COLUMN_NAME = { space: 'Space', instructors: 'Instructor', tech: 'Tech (Intern)', resources: 'Animals/ Resources' };
  function describeClash(lab, c) {
    if (c.kind === 'missing') return { text: c.detail === 'No space' ? 'No space is assigned, but this lab is in the timetable.' : 'No instructor is assigned, but this lab is in the timetable.' };
    const otherId = c.cs_a === lab.id ? c.cs_b : c.cs_a, other = S.labById.get(otherId);
    const where = other ? `"${other.topic}"${other.course_code ? ` (${other.course_code})` : ''} in the ${GROUP[other.day_group]?.day || ''} column` : 'another lab';
    const when = slotText(c.from_time, c.to_time);
    const what = c.kind === 'space' ? `${c.detail} is also booked ${when} by ${where}.`
      : c.kind === 'person' ? `${c.detail} is also assigned ${when} to ${where}.`
      : `${c.detail.split(':')[0]} is also needed ${when} by ${where}: ${c.detail.split(': ')[1] || ''}.`;
    return { text: what, otherId };
  }
  function closeClash() { document.querySelectorAll('.ls-pop').forEach(p => p.remove()); }
  function showClash(td) {
    closeClash();
    const [labId, field] = td.dataset.clash.split('|');
    const lab = S.labById.get(labId);
    const items = (lab.clash[field] || []).map(c => describeClash(lab, c));
    const pop = document.createElement('div');
    pop.className = 'ls-pop';
    pop.innerHTML = `<div class="ls-pop-head">⚠ ${esc(COLUMN_NAME[field])} conflict · ${esc(fmtDate(lab.date))}</div>
      ${items.map((it, i) => `<div class="ls-pop-item">${esc(it.text)}${it.otherId ? ` <button class="ls-btn" data-show="${it.otherId}" data-i="${i}">Show it</button>` : ''}</div>`).join('')}
      <div class="ls-pop-foot"><button class="ls-btn" data-edit>Edit this lab</button><button class="ls-btn" data-close>Close</button></div>`;
    document.body.appendChild(pop);
    const r = td.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 340))}px`;
    pop.style.top = `${Math.min(r.bottom + 4, window.innerHeight - pop.offsetHeight - 8)}px`;
    pop.querySelector('[data-close]').onclick = closeClash;
    pop.querySelector('[data-edit]').onclick = () => { closeClash(); openEditor(lab); };
    pop.querySelectorAll('[data-show]').forEach(b => b.onclick = () => { closeClash(); flashLab(b.dataset.show); });
    setTimeout(() => document.addEventListener('click', function off(e) { if (!pop.contains(e.target)) { closeClash(); document.removeEventListener('click', off); } }), 0);
  }
  // Scroll to the other lab and make its cells blink; switch week if needed.
  function flashLab(id) {
    let cells = $('ls-main').querySelectorAll(`[data-lab="${id}"]`);
    if (!cells.length) {
      const other = S.labById.get(id); if (!other) return;
      ['ls-f-year', 'ls-f-course', 'ls-f-person', 'ls-f-space', 'ls-f-resource', 'ls-f-text'].forEach(x => { $(x).value = ''; });
      $('ls-f-clash').checked = false;
      S.tab = { kind: 'master' }; S.week = weekOf(other.date); $('ls-week').value = S.week; render();
      cells = $('ls-main').querySelectorAll(`[data-lab="${id}"]`);
    }
    if (!cells.length) return;
    cells[0].scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'smooth' });
    cells.forEach(c => c.classList.add('ls-flash'));
    setTimeout(() => cells.forEach(c => c.classList.remove('ls-flash')), 2600);
  }

  // ── Small text editors: a week's events, a lab's note ─────────────────
  function textDialog(title, hint, value, onSave) {
    $('ls-modal').innerHTML = `<div class="ls-dialog" role="dialog" aria-modal="true" style="width:min(520px,100%)">
      <header><h2>${esc(title)}</h2><button class="ls-btn ls-ghost ls-icon-btn" id="t-close" title="Close" aria-label="Close">${ICONS.x}</button></header>
      <div class="ls-body">${hint ? `<p class="ls-note" style="margin:0">${hint}</p>` : ''}
        <label class="ls-field"><textarea id="t-text" rows="5">${esc(value)}</textarea></label></div>
      <footer><div></div><div class="ls-inline"><span class="ls-status" id="t-status"></span>
        <button class="ls-btn" id="t-cancel">Cancel</button><button class="ls-btn ls-primary" id="t-save">Save</button></div></footer></div>`;
    $('ls-modal').hidden = false;
    const close = () => { $('ls-modal').hidden = true; $('ls-modal').innerHTML = ''; };
    $('t-close').onclick = close; $('t-cancel').onclick = close;
    $('t-text').focus();
    $('t-save').onclick = async () => {
      $('t-status').textContent = 'Saving…';
      if (await onSave($('t-text').value.trim())) close(); else $('t-status').textContent = '';
    };
  }

  function editWeekEvents(weekStart) {
    if (S.readOnly) return;
    const evs = S.events.filter(e => e.week_start === weekStart).sort((a, b) => a.position - b.position);
    textDialog(`Other Weekly Events · week of ${fmtDay(weekStart)}`,
      'Rotations, events and anything else that week that affects the lab schedule. Leave empty to clear.',
      evs.map(e => e.text).join('\n'), async text => {
        const first = evs[0];
        let res;
        if (!text) res = first ? await sb.from('week_events').delete().eq('week_start', weekStart) : { error: null };
        else if (first && first.text === text) return true;
        else if (first) {
          // Edited text no longer lines up with the sheet's coloured pieces, so they're dropped.
          res = await sb.from('week_events').update({ text, style: {} }).eq('id', first.id);
          if (!res.error && evs.length > 1) res = await sb.from('week_events').delete().in('id', evs.slice(1).map(e => e.id));
        } else res = await sb.from('week_events').insert({ week_start: weekStart, text });
        if (res.error) { toast(res.error.message, true); return false; }
        toast('Weekly events saved'); await refresh(); return true;
      });
  }

  function editLabNotes(lab) {
    if (S.readOnly) return;
    textDialog(`Notes · ${lab.topic}`,
      `Notes and special requirements for this lab. Space and animals are edited in the lab itself (click the lab name).`,
      lab.notes || '', async notes => {
        if (notes === (lab.notes || '')) return true;
        // Only the note changes: no time blocks are sent, so the timetable rows are left as they are.
        const id = await saveLab({ ...payloadFromLab(lab), notes, sync_instructors: false }, 'Note saved');
        return !!id;
      });
  }

  // ── Editor ────────────────────────────────────────────────────────────
  const ROLES = [['primary', 'Instructor (lead)'], ['secondary', 'Instructor'], ['lead_tech', 'Tech (lead)'], ['tech', 'Tech'], ['intern', 'Intern']];
  function palette() {
    const set = new Set(['00B050', 'FF0000', '00B0F0']);
    S.labs.forEach(l => { l.staff.forEach(s => s.text_color && !s.text_color.startsWith('{') && set.add(s.text_color)); Object.values(l.style.cells || {}).forEach(c => { if (typeof c.color === 'string') set.add(c.color); if (typeof c.fill === 'string') set.add(c.fill); }); });
    return [...set];
  }
  // A readable name for a colour: the common sheet colours by name, the sheet's theme colours as "Sheet colour N".
  const COLOR_NAMES = { '00B050': 'Intern green', FF0000: 'Red', '00B0F0': 'Light blue', '000000': 'Black', FFFF00: 'Yellow', '7030A0': 'Purple' };
  function colorName(c) {
    if (typeof c === 'string' && c.startsWith('{')) {
      // A colour from the sheet's theme: name it by the colour it really is.
      let t = {}; try { t = JSON.parse(c); } catch { return 'Sheet colour'; }
      const hex = (css(c) || '').slice(1).toUpperCase();
      const base = COLOR_NAMES[(THEME[t.theme] || '').toUpperCase()] || `#${hex}`;
      return `${base}${t.tint ? (t.tint > 0 ? ' (lighter)' : ' (darker)') : ''} · sheet theme`;
    }
    return COLOR_NAMES[String(c).toUpperCase()] || `#${String(c).toUpperCase()}`;
  }
  const colorOption = (c, selected) => `<option value="${esc(c)}"${selected ? ' selected' : ''}${css(c) ? ` style="color:${css(c)}"` : ''}>■ ${esc(colorName(c))}</option>`;
  const colorSelect = (value, cls) => `<select class="${cls}"><option value="">Default</option>${palette().map(c => colorOption(c, c === value)).join('')}${value && !palette().includes(value) ? colorOption(value, true) : ''}</select>`;

  function openEditor(lab, seed = {}) {
    if (!lab && !seed.date) seed = { date: S.week, day_group: 'mon', sheet_row: 0 };
    const l = lab || { id: null, date: seed.date, day_group: seed.day_group, sheet_row: seed.sheet_row ?? 0, row_span: 2, course_code: '', topic: '', notes: '', hours: null,
      style: {}, staff: [], spacesOf: [], resourcesOf: [], blocks: [], conflicts: [] };
    const st = l.style || {};
    const kept = st.text || {};
    const staffRow = s => `<div class="ls-row ls-row-staff" data-kind="staff">
        <select class="r-role">${ROLES.map(([v, t]) => `<option value="${v}"${v === s.role ? ' selected' : ''}>${t}</option>`).join('')}</select>
        <input class="r-name" list="ls-people-list" value="${esc(s.person_id ? S.people.get(s.person_id)?.name || '' : '')}" placeholder="Name">
        ${colorSelect(s.text_color || '', 'r-color')}<button class="ls-x" title="Remove" aria-label="Remove">${ICONS.x}</button></div>`;
    const spaceRow = s => `<div class="ls-row ls-row-space" data-kind="space"><input class="r-name" list="ls-space-list" value="${esc(s.space_id ? S.spaces.get(s.space_id)?.name || '' : '')}" placeholder="Space">
        ${colorSelect(s.text_color || '', 'r-color')}<button class="ls-x" title="Remove" aria-label="Remove">${ICONS.x}</button></div>`;
    const resRow = r => `<div class="ls-row ls-row-res" data-kind="res"><input class="r-name" list="ls-resource-list" value="${esc(r.resource_id ? S.resources.get(r.resource_id)?.name || '' : '')}" placeholder="Animal / resource">
        <input class="r-qty" type="number" min="0" value="${r.quantity ?? ''}" placeholder="Qty"><input class="r-note" value="${esc(r.note || '')}" placeholder="Note">
        ${colorSelect(r.text_color || '', 'r-color')}<button class="ls-x" title="Remove" aria-label="Remove">${ICONS.x}</button></div>`;
    const blockRow = b => `<div class="ls-row ls-row-block" data-kind="block" data-sid="${esc(b.id || '')}">
        <input class="r-start" type="time" value="${(b.start_time || '').slice(0, 5)}"><input class="r-end" type="time" value="${(b.end_time || '').slice(0, 5)}">
        <input class="r-group" value="${esc(b.group || '')}" placeholder="Group (e.g. AB, Orange, 1)"><input class="r-room" value="${esc(b.room || '')}" placeholder="Room (timetable)">
        <button class="ls-x" title="Remove from the timetable" aria-label="Remove">${ICONS.x}</button></div>`;
    const keptBox = (field, label) => kept[field] ? `<div class="ls-kept" data-kept="${field}"><small><b>${label}</b> is kept exactly as written in the sheet (it doesn't fit a simple list). Edit the text, or clear it to show the list below instead.</small>
        <textarea class="k-text">${esc(kept[field].text)}</textarea></div>` : '';

    $('ls-modal').innerHTML = `<div class="ls-dialog" role="dialog" aria-modal="true">
      <header><div><h2>${lab ? 'Edit lab' : 'New lab'}</h2><p class="ls-dialog-sub">${esc([l.course_code ? (S.courses.find(c => c.code === l.course_code) ? `${S.courses.find(c => c.code === l.course_code).dept} ${l.course_code}` : l.course_code) : '', GROUP[l.day_group]?.day, l.date ? fmtDay(l.date) : ''].filter(Boolean).join(' · '))}</p></div>
        <button class="ls-btn ls-ghost ls-icon-btn" id="e-close" title="Close" aria-label="Close">${ICONS.x}</button></header>
      <div class="ls-body">
        ${l.needs_review ? `<div class="ls-review">⚑ ${esc(l.needs_review)}. Saving marks it reviewed.</div>` : ''}
        ${l.conflicts.length ? `<div class="ls-review">⚠ ${l.conflicts.map(c => esc(c.kind === 'missing' ? c.detail : `${c.kind}: ${c.detail} at ${slotText(c.from_time, c.to_time)} with "${S.labById.get(c.cs_a === l.id ? c.cs_b : c.cs_a)?.topic || ''}"`)).join('<br>')}</div>` : ''}
        <section class="ls-group"><h3>${ICONS.book}Basics</h3>
        <div class="ls-grid2">
          <label class="ls-field"><span>Date</span><input type="date" id="e-date" value="${l.date}" min="2026-08-24" max="2027-04-30"></label>
          <label class="ls-field"><span>Column (as in the sheet)</span><select id="e-group">${GROUPS.map(g => `<option value="${g.key}"${g.key === l.day_group ? ' selected' : ''}>${esc(g.day)}</option>`).join('')}</select></label>
          <label class="ls-field"><span>Course</span><select id="e-course"><option value="">—</option>${S.courses.map(c => `<option value="${c.code}"${c.code === l.course_code ? ' selected' : ''}>${esc(c.dept)} ${esc(c.code)} · ${esc(c.name)}</option>`).join('')}</select></label>
          <label class="ls-field"><span>Hours</span><input type="number" step="0.25" id="e-hours" value="${l.hours ?? ''}"></label>
        </div>
        <label class="ls-field" style="margin-top:12px"><span>Lab (topic) <small>— also the topic shown in the timetable</small></span><textarea id="e-topic">${esc(l.topic)}</textarea></label>
        </section>
        <div class="ls-group"><h3>${ICONS.clock}Time blocks <small class="ls-status">each block is a row in the timetable</small><button class="ls-btn" data-add="block">${ICONS.plus}Block</button></h3>
          ${keptBox('time', 'Time')}<div class="ls-rows" id="e-blocks">${l.blocks.map(blockRow).join('')}</div>
          ${!l.blocks.length && st.masterTimes?.length ? `<p class="ls-note">The sheet lists ${esc(st.masterTimes.map(t => slotText(t.start, t.end)).join(', '))} but no timetable rows are linked yet. <button class="ls-btn" id="e-fromsheet">Add these as blocks</button></p>` : ''}</div>
        <div class="ls-group"><h3>${ICONS.users}Instructors, technicians and interns<button class="ls-btn" data-add="staff">${ICONS.plus}Person</button></h3>
          ${keptBox('instructors', 'Instructor')}${keptBox('tech', 'Tech (Intern)')}<div class="ls-rows" id="e-staff">${l.staff.map(staffRow).join('')}</div></div>
        <div class="ls-grid2">
          <div class="ls-group"><h3>${ICONS.pin}Space<button class="ls-btn" data-add="space" title="Add a space">${ICONS.plus}</button></h3>${keptBox('space', 'Space')}<div class="ls-rows" id="e-spaces">${l.spacesOf.map(spaceRow).join('')}</div></div>
          <div class="ls-group"><h3>${ICONS.leaf}Animals / Resources<button class="ls-btn" data-add="res" title="Add an animal or resource">${ICONS.plus}</button></h3>${keptBox('resources', 'Animals/Resources')}<div class="ls-rows" id="e-res">${l.resourcesOf.map(resRow).join('')}</div></div>
        </div>
        <section class="ls-group"><h3>${ICONS.note}Notes and appearance</h3>
        <label class="ls-field"><span>Notes / special requirements</span><textarea id="e-notes">${esc(l.notes || '')}</textarea></label>
        <div class="ls-grid2" style="margin-top:12px">
          <label class="ls-field"><span>Lab cell text colour</span>${colorSelect(st.cells?.lab?.color && typeof st.cells.lab.color === 'string' ? st.cells.lab.color : '', 'e-labcolor')}</label>
          <label class="ls-field"><span>Lab cell fill</span>${colorSelect(st.cells?.lab?.fill && typeof st.cells.lab.fill === 'string' ? st.cells.lab.fill : '', 'e-labfill')}</label>
        </div>
        </section>
      </div>
      <footer><div>${lab ? `<button class="ls-btn ls-danger" id="e-delete">Delete lab</button>` : ''}</div>
        <div class="ls-inline"><span class="ls-status" id="e-status"></span><button class="ls-btn" id="e-cancel">Cancel</button><button class="ls-btn ls-primary" id="e-save">Save changes</button></div></footer>
    </div>`;
    $('ls-modal').hidden = false;
    const close = () => { $('ls-modal').hidden = true; $('ls-modal').innerHTML = ''; };
    $('e-close').onclick = close; $('e-cancel').onclick = close;
    if (S.readOnly) {
      // View only: show everything, change nothing.
      $('ls-modal').querySelector('header h2').textContent = 'View lab';
      $('ls-modal').querySelectorAll('input, select, textarea').forEach(el => { el.disabled = true; });
      $('ls-modal').querySelectorAll('[data-add], .ls-x, #e-save, #e-delete, #e-fromsheet').forEach(el => el.remove());
      $('e-cancel').textContent = 'Close';
      return;
    }
    const adders ={ block: () => blockRow({}), staff: () => staffRow({ role: 'secondary' }), space: () => spaceRow({}), res: () => resRow({}) };
    const targets = { block: 'e-blocks', staff: 'e-staff', space: 'e-spaces', res: 'e-res' };
    $('ls-modal').querySelectorAll('[data-add]').forEach(b => b.onclick = () => { $(targets[b.dataset.add]).insertAdjacentHTML('beforeend', adders[b.dataset.add]()); wireX(); });
    const wireX = () => $('ls-modal').querySelectorAll('.ls-row .ls-x').forEach(x => x.onclick = () => x.closest('.ls-row').remove());
    wireX();
    if ($('e-fromsheet')) $('e-fromsheet').onclick = () => { st.masterTimes.forEach(t => $('e-blocks').insertAdjacentHTML('beforeend', blockRow({ start_time: t.start, end_time: t.end }))); wireX(); $('e-fromsheet').closest('p').remove(); };
    if (lab) $('e-delete').onclick = async () => {
      if (!confirm(`Delete "${lab.topic}"? Its ${lab.blocks.length} time block(s) are removed from the timetable too.`)) return;
      const { error } = await sb.rpc('delete_clinical_session', { cs: lab.id });
      if (error) return toast(error.message, true);
      close(); toast('Lab deleted'); refresh();
    };
    $('e-save').onclick = async () => {
      const status = $('e-status');
      status.className = 'ls-status'; status.textContent = 'Saving…';
      try {
        const staff = [];
        for (const row of $('e-staff').querySelectorAll('.ls-row')) {
          const name = row.querySelector('.r-name').value.trim(); if (!name) continue;
          const role = row.querySelector('.r-role').value;
          const pid = await personIdFor(name, ['primary', 'secondary'].includes(role) ? 'faculty' : role === 'intern' ? 'intern' : 'technician');
          if (!pid) throw new Error(`"${name}" wasn't added`);
          staff.push({ person_id: pid, role, text_color: row.querySelector('.r-color').value || null });
        }
        const spaces = [];
        for (const row of $('e-spaces').querySelectorAll('.ls-row')) {
          const name = row.querySelector('.r-name').value.trim(); if (!name) continue;
          spaces.push({ space_id: await namedId('spaces', S.spaces, name), text_color: row.querySelector('.r-color').value || null });
        }
        const resources = [];
        for (const row of $('e-res').querySelectorAll('.ls-row')) {
          const name = row.querySelector('.r-name').value.trim(); if (!name) continue;
          resources.push({ resource_id: await namedId('resources', S.resources, name), quantity: row.querySelector('.r-qty').value || null,
            note: row.querySelector('.r-note').value.trim() || null, text_color: row.querySelector('.r-color').value || null });
        }
        const blocks = [...$('e-blocks').querySelectorAll('.ls-row')].map(row => ({
          ...(row.dataset.sid ? { session_id: row.dataset.sid } : {}),
          start_time: row.querySelector('.r-start').value, end_time: row.querySelector('.r-end').value,
          group: row.querySelector('.r-group').value.trim(), room: row.querySelector('.r-room').value.trim(),
        }));
        if (blocks.some(b => !b.start_time || !b.end_time)) throw new Error('Every time block needs a start and end time');
        if (blocks.some(b => b.end_time <= b.start_time)) throw new Error('A time block ends before it starts');
        const style = JSON.parse(JSON.stringify(st));
        style.cells = style.cells || {};
        style.cells.lab = { ...(style.cells.lab || {}), color: $('ls-modal').querySelector('.e-labcolor').value || undefined, fill: $('ls-modal').querySelector('.e-labfill').value || undefined };
        style.text = style.text || {};
        $('ls-modal').querySelectorAll('[data-kept]').forEach(box => {
          const f = box.dataset.kept, txt = box.querySelector('.k-text').value.trim();
          if (!txt) delete style.text[f];
          else if (txt !== style.text[f].text) style.text[f] = { text: txt };   // edited: the sheet's colours no longer line up
        });
        const removed = lab ? lab.blocks.filter(b => !blocks.some(x => x.session_id === b.id)).length : 0;
        if (removed && !confirm(`${removed} time block(s) will be removed from the timetable. Continue?`)) { status.textContent = ''; return; }
        const course = $('e-course').value;
        if (blocks.length && !course) throw new Error('Choose a course: the timetable needs one for each time block');
        const id = await saveLab({
          id: l.id, date: $('e-date').value, day_group: $('e-group').value, sheet_row: l.sheet_row, row_span: Math.max(l.row_span, 1),
          course_code: course, topic: $('e-topic').value.trim(), notes: $('e-notes').value.trim(), hours: $('e-hours').value,
          style, staff, spaces, resources, blocks, clear_review: true,
        }, lab ? 'Saved — the timetable shows the change' : 'Lab added');
        if (id) close(); else status.textContent = '';
      } catch (err) {
        status.className = 'ls-status error'; status.textContent = err.message;
      }
    };
  }

  // ── Toolbar ───────────────────────────────────────────────────────────
  let toastTimer;
  function toast(msg, isError) {
    const t = $('ls-toast'); t.textContent = msg; t.className = `ls-toast show${isError ? ' error' : ''}`;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = 'ls-toast'; }, isError ? 5000 : 2500);
  }
  function wireToolbar() {
    const step = d => { const i = S.weeks.findIndex(w => w.week_start === S.week); const n = S.weeks[i + d]; if (n) { S.week = n.week_start; $('ls-week').value = S.week; render(); } };
    $('ls-prev').onclick = () => step(-1); $('ls-next').onclick = () => step(1);
    $('ls-week').onchange = () => { S.week = $('ls-week').value; render(); };
    $('ls-allweeks').onchange = () => { S.allWeeks = $('ls-allweeks').checked; render(); };
    // Day dropdown: one column group, or all of them. (Phones show the week as cards, every day listed.)
    $('ls-day').innerHTML += GROUPS.map(g => `<option value="${g.key}">${esc(g.day)}</option>`).join('');
    $('ls-day').onchange = render;
    const filterLabel = open => { $('ls-filter-toggle').innerHTML = `${ICONS.sliders}<span>Filters</span>${open ? ICONS.up : ICONS.down}`; };
    filterLabel(false);
    $('ls-filter-toggle').onclick = () => {
      const open = $('ls-toolbar').classList.toggle('filters-open');
      $('ls-filter-toggle').setAttribute('aria-expanded', open);
      filterLabel(open);
    };
    // Crossing the phone width swaps between the sheet and the cards.
    if (PHONE.addEventListener) PHONE.addEventListener('change', () => { if (!$('ls-toolbar').hidden && S.tab.kind === 'master') render(); });
    // Phones can't hover: tapping ⚑ / ⚠ shows the note in a small popup.
    $('ls-main').addEventListener('click', e => {
      const flag = e.target.closest('.ls-flag');
      if (!flag) return;
      e.stopPropagation(); e.preventDefault();
      closeClash();
      const pop = document.createElement('div');
      pop.className = 'ls-pop';
      pop.innerHTML = `<div class="ls-pop-item">${esc(flag.title || flag.dataset.note || '')}</div><div class="ls-pop-foot"><button class="ls-btn" data-close>Close</button></div>`;
      document.body.appendChild(pop);
      const r = flag.getBoundingClientRect();
      pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 340))}px`;
      pop.style.top = `${Math.min(r.bottom + 4, window.innerHeight - pop.offsetHeight - 8)}px`;
      pop.querySelector('[data-close]').onclick = closeClash;
      setTimeout(() => document.addEventListener('click', function off(ev) { if (!pop.contains(ev.target)) { closeClash(); document.removeEventListener('click', off); } }), 0);
    }, true);
    ['ls-f-year', 'ls-f-course', 'ls-f-space', 'ls-f-resource', 'ls-f-clash'].forEach(id => $(id).onchange = render);
    let t; ['ls-f-person', 'ls-f-text'].forEach(id => $(id).oninput = () => { clearTimeout(t); t = setTimeout(render, 250); });
    $('ls-f-clear').onclick = () => { ['ls-f-year', 'ls-f-course', 'ls-f-person', 'ls-f-space', 'ls-f-resource', 'ls-f-text'].forEach(id => { $(id).value = ''; }); $('ls-f-clash').checked = false; render(); };
    $('ls-add').onclick = () => openEditor(null, { date: S.week, day_group: 'mon', sheet_row: 0 });
    const darkIcon = () => { $('ls-dark').innerHTML = document.documentElement.classList.contains('dark') ? ICONS.sun : ICONS.moon; };
    darkIcon();
    $('ls-dark').onclick = () => {
      const on = !document.documentElement.classList.contains('dark');
      document.documentElement.classList.toggle('dark', on);
      darkIcon();
      try { localStorage.setItem('timetable_dark', JSON.stringify(on)); } catch (e) {}
    };
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('ls-modal').hidden) { $('ls-modal').hidden = true; $('ls-modal').innerHTML = ''; } });
  }

  // ── Start: only the Clinical Scheduler gets in ────────────────────────
  async function start() {
    wireToolbar();
    const { data: { session } } = await sb.auth.getSession();
    // While the schedule is open for testing, no sign-in is needed.
    const { data: openForTesting } = await sb.rpc('lab_open_for_testing');
    if (!session && openForTesting !== true) {
      $('ls-message').innerHTML = 'Please sign in first: on the <a href="index.html">timetable</a>, click <b>Labs Schedule</b> at the top and sign in as the Clinical Scheduler. You\'ll come straight back here.';
      return;
    }
    S.user = session?.user || null;
    $('ls-user').innerHTML = session
      ? `<i aria-hidden="true">${esc(session.user.email.slice(0, 2).toUpperCase())}</i><span>${esc(session.user.email)}</span>`
      : '<span>Not signed in</span>';
    $('ls-user').classList.toggle('is-out', !session);
    const { data: allowed, error } = await sb.rpc('is_clinical_editor');
    if (session && (error || !allowed)) {
      // The admin may look but not change anything; everyone else is turned away.
      const { data: canView } = await sb.rpc('can_view_lab');
      if (canView !== true) {
        $('ls-message').innerHTML = `This screen is only for the Clinical Scheduler. You're signed in as ${esc(session.user.email)}. <a href="index.html">Back to the timetable</a>.`;
        return;
      }
      S.readOnly = true;
      document.body.classList.add('ls-readonly');
      document.querySelector('.ls-top').insertAdjacentHTML('afterend',
        `<div class="ls-viewonly">👁 <b>View only</b> — signed in as ${esc(session.user.email)}. Only the Clinical Scheduler can make changes.</div>`);
    }
    try {
      await load();
    } catch (err) {
      $('ls-message').textContent = `Couldn't load the lab schedule: ${err.message}`;
      return;
    }
    $('ls-toolbar').hidden = false; $('ls-tabs').hidden = false;
    render();
  }
  start();
})();
