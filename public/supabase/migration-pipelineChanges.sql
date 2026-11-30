-- Volunteer-facing onboarding document uploads
--
-- Safe to re-run: the RPCs are replaced wholesale and each policy is dropped
-- and recreated with the same (or a wider) definition.
--
-- 1. Adds onboarding_checklists.volunteer_uploads so the admin pipeline can
--    flag files that were uploaded by the volunteer. Existing rows get an
--    empty array, which is interpreted as "uploaded by an admin".
-- 2. Adds an RPC that lets a volunteer write only the file path for their own
--    onboarding row (clearing that item's approval tick so an admin can review
--    the new file), plus an admin RPC that writes only one item's path without
--    clobbering other columns. The volunteer RPC allows the write even when
--    the item isn't required for their position or is already approved — the
--    approval tick is cleared instead so the new files get re-reviewed.
--    The five uploaded documents are covered, plus the two documents the
--    volunteer fills out as a form (parking pass, confidentiality agreement),
--    whose PDF is saved for them instead of being attached.
-- 3. Adds SELECT access so volunteers can read their own application row and
--    checklist state.
-- 4. Adds storage policies for the seven volunteer-facing onboarding buckets,
--    scoped to the applicant's own folder (<application id>/...).
-- 5. Grants admins full access to the "resumes" bucket, so the Recently Added
--    panel can attach additional resume files (stored as a zip alongside the
--    other documents) and list/open the files inside it.

-- ─── 1. Uploader tracking ────────────────────────────────────────────────────
alter table public.onboarding_checklists
  add column if not exists volunteer_uploads text[] not null default '{}';

comment on column public.onboarding_checklists.volunteer_uploads is
  'Checklist item keys whose current file was uploaded by the volunteer. Empty/missing key = admin upload.';

-- The two form documents (parking pass, confidentiality agreement) store their
-- PDF path here. The columns are only added when missing, so this is a no-op on
-- a table that already has them.
alter table public.onboarding_checklists
  add column if not exists confidentiality_url text;

alter table public.onboarding_checklists
  add column if not exists parking_pass_url text;

-- ─── 2. Volunteer write RPC ──────────────────────────────────────────────────
create or replace function public.volunteer_set_checklist_file(
  p_applicant_id uuid,
  p_item_key text,
  p_url text
) returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_app   record;
begin
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;

  if p_url is null or length(trim(p_url)) = 0 then
    raise exception 'Missing file path';
  end if;

  if p_url not like (p_applicant_id::text || '/%') then
    raise exception 'Invalid file path';
  end if;

  if p_item_key not in (
    'background_check', 'id_check', 'immunization', 'tb_test', 'licenses_certifications',
    'confidentiality_agreement', 'parking_pass'
  ) then
    raise exception 'Unknown document type';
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
    welcome_packet,
    volunteer_uploads
  )
  values (p_applicant_id, false, false, false, false, false, false, false, false, '{}')
  on conflict (applicant_id) do nothing;

  update public.onboarding_checklists
     set background_check = case when p_item_key = 'background_check' then false else background_check end,
         id_check         = case when p_item_key = 'id_check' then false else id_check end,
         immunization     = case when p_item_key = 'immunization' then false else immunization end,
         tb_test          = case when p_item_key = 'tb_test' then false else tb_test end,
         licenses_certifications = case when p_item_key = 'licenses_certifications' then false else licenses_certifications end,
         confidentiality_agreement = case when p_item_key = 'confidentiality_agreement' then false else confidentiality_agreement end,
         parking_pass     = case when p_item_key = 'parking_pass' then false else parking_pass end,
         background_check_url = case when p_item_key = 'background_check' then p_url else background_check_url end,
         id_check_url         = case when p_item_key = 'id_check' then p_url else id_check_url end,
         immunization_url     = case when p_item_key = 'immunization' then p_url else immunization_url end,
         tb_test_url          = case when p_item_key = 'tb_test' then p_url else tb_test_url end,
         licenses_url         = case when p_item_key = 'licenses_certifications' then p_url else licenses_url end,
         confidentiality_url  = case when p_item_key = 'confidentiality_agreement' then p_url else confidentiality_url end,
         parking_pass_url     = case when p_item_key = 'parking_pass' then p_url else parking_pass_url end,
         volunteer_uploads    = array(
           select distinct k
             from unnest(coalesce(volunteer_uploads, '{}'::text[]) || array[p_item_key]) as t(k)
         ),
         updated_at = now()
   where applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.volunteer_set_checklist_file(uuid, text, text) from public;
