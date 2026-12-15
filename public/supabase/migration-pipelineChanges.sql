-- All comments were AI-generated, if you need a better explination of a change, Claude can help you out. :)
--
-- Safe to re-run: the RPCs are replaced wholesale, each policy is dropped
-- and recreated with the same (or a wider) definition, and every schema change
-- is guarded with "if not exists" / catalog checks.
--
-- 1.  Adds onboarding_checklists.volunteer_uploads so the admin pipeline can
--     flag files that were uploaded by the volunteer. Existing rows get an
--     empty array, which is interpreted as "uploaded by an admin". Also adds
--     the form-document URL columns.
-- 1b. Ensures every column and constraint the RPCs and the training-stage
--     retirement rely on exists, and checks their types, so a problem stops the
--     migration here with a clear message instead of failing on the first RPC
--     call.
-- 2.  Adds an RPC that lets a volunteer write only the file path for their own
--     onboarding row (clearing that item's approval tick so an admin can review
--     the new file), plus (2b) an admin RPC that writes only one item's path
--     without clobbering other columns. The volunteer RPC allows the write even
--     when the item isn't required for their position or is already approved —
--     the approval tick is cleared instead so the new files get re-reviewed.
--     The six uploaded documents are covered, plus the three documents the
--     volunteer fills out as a form (parking pass, confidentiality agreement,
--     attendance policies), whose PDF is saved for them instead of being
--     attached. Both RPCs return the path they replaced so the caller can
--     delete the old file.
-- 3.  Adds SELECT access so volunteers can read their own application row and
--     checklist state.
-- 4.  Adds storage policies for the seven volunteer-facing onboarding buckets,
--     scoped to the applicant's own folder (<application id>/...).
-- 5.  Retires the "training" pipeline stage.
-- 6.  Drops profiles.trained_roles if it exists.
-- 7.  Grants admins full access to the five onboarding document buckets.
-- 8.  Grants admins full access to the two onboarding form document buckets,
--     and (8b) to the "resumes" bucket, so the Recently Added panel can attach
--     additional resume files (stored as a zip alongside the other documents)
--     and list/open the files inside it.
-- 9.  Adds the RPC the volunteer portal uses to save the onboarding affiliation.
-- 10. Adds an RPC that clears one checklist item's approval tick.
-- 11. Adds an RPC that clears one checklist item's document path.
-- 12. Adds the storage policy that lets volunteers delete their own files.
-- 13. Refreshes the API schema cache.

-- ─── 1. Uploader tracking ────────────────────────────────────────────────────
alter table public.onboarding_checklists
  add column if not exists volunteer_uploads text[] not null default '{}';

comment on column public.onboarding_checklists.volunteer_uploads is
  'Checklist item keys whose current file was uploaded by the volunteer. Empty/missing key = admin upload.';

-- The form documents (parking pass, confidentiality agreement, attendance
-- policies) store their PDF path here. The columns are only added when missing,
-- so this is a no-op on a table that already has them.
alter table public.onboarding_checklists
  add column if not exists confidentiality_url text;

alter table public.onboarding_checklists
  add column if not exists parking_pass_url text;

alter table public.onboarding_checklists
  add column if not exists attendance_policies_url text;

-- ─── 1b. Schema guarantees and preflight ─────────────────────────────────────
-- plpgsql does not check column names when a function is created, so a missing
-- column would only surface the first time an RPC ran. Everything the RPCs and
-- the training retirement below assume is ensured or verified here instead.
-- Additive and idempotent: existing columns are never altered or dropped.

alter table public.onboarding_checklists
  add column if not exists background_check           boolean not null default false,
  add column if not exists id_check                   boolean not null default false,
  add column if not exists profile_picture            boolean not null default false,
  add column if not exists immunization               boolean not null default false,
  add column if not exists tb_test                    boolean not null default false,
  add column if not exists licenses_certifications    boolean not null default false,
  add column if not exists confidentiality_agreement  boolean not null default false,
  add column if not exists parking_pass               boolean not null default false,
  add column if not exists attendance_policies        boolean not null default false,
  add column if not exists welcome_packet             boolean not null default false,
  add column if not exists background_check_url       text,
  add column if not exists id_check_url               text,
  add column if not exists profile_picture_url        text,
  add column if not exists immunization_url           text,
  add column if not exists tb_test_url                text,
  add column if not exists licenses_url               text,
  add column if not exists updated_at                 timestamptz not null default now();

alter table public.volunteer_applications
  add column if not exists stage_updated_at       timestamptz,
  add column if not exists onboard_preferred_slots text[],
  add column if not exists onboard_preferred_roles text[],
  add column if not exists onboard_affiliation    text,
  add column if not exists onboard_affil_data     jsonb;

-- INSERT ... ON CONFLICT (applicant_id) in the RPCs needs a non-partial unique
-- index or constraint on exactly that column. Add one only if it is missing.
-- If duplicate rows already exist, stop (and roll back) rather than deleting
-- anything: the duplicates need a human decision.
do $$
declare
  v_attnum smallint;
