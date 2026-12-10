---
description: Run an approved Wysker Watch spec through plan, build, adversarial review, QA, docs, PR and merge, with Lynn's gates
argument-hint: <path to approved spec, e.g. docs/features/0079_Example_Specification_v1.md>
---

Run the governed SDLC loop for the spec at: $ARGUMENTS

Follow `docs/foundation/0011 SDLC Governance.md` and `CLAUDE.md`. You are the orchestrator: subagents can't start other subagents, so you call each one yourself. Never review code yourself in place of the independent reviewer, and never skip it. Since 2026-12-09 the reviewer is **Codex CLI**, run read-only (see `0011` → Review loop); the `code-reviewer` agent is only the fallback, used with Lynn's OK.

0. **Work in your own worktree** (spec 0093), never in the shared main folder `C:\dev\whisker-watch-supabase`. If this session is in the main folder, move to a worktree on the session's branch before changing anything. A new worktree gets `npm ci`, `.env` and `.env.playwright` before any work (Claude Code copies the two files via `.worktreeinclude`; if either is missing, copy it from the main folder without opening or printing it). Note the worktree path and branch: every `builder` and `qa-tester` call gets both, and your own commits (docs included) are made there too.

1. **Check the spec.** It exists, its Status line says Approved, its acceptance criteria are testable, and any user-facing copy is marked approved by Lynn. Make sure the spec file is already pushed on this branch (so its number is visibly taken). If anything is missing, stop and tell Lynn what, in plain language.

2. **Plan.** Call `planner` with the spec path. Show Lynn a short version of the task list. If there are open questions, stop and wait for her answers. (PROTECTED tasks don't stop here — they stop before merge, step 8.)

3. **For each task, in order:**
   a. Note the current commit as the task's base (`git rev-parse HEAD`).
   b. Call `builder` with only that task, the spec path, the base commit, and the expected worktree path and branch.
   c. If the task changed any `.jsx` file, run the `design-system-check` skill on those files. Treat its findings like reviewer findings for step 3e.
   d. Run Codex read-only on the exact SHA (`codex review --commit <SHA>` or `codex exec -s read-only -o <file>`). Give it only the spec path, the commit range `<base>..<SHA>`, NORMAL/PROTECTED, and the checklist in `.claude/agents/code-reviewer.md`. Do **not** pass the builder's summary or reasoning.
   e. Decide on each finding: accepted, rejected or deferred (triage rule), with a reason, and record it against the spec, PR and SHA. Call a fresh `builder` with only the accepted findings, the spec, and the expected worktree path and branch, then have Codex re-check material fixes (security, data integrity, functional) on the new SHA. At most two fix rounds; a material disagreement that survives goes to Lynn.
   f. Keep each PROTECTED task's Access summary for step 8.

4. **QA.** Call `qa-tester` with the spec, the full branch range, every reviewer Unverified list, and the expected worktree path and branch. If it reports a bug, go back to step 3 for the affected task.

5. **Final review.** QA and fixes added commits, so run Codex on the whole branch range at the final SHA against the spec. The merge needs this PASS on the final commit.

6. **Docs.** Run the `doc-updater` skill (it proposes; Lynn approves) and commit the approved changes, including the spec's Status line. Any commit here that touches more than docs needs another review.

7. **PR.** Push the branch and open the PR. Its description links the spec and lists, per task: NORMAL/PROTECTED, the Codex verdict and rounds with the reviewed SHA and each finding's decision, QA result, open Unverified items. Wait for CI. Its `edge-functions` job tests the pushed commit on a throwaway backend (spec 0093), so don't deploy to dev for it; e2e still uses the shared dev backend and doesn't prove the commit's backend. Put unmerged changes on dev only for browser tests or Lynn's phone testing, as `0006` §11 describes. If `main` has moved, update the branch and wait for CI again.

8. **Merge.**
   - **All tasks NORMAL:** once CI is green and step 5 passed, merge, then delete the branch (local + remote) and worktree.
   - **Any PROTECTED task:** stop. Send Lynn the plain-English access summaries and the PR link, and merge only after her OK.

9. **Ship.** Push backend changes to dev, staging and prod from the merged `main` per `0006 Technical Standards.md` §11, naming the project in every command (function permission check query, `scripts/check-functions-start.sh <project-url>` after any function deploy). For dev, then do "Record a release to dev" (same section). Ask Lynn to promote the frontend, naming the row by **commit message and branch `main`**, never by SHA.

10. **Report to Lynn:** per task, the verdict and rounds, QA result, what's live where, and her manual test checklist. End with **"Lynn — what I need from you"** (numbered, one action per line, where to do it, and whether it blocks anything), or "Nothing needed from you right now."

Never touch production data or read secret values. Never push to `main`.
