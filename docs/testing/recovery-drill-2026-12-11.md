# Recovery drill record — 2026-12-11 (spec 0094, PA-98)

Counts and run numbers only. No names, emails, paths or file contents (public repo).

## Result
Parts B (database restore), C (private-file restore) and D (account-deletion retry) all passed. Gate 72 stays Complete.

## Part B — database restore
- Backup used: `whisker-watch-20261211-080114.dump.gpg` (taken after migration 0065).
- 52 tables restored into `wysker-watch-restore-scratch`; every table's row count matched the backup.
- Access check: owner saw their own rows, a stranger saw none, a logged-out visitor was refused.
- Scratch project wiped after each run (separate `wipe` job).

## Part C — private-file restore (test-account files only, per D5)
- 8 test accounts; 2 live files and 1 deleted file in their folders.
- 3 files restored, including 1 recovered from the deleted area.
- Passing runs: 48892184479 and 48892403331 (both full, both green, wipe green).

## Part D — deletion retry
- `delete-account` tests cover the half-finished states S0–S4; each converges on retry. Green in CI run 48628956396 and on dev.

## Runs and failures fixed on the way
- 48625557790 database-only: pass.
- 48625985409 forced failure: red as designed, wipe still ran.
- 48626419391 full: failed (no test photo yet, expected); wipe ran.
- 48631255591 cancelled mid-rebuild: wipe still ran. 48631619724 wipe-only: pass.
- 48674663549 full: failed, no deleted test-account file. Cause: the deleted file I had made belonged to a non-test account, which the drill rightly does not read. Re-done with a test-account pet; no code change.
- Fixed during review: guard accepted any string containing the scratch ref (fba2c94); wipe could be skipped on cancel (b8b691b); photo-backup log fix shipped separately (PR 88).

## Not covered
- The drill reads test-account files only (D5); real users' files are not restored here.
- Quarterly scheduled runs with no deleted test file report "none available" and pass.
- The test pet with photo and scanned document on test1@ must be kept for future drills.