begin
  select a.attnum
    into v_attnum
    from pg_attribute a
   where a.attrelid = 'public.onboarding_checklists'::regclass
     and a.attname = 'applicant_id'
     and not a.attisdropped;

  if v_attnum is null then
    raise exception 'Preflight failed: onboarding_checklists.applicant_id does not exist';
  end if;

  if not exists (
    select 1
      from pg_index i
     where i.indrelid = 'public.onboarding_checklists'::regclass
       and i.indisunique
       and i.indpred is null
       and i.indexprs is null
       and i.indnkeyatts = 1
       and i.indkey[0] = v_attnum
  ) then
    if exists (
      select 1
        from public.onboarding_checklists
       group by applicant_id
      having count(*) > 1
    ) then
      raise exception 'Preflight failed: onboarding_checklists has duplicate applicant_id rows. Resolve them manually, then re-run.';
    end if;

    alter table public.onboarding_checklists
      add constraint onboarding_checklists_applicant_id_key unique (applicant_id);
  end if;
end
$$;

-- Verify the columns and types the rest of this file depends on. Everything is
-- reported in one error so it can be fixed in a single pass.
do $$
declare
  v_missing text;
  v_wrong   text;
begin
  select string_agg(req.t || '.' || req.c, ', ' order by req.t, req.c)
    into v_missing
    from (values
      ('volunteer_applications', 'id'),
      ('volunteer_applications', 'email'),
      ('volunteer_applications', 'stage'),
      ('volunteer_applications', 'volunteer_id'),
      ('profiles',               'id'),
      ('profiles',               'role'),
      ('waitlist',               'volunteer_id'),
      ('waitlist',               'preferred_slots'),
      ('waitlist',               'preferred_roles'),
      ('waitlist',               'source'),
      ('waitlist',               'added_by')
    ) as req(t, c)
   where not exists (
     select 1
       from pg_attribute a
      where a.attrelid = to_regclass('public.' || req.t)
        and a.attname = req.c
        and a.attnum > 0
        and not a.attisdropped
   );

  if v_missing is not null then
    raise exception 'Preflight failed: missing columns/tables: %', v_missing;
  end if;

  select string_agg(req.t || '.' || req.c, ', ' order by req.t, req.c)
    into v_wrong
    from (values
      ('volunteer_applications', 'onboard_preferred_slots', 'text[]'::regtype),
      ('volunteer_applications', 'onboard_preferred_roles', 'text[]'::regtype),
      ('volunteer_applications', 'onboard_affil_data',      'jsonb'::regtype),
      ('waitlist',               'preferred_slots',         'text[]'::regtype),
      ('waitlist',               'preferred_roles',         'text[]'::regtype)
    ) as req(t, c, ty)
    join pg_attribute a
      on a.attrelid = to_regclass('public.' || req.t)
     and a.attname = req.c
     and not a.attisdropped
   where a.atttypid <> req.ty::oid;

  if v_wrong is not null then
    raise exception 'Preflight failed: unexpected column types (expected text[] / jsonb): %', v_wrong;
  end if;
end
$$;

-- ─── 2. Volunteer write RPC ──────────────────────────────────────────────────
-- Lets a volunteer write one item's file path for their own onboarding row.
-- Returns the path that was replaced (NULL if there was none, or if it is the
-- same path just written) so the caller can delete the old file with the
-- Storage API. SQL cannot safely delete storage objects itself: a direct
-- DELETE on storage.objects removes the row but not the file.
-- A NULL item key or applicant id is rejected.
--
-- Conflict check (optional 4th argument p_expected_url):
--   p_expected_url = NULL  -> no check; the write always goes through
--   p_expected_url = ''    -> expect that no file is stored yet
--   p_expected_url = path  -> the stored path must equal it
-- On mismatch the call raises SQLSTATE 'PT409' with a message starting
-- "File conflict:" and changes nothing. The row is locked while it is
-- compared, so two simultaneous writers cannot both pass the check.
--
-- Any older version of the function with a different argument list is dropped
-- first, so only one version exists. Keeping both would make three-argument
-- calls fail with "function is not unique".

drop function if exists public.volunteer_set_checklist_file(uuid, text, text);

