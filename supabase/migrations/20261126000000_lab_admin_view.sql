-- The admin can VIEW the Labs Schedule (every tab, as the Clinical Scheduler
-- sees it) 

create or replace function public.can_view_lab() returns boolean
language sql stable security definer set search_path = '' as $$
  select public.is_clinical_editor() or public.is_admin()
$$;
revoke all on function public.can_view_lab() from public, anon, authenticated;
grant execute on function public.can_view_lab() to authenticated, service_role;

do $$
declare t text;
begin
  foreach t in array array['people','course_coordinators','spaces','resources','academic_weeks','week_events',
    'cohorts','students','group_sets','student_groups','student_group_members',
    'clinical_sessions','session_staff','session_spaces','session_resources','clinical_changes'] loop
    execute format('create policy admin_read on public.%I for select to authenticated using (public.is_admin())', t);
  end loop;
end $$;
