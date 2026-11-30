-- Volunteer home page: lets each volunteer read THEIR OWN attendance records so
-- the "Weekly Training x/y Complete" progress can be calculated on their
-- dashboard (same formula as the Office Manager completion report).
-- Read-only, own rows only. Safe to re-run.

drop policy if exists "volunteers read own attendance_records" on public.attendance_records;
create policy "volunteers read own attendance_records"
  on public.attendance_records
  for select
  to authenticated
  using (volunteer_id = (select auth.uid()));