create or replace function public.volunteer_set_checklist_file(
  p_applicant_id uuid,
  p_item_key text,
  p_url text,
  p_expected_url text default null
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email   text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_app     record;
  v_current text;
begin
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;

  if p_applicant_id is null then
    raise exception 'Missing application';
  end if;

  if p_item_key is null or p_item_key not in (
    'background_check', 'id_check', 'profile_picture', 'immunization', 'tb_test', 'licenses_certifications',
    'confidentiality_agreement', 'parking_pass', 'attendance_policies'
  ) then
    raise exception 'Unknown document type';
  end if;

  if p_url is null or length(trim(p_url)) = 0 then
    raise exception 'Missing file path';
  end if;

  if p_url not like (p_applicant_id::text || '/%') then
    raise exception 'Invalid file path';
  end if;

  select id, stage
    into v_app
    from public.volunteer_applications
   where id = p_applicant_id
     and lower(email) = v_email;

  if v_app.id is null then
    raise exception 'Application not found';
  end if;

  if v_app.stage <> 'onboarding' then
    raise exception 'Document uploads are only available during onboarding';
  end if;

  -- Deliberately no "required for your position" or "already approved" checks:
  -- a volunteer may add/remove files on any item they can see. Writing this
  -- item's URL clears its approval tick (below), so an admin always reviews
  -- the current files.

  insert into public.onboarding_checklists (
    applicant_id,
    background_check,
    id_check,
    immunization,
    tb_test,
    licenses_certifications,
    confidentiality_agreement,
    parking_pass,
    attendance_policies,
    welcome_packet,
    volunteer_uploads
  )
  values (p_applicant_id, false, false, false, false, false, false, false, false, false, '{}')
  on conflict (applicant_id) do nothing;

  -- Lock the row and read this item's current path.
  select case p_item_key
           when 'background_check'           then background_check_url
           when 'id_check'                   then id_check_url
           when 'profile_picture'            then profile_picture_url
           when 'immunization'               then immunization_url
           when 'tb_test'                    then tb_test_url
           when 'licenses_certifications'    then licenses_url
           when 'confidentiality_agreement'  then confidentiality_url
           when 'parking_pass'               then parking_pass_url
           when 'attendance_policies'        then attendance_policies_url
         end
    into v_current
    from public.onboarding_checklists
   where applicant_id = p_applicant_id
     for update;

  if p_expected_url is not null
     and coalesce(v_current, '') <> p_expected_url then
    raise exception 'File conflict: this document was changed by someone else. Reload and try again.'
      using errcode = 'PT409';
  end if;

  update public.onboarding_checklists
     set background_check = case when p_item_key = 'background_check' then false else background_check end,
         id_check         = case when p_item_key = 'id_check' then false else id_check end,
         profile_picture  = case when p_item_key = 'profile_picture' then false else profile_picture end,
         immunization     = case when p_item_key = 'immunization' then false else immunization end,
         tb_test          = case when p_item_key = 'tb_test' then false else tb_test end,
         licenses_certifications = case when p_item_key = 'licenses_certifications' then false else licenses_certifications end,
         confidentiality_agreement = case when p_item_key = 'confidentiality_agreement' then false else confidentiality_agreement end,
         parking_pass     = case when p_item_key = 'parking_pass' then false else parking_pass end,
         attendance_policies = case when p_item_key = 'attendance_policies' then false else attendance_policies end,
         background_check_url = case when p_item_key = 'background_check' then p_url else background_check_url end,
         id_check_url         = case when p_item_key = 'id_check' then p_url else id_check_url end,
         profile_picture_url  = case when p_item_key = 'profile_picture' then p_url else profile_picture_url end,
         immunization_url     = case when p_item_key = 'immunization' then p_url else immunization_url end,
         tb_test_url          = case when p_item_key = 'tb_test' then p_url else tb_test_url end,
         licenses_url         = case when p_item_key = 'licenses_certifications' then p_url else licenses_url end,
         confidentiality_url  = case when p_item_key = 'confidentiality_agreement' then p_url else confidentiality_url end,
         parking_pass_url     = case when p_item_key = 'parking_pass' then p_url else parking_pass_url end,
         attendance_policies_url = case when p_item_key = 'attendance_policies' then p_url else attendance_policies_url end,
         volunteer_uploads    = array(
           select distinct k
             from unnest(coalesce(volunteer_uploads, '{}'::text[]) || array[p_item_key]) as t(k)
         ),
         updated_at = now()
   where applicant_id = p_applicant_id;

  -- Return the replaced path (never the one just written) so the caller can
  -- delete that file.
  return case when v_current is distinct from p_url then v_current end;
end;
$$;

revoke all on function public.volunteer_set_checklist_file(uuid, text, text, text) from public, anon;
grant execute on function public.volunteer_set_checklist_file(uuid, text, text, text) to authenticated;

-- ─── 2b. Admin write RPC ─────────────────────────────────────────────────────
-- Used by the pipeline's onboarding checklist upload/replace. Writes only the
-- chosen item's URL and clears its volunteer-upload flag, so another admin's
-- or volunteer's concurrent uploads on other items are never reverted.
-- Like the volunteer RPC above, it accepts an optional p_expected_url, returns
-- the path it replaced so the caller can delete that file, and rejects a NULL
-- item key or applicant id.

drop function if exists public.admin_set_checklist_file(uuid, text, text);

create or replace function public.admin_set_checklist_file(
  p_applicant_id uuid,
  p_item_key text,
  p_url text,
  p_expected_url text default null
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current text;
begin
  if not exists (
    select 1 from public.profiles p
     where p.id = auth.uid() and p.role = 'admin'
  ) then
    raise exception 'Not authorized';
  end if;

  if p_applicant_id is null then
    raise exception 'Missing application';
  end if;

  if p_url is null or length(trim(p_url)) = 0 then
    raise exception 'Missing file path';
  end if;

  if p_url not like (p_applicant_id::text || '/%') then
    raise exception 'Invalid file path';
  end if;

  if p_item_key is null or p_item_key not in (
    'background_check', 'id_check', 'profile_picture', 'immunization', 'tb_test', 'licenses_certifications'
  ) then
    raise exception 'Unknown document type';
  end if;

  if not exists (
    select 1 from public.volunteer_applications va where va.id = p_applicant_id
  ) then
    raise exception 'Application not found';
  end if;

  insert into public.onboarding_checklists (
    applicant_id,
    background_check,
    id_check,
    immunization,
    tb_test,
    licenses_certifications,
    confidentiality_agreement,
    parking_pass,
    attendance_policies,
    welcome_packet,
    volunteer_uploads
  )
  values (p_applicant_id, false, false, false, false, false, false, false, false, false, '{}')
  on conflict (applicant_id) do nothing;

  -- Lock the row and read this item's current path.
  select case p_item_key
           when 'background_check'         then background_check_url
           when 'id_check'                 then id_check_url
           when 'profile_picture'          then profile_picture_url
           when 'immunization'             then immunization_url
           when 'tb_test'                  then tb_test_url
           when 'licenses_certifications'  then licenses_url
         end
    into v_current
    from public.onboarding_checklists
   where applicant_id = p_applicant_id
     for update;

  if p_expected_url is not null
     and coalesce(v_current, '') <> p_expected_url then
    raise exception 'File conflict: this document was changed by someone else. Reload and try again.'
      using errcode = 'PT409';
  end if;

  update public.onboarding_checklists
     set background_check_url = case when p_item_key = 'background_check' then p_url else background_check_url end,
         id_check_url         = case when p_item_key = 'id_check' then p_url else id_check_url end,
         profile_picture_url  = case when p_item_key = 'profile_picture' then p_url else profile_picture_url end,
         immunization_url     = case when p_item_key = 'immunization' then p_url else immunization_url end,
         tb_test_url          = case when p_item_key = 'tb_test' then p_url else tb_test_url end,
         licenses_url         = case when p_item_key = 'licenses_certifications' then p_url else licenses_url end,
         volunteer_uploads    = array(
           select distinct k
             from unnest(coalesce(volunteer_uploads, '{}'::text[])) as t(k)
            where k <> p_item_key
         ),
         updated_at = now()
   where applicant_id = p_applicant_id;

  -- Return the replaced path (never the one just written) so the caller can
  -- delete that file.
  return case when v_current is distinct from p_url then v_current end;
end;
$$;

revoke all on function public.admin_set_checklist_file(uuid, text, text, text) from public, anon;
grant execute on function public.admin_set_checklist_file(uuid, text, text, text) to authenticated;

-- ─── 3. Volunteer read access ────────────────────────────────────────────────
-- The portal loads the applicant row itself (stage + onboarding fields) using
-- the signed-in user's email, so that read must be allowed too.
do $$
begin
  if not exists (
    select 1 from pg_policies
     where schemaname = 'public'
       and tablename = 'volunteer_applications'
       and policyname = 'Volunteers can read own application'
  ) then
    create policy "Volunteers can read own application"
      on public.volunteer_applications
      for select
      to authenticated
      using (lower(email) = lower(auth.jwt() ->> 'email'));
  end if;
end
$$;

alter table public.onboarding_checklists enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
     where schemaname = 'public'
       and tablename = 'onboarding_checklists'
       and policyname = 'Volunteers can read own onboarding checklist'
  ) then
    create policy "Volunteers can read own onboarding checklist"
      on public.onboarding_checklists
      for select
      to authenticated
      using (
        exists (
          select 1
            from public.volunteer_applications va
           where va.id = onboarding_checklists.applicant_id
             and lower(va.email) = lower(auth.jwt() ->> 'email')
        )
      );
  end if;
end
$$;

-- The profile picture is a single image per volunteer, stored in its own
-- bucket like the other uploaded documents. Create it if it is missing so the
-- new checklist item works without a manual dashboard step.
insert into storage.buckets (id, name, public)
values ('onboarding-profile-pictures', 'onboarding-profile-pictures', false)
on conflict (id) do nothing;

insert into storage.buckets (id, name, public)
values ('onboarding-attendance-policies', 'onboarding-attendance-policies', false)
on conflict (id) do nothing;

-- ─── 4. Volunteer storage access ─────────────────────────────────────────────
-- Files are written to <application id>/<item key>-<timestamp>.zip by
-- app/volunteer/page.js, matching the admin pipeline's path scheme. The form
-- documents (parking pass, confidentiality agreement, attendance policies) are
-- written the same way, with .pdf instead of .zip.
--
-- Safe to re-run: each policy is dropped and recreated with the same name and
-- the full bucket list, so an already-applied run picks up the form buckets.

drop policy if exists "Volunteers can read own onboarding documents" on storage.objects;
create policy "Volunteers can read own onboarding documents"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = any (array[
      'onboarding-background-checks',
      'onboarding-ids',
      'onboarding-profile-pictures',
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.volunteer_applications va
       where va.id::text = (storage.foldername(name))[1]
         and lower(va.email) = lower(auth.jwt() ->> 'email')
    )
  );

drop policy if exists "Volunteers can upload own onboarding documents" on storage.objects;
create policy "Volunteers can upload own onboarding documents"
  on storage.objects
  for insert
  to authenticated
  with check (
    bucket_id = any (array[
      'onboarding-background-checks',
      'onboarding-ids',
      'onboarding-profile-pictures',
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.volunteer_applications va
       where va.id::text = (storage.foldername(name))[1]
         and lower(va.email) = lower(auth.jwt() ->> 'email')
    )
  );

drop policy if exists "Volunteers can update own onboarding documents" on storage.objects;
create policy "Volunteers can update own onboarding documents"
  on storage.objects
  for update
  to authenticated
  using (
    bucket_id = any (array[
      'onboarding-background-checks',
      'onboarding-ids',
      'onboarding-profile-pictures',
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.volunteer_applications va
       where va.id::text = (storage.foldername(name))[1]
         and lower(va.email) = lower(auth.jwt() ->> 'email')
    )
  )
  with check (
    bucket_id = any (array[
      'onboarding-background-checks',
      'onboarding-ids',
      'onboarding-profile-pictures',
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.volunteer_applications va
       where va.id::text = (storage.foldername(name))[1]
         and lower(va.email) = lower(auth.jwt() ->> 'email')
    )
  );

-- ─── 5. Retire the "training" pipeline stage ─────────────────────────────────
-- The Training stage was removed from the admin pipeline. Anyone still sitting
-- in it is added to the waitlist and their application is marked completed.
--
-- Rules:
--   * Only applicants with an existing volunteer profile are added to the
--     waitlist (training-stage rows should always have one).
--   * An existing waitlist entry is never duplicated; the applicant is just
--     moved to completed.
--   * Availability/roles come from the onboarding columns and default to empty
--     arrays, matching the app's waitlist hand-off behaviour.
--
-- Safe to re-run: once no rows remain in 'training', this is a no-op.

do $$
declare
  r record;
begin
  for r in
    select va.id,
           va.volunteer_id,
           coalesce(va.onboard_preferred_slots, '{}'::text[]) as preferred_slots,
           coalesce(va.onboard_preferred_roles, '{}'::text[]) as preferred_roles
      from public.volunteer_applications va
     where va.stage = 'training'
  loop
    if r.volunteer_id is not null
       and exists (
         select 1 from public.profiles p where p.id = r.volunteer_id
       )
       and not exists (
         select 1 from public.waitlist w where w.volunteer_id = r.volunteer_id
       )
    then
      insert into public.waitlist (
        volunteer_id,
        preferred_slots,
        preferred_roles,
        source,
        added_by
      )
      values (
        r.volunteer_id,
        r.preferred_slots,
        r.preferred_roles,
        'pipeline',
        coalesce(
          (select p.id from public.profiles p
            where p.role = 'admin'
            order by p.id
            limit 1),
          r.volunteer_id
        )
      );
    end if;

    update public.volunteer_applications
       set stage = 'completed',
           stage_updated_at = now()
     where id = r.id;
  end loop;
end
$$;

-- ─── 6. Remove trained roles column on profiles ──────────────────────────────
-- The trained/training tracking column is no longer used. Drop it if an
-- earlier run of this migration already added it.
--
-- Safe to re-run: drop column if exists is a no-op when already removed.

alter table public.profiles
  drop column if exists trained_roles;

-- ─── 7. Admin access to the onboarding document buckets ─────────────────────
-- The pipeline lists the files inside each stored zip with
-- storage.download(), which needs SELECT on storage.objects. The only storage
-- policies in this file are scoped to the volunteer who uploaded the file, so
-- an admin session matched no policy at all and every item failed with
-- "Couldn't read the uploaded files". Admins already upload/replace/remove
-- these documents in the pipeline, so grant the matching read/write access on
-- the five buckets it reads from.
--
-- Safe to re-run: the policy is only created when it is missing.

do $$
begin
  if not exists (
    select 1 from pg_policies
     where schemaname = 'storage'
       and tablename = 'objects'
       and policyname = 'Admins can manage onboarding documents'
  ) then
    create policy "Admins can manage onboarding documents"
      on storage.objects
      for all
      to authenticated
      using (
        bucket_id = any (array[
          'onboarding-background-checks',
          'onboarding-ids',
          'onboarding-profile-pictures',
          'onboarding-immunizations',
          'onboarding-tb-tests',
          'onboarding-licenses'
        ])
        and exists (
          select 1
            from public.profiles p
           where p.id = auth.uid()
             and p.role = 'admin'
        )
      )
      with check (
        bucket_id = any (array[
          'onboarding-background-checks',
          'onboarding-ids',
          'onboarding-profile-pictures',
          'onboarding-immunizations',
          'onboarding-tb-tests',
          'onboarding-licenses'
        ])
        and exists (
          select 1
            from public.profiles p
           where p.id = auth.uid()
             and p.role = 'admin'
        )
      );
  end if;
end
$$;

-- ─── 8. Admin access to the onboarding form document buckets ────────────────
-- The parking pass, confidentiality agreement, and attendance policies live in
-- their own buckets (the volunteer or an admin fills out the form and the PDF
-- is saved there). The pipeline uploads those PDFs and opens them from the
-- onboarding checklist, which needs the same read/write access as the upload
-- buckets.
--
-- Safe to re-run: the policy is dropped and recreated with the full bucket
-- list, so an already-applied run picks up new form buckets.

drop policy if exists "Admins can manage onboarding form documents" on storage.objects;
create policy "Admins can manage onboarding form documents"
  on storage.objects
  for all
  to authenticated
  using (
    bucket_id = any (array[
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.profiles p
       where p.id = auth.uid()
         and p.role = 'admin'
    )
  )
  with check (
    bucket_id = any (array[
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.profiles p
       where p.id = auth.uid()
         and p.role = 'admin'
    )
  );

-- ─── 8b. Admin access to the resumes bucket ─────────────────────────────────
-- The Recently Added panel treats the resume like every other document: the
-- admin can attach additional resume files, which are stored as a zip in the
-- "resumes" bucket under <application id>/resume-<timestamp>.zip, with
-- volunteer_applications.resume_url pointing at it. Listing the files inside
-- the archive needs SELECT on storage.objects, and attaching/replacing needs
-- INSERT/UPDATE/DELETE.
--
-- Safe to re-run: the policy is only created when it is missing, and it is
-- additive — it never replaces an existing policy.

do $$
begin
  if not exists (
    select 1 from pg_policies
     where schemaname = 'storage'
       and tablename = 'objects'
       and policyname = 'Admins can manage resumes'
  ) then
    create policy "Admins can manage resumes"
      on storage.objects
      for all
      to authenticated
      using (
        bucket_id = 'resumes'
        and exists (
          select 1
            from public.profiles p
           where p.id = auth.uid()
             and p.role = 'admin'
        )
      )
      with check (
        bucket_id = 'resumes'
        and exists (
          select 1
            from public.profiles p
           where p.id = auth.uid()
             and p.role = 'admin'
        )
      );
  end if;
end
$$;

-- ─── 9. Volunteer onboarding affiliation save ────────────────────────────────
-- The volunteer portal now offers the same affiliation step the admin
-- pipeline shows during onboarding. Volunteers only have SELECT access to
-- their own application row, so this RPC writes exactly two fields:
-- onboard_affiliation and onboard_affil_data. It deliberately does not accept
-- or write onboard_default_role — default position remains admin-only.
--
-- Validation mirrors the pipeline's Step 1: an affiliation is required,
-- missionaries need their SMA name/contact, students need a school, and
-- interns need their school/department/advisor details.
--
-- onboard_affil_data is merged into the stored value, not replaced:
--   * Only keys present in p_affil_data are written; keys the caller did not
--     send keep their stored value (e.g. admin-entered tb_exp / license_exp).
--   * Stored keys outside the allowed list are preserved.
--   * Sending a key with an empty string or JSON null explicitly clears it.
--   * Required-field validation runs against the merged result, so a volunteer
--     who already has a school on file need not resend it.
--   * The row is locked while merging, so a concurrent save cannot be lost.
-- Switching affiliation keeps the fields of the old one on file; they are
-- stored under their own keys and are simply unused.
-- A NULL applicant id is rejected.
--
-- Safe to re-run: the function is replaced wholesale (same signature).

create or replace function public.volunteer_save_onboarding_affiliation(
  p_applicant_id uuid,
  p_affiliation text,
  p_affil_data jsonb default '{}'::jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email    text  := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_aff      text  := lower(btrim(coalesce(p_affiliation, '')));
  v_in       jsonb := coalesce(p_affil_data, '{}'::jsonb);
  v_allowed  constant text[] := array[
    'sma_name', 'sma_contact', 'school', 'major',
    'intern_school', 'intern_department', 'advisor_name', 'advisor_contact',
    'credentials', 'license_exp', 'bls_exp', 'dea_exp', 'ftca_exp', 'tb_exp'
  ];
  v_existing jsonb;
  v_sent     jsonb;
  v_merged   jsonb;
begin
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;

  if p_applicant_id is null then
    raise exception 'Missing application';
  end if;

  if jsonb_typeof(v_in) is distinct from 'object' then
    raise exception 'Invalid affiliation details';
  end if;

  if v_aff not in ('missionary', 'student', 'intern', 'volunteer', 'provider') then
    raise exception 'Unknown affiliation';
  end if;

  -- Lock the caller's own onboarding row and read what is stored today.
  select case when jsonb_typeof(onboard_affil_data) = 'object'
              then onboard_affil_data
              else '{}'::jsonb
         end
    into v_existing
    from public.volunteer_applications
   where id = p_applicant_id
     and lower(email) = v_email
     and stage = 'onboarding'
     for update;

  if not found then
    raise exception 'Application not found or not in onboarding';
  end if;

  -- Keep only the fields the onboarding affiliation step owns, and only those
  -- that were actually sent, so a client cannot write arbitrary JSON into the
  -- application row and cannot blank fields it did not mention.
  select coalesce(jsonb_object_agg(t.k, to_jsonb(coalesce(v_in ->> t.k, ''))), '{}'::jsonb)
    into v_sent
    from unnest(v_allowed) as t(k)
   where v_in ? t.k;

  v_merged := v_existing || v_sent;

  if v_aff = 'missionary'
     and (
       nullif(btrim(coalesce(v_merged ->> 'sma_name', '')), '') is null
       or nullif(btrim(coalesce(v_merged ->> 'sma_contact', '')), '') is null
     ) then
    raise exception 'SMA name and contact are required for missionaries';
  end if;

  if v_aff = 'student'
     and nullif(btrim(coalesce(v_merged ->> 'school', '')), '') is null then
    raise exception 'School is required for students';
  end if;

  if v_aff = 'intern'
     and (
       nullif(btrim(coalesce(v_merged ->> 'intern_school', '')), '') is null
       or nullif(btrim(coalesce(v_merged ->> 'intern_department', '')), '') is null
       or nullif(btrim(coalesce(v_merged ->> 'advisor_name', '')), '') is null
       or nullif(btrim(coalesce(v_merged ->> 'advisor_contact', '')), '') is null
     ) then
    raise exception 'Internship details are required for interns';
  end if;

  update public.volunteer_applications
     set onboard_affiliation = v_aff,
         onboard_affil_data = v_merged
   where id = p_applicant_id
     and lower(email) = v_email
     and stage = 'onboarding';

  if not found then
    raise exception 'Application not found or not in onboarding';
  end if;
end;
$$;

revoke all on function public.volunteer_save_onboarding_affiliation(uuid, text, jsonb) from public, anon;
grant execute on function public.volunteer_save_onboarding_affiliation(uuid, text, jsonb) to authenticated;

-- ─── 10. Volunteer clears one checklist approval ─────────────────────────────
-- The volunteer portal lets a volunteer edit their TB expiration date after an
-- admin approved the TB test. Volunteers have SELECT-only access to
-- onboarding_checklists, so a direct UPDATE would match 0 rows and return no
-- error — the UI would report success while the item stayed approved. This RPC
-- clears exactly one item's approval tick (and nothing else) for the
-- volunteer's own application.
-- A NULL item key or applicant id is rejected.
--
-- Safe to re-run: the function is replaced wholesale (same signature).

create or replace function public.volunteer_clear_checklist_approval(
  p_applicant_id uuid,
  p_item_key text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
begin
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;

  if p_applicant_id is null then
    raise exception 'Missing application';
  end if;

  if p_item_key is null or p_item_key not in (
    'background_check', 'id_check', 'profile_picture', 'immunization', 'tb_test', 'licenses_certifications',
    'confidentiality_agreement', 'parking_pass', 'attendance_policies'
  ) then
    raise exception 'Unknown document type';
  end if;

  if not exists (
    select 1 from public.volunteer_applications va
     where va.id = p_applicant_id
       and lower(va.email) = v_email
       and va.stage = 'onboarding'
  ) then
    raise exception 'Application not found or not in onboarding';
  end if;

  update public.onboarding_checklists
     set background_check = case when p_item_key = 'background_check' then false else background_check end,
         id_check         = case when p_item_key = 'id_check' then false else id_check end,
         profile_picture  = case when p_item_key = 'profile_picture' then false else profile_picture end,
         immunization     = case when p_item_key = 'immunization' then false else immunization end,
         tb_test          = case when p_item_key = 'tb_test' then false else tb_test end,
         licenses_certifications = case when p_item_key = 'licenses_certifications' then false else licenses_certifications end,
         confidentiality_agreement = case when p_item_key = 'confidentiality_agreement' then false else confidentiality_agreement end,
         parking_pass     = case when p_item_key = 'parking_pass' then false else parking_pass end,
         attendance_policies = case when p_item_key = 'attendance_policies' then false else attendance_policies end,
         updated_at = now()
   where applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.volunteer_clear_checklist_approval(uuid, text) from public, anon;
grant execute on function public.volunteer_clear_checklist_approval(uuid, text) to authenticated;

-- ─── 11. Volunteer clears a checklist document path ──────────────────────────
-- Removing the last file from a document used to store an empty zip, because
-- volunteer_set_checklist_file rejects a null path. That left the checklist
-- pointing at a document with no files, which looked "approved" to the
-- required-document counter and could not be removed from either UI. This RPC
-- clears just that item's URL (and its approval tick) for the volunteer's own
-- application.
-- Accepts an optional p_expected_url (same rules as the set RPCs): a clear that
-- arrives after someone else replaced the file is rejected instead of wiping
-- their file. Returns the cleared path so the caller can delete the stored
-- file. A NULL item key or applicant id is rejected.
--
-- Any older version of the function with a different argument list is dropped
-- first, so only one version exists (two would make calls ambiguous).

drop function if exists public.volunteer_clear_checklist_file(uuid, text);

create or replace function public.volunteer_clear_checklist_file(
  p_applicant_id uuid,
  p_item_key text,
  p_expected_url text default null
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email   text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_current text;
begin
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;

  if p_applicant_id is null then
    raise exception 'Missing application';
  end if;

  if p_item_key is null or p_item_key not in (
    'background_check', 'id_check', 'profile_picture', 'immunization', 'tb_test', 'licenses_certifications',
    'confidentiality_agreement', 'parking_pass', 'attendance_policies'
  ) then
    raise exception 'Unknown document type';
  end if;

  if not exists (
    select 1 from public.volunteer_applications va
     where va.id = p_applicant_id
       and lower(va.email) = v_email
       and va.stage = 'onboarding'
  ) then
    raise exception 'Application not found or not in onboarding';
  end if;

  -- Lock the row and read this item's current path.
  select case p_item_key
           when 'background_check'           then background_check_url
           when 'id_check'                   then id_check_url
           when 'profile_picture'            then profile_picture_url
           when 'immunization'               then immunization_url
           when 'tb_test'                    then tb_test_url
           when 'licenses_certifications'    then licenses_url
           when 'confidentiality_agreement'  then confidentiality_url
           when 'parking_pass'               then parking_pass_url
           when 'attendance_policies'        then attendance_policies_url
         end
    into v_current
    from public.onboarding_checklists
   where applicant_id = p_applicant_id
     for update;

  if p_expected_url is not null
     and coalesce(v_current, '') <> p_expected_url then
    raise exception 'File conflict: this document was changed by someone else. Reload and try again.'
      using errcode = 'PT409';
  end if;

  update public.onboarding_checklists
     set background_check_url = case when p_item_key = 'background_check' then null else background_check_url end,
         id_check_url         = case when p_item_key = 'id_check' then null else id_check_url end,
         profile_picture_url  = case when p_item_key = 'profile_picture' then null else profile_picture_url end,
         immunization_url     = case when p_item_key = 'immunization' then null else immunization_url end,
         tb_test_url          = case when p_item_key = 'tb_test' then null else tb_test_url end,
         licenses_url         = case when p_item_key = 'licenses_certifications' then null else licenses_url end,
         confidentiality_url  = case when p_item_key = 'confidentiality_agreement' then null else confidentiality_url end,
         parking_pass_url     = case when p_item_key = 'parking_pass' then null else parking_pass_url end,
         attendance_policies_url = case when p_item_key = 'attendance_policies' then null else attendance_policies_url end,
         background_check = case when p_item_key = 'background_check' then false else background_check end,
         id_check         = case when p_item_key = 'id_check' then false else id_check end,
         profile_picture  = case when p_item_key = 'profile_picture' then false else profile_picture end,
         immunization     = case when p_item_key = 'immunization' then false else immunization end,
         tb_test          = case when p_item_key = 'tb_test' then false else tb_test end,
         licenses_certifications = case when p_item_key = 'licenses_certifications' then false else licenses_certifications end,
         confidentiality_agreement = case when p_item_key = 'confidentiality_agreement' then false else confidentiality_agreement end,
         parking_pass     = case when p_item_key = 'parking_pass' then false else parking_pass end,
         attendance_policies = case when p_item_key = 'attendance_policies' then false else attendance_policies end,
         volunteer_uploads = array(
           select distinct k
             from unnest(coalesce(volunteer_uploads, '{}'::text[])) as t(k)
            where k <> p_item_key
         ),
         updated_at = now()
   where applicant_id = p_applicant_id;

  -- Return the cleared path so the caller can delete that file.
  return v_current;
end;
$$;

revoke all on function public.volunteer_clear_checklist_file(uuid, text, text) from public, anon;
grant execute on function public.volunteer_clear_checklist_file(uuid, text, text) to authenticated;

-- ─── 12. Volunteer deletes their own superseded onboarding files ─────────────
-- The upload flow deletes the zip/PDF it replaces. Volunteers previously had
-- select/insert/update but no DELETE policy, so those deletes always failed
-- and old files piled up in Storage. Scoped to the applicant's own folder,
-- same buckets as the read/insert/update policies.

drop policy if exists "Volunteers can delete own onboarding documents" on storage.objects;
create policy "Volunteers can delete own onboarding documents"
  on storage.objects
  for delete
  to authenticated
  using (
    bucket_id = any (array[
      'onboarding-background-checks',
      'onboarding-ids',
      'onboarding-profile-pictures',
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes',
      'onboarding-attendance-policies'
    ])
    and exists (
      select 1
        from public.volunteer_applications va
       where va.id::text = (storage.foldername(name))[1]
         and lower(va.email) = lower(auth.jwt() ->> 'email')
    )
  );

-- ─── 13. Refresh the API schema cache ────────────────────────────────────────
-- Asks PostgREST to reload its schema cache so the function signatures above
-- are picked up. Harmless if it has already reloaded.
notify pgrst, 'reload schema';