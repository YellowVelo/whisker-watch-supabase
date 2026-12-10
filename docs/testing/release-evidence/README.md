# Release evidence

What was tested for each release candidate (spec 0093, PA-105). GitHub deletes a run's files after a while; the files in this folder stay. The repo is public, so they hold names, numbers and commit ids only.

## CI records

Every CI job (`frontend`, `edge-functions`, `e2e`) that starts saves one record, also when it fails or is cancelled, as the run's artifact `evidence-<job>-attempt-<n>` (kept 90 days). A job cancelled while still queued saves none, and a failed upload loses one, so check each run's artifacts before making a release file: a missing record is never a pass.

| Field | Meaning |
|---|---|
| Candidate commit | The pull request's head commit (on `main`, the pushed commit). |
| Commit tested | What the job checked out. `edge-functions` checks out the candidate commit itself. On a pull request, `frontend` and `e2e` check out GitHub's merge of the candidate into `main`. |
| Environment | `edge-functions`: a throwaway Supabase built from the tested commit. `e2e`: the shared `wysker-watch-dev` backend, **not** the candidate's. The dev settings suite is a dev check, **not** candidate proof. |
| Suites | Passed, failed and skipped counts, in total and per test file. A test with steps counts each step too. |
| Attempt | First attempt or rerun. |
| Migrations applied | `edge-functions` only, and only if the throwaway backend was built. |
| Function fingerprint | `edge-functions` only. SHA-256 of the function folder's git tree hash and `_shared`'s, joined by a newline. |

`not recorded` means unknown. It never counts as a pass. A suite or check says `pass` only if its CI step succeeded; a test file that fails to load may be missing from the counts, so read the result, not only the counts. A job with no record is not verified.

## Making the file for a release candidate

1. Download the records of every run for the candidate, including earlier attempts, into an empty folder outside the repo: `gh run download <run-id> --pattern "evidence-*" --dir <folder>`
2. Write the hand-entered items in an input file outside the repo. Leave out anything you don't know. `[]` means "checked, there are none".

   ```json
   {
     "environmentCheck": "pass",
     "releaseCheck": "fail",
     "defectsFromFixes": [],
     "openP0P1": ["PA-12"],
     "openLaunchBlocking": ["PA-12", "14"],
     "gatesMet": []
   }
   ```

3. Run `node scripts/evidence/combine.mjs --records <folder> --input <file> --candidate <full sha>`
4. Commit the new `<date>-<sha>.md` file. The command never overwrites one.