grant execute on function public.volunteer_set_checklist_file(uuid, text, text) to authenticated;

-- ─── 2b. Admin write RPC ─────────────────────────────────────────────────────
-- Used by the pipeline's onboarding checklist upload/replace. Writes only the
-- chosen item's URL and clears its volunteer-upload flag, so another admin's
-- or volunteer's concurrent uploads on other items are never reverted.
create or replace function public.admin_set_checklist_file(
  p_applicant_id uuid,
  p_item_key text,
  p_url text
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1 from public.profiles p
     where p.id = auth.uid() and p.role = 'admin'
  ) then
    raise exception 'Not authorized';
  end if;

  if p_url is null or length(trim(p_url)) = 0 then
    raise exception 'Missing file path';
  end if;

  if p_url not like (p_applicant_id::text || '/%') then
    raise exception 'Invalid file path';
  end if;

  if p_item_key not in (
    'background_check', 'id_check', 'immunization', 'tb_test', 'licenses_certifications'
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
    welcome_packet,
    volunteer_uploads
  )
  values (p_applicant_id, false, false, false, false, false, false, false, false, '{}')
  on conflict (applicant_id) do nothing;

  update public.onboarding_checklists
     set background_check_url = case when p_item_key = 'background_check' then p_url else background_check_url end,
         id_check_url         = case when p_item_key = 'id_check' then p_url else id_check_url end,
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
end;
$$;

revoke all on function public.admin_set_checklist_file(uuid, text, text) from public;
grant execute on function public.admin_set_checklist_file(uuid, text, text) to authenticated;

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

-- ─── 4. Volunteer storage access ─────────────────────────────────────────────
-- Files are written to <application id>/<item key>-<timestamp>.zip by
-- app/volunteer/page.js, matching the admin pipeline's path scheme. The two
-- form documents (parking pass, confidentiality agreement) are written the
-- same way, with .pdf instead of .zip.
--
-- Safe to re-run: each policy is dropped and recreated with the same name and
-- the full bucket list, so an already-applied run picks up the two form
-- buckets.

