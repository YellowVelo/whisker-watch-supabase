#!/usr/bin/env node
// Spec 0093 (FR9): records what's on wysker-watch-dev as the last release from
// main. Run it only right after deploying every function from this same
// checkout: it reads what dev holds and can't prove which code produced it.
//
//   node scripts/dev-state/record-release.mjs
//
// Writes docs/testing/release-evidence/dev-release.json (commit it in the next
// pull request). Read-only on dev. It refuses unless this checkout is main's
// code with a clean tree, and unless dev has main's migrations and functions.
//
// Exit codes: 0 recorded, 1 refused (nothing written), 3 bad options.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactConnectionStrings } from '../security-scan/check-advisors.mjs';
import { DEV, RELEASE_FILE, REPO, compareWithMain, fetchDev, readMain, runGit } from './report.mjs';

/** Throws unless the checkout holds exactly main's files, nothing more. */
export function checkCheckout(commit, { root = REPO, git = runGit } = {}) {
  if (git(root, ['status', '--porcelain', '--untracked-files=all']) !== '') {
    throw new Error('the working tree is not clean (commit or remove the changes first)');
  }
  if (git(root, ['rev-parse', 'HEAD^{tree}']) !== git(root, ['rev-parse', `${commit}^{tree}`])) {
    throw new Error("this checkout is not main's code (check out the latest origin/main)");
  }
}

export function releaseRecord(main, dev, now) {
  const functions = Object.fromEntries(
    Object.keys(main.functions)
      .sort()
      .map((name) => [name, { ...dev.functions[name], source: main.functions[name] }]),
  );
  return {
    recordVersion: 1,
    project: DEV.name,
    commit: main.commit,
    recordedAt: now.toISOString(),
    migrations: Object.entries(main.migrations)
      .sort()
      .map(([version, name]) => `${version}_${name}.sql`),
    functions,
  };
}

export async function recordRelease({
  argv = [],
  fetch = fetchDev,
  main = readMain,
  check = checkCheckout,
  file = path.join(REPO, RELEASE_FILE),
  now = new Date(),
} = {}) {
  if (argv.length > 0) return { code: 3, text: 'Usage: node scripts/dev-state/record-release.mjs (it takes no options)' };
  try {
    const onMain = main();
    check(onMain.commit);
    const dev = await fetch();
    const problems = compareWithMain(onMain, dev);
    if (problems.length > 0) {
      throw new Error(`dev doesn't match main:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    }
    fs.writeFileSync(file, `${JSON.stringify(releaseRecord(onMain, dev, now), null, 2)}\n`);
    return { code: 0, text: `Recorded ${onMain.commit} in ${RELEASE_FILE}. Commit it in the next pull request.` };
  } catch (err) {
    return { code: 1, text: redactConnectionStrings(`Not recorded: ${err.message}`) };
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  recordRelease({ argv: process.argv.slice(2) }).then(({ code, text }) => {
    console.log(text);
    process.exitCode = code;
  });
}
