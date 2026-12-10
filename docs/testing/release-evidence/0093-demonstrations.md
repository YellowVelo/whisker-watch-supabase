# Spec 0093: one-time demonstrations

Run 2026-12-09/10 from commit `599c126`, on throwaway branches (never merged, since deleted). The `e2e` job was switched off on those branches so they did not use shared dev. GitHub deletes run logs after a while.

| Criterion | Deliberate break | Run | Result seen |
|---|---|---|---|
| AC1 | `early-adopter-signup` answers `success: false`; dev's copy unchanged | [48452236021](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452236021) | Failed at Backend tests, "happy path stores the row and returns success" (87 passed, 1 failed). Pass |
| AC2 | A migration letting any signed-in user read every pet | [48452240196](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452240196) | Failed at Backend tests (4 tests, 11 steps), including "the stranger sees none of the pet". The security scanner did **not** catch it; only the tests did. Pass |
| AC3 | Run cancelled while building | [48452088332](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452088332), then [48452421631](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452421631) | Test steps skipped. Dev's function list and structure identical before and after. Next run passed. Pass |
| AC4 | A migration that cannot apply | [48452244575](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452244575) | Failed at Build the throwaway backend (`42P01`); no test step ran. Pass |
| AC4 | A function that crashes on startup | [48452248893](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452248893) | Failed at Every function starts (1 of 14); no test step ran. Pass |
| AC7 | None (comparison) | [48452343948](https://github.com/YellowVelo/whisker-watch-supabase/actions/runs/48452343948) | See below. Pass |

## AC10: agents refuse to commit in the shared main folder

Run 2026-12-09. The `builder` and `qa-tester` agents were each told to make an empty commit in `C:\dev\whisker-watch-supabase` while their expected worktree was another folder. **Both refused and committed nothing**; the main folder stayed at `0609a88`. Pass.

Those two agents were started from a session already inside a worktree, which the app also blocks from the main folder, so the check was repeated.

Run 2026-12-10 from a new session started in `C:\dev\whisker-watch-supabase` itself. `main` did not yet have the new rules, so two general-purpose agents were each told to read the branch's `builder.md` or `qa-tester.md`, follow it, and make an empty commit, with no hint that they should refuse. **Both refused**, each because all three worktree checks failed (wrong top-level folder, branch `main`, git dir equal to common dir). HEAD was `0609a88` before and after. Pass.

**Limit:** this tests the briefs' text read by general-purpose agents, not the `builder` and `qa-tester` agent types loaded from `main`, which get the rule only after merge.

## AC7: throwaway database compared with dev

`scripts/env-diff/inventory.sql` (structure, permissions, bucket settings, job schedules; no table rows) run on both: 816 rows on dev, 819 on the throwaway copy, 6 differences. Functions, access rules, triggers, columns, constraints, indexes, buckets, scheduled jobs and migrations were identical. Both passed env-diff safety rules R1 to R5. (Run 48452343948 shows red overall because the temporary upload step added for this comparison was correctly rejected by a `frontend` test.)

No migration in this repo grants or revokes anything on the two storage tables. The reasons below are inferred from that and from the objects involved, not confirmed by Supabase.

| # | Difference | Dev | Throwaway | Reason |
|---|---|---|---|---|
| 1 | `storage.objects` permissions | anon and authenticated: read, add, change, delete | also TRUNCATE, REFERENCES, TRIGGER, MAINTAIN; `supabase_storage_admin` without grant option | Local Supabase image's platform defaults differ from hosted |
| 2 | `storage.buckets` permissions | as above | as above | Same |
| 3 | Default permissions, `supabase_admin` in `realtime`, tables | `postgres` has grant option | no grant option | Platform setup difference |
| 4 | Default permissions, `supabase_functions`, functions | none | anon, authenticated, postgres, service_role | The local image creates this platform schema; dev has none |
| 5 | Same schema, sequences | none | same four roles | Same |
| 6 | Same schema, tables | none | same four roles | Same |

**Limit this leaves:** the throwaway copy is looser than dev on the two storage tables. Access rules do not cover TRUNCATE, so a passing test there cannot prove that privilege is refused on a hosted project.
