-- Lab Scheduling: the back end behind the Spy Hill lab schedule.
--
-- One fact, one place. A lab ("clinical session") is one station on one day
-- of the Spy Hill master. Its time blocks are NOT copies: they are the
-- timetable's own rows in public.sessions, linked by sessions.clinical_session_id.
-- So a time, date or topic changed here is the same value the timetable shows,
-- and an edit made in the timetable shows up here.
--
-- Everything a lab refers to (people, spaces, resources, courses) is stored
-- once and referenced by id. Names shown on screen are looked up, never copied,
-- except that instructor names are mirrored into the timetable's existing text
-- columns by lab_sync_instructors() so the unchanged timetable code can read them.
--
-- Access: only the one account named in clinical_editor (Melanie Frank) can
-- read or write any of this. The admin chooses who that is and keeps editing
-- the timetable as before.

-- ── Who may edit ────────────────────────────────────────────────────────
create table public.clinical_editor (
  singleton boolean primary key default true check (singleton),
  email     text not null check (email = lower(email)),
  set_by    text,
  set_at    timestamptz not null default now()
);
insert into public.clinical_editor (email, set_by) values ('melanie.frank@ucalgary.ca', 'migration');

create function public.is_clinical_editor() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.clinical_editor
    where email = lower(coalesce(auth.jwt() ->> 'email', ''))
  )
$$;

-- Melanie in the browser, or the import script running with the secret key.
create function public.lab_can_write() returns boolean
language sql stable security definer set search_path = '' as $$
  select (public.is_clinical_editor() and public.writes_allowed())
      or coalesce(current_setting('role', true), '') = 'service_role'
$$;

-- ── Reference tables: each fact stored once ─────────────────────────────
alter table public.courses add column coordinators_note text;  -- e.g. "(new Ricard)" from the sheet

create table public.people (
  id         uuid primary key default gen_random_uuid(),
  name       text not null unique,          -- full name when known ("Timothy Olchowy")
  short_name text,                          -- as written in the sheet ("Olchowy")
  kind       text not null default 'unknown'
             check (kind in ('faculty','technician','intern','staff','external','unknown')),
  email      text unique,
  active     boolean not null default true,
  notes      text
);

create table public.course_coordinators (
  course_code text not null references public.courses(code) on update cascade on delete cascade,
  person_id   uuid not null references public.people(id) on delete restrict,
  position    smallint not null default 0,
  primary key (course_code, person_id)
);

create table public.spaces (
  id       uuid primary key default gen_random_uuid(),
  name     text not null unique,
  capacity integer,
  notes    text,
  active   boolean not null default true
);

create table public.resources (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null unique,
  category           text not null default 'other'
                     check (category in ('animal','simulator','cadaver','equipment','other')),
  species            text,
  quantity_available integer check (quantity_available >= 0),
  active             boolean not null default true
);

create table public.academic_weeks (
  week_start date primary key check (extract(isodow from week_start) = 1),
  semester   text not null check (semester in ('fall','winter')),
  week_no    smallint not null
);
insert into public.academic_weeks (week_start, semester, week_no)
select d::date,
       case when d >= '2027-01-04' then 'winter' else 'fall' end,
       case when d >= '2027-01-04' then ((d::date - date '2027-01-04') / 7) + 1
            else ((d::date - date '2026-08-24') / 7) + 1 end
from generate_series(date '2026-08-24', date '2027-04-26', interval '7 days') as d;

create table public.week_events (
  id         uuid primary key default gen_random_uuid(),
  week_start date not null references public.academic_weeks(week_start) on delete restrict,
  text       text not null,
  style      jsonb not null default '{}'::jsonb,   -- colours exactly as in the sheet
  position   smallint not null default 0
);

-- ── Students and groups (Melanie only) ──────────────────────────────────
create table public.cohorts (
  id           uuid primary key default gen_random_uuid(),
  class_of     smallint not null unique,
  year_level   smallint not null check (year_level between 1 and 4),
  class_size   integer,
  mailing_list text
);

