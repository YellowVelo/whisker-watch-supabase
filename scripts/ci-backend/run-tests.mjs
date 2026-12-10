#!/usr/bin/env node
// The one list of backend test files, and the Deno permissions each group
// gets (spec 0093, FR4/FR6, AC5). run-tests.test.js fails if a *.test.ts
// under supabase/ is in no group, so a new file can't be left out unnoticed.
//
//   node scripts/ci-backend/run-tests.mjs <group> [extra `deno test` options]
//
// backend, code and unit prove the commit's own code, and run against the
// throwaway Supabase (--env-file=<workdir>/test.env, see seed.mjs).
// dev checks settings that exist only on the hosted wysker-watch-dev project,
// so it runs against dev and is not proof about the commit.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fn = (name) => `supabase/functions/${name}/index.test.ts`;
const db = (name) => `supabase/tests/${name}.test.ts`;

export const GROUPS = {
  // Call the running backend. --allow-read: account setup reads migrations.
  backend: {
    allow: ['--allow-net', '--allow-env', '--allow-read'],
    files: [
      ...['sign-up', 'beta-signup', 'early-adopter-signup', 'delete-pet', 'delete-account', 'finish-account-setup', 'resend-webhook'].map(fn),
      ...[
        'account_setup_consent',
        'save_daily_check_ins',
        'private_uploads',
        'co_owner_access',
        'sitter_access',
        'pet_sit_dates',
        'account_deletion',
        'function_permissions',
        'invite_emails',
        'rate_limits',
        'ai_context',
        'ai_tasks',
        'vet_report_pdf',
        'weight_home',
        'realistic_household',
      ].map(db),
    ],
  },
  // Read source files only; no network.
  code: {
    allow: ['--allow-read', '--allow-env'],
    files: ['function_hygiene', 'error_reporting'].map(db),
  },
  // Pure: no network, file or env permission.
  unit: {
    allow: [],
    files: ['checkin_rules', 'ai_prompts', 'vet_report_wellness', 'pet_photo', 'current_items'].map(db),
  },
  // Hosted dev settings (reset-link redirect list, Auth dashboard).
  dev: {
    allow: ['--allow-net', '--allow-env'],
    files: ['password_reset_redirect', 'auth_settings'].map(db),
  },
};

function main([name, ...extra]) {
  const group = GROUPS[name];
  if (!group) throw new Error(`Usage: run-tests.mjs ${Object.keys(GROUPS).join('|')} [deno test options]`);
  const result = spawnSync('deno', ['test', ...group.allow, '--node-modules-dir=none', ...extra, ...group.files], {
    cwd: REPO,
    stdio: 'inherit',
  });
  if (result.error) throw new Error(`deno could not be started: ${result.error.code}`);
  process.exit(result.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(1);
  }
}
