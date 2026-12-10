# 0093_Candidate_Backend_Verification_Specification_v1

**Status:** Built 2026-12-09 on `claude/spec-0093-phase1-ci-backend` (PR 86), not yet merged. Approved by Lynn 2026-12-09, including re-testing when `main` changes (Open Question 1; the GitHub setting was found already on). One-time demonstrations: `docs/testing/release-evidence/0093-demonstrations.md`. AC10 passed 2026-12-10 from a session started in the main folder: both roles refused (limit noted in the demonstrations file).
**Date:** 2026-12-09
**Punch list:** PA-94, PA-97, PA-105 (bundle B14, Phase 1 Engineering Confidence; done first)
**Type:** **PROTECTED** (it decides how access rules and server functions are verified before merge)
**Migration:** none
**Related files:** `.github/workflows/ci.yml`, `supabase/config.toml`, `supabase/functions/_shared/testHelpers.ts`, `supabase/functions/{sign-up,beta-signup,early-adopter-signup}/index.test.ts`, `supabase/tests/`, `scripts/env-diff/`, `.claude/commands/ship-feature.md`, `.claude/agents/{builder,qa-tester}.md`, `docs/foundation/0011 SDLC Governance.md`, `CLAUDE.md`, `docs/testing/QA_Test_Plan.md`

**Words used here:** *candidate* = the exact commit (saved version of the code) a pull request wants to merge. *Backend* = the database and the server functions. *Migration* = a numbered file that changes the database. *Worktree* = a separate copy of the project folder with its own branch.

## Lynn — what I need from you

