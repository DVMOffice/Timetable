-- The Spy Hill sheet's decorative colours that don't belong to any one lab:
-- the grey Date and Week-of columns, the red Hours column, the coloured merged
-- Course cell, each day group's background, the weekly-events cell. Stored per
-- week, exactly as in the sheet, so the screen can redraw it as-is.
-- { week, events, groups: { mon: { date, course, hours, bg }, tue: {...}, ... } }
alter table public.academic_weeks add column style jsonb not null default '{}'::jsonb;
