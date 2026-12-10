-- Who can see the restored data (spec 0094, FR5, AC4). Run by restore-test.sh
-- against the scratch project. Reads only, and everything is rolled back.
-- Prints one "<who>|<table>|<result>" line each, where the result is a row
-- count or the name of the function the database refused to run. No IDs.
begin;

-- Runs a count as the given database role, signed in as p_user (null for a
-- logged-out visitor). Any error other than a refusal stops the run.
create function pg_temp.probe(p_role text, p_user uuid, p_query text) returns text
language plpgsql as $$
declare
  n bigint;
  refusal text;
begin
  perform set_config(
    'request.jwt.claims',
    jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', p_role))::text,
    true);
  execute format('set local role %I', p_role);
  begin
    execute p_query into n;
  exception when insufficient_privilege then
    get stacked diagnostics refusal = message_text;
  end;
  reset role;
  if refusal is null then
    return 'rows:' || n;
  end if;
  return 'denied:' || coalesce(
    substring(refusal from '^permission denied for function ([a-z_]+)$'), 'other');
end;
$$;

-- A restored owner of a pet that has check-ins. With none, every count below
-- is 0 for them, which restore-test.sh treats as a failure.
do $$
begin
  perform set_config('drill.owner', coalesce(
    (select p.created_by::text
       from public.pets p
       join public.daily_check_ins c on c.pet_id = p.id
      where p.created_by is not null
      order by p.created_by
      limit 1),
    '00000000-0000-0000-0000-000000000000'), true);
end;
$$;

-- What the owner should see, counted without the access rules.
select 'owner_total|pets|rows:' || count(*)
  from public.pets where created_by = current_setting('drill.owner')::uuid;
select 'owner_total|daily_check_ins|rows:' || count(*)
  from public.daily_check_ins c
  join public.pets p on p.id = c.pet_id
 where p.created_by = current_setting('drill.owner')::uuid;

select 'owner|pets|' || pg_temp.probe(
  'authenticated', current_setting('drill.owner')::uuid,
  format('select count(*) from public.pets where created_by = %L',
         current_setting('drill.owner')));
select 'owner|daily_check_ins|' || pg_temp.probe(
  'authenticated', current_setting('drill.owner')::uuid,
  format('select count(*) from public.daily_check_ins c join public.pets p on p.id = c.pet_id where p.created_by = %L',
         current_setting('drill.owner')));

-- A signed-in stranger and a logged-out visitor ask for everything.
select 'stranger|pets|' || pg_temp.probe(
  'authenticated', gen_random_uuid(), 'select count(*) from public.pets');
select 'stranger|daily_check_ins|' || pg_temp.probe(
  'authenticated', gen_random_uuid(), 'select count(*) from public.daily_check_ins');
select 'logged_out|pets|' || pg_temp.probe(
  'anon', null, 'select count(*) from public.pets');
select 'logged_out|daily_check_ins|' || pg_temp.probe(
  'anon', null, 'select count(*) from public.daily_check_ins');

rollback;