create table public.students (
  id         uuid primary key default gen_random_uuid(),
  cohort_id  uuid not null references public.cohorts(id) on delete restrict,
  first_name text not null,
  last_name  text not null,
  email      text,
  unique (cohort_id, first_name, last_name)
);

create table public.group_sets (
  id         uuid primary key default gen_random_uuid(),
  cohort_id  uuid not null references public.cohorts(id) on delete cascade,
  name       text not null,               -- the sheet name: "6 Groups of 17", "3 Groups"
  unique (cohort_id, name)
);

create table public.student_groups (
  id           uuid primary key default gen_random_uuid(),
  group_set_id uuid not null references public.group_sets(id) on delete cascade,
  label        text not null,             -- "Group A", "Orange Group", "Group 1"
  time_pattern text,                      -- "8:30 - 10:30 & 11:00 - 1:00"
  position     smallint not null default 0,
  unique (group_set_id, label)
);

create table public.student_group_members (
  student_id       uuid not null references public.students(id) on delete cascade,
  student_group_id uuid not null references public.student_groups(id) on delete cascade,
  position         smallint not null default 0,
  primary key (student_id, student_group_id)
);

-- ── The schedule ────────────────────────────────────────────────────────
-- day_group is the sheet's column group the lab sits in; sheet_row/row_span
-- place it in the week's block of rows so the screen can redraw the sheet as-is.
create table public.clinical_sessions (
  id           uuid primary key default gen_random_uuid(),
  date         date not null,
  day_group    text not null check (day_group in ('mon','tue','y1_tue','y1_wed','y2_thu','y1_fri')),
  sheet_row    smallint not null default 0,
  row_span     smallint not null default 1 check (row_span >= 1),
  course_code  text references public.courses(code) on update cascade on delete restrict,
  topic        text not null default '',
  notes        text,
  hours        numeric,
  style        jsonb not null default '{}'::jsonb,  -- colours, fills, how each cell is written
  needs_review text,                               -- set when the timetable changed this lab
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index clinical_sessions_date_idx on public.clinical_sessions (date, day_group, sheet_row);

alter table public.sessions add column clinical_session_id uuid
  references public.clinical_sessions(id) on delete cascade;
create index sessions_clinical_session_idx on public.sessions (clinical_session_id);

create table public.session_staff (
  clinical_session_id uuid not null references public.clinical_sessions(id) on delete cascade,
  person_id           uuid not null references public.people(id) on delete restrict,
  role                text not null check (role in ('primary','secondary','lead_tech','tech','intern')),
  position            smallint not null default 0,
  text_color          text,
  primary key (clinical_session_id, person_id, role)
);
create index session_staff_person_idx on public.session_staff (person_id);

create table public.session_spaces (
  clinical_session_id uuid not null references public.clinical_sessions(id) on delete cascade,
  space_id            uuid not null references public.spaces(id) on delete restrict,
  position            smallint not null default 0,
  text_color          text,
  primary key (clinical_session_id, space_id)
);

create table public.session_resources (
  clinical_session_id uuid not null references public.clinical_sessions(id) on delete cascade,
  resource_id         uuid not null references public.resources(id) on delete restrict,
  quantity            integer check (quantity >= 0),
  note                text,
  position            smallint not null default 0,
  text_color          text,
  primary key (clinical_session_id, resource_id)
);

-- ── Change history: who, when, what, for every table above ─────────────
create table public.clinical_changes (
  id                  bigint generated always as identity primary key,
  at                  timestamptz not null default now(),
  by_email            text,
  table_name          text not null,
  action              text not null,
  clinical_session_id uuid,
  row_key             text,
  before              jsonb,
  after               jsonb
);
create index clinical_changes_session_idx on public.clinical_changes (clinical_session_id, at desc);
create index clinical_changes_at_idx on public.clinical_changes (at desc);

create function public.lab_log_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  o jsonb := case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end;
  n jsonb := case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end;
  r jsonb := coalesce(n, o);
begin
  if tg_op = 'UPDATE' and o = n then return null; end if;
  insert into public.clinical_changes (by_email, table_name, action, clinical_session_id, row_key, before, after)
  values (
    coalesce(auth.jwt() ->> 'email', case when current_setting('role', true) = 'service_role' then 'import' end, current_user),
    tg_table_name, lower(tg_op),
    coalesce((r ->> 'clinical_session_id')::uuid, case when tg_table_name = 'clinical_sessions' then (r ->> 'id')::uuid end),
    coalesce(r ->> 'id', r ->> 'person_id', r ->> 'space_id', r ->> 'resource_id', r ->> 'singleton'),
    o, n);
  return null;
end;
$$;

do $$
declare t text;
begin
  foreach t in array array['clinical_editor','people','course_coordinators','spaces','resources','week_events',
    'cohorts','students','group_sets','student_groups','student_group_members',
    'clinical_sessions','session_staff','session_spaces','session_resources'] loop
    execute format('create trigger log_change after insert or update or delete on public.%I
                    for each row execute function public.lab_log_change()', t);
  end loop;
end $$;

-- Timetable rows are logged only while they belong to a lab. A row trigger's
-- WHEN can't mention OLD on insert or NEW on delete, hence one per event.
create trigger log_lab_insert after insert on public.sessions
  for each row when (new.clinical_session_id is not null) execute function public.lab_log_change();
create trigger log_lab_update after update on public.sessions
  for each row when (old.clinical_session_id is not null or new.clinical_session_id is not null)
  execute function public.lab_log_change();
create trigger log_lab_delete after delete on public.sessions
  for each row when (old.clinical_session_id is not null) execute function public.lab_log_change();

-- ── Keeping the shared timetable rows consistent ───────────────────────
-- The timetable sometimes saves a session by overwriting every column, which
-- would null this link. Only the lab functions may change it.
create function public.lab_keep_link() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.clinical_session_id is distinct from old.clinical_session_id
     and coalesce(current_setting('lab.linking', true), '') <> 'on' then
    new.clinical_session_id := old.clinical_session_id;
  end if;
  return new;
end;
$$;
create trigger keep_lab_link before update on public.sessions
  for each row execute function public.lab_keep_link();

-- Instructors are stored once (session_staff -> people). The timetable still
-- reads its text columns, so they are filled from there.
create function public.lab_sync_instructors(cs uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare p text; s text;
begin
  select coalesce(string_agg(pe.name, ', ' order by st.position), '') into p
    from public.session_staff st join public.people pe on pe.id = st.person_id
   where st.clinical_session_id = cs and st.role = 'primary';
  select coalesce(string_agg(pe.name, ', ' order by st.position), '') into s
    from public.session_staff st join public.people pe on pe.id = st.person_id
   where st.clinical_session_id = cs and st.role = 'secondary';
  perform set_config('lab.syncing', 'on', true);
  update public.sessions
     set primary_instructor = p, secondary_instructor = s
   where clinical_session_id = cs
     and (primary_instructor is distinct from p or secondary_instructor is distinct from s);
  perform set_config('lab.syncing', 'off', true);
end;
$$;

create function public.lab_staff_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('lab.bulk', true), '') <> 'on' then
    perform public.lab_sync_instructors(coalesce(new.clinical_session_id, old.clinical_session_id));
  end if;
  return null;
end;
$$;
create trigger sync_instructors after insert or update or delete on public.session_staff
  for each row execute function public.lab_staff_changed();

-- A person's name is stored once; renaming them updates every timetable row.
create function public.lab_person_renamed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare cs uuid;
begin
  if new.name is distinct from old.name then
    for cs in select distinct clinical_session_id from public.session_staff
               where person_id = new.id and role in ('primary','secondary') loop
      perform public.lab_sync_instructors(cs);
    end loop;
  end if;
  return null;
end;
$$;
create trigger sync_renamed_person after update of name on public.people
  for each row execute function public.lab_person_renamed();

-- An edit made in the timetable (admin, approved swap) lands on the shared
-- row directly. Flag the lab so Melanie sees what changed.
create function public.lab_flag_timetable_edit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare what text[] := '{}';
begin
  if coalesce(current_setting('lab.syncing', true), '') = 'on'
     or coalesce(current_setting('lab.linking', true), '') = 'on' then
    return null;
  end if;
  if new.date is distinct from old.date then what := array_append(what, 'date'); end if;
  if new.start_time is distinct from old.start_time or new.end_time is distinct from old.end_time then what := array_append(what, 'time'); end if;
  if new.topic is distinct from old.topic then what := array_append(what, 'topic'); end if;
  if new.room is distinct from old.room then what := array_append(what, 'room'); end if;
  if new."group" is distinct from old."group" then what := array_append(what, 'group'); end if;
  if new.primary_instructor is distinct from old.primary_instructor
     or new.secondary_instructor is distinct from old.secondary_instructor then what := array_append(what, 'instructors'); end if;
  if cardinality(what) > 0 then
    update public.clinical_sessions
       set needs_review = format('%s changed in the timetable by %s on %s',
             array_to_string(what, ', '), coalesce(auth.jwt() ->> 'email', 'someone'),
             to_char(now() at time zone 'America/Edmonton', 'Mon DD HH24:MI')),
           updated_at = now()
     where id = new.clinical_session_id;
  end if;
  return null;
end;
$$;
create trigger flag_timetable_edit after update on public.sessions
  for each row when (new.clinical_session_id is not null)
  execute function public.lab_flag_timetable_edit();

-- ── Helpers that mirror the timetable's own date logic (calendarEngine.js) ─
create function public.lab_week_info(d date, out week integer, out date_range text, out day text, out academic_cycle text)
language plpgsql immutable set search_path = '' as $$
declare base date; mon date; fri date;
begin
  base := case when d >= date '2027-01-04' then date '2027-01-04' else date '2026-08-24' end;
  week := greatest(1, ((d - base) / 7) + 1);
  mon := base + (week - 1) * 7;
  fri := mon + 4;
  date_range := case when extract(month from mon) = extract(month from fri)
    then to_char(mon, 'Mon') || ' ' || extract(day from mon)::int || '-' || extract(day from fri)::int
    else to_char(mon, 'Mon FMDD') || ' - ' || to_char(fri, 'Mon FMDD') end;
  day := to_char(d, 'FMDay');
  academic_cycle := case when extract(month from d) >= 8
    then extract(year from d)::int || '-' || (extract(year from d)::int + 1)
    else (extract(year from d)::int - 1) || '-' || extract(year from d)::int end;
end;
$$;

-- The camelCase shape the timetable stores in sessions_history snapshots.
create function public.lab_session_doc(s public.sessions) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'date', s.date::text, 'day', s.day, 'week', s.week, 'dateRange', s.date_range,
    'academicCycle', s.academic_cycle, 'startTime', to_char(s.start_time, 'HH24:MI'),
    'endTime', to_char(s.end_time, 'HH24:MI'), 'year', s.year::text, 'type', s.type,
    'course', s.course, 'courseName', s.course_name, 'courseDept', s.course_dept, 'topic', s.topic,
    'room', s.room, 'group', s."group", 'labGroupId', s.lab_group_id, 'column', s.lab_column,
    'primaryInstructor', s.primary_instructor, 'secondaryInstructor', s.secondary_instructor,
    'finalizedInstructors', s.finalized_instructors, 'notes', s.notes, 'sortOrder', s.sort_order
  )) || s.extra
