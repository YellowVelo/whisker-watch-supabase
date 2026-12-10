-- Empties the scratch project's public schema and gives it back what a new
-- Supabase project starts with, so the migrations replay as they did the
-- first time (spec 0094). Only ever run after guard.sh.
--
-- DROP SCHEMA also deletes every "default privileges" entry for the schema.
-- Without them the tables the migrations create can't be used by signed-in
-- users or the server ("permission denied"). The migrations then tighten
-- these again (0059, 0065).
drop schema public cascade;
create schema public;
grant usage on schema public to postgres, anon, authenticated, service_role;

alter default privileges for role postgres in schema public
  grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on functions to postgres, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on sequences to postgres, anon, authenticated, service_role;

-- 0059 also revoked a database-wide default, which survives the drop above.
alter default privileges for role postgres
  grant execute on functions to public;
