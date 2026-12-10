# Vendored security lints

Copied unchanged from https://github.com/supabase/splinter, folder `lints/`,
commit `cc529aa9d3eeffd2e64576c7591e60b22abd205c`. Licence: `LICENSE`.

These are the security checks that `supabase db advisors` in CLI 2.109.1 does
not contain: its built-in SQL (used with `--local` and `--db-url`) stops at
lint 0024, while `--linked` asks Supabase's servers, which also run these.
`scripts/ci-backend/scan.mjs` runs them against the throwaway backend.
(0030 is a performance check, so it is not here.)

When the CLI version changes, check which lints it now contains.
