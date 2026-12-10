# 0011 — SDLC and Governance

**Status:** Approved (Lynn, 2026-11-23: "go with recommendation" — risk-tiered merges, PROTECTED work always stops for Lynn's OK).
**Adapted from:** the "Wysker SDLC pack" drafted in Claude Chat (2026-11-23), changed to fit the hard rules in `CLAUDE.md`. Where this doc and `CLAUDE.md` disagree, `CLAUDE.md` wins; flag it and fix one of them.

How a feature moves from idea to release, using Claude Code subagents, with Lynn as the approval authority.

## The loop

| # | Stage | Who does it | Output | Gate |
|---|-------|-------------|--------|------|
| 1 | Discovery | Lynn (Claude can cluster feedback / punch list) | Prioritized items in the Launch Plan xlsx | Lynn decides |
| 2 | Spec | `spec-writer` skill | Spec in `/docs/features`, pushed early so its number is taken | **Lynn approves the spec and any user-facing copy** |
| 3 | Plan | `planner` agent | Task list, each task NORMAL or PROTECTED | Lynn answers open questions |
| 4 | Build | `builder` agent | One or more commits per task, on the session's branch | None |
| 5 | Independent review | **Codex CLI** (read-only, Lynn's ChatGPT sign-in), checklist from `code-reviewer` | PASS/FAIL with ranked findings, recorded with Claude's accept/reject/defer decision for each | **No merge without PASS on the final commit** |
| 6 | QA | `qa-tester` agent, then Lynn | Tests, `QA_Test_Plan.md` cases, manual checklist | Lynn tests the real PWA when the checklist asks |
| 7 | Docs + PR | `doc-updater` skill, then the orchestrator | Doc changes in the same PR | Lynn approves doc changes (per the skill) |
| 8 | Merge | Claude (NORMAL) or Lynn's OK first (PROTECTED) | Merged PR, branch deleted | See "Merging" |
| 9 | Release | Claude pushes backend to all 3 projects; Lynn promotes the frontend in Cloudflare | Live change | Lynn's Cloudflare promotion |
| 10 | Operate and learn | Lynn, Claude | New checklist items from escaped bugs | None |

Stages 3–8 run with `/ship-feature <spec path>`. The main Claude Code session is the **orchestrator**: subagents can't start other subagents, so it calls each one itself.

## Roles and separation of duties

- **Agents propose, Lynn approves** — at minimum the spec, user-facing copy, open questions, and every PROTECTED merge.
- **The builder never reviews its own work.** The reviewer never edits code. QA only adds or changes tests and `docs/testing/QA_Test_Plan.md`, never app code.
- **Reviewer independence.** The reviewer gets only the spec, the diff, and the repo — never the builder's summary or reasoning.
- **The orchestrator never reviews in place of the reviewer** and never skips it.

## PROTECTED areas

A task is PROTECTED if it touches any of these. They are where the PA-01 to PA-07 holes were.

- Auth, sign-up, sign-in, password reset, OAuth, session handling, `redirectTo` addresses
- RLS policies and any query whose result depends on them
- Co-owner sharing (`pet_co_owners`, invite claim functions)
- Sitter access (`pet_sit_is_open()` and everything that calls it)
- File storage rules and the `uploads` bucket
- Database function permissions (`grant execute`, migration 0059's "locked by default" rule)
- Account deletion, pet deletion, ownership transfer
- Secrets, keys, Edge Function environment settings
- Any database migration
- Edge Functions that use the service role
- Any edit to `supabase/security-advisor-accepted.json` (the security scanner's accepted list)

PROTECTED work always gets:
- The strict review sections of `code-reviewer` (all of them, none skipped).
- **Lynn's OK before merge, even on PASS.** The orchestrator gives her a plain-English access summary ("after this, sitters can see X but not Y"), not code.
- A test in `supabase/tests/` that proves a stranger, a logged-out user, and the wrong role are refused — not just that the right person is allowed. Since spec 0091 this applies to NORMAL work too; see "Standing security rules" below.
- For new tables: an RLS policy for each of SELECT, INSERT, UPDATE and DELETE (or a written reason one is deliberately absent).
- For migrations: an **undo plan** written in the spec or PR (Supabase migrations only run forward, so "rollback" here means the follow-up migration that would reverse it), plus a safe order against the frontend deploy (see migration `0055`'s deploy-marker pattern).

## Standing security rules

These apply to every task, NORMAL or PROTECTED (spec 0091, PA-22). Specs don't need to repeat them; the reviewer checks them on every task.

1. **Refusal tests for every access change.** Every new or changed access rule, database function or Edge Function ships with a test proving a logged-out visitor, a signed-in stranger and the wrong role are refused, not only that the right person is allowed.
2. **Test against a realistic household.** New security tests use `buildRealisticHousehold()` and `cleanupHousehold()` from `supabase/functions/_shared/testHelpers.ts`. The household has a primary owner, two co-owners, a sitter on an open sit, a stranger, real records, a photo file and a document file. Existing tests don't have to switch. A refusal must be checked as a real refusal (the specific error, empty result or status the rule produces), never "any error", since a test that passes on any error also passes when the code is simply broken.
3. **Supabase's security scanner must pass.** CI runs it on every PR against a throwaway backend built from that PR's commit (spec 0093), and env-diff rule R6 runs it on all three projects after each migration push. Auth-setting warnings only show up in R6. An error always fails. A warning fails unless it's on `supabase/security-advisor-accepted.json` with a written reason. Info notes are shown but never fail.
4. **Editing the accepted list is PROTECTED.** Any edit to `supabase/security-advisor-accepted.json` (adding, removing or changing an entry) makes the task PROTECTED and needs Lynn's OK before merge.

## Merging (risk-tiered)

- **NORMAL PR:** Claude merges once CI is green **and** the independent reviewer (Codex) returned PASS on the final commit. Lynn doesn't need to look; she still controls the frontend going live through the Cloudflare promotion.
- **PROTECTED PR (any PROTECTED task in it):** Claude stops after the PASS, sends Lynn the access summary, and merges only after her OK. Backend changes don't wait for a Cloudflare promotion, so this is the real last checkpoint.
- **Any new commit after a PASS needs a new review.**
- **Only Lynn can override a FAIL**, and the reason goes in the PR description.
- After merge: delete the branch (local + remote) and worktree in the same turn (per `CLAUDE.md`).

## Review loop

**Reviewer (amended 2026-12-09, Lynn):** the independent reviewer is OpenAI Codex CLI, replacing the `code-reviewer` agent at this step. It is not an extra audit. Claude stays responsible for building and first-round testing.

1. **Codex reviews the exact candidate commit,** read-only: `codex review --commit <SHA>` or `codex exec -s read-only -o <findings file>`. It gets the spec path, the commit range ending at that SHA, NORMAL/PROTECTED, and the review checklist in `.claude/agents/code-reviewer.md`. It never gets the builder's summary or reasoning. It checks:
   - spec compliance
   - functional correctness
   - security and authorization
   - data integrity
   - regression risk
   - test coverage and effectiveness
   - performance
   - maintainability
   - unintended scope expansion
2. **Claude decides on each finding:** accepted (a confirmed defect), rejected, or deferred, with a reason. Deferral follows the triage rule on the Launch Plan's Punch List Bundles tab. Optional improvements are not built automatically.
3. **Record the review** in the PR description, against the spec, the PR and the reviewed SHA:
   - the verdict
   - each finding with its decision and reason
   - the review round
4. **Claude fixes the accepted findings** (a fresh `builder` run).
5. **Codex re-checks material fixes** (security, data integrity, functional) on the new SHA. Any new commit after a PASS needs a new review.
6. **At most two fix rounds.** A material disagreement that survives goes to Lynn, who decides.
7. **If Codex can't run** (sign-in expired, usage limit, outage), stop and tell Lynn. Fall back to the `code-reviewer` agent only with her OK for that PR.

Lynn's merge approvals don't change.

## Databases and environments

- **CI tests the PR's own commit (spec 0093).** The `edge-functions` job builds a temporary backend on GitHub from that commit (every migration on an empty database, every function from its code), runs the backend tests and security scanner there, and destroys it. Nothing is deployed anywhere, so a dev deploy is never needed to get CI to pass. Its one "Dev settings check" step reads hosted dev and is not proof about the commit.
- **e2e is not proof about the commit's backend.** The browser tests still run against the shared dev backend.
- Among hosted projects, agents test against **`wysker-watch-dev`** only. Unmerged migrations or functions go on dev only for browser tests or Lynn's phone testing, with the reverse change written first, and dev is put back if the work is dropped. The commands, all pinned to dev, are in `0006` §11, which also says how to check that dev matches `main`.
- **A new commit or a changed `main` means a new run.** A result belongs to one commit, and GitHub's ruleset on `main` requires the branch to be up to date before merging.
- **Release evidence.** Every CI job saves a record of what was tested; `docs/testing/release-evidence/README.md` says how to combine them for a release candidate. "Not recorded" never counts as a pass.
- **Never** use `wysker-watch-restore-scratch` — the restore drill wipes it.
- No subagent pushes to staging or prod or reads prod data. Pushing backend changes to all three projects after merge is the orchestrator's shipping step, done per `0006 Technical Standards.md` §11 (including the function permission check query and `scripts/check-functions-start.sh`).
- No agent pushes to `main`. In cloud sessions, all work goes on the session's assigned branch.

## Branches and scope

- One branch per session, as `CLAUDE.md` says; a branch may hold several specs or fixes. Each planned task is one or more commits on it, so the reviewer reviews that task's commit range.
- **One worktree per session (spec 0093).** Every session that changes anything on a branch works in its own worktree (a separate copy of the project folder with its own branch), never in the shared main folder `C:\dev\whisker-watch-supabase`. A new worktree gets `npm ci`, `.env` and `.env.playwright` before any work. The orchestrator passes the builder and QA agents the expected worktree path and branch; before any commit the agent checks `git rev-parse --show-toplevel`, the branch name, and that `git rev-parse --git-dir` differs from `--git-common-dir` (compared as absolute paths), and stops on any mismatch.
- Small tasks, each traced to a spec acceptance criterion.
- Agents stop and ask when: the spec is ambiguous, the work needs a decision the spec doesn't make, a PROTECTED change might not be safe, or a finding survives two fix rounds.

## Source of truth

1. The approved spec, the canonical specs (`/docs/foundation`, and `docs/features/0012…v5` for anything Vibe/check-in), and `CLAUDE.md`.
2. Agent judgment, which loses to all of the above. If they conflict, flag it and ask.

## Definition of done

- Every acceptance criterion in the spec is met and covered by a test (or a `[Manual]` case in `QA_Test_Plan.md` with a reason).
- Independent reviewer (Codex) PASS on the final commit, with every finding's decision recorded; CI green.
- QA PASS; Lynn's manual checklist done where it has items.
- `design-system-check` run on every changed `.jsx` file, findings fixed or reported.
- New test cases added to `docs/testing/QA_Test_Plan.md` in the same PR.
- `doc-updater` run before the PR, its approved changes in the same PR. (Superseded docs are updated or deleted, never moved to an archive folder — `/docs/archive` was removed on purpose.)
- The PR links the spec and states each task's review verdict and rounds.
- The spec's Status line says what shipped and where.

## Continuous improvement

When a bug escapes to alpha or beta testers, trace it back: which stage and which checklist item should have caught it? Add that item to `code-reviewer` or `qa-tester`. The checklists grow from real misses.

## Known gaps (future)

- **No adversarial check on specs or plans yet.** A `spec-challenger` agent could hunt for ambiguity and untestable criteria before planning.
- **Nothing in GitHub enforces the reviewer PASS.** Today the orchestrator enforces it and Lynn spot-checks PRs. A required check could come later.