drop policy if exists "Volunteers can read own onboarding documents" on storage.objects;
create policy "Volunteers can read own onboarding documents"
  on storage.objects
  for select
  to authenticated
  using (
    bucket_id = any (array[
      'onboarding-background-checks',
      'onboarding-ids',
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes'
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
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes'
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
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes'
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
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes'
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

-- ─── 6. Trained roles on profiles ────────────────────────────────────────────
-- Splits "trained roles" out of waitlist.preferred_roles (which now means the
-- roles a volunteer *wants* to work). profiles.trained_roles records the roles
-- a volunteer has actually been trained in.
--
-- Safe to re-run: the column is only added when missing, and existing rows are
-- back-filled with the default empty array ('{}' = []).

alter table public.profiles
  add column if not exists trained_roles text[] not null default '{}';

comment on column public.profiles.trained_roles is
  'Roles this volunteer has been trained in. Empty array = no trained roles yet.';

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
-- The parking pass and confidentiality agreement live in their own buckets
-- (the volunteer or an admin fills out the form and the PDF is saved there).
-- The pipeline uploads those PDFs and opens them from the onboarding
-- checklist, which needs the same read/write access as the five upload
-- buckets.
--
-- Safe to re-run: the policy is only created when it is missing, and it is
-- additive — it never replaces an existing policy.

do $$
begin
  if not exists (
    select 1 from pg_policies
     where schemaname = 'storage'
       and tablename = 'objects'
       and policyname = 'Admins can manage onboarding form documents'
  ) then
    create policy "Admins can manage onboarding form documents"
      on storage.objects
      for all
      to authenticated
      using (
        bucket_id = any (array[
          'onboarding-confidentiality',
          'onboarding-parking-passes'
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
          'onboarding-parking-passes'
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
-- Safe to re-run: the function is replaced wholesale.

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
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_aff   text := lower(btrim(coalesce(p_affiliation, '')));
  v_data  jsonb := coalesce(p_affil_data, '{}'::jsonb);
begin
  if v_email = '' then
    raise exception 'Not authenticated';
  end if;

  if jsonb_typeof(v_data) is distinct from 'object' then
    raise exception 'Invalid affiliation details';
  end if;

  if v_aff not in ('missionary', 'student', 'intern', 'volunteer', 'provider') then
    raise exception 'Unknown affiliation';
  end if;

  -- Keep only the fields the onboarding affiliation step owns, so a client
  -- cannot write arbitrary JSON into the application row.
  v_data := jsonb_build_object(
    'sma_name',         coalesce(v_data ->> 'sma_name', ''),
    'sma_contact',      coalesce(v_data ->> 'sma_contact', ''),
    'school',           coalesce(v_data ->> 'school', ''),
    'major',            coalesce(v_data ->> 'major', ''),
    'intern_school',    coalesce(v_data ->> 'intern_school', ''),
    'intern_department', coalesce(v_data ->> 'intern_department', ''),
    'advisor_name',     coalesce(v_data ->> 'advisor_name', ''),
    'advisor_contact',  coalesce(v_data ->> 'advisor_contact', ''),
    'credentials',      coalesce(v_data ->> 'credentials', ''),
    'license_exp',      coalesce(v_data ->> 'license_exp', ''),
    'bls_exp',          coalesce(v_data ->> 'bls_exp', ''),
    'dea_exp',          coalesce(v_data ->> 'dea_exp', ''),
    'ftca_exp',         coalesce(v_data ->> 'ftca_exp', ''),
    'tb_exp',           coalesce(v_data ->> 'tb_exp', '')
  );

  if v_aff = 'missionary'
     and (
       nullif(btrim(coalesce(v_data ->> 'sma_name', '')), '') is null
       or nullif(btrim(coalesce(v_data ->> 'sma_contact', '')), '') is null
     ) then
    raise exception 'SMA name and contact are required for missionaries';
  end if;

  if v_aff = 'student'
     and nullif(btrim(coalesce(v_data ->> 'school', '')), '') is null then
    raise exception 'School is required for students';
  end if;

  if v_aff = 'intern'
     and (
       nullif(btrim(coalesce(v_data ->> 'intern_school', '')), '') is null
       or nullif(btrim(coalesce(v_data ->> 'intern_department', '')), '') is null
       or nullif(btrim(coalesce(v_data ->> 'advisor_name', '')), '') is null
       or nullif(btrim(coalesce(v_data ->> 'advisor_contact', '')), '') is null
     ) then
    raise exception 'Internship details are required for interns';
  end if;

  update public.volunteer_applications
     set onboard_affiliation = v_aff,
         onboard_affil_data = v_data
   where id = p_applicant_id
     and lower(email) = v_email
     and stage = 'onboarding';

  if not found then
    raise exception 'Application not found or not in onboarding';
  end if;
end;
$$;

revoke all on function public.volunteer_save_onboarding_affiliation(uuid, text, jsonb) from public;
grant execute on function public.volunteer_save_onboarding_affiliation(uuid, text, jsonb) to authenticated;

-- ─── 10. Volunteer clears one checklist approval ─────────────────────────────
-- The volunteer portal lets a volunteer edit their TB expiration date after an
-- admin approved the TB test. Volunteers have SELECT-only access to
-- onboarding_checklists, so a direct UPDATE would match 0 rows and return no
-- error — the UI would report success while the item stayed approved. This RPC
-- clears exactly one item's approval tick (and nothing else) for the
-- volunteer's own application.
--
-- Safe to re-run: the function is replaced wholesale.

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

  if p_item_key not in (
    'background_check', 'id_check', 'immunization', 'tb_test', 'licenses_certifications',
    'confidentiality_agreement', 'parking_pass'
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
         immunization     = case when p_item_key = 'immunization' then false else immunization end,
         tb_test          = case when p_item_key = 'tb_test' then false else tb_test end,
         licenses_certifications = case when p_item_key = 'licenses_certifications' then false else licenses_certifications end,
         confidentiality_agreement = case when p_item_key = 'confidentiality_agreement' then false else confidentiality_agreement end,
         parking_pass     = case when p_item_key = 'parking_pass' then false else parking_pass end,
         updated_at = now()
   where applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.volunteer_clear_checklist_approval(uuid, text) from public;
grant execute on function public.volunteer_clear_checklist_approval(uuid, text) to authenticated;

-- ─── 11. Volunteer clears a checklist document path ──────────────────────────
-- Removing the last file from a document used to store an empty zip, because
-- volunteer_set_checklist_file rejects a null path. That left the checklist
-- pointing at a document with no files, which looked "approved" to the
-- required-document counter and could not be removed from either UI. This RPC
-- clears just that item's URL (and its approval tick) for the volunteer's own
-- application.
--
-- Safe to re-run: the function is replaced wholesale.

create or replace function public.volunteer_clear_checklist_file(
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

  if p_item_key not in (
    'background_check', 'id_check', 'immunization', 'tb_test', 'licenses_certifications',
    'confidentiality_agreement', 'parking_pass'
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
     set background_check_url = case when p_item_key = 'background_check' then null else background_check_url end,
         id_check_url         = case when p_item_key = 'id_check' then null else id_check_url end,
         immunization_url     = case when p_item_key = 'immunization' then null else immunization_url end,
         tb_test_url          = case when p_item_key = 'tb_test' then null else tb_test_url end,
         licenses_url         = case when p_item_key = 'licenses_certifications' then null else licenses_url end,
         confidentiality_url  = case when p_item_key = 'confidentiality_agreement' then null else confidentiality_url end,
         parking_pass_url     = case when p_item_key = 'parking_pass' then null else parking_pass_url end,
         background_check = case when p_item_key = 'background_check' then false else background_check end,
         id_check         = case when p_item_key = 'id_check' then false else id_check end,
         immunization     = case when p_item_key = 'immunization' then false else immunization end,
         tb_test          = case when p_item_key = 'tb_test' then false else tb_test end,
         licenses_certifications = case when p_item_key = 'licenses_certifications' then false else licenses_certifications end,
         confidentiality_agreement = case when p_item_key = 'confidentiality_agreement' then false else confidentiality_agreement end,
         parking_pass     = case when p_item_key = 'parking_pass' then false else parking_pass end,
         volunteer_uploads = array(
           select distinct k
             from unnest(coalesce(volunteer_uploads, '{}'::text[])) as t(k)
            where k <> p_item_key
         ),
         updated_at = now()
   where applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.volunteer_clear_checklist_file(uuid, text) from public;
grant execute on function public.volunteer_clear_checklist_file(uuid, text) to authenticated;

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
      'onboarding-immunizations',
      'onboarding-tb-tests',
      'onboarding-licenses',
      'onboarding-confidentiality',
      'onboarding-parking-passes'
    ])
    and exists (
      select 1
        from public.volunteer_applications va
       where va.id::text = (storage.foldername(name))[1]
         and lower(va.email) = lower(auth.jwt() ->> 'email')
    )
  );
