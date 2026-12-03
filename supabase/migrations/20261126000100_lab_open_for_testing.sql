-- TESTING SWITCH: open the Labs Schedule to everyone, no sign-in, so its
-- features can be tried out. Student names and emails stay restricted.
--
-- To restrict it again (Melanie only, as designed), run:
--   update public.clinical_editor set open_for_testing = false;
alter table public.clinical_editor add column open_for_testing boolean not null default false;
update public.clinical_editor set open_for_testing = true;

-- The named Clinical Scheduler (by sign-in email), regardless of the switch.
create or replace function public.is_named_clinical_editor() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.clinical_editor where email = lower(coalesce(auth.jwt() ->> 'email', '')))
$$;

-- While open for testing, everyone counts as the Clinical Scheduler.
create or replace function public.is_clinical_editor() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.clinical_editor
    where open_for_testing or email = lower(coalesce(auth.jwt() ->> 'email', ''))
  )
$$;

create or replace function public.lab_open_for_testing() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select open_for_testing from public.clinical_editor), false)
$$;

-- Signed-out visitors (the anon role) get the same lab access, through the same checks.
do $$
declare t text;
begin
  foreach t in array array['people','course_coordinators','spaces','resources','academic_weeks','week_events',
    'cohorts','group_sets','student_groups','clinical_sessions','session_staff','session_spaces','session_resources','clinical_changes'] loop
    execute format('create policy open_read on public.%I for select to anon using (public.is_clinical_editor())', t);
    if t not in ('clinical_changes', 'academic_weeks') then
      execute format('create policy open_write on public.%I for all to anon using (public.lab_can_write()) with check (public.lab_can_write())', t);
      execute format('grant select, insert, update, delete on public.%I to anon', t);
    else
      execute format('grant select on public.%I to anon', t);
    end if;
  end loop;
end $$;
grant select on public.lab_conflicts, public.lab_unlinked_rows to anon;
create policy open_write on public.courses for insert to anon with check (public.lab_can_write());
create policy open_update on public.courses for update to anon using (public.lab_can_write()) with check (public.lab_can_write());
grant insert, update on public.courses to anon;

-- Student names and emails: never opened by the switch. Only the named
-- Clinical Scheduler (and the admin, view only) can see them.
drop policy editor_read on public.students;
drop policy editor_write on public.students;
drop policy editor_read on public.student_group_members;
drop policy editor_write on public.student_group_members;
create policy named_editor_read on public.students for select to authenticated using (public.is_named_clinical_editor());
create policy named_editor_write on public.students for all to authenticated
  using (public.is_named_clinical_editor() and public.writes_allowed()) with check (public.is_named_clinical_editor() and public.writes_allowed());
create policy named_editor_read on public.student_group_members for select to authenticated using (public.is_named_clinical_editor());
create policy named_editor_write on public.student_group_members for all to authenticated
  using (public.is_named_clinical_editor() and public.writes_allowed()) with check (public.is_named_clinical_editor() and public.writes_allowed());

revoke all on function public.is_named_clinical_editor(), public.lab_open_for_testing() from public;
grant execute on function public.is_clinical_editor(), public.lab_can_write(), public.lab_week_info(date),
  public.save_clinical_session(jsonb), public.delete_clinical_session(uuid), public.lab_open_for_testing() to anon;
grant execute on function public.is_named_clinical_editor(), public.lab_open_for_testing() to authenticated, service_role;

-- History: edits made without signing in (while open for testing) are labelled as such.
create or replace function public.lab_log_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  o jsonb := case when tg_op in ('UPDATE','DELETE') then to_jsonb(old) end;
  n jsonb := case when tg_op in ('INSERT','UPDATE') then to_jsonb(new) end;
  r jsonb := coalesce(n, o);
begin
  if coalesce(current_setting('role', true), '') = 'service_role' then return null; end if;
  if tg_op = 'UPDATE' and o = n then return null; end if;
  insert into public.clinical_changes (by_email, table_name, action, clinical_session_id, row_key, before, after)
  values (
    coalesce(nullif(auth.jwt() ->> 'email', ''), 'not signed in (testing)'),
    tg_table_name, lower(tg_op),
    coalesce((r ->> 'clinical_session_id')::uuid, case when tg_table_name = 'clinical_sessions' then (r ->> 'id')::uuid end),
    coalesce(r ->> 'id', r ->> 'person_id', r ->> 'space_id', r ->> 'resource_id', r ->> 'singleton'),
    o, n);
  return null;
end;
$$;
revoke all on function public.lab_log_change() from public, anon, authenticated;
