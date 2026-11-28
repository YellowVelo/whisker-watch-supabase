-- Wysker Watch — environment parity (spec 0089; punch list PA-16, PA-78)
--
-- Bugs (found by scripts/env-diff/env-diff.mjs, checked live 2026-11-27):
--   * PA-78: on prod, every NEW function in public could be run by everyone
--     (PUBLIC) unless its migration locked it on purpose. 0059 meant to stop
--     this but missed one of the two levels PostgreSQL keeps "starting
--     permissions" (default privileges) at:
--       - database-wide: pg_default_acl row for postgres with no schema
--         (shown as ALL). 0059 revoked PUBLIC there. It is {postgres=X} on
--         all three projects.
--       - per schema: pg_default_acl row for postgres in schema public.
--         0059 revoked only anon and authenticated there, not PUBLIC. Prod's
--         row still held "=X/postgres" (everyone), and a schema-level row
--         adds to the database-wide one, so everyone still got EXECUTE.
--         Dev and staging never had PUBLIC on that row.
--       Before 0065: dev {postgres=X,service_role=X}; staging {postgres=X};
--       prod {=X/postgres,postgres=X,service_role=X}. No existing function
--       is affected: every migration since 0059 sets grants explicitly and
--       no public function is runnable by anon or PUBLIC on any project.
--   * Starting permissions for new sequences in public differed on all
--     three (dev gave anon/authenticated/service_role rwU, staging only
--     {postgres=rwU/postgres}, prod rU). No sequences exist in public today.
--   * Staging lacked service_role EXECUTE on 7 trigger functions that dev
--     and prod have. Harmless (PostgreSQL doesn't check EXECUTE when a
--     trigger fires); fixed so the projects match.
--   * Prod lacked daily_check_ins_symptom_count_check. 0026 added the column
--     and its check together with "add column if not exists", and prod
--     already had the column, so the check was skipped. Prod has 0 negative
--     rows (718 total, checked 2026-11-27).
--   * private.deploy_markers had row-level security off on dev only (dev's
--     copy was created by hand from a header snippet before 0055 ran).
--
-- What this does (idempotent; same end state on dev, staging and prod
-- whatever each starts with):
--   1. PA-78: the postgres/public default-privileges row for functions
--      becomes exactly {postgres=X/postgres,service_role=X/postgres}. New
--      functions are runnable only by postgres and service_role until a
--      migration grants more on purpose (0059's rule).
--   2. The postgres/public default-privileges row for sequences becomes
--      exactly {postgres=rwU/postgres,authenticated=rU/postgres,
--      service_role=rwU/postgres}: signed-in users and the server may use
--      new sequences, logged-out visitors and PUBLIC may not, and only the
--      server may reset one (spec 0089, Before You Approve item 4).
--   3. service_role EXECUTE on the 7 trigger functions (a no-op on dev and
--      prod). No anon/authenticated change.
--   4. Adds daily_check_ins_symptom_count_check (symptom_count >= 0) only if
--      no constraint of that name exists on public.daily_check_ins (prod).
--   5. Enables row-level security on private.deploy_markers (dev in
--      effect). It has no policies; migrations read it as postgres, the
--      table owner, which bypasses row-level security, so the gates in
--      0055/0061/0063/0064 keep working.
--
-- The explicit grants to postgres in steps 1 and 2 make the owner's entry
-- explicit, so all three projects end with identical rows whatever each
-- started with. (Staging's sequence row starts as {postgres=rwU/postgres}.)
--
-- No gate marker is needed: nothing here depends on a frontend release.
-- No new functions, so function_permissions.test.ts's lists don't change.
--
-- Deploy order: after 0064 on each project (db push refuses otherwise).
--
-- Post-push step (spec 0089, 0006 Technical Standards §11): run
--
--   node scripts/env-diff/env-diff.mjs
--
-- It must exit 0 once all three projects are on the same migrations. While
-- 0064/0065 are still rolling out it reports "projects are on different
-- migrations" plus those migrations' changes; that is expected.
--
-- Undo plan (as a new forward migration; never edit this file):
--   alter table public.daily_check_ins
--     drop constraint if exists daily_check_ins_symptom_count_check;
--   alter table private.deploy_markers disable row level security;
--   -- restore Supabase's stock sequence defaults:
--   alter default privileges for role postgres in schema public
--     grant all on sequences to anon, authenticated, service_role;
--   -- revoke the 7 staging trigger grants (staging only; dev and prod had
--   -- them before 0065):
--   revoke execute on function public.handle_new_user(),
--     public.protect_pet_photo_path(), public.protect_privileged_profile_fields(),
--     public.protect_record_creator(), public.set_updated_at(),
--     public.stamp_record_author(), public.validate_profile_timezone()
--     from service_role;
--   Deliberately never restore prod's "=X/postgres" (everyone) function
--   default from step 1: that was the PA-78 hole.

-- ── 1. PA-78: new functions start locked ───────────────────────────────────
alter default privileges for role postgres in schema public
  revoke execute on functions from public, anon, authenticated;
alter default privileges for role postgres in schema public
  grant execute on functions to postgres;
alter default privileges for role postgres in schema public
  grant execute on functions to service_role;

-- ── 2. Sequence starting permissions ───────────────────────────────────────
alter default privileges for role postgres in schema public
  revoke all on sequences from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on sequences to postgres;
alter default privileges for role postgres in schema public
  grant usage, select on sequences to authenticated, service_role;
alter default privileges for role postgres in schema public
  grant update on sequences to service_role;

-- ── 3. Staging trigger grants (no-op on dev/prod) ──────────────────────────
grant execute on function
  public.handle_new_user(),
  public.protect_pet_photo_path(),
  public.protect_privileged_profile_fields(),
  public.protect_record_creator(),
  public.set_updated_at(),
  public.stamp_record_author(),
  public.validate_profile_timezone()
to service_role;

-- ── 4. Check-ins: symptom count can't be negative (prod only in effect) ────
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.daily_check_ins'::regclass
      and conname = 'daily_check_ins_symptom_count_check'
  ) then
    alter table public.daily_check_ins
      add constraint daily_check_ins_symptom_count_check
      check (symptom_count >= 0);
  end if;
end
$$;

-- ── 5. Deploy markers: row-level security on (dev only in effect) ──────────
alter table private.deploy_markers enable row level security;
