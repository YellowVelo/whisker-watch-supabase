-- Spec 0089: read-only inventory of one project's database structure and
-- permissions, compared across dev/staging/prod by env-diff.mjs.
--
-- One SELECT statement, nothing else (a unit test in env-diff.test.js
-- enforces this). Every row is (kind, item, detail), all text.
--
-- Notes:
--   * Function bodies are hashed with carriage returns removed, so code saved
--     from Windows (CRLF) and Unix (LF) compares equal.
--   * A NULL ACL is reported as 'DEFAULT' (PostgreSQL's built-in default; for
--     functions that means everyone may run them). An empty ACL is 'NONE'.
--   * ACL entries are sorted, so the same grants in a different order compare
--     equal.
--   * "char" catalog columns (relkind, tgenabled, contype, defaclobjtype) are
--     cast to text; comparing them to text literals otherwise fails with
--     "operator is not unique".

-- Functions: signature, settings and body hash
select
  'function'::text as kind,
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as item,
  'type=' || p.prokind::text
    || '; returns=' || coalesce(pg_get_function_result(p.oid), '')
    || '; language=' || l.lanname
    || '; security_definer=' || p.prosecdef::text
    || '; config=' || coalesce((select string_agg(c, ',' order by c) from unnest(p.proconfig) c), '')
    || '; body_md5=' || md5(replace(p.prosrc, chr(13), '')) as detail
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
join pg_language l on l.oid = p.prolang
where n.nspname in ('public', 'private')

union all

-- Functions: who may run them
select
  'function_acl',
  n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
  case
    when p.proacl is null then 'DEFAULT'
    else coalesce((select string_agg(a::text, ',' order by a::text) from unnest(p.proacl) a), 'NONE')
  end
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'private')

union all

-- Tables, views, sequences: type and row lock (plus storage.objects and
-- storage.buckets, whose row lock guards every file; not their columns)
select
  'table',
  n.nspname || '.' || c.relname,
  'relkind=' || c.relkind::text
    || '; rls=' || c.relrowsecurity::text
    || '; force_rls=' || c.relforcerowsecurity::text
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where (n.nspname in ('public', 'private')
       or (n.nspname = 'storage' and c.relname in ('objects', 'buckets')))
  and c.relkind::text in ('r', 'p', 'v', 'm', 'S', 'f')

union all

-- Tables, views, sequences: permissions (plus storage.objects/buckets)
select
  'table_acl',
  n.nspname || '.' || c.relname,
  case
    when c.relacl is null then 'DEFAULT'
    else coalesce((select string_agg(a::text, ',' order by a::text) from unnest(c.relacl) a), 'NONE')
  end
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where (n.nspname in ('public', 'private')
       or (n.nspname = 'storage' and c.relname in ('objects', 'buckets')))
  and c.relkind::text in ('r', 'p', 'v', 'm', 'S', 'f')

union all

-- Columns
select
  'column',
  col.table_schema || '.' || col.table_name || '.' || col.column_name,
  'type=' || col.data_type || '/' || col.udt_name
    || '; nullable=' || col.is_nullable
    || '; default=' || coalesce(col.column_default, '')
from information_schema.columns col
where col.table_schema in ('public', 'private')

union all

-- Row-lock rules (policies), including the file-storage rules
select
  'policy',
  pol.schemaname || '.' || pol.tablename || '.' || pol.policyname,
  'command=' || pol.cmd
    || '; permissive=' || pol.permissive
    || '; roles=' || coalesce((select string_agg(r, ',' order by r) from unnest(pol.roles) r), '')
    || '; using_md5=' || coalesce(md5(pol.qual), '')
    || '; check_md5=' || coalesce(md5(pol.with_check), '')
from pg_policies pol
where pol.schemaname in ('public', 'private', 'storage')

union all

-- Triggers (app tables and auth.users)
select
  'trigger',
  n.nspname || '.' || c.relname || '.' || t.tgname,
  'enabled=' || t.tgenabled::text
    || '; definition_md5=' || md5(pg_get_triggerdef(t.oid))
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ('public', 'private', 'auth')
  and not t.tgisinternal

union all

-- Constraints
select
  'constraint',
  n.nspname || '.' || c.relname || '.' || con.conname,
  'type=' || con.contype::text
    || '; definition_md5=' || md5(pg_get_constraintdef(con.oid))
from pg_constraint con
join pg_class c on c.oid = con.conrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname in ('public', 'private')

union all

-- Indexes
select
  'index',
  i.schemaname || '.' || i.indexname,
  'definition_md5=' || md5(i.indexdef)
from pg_indexes i
where i.schemaname in ('public', 'private')

union all

-- Starting (default) permissions, all roles
select
  'default_acl',
  r.rolname || ' / ' || coalesce(n.nspname, 'ALL') || ' / '
    || case d.defaclobjtype::text
         when 'r' then 'tables'
         when 'S' then 'sequences'
         when 'f' then 'functions'
         when 'T' then 'types'
         when 'n' then 'schemas'
         else d.defaclobjtype::text
       end,
  coalesce((select string_agg(a::text, ',' order by a::text) from unnest(d.defaclacl) a), 'NONE')
from pg_default_acl d
join pg_roles r on r.oid = d.defaclrole
left join pg_namespace n on n.oid = d.defaclnamespace

union all

-- Schema permissions
select
  'schema_acl',
  n.nspname,
  case
    when n.nspacl is null then 'DEFAULT'
    else coalesce((select string_agg(a::text, ',' order by a::text) from unnest(n.nspacl) a), 'NONE')
  end
from pg_namespace n
where n.nspname in ('public', 'private', 'storage')

union all

-- Scheduled jobs (job names are only unique per owner, so the owner is part
-- of the item)
select
  'cron_job',
  j.username || ' / ' || coalesce(j.jobname, 'job ' || j.jobid::text),
  'schedule=' || j.schedule
    || '; active=' || j.active::text
    || '; command_md5=' || md5(replace(j.command, chr(13), ''))
from cron.job j

union all

-- Storage buckets
select
  'bucket',
  b.id,
  'public=' || coalesce(b.public::text, 'null')
    || '; file_size_limit=' || coalesce(b.file_size_limit::text, '')
    || '; allowed_mime_types=' || coalesce((select string_agg(m, ',' order by m) from unnest(b.allowed_mime_types) m), '')
from storage.buckets b

union all

-- Migration history
select
  'migration',
  sm.version,
  coalesce(sm.name, '')
from supabase_migrations.schema_migrations sm

order by 1, 2
