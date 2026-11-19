-- Lab Scheduling history records real changes only: Melanie's edits, the
-- admin's edits to linked timetable rows, approved swaps. The import script
-- (service role) loading or re-loading the spreadsheets is not a change, so it
-- is no longer logged, and its earlier entries are cleared.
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
    coalesce(auth.jwt() ->> 'email', current_user),
    tg_table_name, lower(tg_op),
    coalesce((r ->> 'clinical_session_id')::uuid, case when tg_table_name = 'clinical_sessions' then (r ->> 'id')::uuid end),
    coalesce(r ->> 'id', r ->> 'person_id', r ->> 'space_id', r ->> 'resource_id', r ->> 'singleton'),
    o, n);
  return null;
end;
$$;
revoke all on function public.lab_log_change() from public, anon, authenticated;

delete from public.clinical_changes where by_email = 'import';
