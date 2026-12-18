-- Account tab shift summary
-- The volunteer Account tab used to download every completed shift row just to
-- compute total hours and completed-shift count in the browser. This function
-- does the same aggregation in Postgres and returns a single row instead.
-- Run once in the Supabase SQL editor for the project the volunteer portal
-- uses. Safe to re-run.

create or replace function public.volunteer_account_summary()
returns table (total_hours numeric, completed_shifts bigint)
language sql
stable
set search_path = public
as $$
  select
    coalesce(
      sum(extract(epoch from (clock_out - clock_in)) / 3600.0),
      0
    )::numeric as total_hours,
    count(*)::bigint as completed_shifts
  from public.shifts
  where volunteer_id = auth.uid()
    and clock_out is not null;
$$;

-- Only the signed-in volunteer can call it, and it only ever reads their own
-- shifts (auth.uid()), so normal RLS applies; no security definer needed.
revoke all on function public.volunteer_account_summary() from public;
grant execute on function public.volunteer_account_summary() to authenticated;

-- Speeds up both this aggregate and the Account tab's recent-shift list.
create index if not exists shifts_volunteer_clock_in_idx
  on public.shifts (volunteer_id, clock_in desc);