$$;

-- ── The one write path for a lab ────────────────────────────────────────
-- p: { id?, date, day_group, sheet_row, row_span, course_code, topic, notes, hours, style,
--      staff:     [{ person_id, role, text_color }],
--      spaces:    [{ space_id, text_color }],
--      resources: [{ resource_id, quantity, note, text_color }],
--      blocks:    [{ session_id?, start_time, end_time, group, room }],   -- the timetable rows
--      link_only: bool  -- import: attach existing rows without changing them
--      sync_instructors: bool (default true) }
-- Returns the lab's id. One call is one transaction.
create function public.save_clinical_session(p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  cs_id   uuid := nullif(p ->> 'id', '')::uuid;
  link_only boolean := coalesce((p ->> 'link_only')::boolean, false);
  c       public.courses;
  wk      record;
  b       jsonb;
  sid     text;
  keep    text[] := '{}';
  before  jsonb;
  s       public.sessions;
  old_doc jsonb; new_doc jsonb;
  fields  jsonb; k text; label text; log_id text; pos int;
  group_id text; sort_base numeric;
  -- Same fields and order as FIELD_LABELS in app.js, so entries read like an admin edit.
  labels  constant jsonb := '[["startTime","Start Time"],["endTime","End Time"],["topic","Topic"],["room","Room"],["group","Group"],["primaryInstructor","Primary Instructor"],["secondaryInstructor","Secondary Instructor"]]';
begin
  if not public.lab_can_write() then
    raise exception 'Only the Clinical Scheduler can change the lab schedule.' using errcode = '42501';
  end if;

  if cs_id is null then
    insert into public.clinical_sessions (date, day_group) values ((p ->> 'date')::date, p ->> 'day_group') returning id into cs_id;
  elsif not exists (select 1 from public.clinical_sessions where id = cs_id) then
    insert into public.clinical_sessions (id, date, day_group) values (cs_id, (p ->> 'date')::date, p ->> 'day_group');
  end if;

  update public.clinical_sessions set
    date        = (p ->> 'date')::date,
    day_group   = p ->> 'day_group',
    sheet_row   = coalesce((p ->> 'sheet_row')::smallint, sheet_row),
    row_span    = coalesce((p ->> 'row_span')::smallint, row_span),
    course_code = nullif(p ->> 'course_code', ''),
    topic       = coalesce(p ->> 'topic', ''),
    notes       = nullif(p ->> 'notes', ''),
    hours       = nullif(p ->> 'hours', '')::numeric,
    style       = coalesce(p -> 'style', '{}'::jsonb),
    needs_review = case when coalesce((p ->> 'clear_review')::boolean, true) then null else needs_review end,
    updated_at  = now()
  where id = cs_id;

  -- Staff / spaces / resources: replace the set. Instructor text is synced once at the end.
  perform set_config('lab.bulk', 'on', true);
  delete from public.session_staff where clinical_session_id = cs_id;
  insert into public.session_staff (clinical_session_id, person_id, role, position, text_color)
    select cs_id, (x ->> 'person_id')::uuid, x ->> 'role', (ord - 1)::smallint, nullif(x ->> 'text_color', '')
    from jsonb_array_elements(coalesce(p -> 'staff', '[]')) with ordinality as t(x, ord);
  perform set_config('lab.bulk', 'off', true);

  delete from public.session_spaces where clinical_session_id = cs_id;
  insert into public.session_spaces (clinical_session_id, space_id, position, text_color)
    select cs_id, (x ->> 'space_id')::uuid, (ord - 1)::smallint, nullif(x ->> 'text_color', '')
    from jsonb_array_elements(coalesce(p -> 'spaces', '[]')) with ordinality as t(x, ord);

  delete from public.session_resources where clinical_session_id = cs_id;
  insert into public.session_resources (clinical_session_id, resource_id, quantity, note, position, text_color)
    select cs_id, (x ->> 'resource_id')::uuid, nullif(x ->> 'quantity', '')::int, nullif(x ->> 'note', ''),
           (ord - 1)::smallint, nullif(x ->> 'text_color', '')
    from jsonb_array_elements(coalesce(p -> 'resources', '[]')) with ordinality as t(x, ord);

  -- Time blocks = timetable rows.
  if p ? 'blocks' then
    select jsonb_object_agg(x.id, public.lab_session_doc(x)) into before
      from public.sessions x
     where x.clinical_session_id = cs_id
        or x.id in (select b2 ->> 'session_id' from jsonb_array_elements(p -> 'blocks') b2);
    before := coalesce(before, '{}'::jsonb);

    perform set_config('lab.linking', 'on', true);
    select * into c from public.courses where code = (select course_code from public.clinical_sessions where id = cs_id);
    wk := public.lab_week_info((p ->> 'date')::date);

    for b in select value from jsonb_array_elements(p -> 'blocks') loop
      sid := nullif(b ->> 'session_id', '');
      if sid is not null then
        if not exists (select 1 from public.sessions where id = sid
                        and (clinical_session_id is null or clinical_session_id = cs_id)) then
          raise exception 'Timetable row % belongs to another lab', sid using errcode = '23505';
        end if;
        if link_only then
          update public.sessions set clinical_session_id = cs_id where id = sid;
        else
          update public.sessions set
            clinical_session_id = cs_id,
            date = (p ->> 'date')::date, day = wk.day, week = wk.week, date_range = wk.date_range,
            start_time = coalesce(nullif(b ->> 'start_time', '')::time, start_time),
            end_time   = coalesce(nullif(b ->> 'end_time', '')::time, end_time),
            topic      = coalesce(p ->> 'topic', topic),
            "group"    = case when b ? 'group' then nullif(b ->> 'group', '') else "group" end,
            room       = case when b ? 'room' then nullif(b ->> 'room', '') else room end,
            updated_at = now()
          where id = sid;
        end if;
      else
        if c.code is null then
          raise exception 'Choose a course before adding time blocks' using errcode = '23502';
        end if;
        select lab_group_id, sort_order into group_id, sort_base from (
          select x.lab_group_id, nullif(x.sort_order, '')::numeric as sort_order, 0 as pref
            from public.sessions x where x.clinical_session_id = cs_id and x.lab_group_id is not null
          union all
          select x.lab_group_id, null, 1 from public.sessions x
           where x.date = (p ->> 'date')::date and x.course = c.code and x.lab_group_id is not null
        ) q order by pref limit 1;
        if sort_base is null then
          select coalesce(max(nullif(x.sort_order, '')::numeric), 0) + 1 into sort_base
            from public.sessions x where x.date = (p ->> 'date')::date and x.course = c.code and x.sort_order ~ '^[0-9]+$';
        end if;
        sid := 'lab-' || replace(gen_random_uuid()::text, '-', '');
        insert into public.sessions (id, clinical_session_id, date, day, week, date_range, academic_cycle,
          start_time, end_time, year, type, course, course_name, course_dept, topic, room, "group",
          lab_group_id, lab_column, sort_order, created_at, updated_at)
        values (sid, cs_id, (p ->> 'date')::date, wk.day, wk.week, wk.date_range, wk.academic_cycle,
          nullif(b ->> 'start_time', '')::time, nullif(b ->> 'end_time', '')::time, c.program_year, 'LAB',
          c.code, c.name, c.dept, coalesce(p ->> 'topic', ''), nullif(b ->> 'room', ''), nullif(b ->> 'group', ''),
          coalesce(group_id, 'Lab' || c.code || '_' || (p ->> 'date') || '_A'), 'A', sort_base::text, now(), now());
      end if;
      keep := keep || sid;
    end loop;

    -- Blocks no longer listed are removed from the timetable (unless importing).
    if not link_only then
      delete from public.sessions where clinical_session_id = cs_id and not (id = any(keep));
    end if;
    perform set_config('lab.linking', 'off', true);
  end if;

  if coalesce((p ->> 'sync_instructors')::boolean, true) and not link_only then
    perform public.lab_sync_instructors(cs_id);
  end if;

  -- Same records an admin edit leaves: history, Latest Updates, refresh signal.
  -- (Linking alone changes nothing the timetable shows, so it leaves none.)
  if p ? 'blocks' and not link_only then
    for s in select * from public.sessions where clinical_session_id = cs_id loop
      new_doc := public.lab_session_doc(s);
      old_doc := before -> s.id;
      if old_doc is not null and old_doc = new_doc then continue; end if;
      insert into public.sessions_history (id, session_id, saved_at, snapshot)
        values ('lab-' || replace(gen_random_uuid()::text, '-', ''), s.id, now(), new_doc);
      if old_doc is null then continue; end if;
      fields := '[]'; pos := 0;
      for k, label in select x ->> 0, x ->> 1 from jsonb_array_elements(labels) as x loop
        if coalesce(old_doc ->> k, '') <> coalesce(new_doc ->> k, '') then
          fields := fields || jsonb_build_object('l', label, 'o', coalesce(old_doc ->> k, ''), 'n', coalesce(new_doc ->> k, ''));
        end if;
      end loop;
      if jsonb_array_length(fields) > 0 then
        log_id := 'lab-' || replace(gen_random_uuid()::text, '-', '');
        insert into public.change_log (id, session_id, course_label, session_topic, session_year, session_type,
                                       session_start_time, session_date, session_week, changed_at)
          values (log_id, s.id, s.course || ' - ' || coalesce(s.course_name, ''), s.topic, s.year::text, s.type,
                  to_char(s.start_time, 'HH24:MI'), s.date::text, s.week, now());
        insert into public.change_log_fields (change_log_id, position, field_label, old_value, new_value)
          select log_id, (ord - 1)::int, f ->> 'l', f ->> 'o', f ->> 'n'
            from jsonb_array_elements(fields) with ordinality as t(f, ord);
      end if;
    end loop;
    insert into public.settings (id, updated_at) values ('sessionsVersion', now())
      on conflict (id) do update set updated_at = excluded.updated_at;
  end if;

  return cs_id;
end;
$$;

-- Removing a lab removes its time blocks from the timetable too (FK cascade).
create function public.delete_clinical_session(cs uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.lab_can_write() then
    raise exception 'Only the Clinical Scheduler can change the lab schedule.' using errcode = '42501';
  end if;
  delete from public.clinical_sessions where id = cs;
  insert into public.settings (id, updated_at) values ('sessionsVersion', now())
    on conflict (id) do update set updated_at = excluded.updated_at;
end;
$$;

-- Re-running the import: detach every timetable row first (so the cascade
-- can't delete them), then clear the lab tables. Import script only.
create function public.lab_reset_import() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('role', true), '') <> 'service_role' then
    raise exception 'lab_reset_import is for the import script only' using errcode = '42501';
  end if;
  perform set_config('lab.linking', 'on', true);
  update public.sessions set clinical_session_id = null where clinical_session_id is not null;
  perform set_config('lab.linking', 'off', true);
  delete from public.clinical_sessions;
  delete from public.week_events;
  delete from public.course_coordinators;
  delete from public.student_group_members;
  delete from public.student_groups;
  delete from public.group_sets;
  delete from public.students;
  delete from public.cohorts;
  delete from public.people;
  delete from public.spaces;
  delete from public.resources;
end;
$$;

-- ── Derived views (computed on read, never stored) ──────────────────────
-- Conflicts: two different labs whose time blocks overlap on the same day and
-- share a space, a person, or a limited resource; plus labs missing an assignment.
create view public.lab_conflicts with (security_invoker = true) as
with blocks as (
  select s.clinical_session_id as cs, s.date, s.start_time, s.end_time
    from public.sessions s
   where s.clinical_session_id is not null and s.start_time is not null and s.end_time is not null
),
pairs as (
  select distinct a.cs as cs_a, b.cs as cs_b, a.date,
         greatest(a.start_time, b.start_time) as from_time, least(a.end_time, b.end_time) as to_time
    from blocks a join blocks b
      on a.date = b.date and a.cs < b.cs and a.start_time < b.end_time and b.start_time < a.end_time
)
select 'space'::text as kind, p.cs_a, p.cs_b, p.date, p.from_time, p.to_time, sp.name as detail
  from pairs p
  join public.session_spaces x on x.clinical_session_id = p.cs_a
  join public.session_spaces y on y.clinical_session_id = p.cs_b and y.space_id = x.space_id
  join public.spaces sp on sp.id = x.space_id
union all
select 'person', p.cs_a, p.cs_b, p.date, p.from_time, p.to_time, pe.name
  from pairs p
  join public.session_staff x on x.clinical_session_id = p.cs_a
  join public.session_staff y on y.clinical_session_id = p.cs_b and y.person_id = x.person_id
  join public.people pe on pe.id = x.person_id
union all
select 'resource', p.cs_a, p.cs_b, p.date, p.from_time, p.to_time,
       r.name || ': ' || (coalesce(x.quantity, 0) + coalesce(y.quantity, 0)) || ' needed, ' || r.quantity_available || ' available'
  from pairs p
  join public.session_resources x on x.clinical_session_id = p.cs_a
  join public.session_resources y on y.clinical_session_id = p.cs_b and y.resource_id = x.resource_id
  join public.resources r on r.id = x.resource_id
 where r.quantity_available is not null
   and coalesce(x.quantity, 0) + coalesce(y.quantity, 0) > r.quantity_available
union all
select 'missing', c.id, null, c.date, null, null, m.what
  from public.clinical_sessions c
  cross join lateral (values
    ('No instructor', exists (select 1 from public.session_staff z where z.clinical_session_id = c.id and z.role = 'primary')),
    ('No space',      exists (select 1 from public.session_spaces z where z.clinical_session_id = c.id))
  ) as m(what, present)
 where not m.present
   and exists (select 1 from public.sessions z where z.clinical_session_id = c.id)
   and coalesce(c.style ->> 'placeholder', '') = '';

-- Timetable lab rows not attached to any lab yet (e.g. added by the admin).
create view public.lab_unlinked_rows with (security_invoker = true) as
select s.id, s.date, s.day, s.course, s.topic, s.start_time, s.end_time, s."group", s.room,
       s.primary_instructor, s.secondary_instructor, s.lab_group_id
  from public.sessions s
 where s.clinical_session_id is null and s.type = 'LAB';

-- ── Row-level security ──────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['people','course_coordinators','spaces','resources','academic_weeks','week_events',
    'cohorts','students','group_sets','student_groups','student_group_members',
    'clinical_sessions','session_staff','session_spaces','session_resources','clinical_changes'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy editor_read on public.%I for select to authenticated using (public.is_clinical_editor())', t);
    if t not in ('clinical_changes', 'academic_weeks') then
      execute format('create policy editor_write on public.%I for all to authenticated
                      using (public.lab_can_write()) with check (public.lab_can_write())', t);
    end if;
  end loop;
end $$;

alter table public.clinical_editor enable row level security;
create policy see_editor on public.clinical_editor for select to authenticated
  using (public.is_admin() or public.is_clinical_editor());
create policy admin_sets_editor on public.clinical_editor for all to authenticated
  using (public.is_admin() and public.writes_allowed()) with check (public.is_admin() and public.writes_allowed());

-- Melanie adds missing courses (e.g. the new-curriculum 4xx codes) and fixes names.
create policy editor_write on public.courses for insert to authenticated with check (public.lab_can_write());
create policy editor_update on public.courses for update to authenticated
  using (public.lab_can_write()) with check (public.lab_can_write());

-- ── Grants ──────────────────────────────────────────────────────────────
revoke all on public.clinical_editor, public.people, public.course_coordinators, public.spaces, public.resources,
  public.academic_weeks, public.week_events, public.cohorts, public.students, public.group_sets,
  public.student_groups, public.student_group_members, public.clinical_sessions, public.session_staff,
  public.session_spaces, public.session_resources, public.clinical_changes,
  public.lab_conflicts, public.lab_unlinked_rows from anon, authenticated;

grant select, insert, update, delete on public.clinical_editor, public.people, public.course_coordinators,
  public.spaces, public.resources, public.week_events, public.cohorts, public.students, public.group_sets,
  public.student_groups, public.student_group_members, public.clinical_sessions, public.session_staff,
  public.session_spaces, public.session_resources to authenticated;
grant select on public.academic_weeks, public.clinical_changes, public.lab_conflicts, public.lab_unlinked_rows to authenticated;
grant all on all tables in schema public to service_role;

revoke all on function public.is_clinical_editor(), public.lab_can_write(), public.lab_log_change(),
  public.lab_keep_link(), public.lab_sync_instructors(uuid), public.lab_staff_changed(), public.lab_person_renamed(),
  public.lab_flag_timetable_edit(), public.lab_week_info(date), public.lab_session_doc(public.sessions),
  public.save_clinical_session(jsonb), public.delete_clinical_session(uuid), public.lab_reset_import()
  from public, anon, authenticated;
grant execute on function public.lab_reset_import() to service_role;
grant execute on function public.is_clinical_editor(), public.lab_can_write(), public.lab_week_info(date),
  public.save_clinical_session(jsonb), public.delete_clinical_session(uuid) to authenticated, service_role;
grant execute on function public.lab_sync_instructors(uuid), public.lab_session_doc(public.sessions) to service_role;