1. ~~Approve this spec.~~ Approved 2026-12-09.
2. Near the end: turn on the "require branches to be up to date" GitHub setting (I'll walk you through it).

## Before You Approve This

1. **The throwaway database is not proven to build yet.** At least one old migration (`0003`) loads real data for a user account that won't exist in an empty database, and two others (`0055`, `0061`) deliberately stop until a "frontend is live" marker is set. The first build step is a trial run. If it can't be made to work without editing old migrations or hiding real problems, I stop and bring you the smallest alternative.
2. **A throwaway copy is close to the real thing, not identical.** Supabase's hosted settings (sign-in settings, email delivery, secrets) aren't in it. The checks for those keep running against dev and are labelled that way.
3. **Browser tests (e2e) still use the shared dev backend.** So they don't prove a PR's backend code. The evidence record says so plainly. PA-49 asks for e2e "against the intended candidate", so spec 0097 has to settle this before e2e becomes required.
4. **Found in passing, for PA-96:** migrations `0003` and `0007` hold your pets' real details and notes, and the repo is public. This spec doesn't change them. It goes into the 0095 exposure review.
5. **Self-review:** nothing existing already does this. No locked product decision is touched. No screens or user-facing words change, so the Design System doesn't apply.

## Functional Requirements

### Separate folders per session (PA-94)
- **FR1.** Every session that changes anything on a branch works in its own worktree, never in the shared main folder `C:\dev\whisker-watch-supabase`. A new worktree gets its libraries installed and the local settings files before any work.
- **FR2.** Before committing, the builder and QA agents confirm they are in the expected worktree on the expected branch, and stop if not.

### Test the candidate's own backend (PA-97)
- **FR3.** For each pull request, GitHub builds a temporary backend from that commit alone: every migration applied to an empty database, every server function run from that commit's code. It is destroyed when the run ends.
- **FR4.** All backend tests run against it, including the three sign-up test files CI has never run (`sign-up`, `beta-signup`, `early-adopter-signup`), and the Supabase security scanner.
- **FR5.** The run needs no hosted-project keys, sends no real email and calls no paid service. A test that truly needs one is listed by name with its reason, and either runs as a dev check or is reported as skipped. It is never silently dropped.
- **FR6.** Checks that are about dev's hosted settings (`auth_settings`, `password_reset_redirect`) stay against dev, in a clearly named separate step. They are not counted as proof about the candidate.
- **FR7.** The job keeps its current name, `edge-functions`, so it stays a required check with no GitHub setting change.
- **FR8.** Because CI no longer tests what is deployed on dev, deploying to dev before merge is no longer needed for CI.
- **FR9.** A read-only command reports whether dev matches `main`: migrations applied versus migration files, and each deployed function's version and fingerprint versus the last recorded release from `main`. Written steps say how to put dev back. If an unmerged migration is on dev, the steps require a reverse change written before it was pushed.

### Evidence for each release candidate (PA-105)
- **FR10.** Every CI run saves a small record file: candidate commit, the commit actually tested, environment, suite, passed / failed / skipped counts, first attempt or rerun, date, migrations applied, and a fingerprint of each function's code. A failed run saves it too.
- **FR11.** The record holds names and counts only: no error text, logs, keys, emails or passwords (the repo is public).
- **FR12.** For a release candidate, one command combines those records into a short file kept in `docs/testing/release-evidence/`, adding: environment check result, release check result, defects introduced by fixes, open P0/P1 items, open launch-blocking items and gates met (item numbers only). Anything not known reads "not recorded", never "pass". GitHub deletes run files after a while; this file stays.
- **FR13.** No dashboard, app or database for this.

## How each of your PA-97 conditions is handled

| Condition | Handling |
|---|---|
| Failed run | The temporary backend is discarded; the record shows the failure. |
| Abandoned PR | Nothing shared was changed, so nothing to undo. |
| Interrupted or cancelled run or session | Same. A missing record counts as not verified. |
| Partial deploy | If any migration or function fails to start, the run fails before tests. |
| Stale or abandoned locks | No lock exists; each run has its own copy. |
| Manual and automated deploys at once | CI deploys nothing to any hosted project. |
| New commit after verification | The result belongs to one commit; a new commit needs a new run. |
| Unmerged migrations | They exist only in that run's copy. |
| Return dev to a known state | FR9. |

## Acceptance Criteria

- **AC1.** Given a PR whose function or migration differs from what's on dev, the tests exercise the PR's version.
- **AC2.** A deliberately broken candidate (an access rule loosened) makes the required check fail, naming the test.
- **AC3.** A run cancelled halfway leaves dev unchanged, and the next run starts clean and passes.
- **AC4.** A migration that fails to apply, or a function that fails to start, fails the run before any test result is reported.
- **AC5.** All three sign-up test files run and appear in the counts.
- **AC6.** A normal run uses none of the dev keys except in the labelled dev-check step, and creates no `email_logs` row with status "sent".
- **AC7.** The temporary database's structure and permissions are compared with dev's once, and every difference is listed with a reason.
- **AC8.** Passing, failing and rerun runs each produce a record with all FR10 fields and nothing from the FR11 exclusions.
- **AC9.** The dev report shows a mismatch when an extra migration or changed function is on dev, and "matches" when not.
- **AC10.** A builder or QA agent started in the shared main folder refuses to commit.

## Test Plan

No Playwright tests: nothing here is visible in the app.

- AC1, AC2, AC3, AC4 → one-time demonstrations on throwaway branches (never merged), with run links recorded in the PR.
- AC5, AC6 → CI log and record counts, plus an automated check that fails if a `*.test.ts` file under `supabase/` is not run by any CI step.
- AC7 → run `scripts/env-diff/inventory.sql` on both and attach the comparison to the PR.
- AC8, AC9 → automated tests of the record and report scripts using made-up inputs.
- AC10 → manual check, added to `QA_Test_Plan.md` (it's an instruction to an agent, so code can't test it).
- **Seeding/access constraints:** the temporary database starts empty. The test accounts the tests expect (such as test2@) are created by the CI setup with throwaway passwords.

## Visual Reference

None.

## Technical Spec

- **Throwaway backend:** `supabase start` on the GitHub runner (it has Docker; this computer doesn't, so this only runs in CI), pinned CLI version. Free for a public repo. If the repo goes private (PA-96), these minutes count against the monthly allowance; 0095 must weigh that.
- **Replaying migrations:** in a temporary copy, apply in stages, adding CI-only stand-in accounts and gate markers between stages. Historical migrations are not edited.
- **Function settings:** dummy values generated per run. Turnstile uses Cloudflare's public test secret. No Resend, Anthropic or Sentry keys. `supabase/config.toml` gains only what local running needs; per-function `verify_jwt` settings stay as they are, and no deploy to a hosted project may change because of it.
- **`ci.yml`:** rewrite the `edge-functions` job; raise its time limit from 15 to a measured value. `frontend` and `e2e` change only to save records.
- **New scripts:** `scripts/ci-backend/` (set up), `scripts/evidence/` (records), `scripts/dev-state/` (FR9). Recovery steps go in `0006 Technical Standards.md` §11.
- **Process docs:** `0011`, `CLAUDE.md`, `/ship-feature`, builder and QA briefs: worktree rule, "CI tests your commit", and when pushing to dev is still allowed.
- **Order of work:** (1) PA-94, (2) migration replay trial and stop/go, (3) CI job, (4) evidence records, (5) dev report, (6) demonstrations.
- **Design System compliance:** no UI changes.
- **Constraints:** no new paid infrastructure, no account-wide credentials, no staging or prod access.

## Repo Findings & Risks

- **Today's gap:** CI calls the functions already deployed on dev. A PR can pass while testing someone else's code, or old code.
- **Duplicate functionality:** none. `env-diff` compares hosted projects; the restore drill restores backups. Neither tests a PR.
- **Technical debt:** the CI test list is written out file by file, which is how three test files were missed. AC5's check closes that. `testHelpers.ts` and some tests assume dev, which may need small changes. The two backup workflows and the restore drill are untouched.
- **Orphaned features:** none found near this area.
- **Punch list:** PA-99 (spec 0095) adds a daily environment comparison and can reuse FR9. PA-95 (spec 0097) upgrades the same workflow's actions.
- **Risk:** a test that passes on dev today may fail on a clean database. Each such failure is a real finding to report, not something to skip.

## Non-Goals

- Moving e2e to the throwaway backend.
- Scripted releases to dev, staging and prod (PA-103).
- Recovery drills, environment parity, access-rule fixes (0094 to 0096).
- Any change to app code, access rules or migrations.

## Open Questions

1. If `main` changes after a PR's tests pass, should GitHub require a re-test before merge? **Decided: yes** (Lynn, 2026-12-09). It's one GitHub setting, turned on once this ships. The cost is an extra wait of about 20 minutes when two PRs are open at once.
2. Where is the last release to dev recorded (FR9)? **Decided** (Lynn, 2026-12-09): a small file in the project, saved with the release evidence and updated in the next pull request.
3. When may unmerged changes be put on dev (FR8)? **Decided** (Lynn, 2026-12-09): only for browser tests or Lynn's phone testing, with the undo written first, and dev put back if the work is dropped.
