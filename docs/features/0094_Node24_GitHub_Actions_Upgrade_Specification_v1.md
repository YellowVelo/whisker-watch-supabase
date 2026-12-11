# 0094_Node24_GitHub_Actions_Upgrade_Specification_v1

**Status:** Draft, awaiting Lynn's approval (nothing built)
**Date:** 2026-12-11
**Punch list:** PA-95 (bundle B14, Phase 1 Engineering Confidence)
**Type:** NORMAL (CI configuration only; no access rules, migrations, secrets or app code)
**Migration:** none
**Related files:** `.github/workflows/ci.yml`, `db-backup.yml`, `db-restore-test.yml`, `function-health.yml`, `storage-backup.yml`; `scripts/ci-backend/run-tests.test.js` (line 83)

**Words used here:** *GitHub Action* = a ready-made step our automated checks borrow from someone else (for example "download the code"). *Node 20 / Node 24* = the engine an Action runs on. GitHub is retiring Node 20 and already forces Actions onto Node 24. *Pinned* = the `@v4` label after an Action's name that says which version to use. *Major version* = the first number (v4, v7).

## Lynn — what I need from you

1. Approve this spec (or tell me what to change). Blocks the build.
2. Near the end: nothing else expected. Merge is NORMAL, so I merge once review passes and CI is green.

## Before You Approve This

1. **15 version labels change, in 5 files.** Not just the two named on the punch list: `setup-node` is also on Node 20. `denoland/setup-deno@v2` is already on Node 24 and stays.
2. **A test pins the old version.** `scripts/ci-backend/run-tests.test.js:83` checks that the one ignorable step is exactly `upload-artifact@v4`. It must change in the same PR or the frontend CI job fails.
3. **These checks only run on a PR, nightly or hourly.** The scheduled ones (backups, restore test, hourly function check) can't be proven by the PR alone. The spec says how each gets proven (see Test Plan). The backup workflows touch real production data and storage, so I will run them by manual trigger only if you OK it. I will not do that on my own.
4. **Option chosen by you: newest major** (checkout v7, setup-node v7, upload-artifact v7). Release notes read: v7 of checkout blocks checking out fork code for two special trigger types we don't use; v7 of upload-artifact adds an optional single-file mode we don't use and moves its code to a newer module format (no effect on how we call it); setup-node v5 and v6 changed automatic caching, which doesn't apply (no `packageManager` field in `package.json`, and our `cache: npm` lines are explicit).
5. **Self-review:** nothing duplicates this; no locked decision is touched; no screens or words users see change, so the Design System doesn't apply.

## Functional Requirements

- **FR1.** Every borrowed step that runs on the old Node 20 engine moves to the newest major version: `actions/checkout` v4 → v7 (8 places), `actions/setup-node` v4 → v7 (3 places), `actions/upload-artifact` v4 → v7 (4 places).
- **FR2.** Nothing else in the workflows changes: same triggers, same step order, same settings (`node-version: 22`, `cache: npm`, `persist-credentials: false`, retention days, artifact names).
- **FR3.** The test that pins `upload-artifact@v4` is updated to the new version so it still checks the same rule (only the evidence upload may be ignored on failure).
- **FR4.** After the change, no workflow file names an Action that runs on Node 20, and GitHub's "Node 20 is deprecated" warning no longer appears in the CI run summaries.
- **FR5.** The e2e job (which runs inside the Playwright container) still starts, checks out the code and uploads its screenshots on failure.

## Acceptance Criteria

1. Given the five workflow files, when searched for `@v4`, then no `actions/*` Action remains on it.
2. Given a PR with this change, when CI runs, then `frontend`, `edge-functions` and the e2e job all start and finish their checkout, Node setup and evidence-upload steps without error.
3. Given the CI run's summary page, when read, then it shows no "Node.js 20 actions are deprecated" warning for the five files' Actions.
4. Given a finished CI run, when its artifacts are listed, then the evidence record for each job (`evidence-<job>-attempt-<n>`) is still there with the same name and 90-day retention.
5. Given the frontend tests, when run, then `run-tests.test.js` passes against the updated pin.
6. Given the scheduled workflows (`db-backup`, `storage-backup`, `db-restore-test`, `function-health`), when each next runs (or is run by hand with Lynn's OK), then the checkout step succeeds and the run ends in the same result as before the change.

## Test Plan

- AC1 → not UI-observable; checked by a search command in the build and QA steps.
- AC2, AC3, AC4 → not UI-observable and not Playwright: proven by the PR's own CI run (read from the run page). The e2e job is non-blocking, so I read its result, not just the green tick.
- AC5 → existing vitest file `scripts/ci-backend/run-tests.test.js`, updated.
- AC6 → `function-health`: run by hand (read-only, sends OPTIONS requests only, changes nothing), safe. `db-restore-test` and the two backups: they touch the scratch database / production backup storage, so I only run them by hand with Lynn's OK; otherwise the first scheduled run after merge is the proof, and I check it next morning and report.
- **Seeding/access constraints:** none for the PR checks. Manual triggers: all five workflows already have `workflow_dispatch` (checked), so each can be started by hand.
- **Order independence:** no test here depends on another's state.

## Visual Reference

None. No screens.

## Technical Spec

- **Schema:** none.
- **Files touched:** the five workflow files (15 label edits) and `scripts/ci-backend/run-tests.test.js:83` (`upload-artifact@v4` → `@v7` in the regex). Docs: `CLAUDE.md`'s CI bullet gets no new facts unless review finds something; `doc-updater` decides.
- **Version note:** I will confirm each target is the latest published major at build time (checked 2026-12-11: checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2) and that its `action.yml` says `node24`. The `@v7` label is a moving label; pinning to exact commits is out of scope (Non-Goals).
- **Runner requirement:** Node 24 Actions need runner 2.327.1 or newer. All our jobs use GitHub's own `ubuntu-latest`, which is kept current, so this is met. The e2e job's Playwright container does not change which runner runs the Actions.
- **Design System compliance:** no UI changes; not applicable.
- **Constraints from CLAUDE.md / locked decisions:** `edge-functions` and `frontend` job names stay (they are required checks on `main`). e2e stays non-blocking. A failed e2e run must still upload only `.png` screenshots, never traces. Unchanged because the `with:` blocks are not touched.

## Repo Findings & Risks

- **Duplicate/overlapping functionality:** none found. No dependency-update bot (`dependabot.yml`) exists, so nothing else would do this.
- **Technical debt nearby:** with no update bot, these labels will go stale again. Out of scope here; worth a later item if you want one (see Open Questions).
- **Orphaned features nearby:** none found.
- **Punch list / known issues:** PA-95 only. PA-49 (making e2e required) is unaffected; this PR's e2e run will not count toward its 10-green-runs rule unless it passes with the intended tests running.
- **Risk:** a new major version could fail in a way the old one didn't (for example the artifact upload). Mitigation: the upload steps for evidence are already `continue-on-error`, and the screenshot upload only runs on failure. A bad upgrade would show in the PR run before merge.

## Non-Goals

- Pinning Actions to exact commits.
- Adding Dependabot or any automatic update tool.
- Changing Node 22 used by our own code, the Playwright container, or the Deno version.
- Any change to what the workflows do.

## Open Questions

1. Do you want a later punch-list item for automatic update checks (Dependabot) so this chore doesn't return? I will not add a row unless you ask.
2. OK to run `db-restore-test` and the two backup workflows by hand after merge, or should I wait for their scheduled runs? Default if you don't answer: wait for the scheduled runs.
