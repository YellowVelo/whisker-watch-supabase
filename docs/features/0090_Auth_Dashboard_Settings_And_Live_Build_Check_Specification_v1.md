# 0090_Auth_Dashboard_Settings_And_Live_Build_Check_Specification_v1

**Status:** Shipped. Merged 2026-12-02 (PR #78, merge commit `cba29ed`), with Lynn's OK as PROTECTED work. `finish-account-setup` deployed to dev (during the build), then staging and prod on 2026-12-02; all 14 functions start on each, and env-diff is clean (all three on migration 0065, 0 differences). Frontend promoted by Lynn; prod verified serving `cba29ed` with the new reset-page messages on 2026-12-03.

Built 2026-11-29 to 2026-12-01. Every task passed code review (T1 after one fix round), QA passed, final whole-branch review PASS. Dashboard settings confirmed by Lynn on all 3 projects 2026-12-01; dev proven by `supabase/tests/auth_settings.test.ts` (5/5). PA-42: prod verified serving `d8888ae` on 2026-11-29.
Approved by Lynn 2026-11-29, as written, including the new length wording ("Password must be between 8 and 72 characters"). Earlier the same day: Lynn approved the reset-page wording (FR5) and asked for one strict password rule on every path (FR2 rewritten; max length now 72, see item 8).
**Date:** 2026-11-29
**Punch list:** PA-19, PA-30, PA-41, PA-42 (bundle B01, "Dashboard settings and checks")
**Branch:** `claude/spec-0090-auth-dashboard-settings` (to be cut from `main` at `076c769` once approved)
**Migration:** none
**Process:** `/ship-feature`. Type: **PROTECTED** (Supabase Auth settings and the password form). Merge waits for Lynn's OK.
**Related files:** `src/components/SetPasswordForm.jsx`, `src/lib/accountSetup.js` (+ `accountSetup.test.js`), `src/components/PasswordFields.jsx`, `src/pages/ResetPassword.jsx`, `src/pages/AcceptInvite.jsx`, `supabase/functions/_shared/passwordPolicy.ts`, `supabase/functions/finish-account-setup/index.ts`, `supabase/tests/password_reset_redirect.test.ts`, `vite.config.js` (Sentry release name), `docs/foundation/0006 Technical Standards.md` §11, `docs/features/0069_Security_Review_Uncovered_Areas_Specification_v1.md` (the original checklist), `docs/testing/QA_Test_Plan.md` §5.1, `docs/planning/Wysker_Watch_Launch_Plan.xlsx`

## Lynn — what I need from you

1. ~~Review and approve this spec.~~ Approved 2026-11-29.
2. **Change the Supabase Auth settings on dev**, using the click-path table in Technical Spec. Blocks my dev tests (step 3 of the rollout).
3. **Once I report dev passes, do the same on staging, then prod**, and send me a screenshot of each page (or read the values back to me). Blocks closing PA-30 and PA-41.
4. **PA-42, only if my browser check fails:** Cloudflare dashboard → Workers & Pages → `whisker-watch-supabase` → Deployments. Tell me the commit message and branch on the row marked Active. Doesn't block anything else.
5. **OK the PROTECTED merge** once review and QA pass.
6. ~~Approve the new length wording.~~ Approved 2026-11-29.
7. After merge: **promote the `main` row named "Spec 0090: …"** in Cloudflare (the password form changes). I deploy `finish-account-setup` to all three projects myself.

## Before You Approve This

1. **PA-19 is already done.** It was switched off on all three projects on 2026-11-27 as a required deploy step of spec 0086, but the punch list row was never updated. I checked each project's public Auth settings today: dev, staging and prod all report `disable_signup: true` (Supabase's own sign-up is off) and `mailer_autoconfirm: false` (emails must be confirmed). This spec just records it and adds an automatic check so it can't quietly be turned back on.
2. **Links will last 12 hours, your choice (reconfirmed 2026-12-01).** Supabase's dashboard shows a standing warning, "OTP expiry exceeds recommended threshold" (also in its Security Advisor), whenever this is over an hour. Lynn saw it on dev and chose to keep 12 hours: the warning is expected and accepted, not something to "fix". The security review (spec 0069) advised 1 hour or less. 12 hours means a sitter or co-owner can open their invite later the same day. The trade-off: a sign-up, invite or **password-reset** link that is forwarded or sits in an inbox stays usable for 12 hours. This is one Supabase setting for all of these links; password reset can't be set apart. Expired invites can still be resent from the app, and an expired sign-up link means signing up again (the page already says so).
3. **One password rule everywhere, the strictest of each part (your decision, 2026-11-29).** Today the two places a password is set disagree. New accounts (the sign-up and invite finish pages) must use 8–128 characters and a password not found in a data breach; the app checks this itself (`passwordPolicy.ts`). "Forgot password" goes straight to Supabase, which allows **6** to 72 characters and doesn't check breaches. After this spec both use: **at least 8, at most 72 characters, and not in a known data breach.** The reset page gets this from the dashboard (minimum 8, leaked-password protection on), and also checks the length itself before sending, with the same messages as sign-up.
4. **Leaked-password protection only affects passwords set from now on.** Existing passwords aren't checked. Supabase sends only the first 5 characters of a scrambled copy of the password to the breach database (the same method the app's own check already uses), never the password.
5. **The reset page shows our wording (approved 2026-11-29).** Instead of Supabase's own English message ("Password is known to be weak and easy to guess…"), it shows the sign-up messages: the breached one ("This password has appeared in a data breach. Please choose a different password.") and the length one (new number, item 8). **Added 2026-12-01 (Lynn approved, found in QA):** re-typing the current password shows "Your new password must be different from your current one." and an expired or already-used reset link shows "This reset link has expired. Please request a new one from the sign-in page." Before this spec the first case showed Supabase's own similar wording; without these two it would have become "Something went wrong".
6. **Prod is very likely on the right build already.** The last change to the app's screens was PR #69 (spec 0086, commit `d8888ae`). Everything merged since is docs, scripts or database. Production builds stamp their git commit into the page for Sentry, so I can read it from the live site in the browser pane. Cloudflare's bot check blocks command-line fetches, so it has to be a real browser. If that fails, I'll need item 4 above.
8. **Sign-up's 128-character limit is wrong; Supabase's real limit is 72 (needs your OK on the wording).** I tested on dev today with a throwaway account (deleted afterwards): Supabase accepts a 72-character password and refuses 73 or more ("Password cannot be longer than 72 characters"). Sign-up's rule says up to 128, so someone who picks a 73–128 character password today passes our check and then gets "Something went wrong" at the final step. No account can have such a password, because Supabase refused every one. The fix makes the limit 72 everywhere, which changes the approved length message to **"Password must be between 8 and 72 characters"**. It also means one more deploy: `finish-account-setup` (the function that checks new accounts' passwords), on all three projects.
9. **One difference I can't remove.** If the breach database can't be reached, the app's own check lets the password through rather than blocking sign-up (spec 0021's choice). Supabase's check on the reset page is its own, and I can't see or change what it does in an outage. Both refuse breached passwords whenever the database answers.
10. **Self-review:** no duplicate tool or setting found. The 0069 checklist (step 2 of its hand-off list) is the source for PA-41; this spec adds two items it missed (minimum password length, and recording PA-19 as done). No locked decision is touched. New debt: none. The new automatic test checks **dev only**: staging and prod rely on your read-back, because the test makes a throwaway account and real accounts shouldn't be created on prod.

## Functional Requirements

- **FR1. Nobody can create an account except through the app's own sign-up and invite pages** (PA-19). Already true on all three projects; record it and check it automatically.
- **FR2. One password rule for every place a password is set** (the new-account finish page, the invite finish page, forgot password), on all three projects: **8 to 72 characters, and not in a known data breach** (PA-30, PA-41's minimum length, plus the 72 limit found here). Every path shows the same two messages when a password breaks the rule.
- **FR3. Supabase Auth's security settings match on all three projects** (PA-41):
  - changing an account's email needs confirmation from **both** the old and new address (secure email change);
  - sign-up, invite and reset links stop working after **12 hours**;
  - Supabase sends people back only to the app's own addresses (the Redirect URL list in 0006 §11); prod has no `localhost` and no wildcards;
  - Supabase's own email sending (used only for password resets) is capped at 30 an hour per project;
  - a stolen sign-in token that's reused gets the whole session signed out (refresh-token reuse detection).
- **FR4. Production is running the current `main` app build** (PA-42).
- **FR5.** When the reset page refuses a password, it shows the app's approved wording, not Supabase's. It checks the length itself before sending, so a too-short or too-long password never reaches Supabase.

## Acceptance Criteria

- **AC1.** On dev, staging and prod, Supabase's public settings report sign-up switched off and email confirmation required.
- **AC2.** On dev, setting a new password through a reset link with a well-known breached password (`password123`) is refused, and so are a 7-character and a 73-character password. 8-character and 72-character unbreached passwords are accepted.
- **AC2b.** On dev, the account finish step (`finish-account-setup`) refuses a 73-character password with "Password must be between 8 and 72 characters" (today it answers "Something went wrong"), and accepts a 72-character one.
- **AC3.** On staging and prod, Lynn's read-back (or screenshot) shows: leaked-password protection on, minimum password length 8.
- **AC4.** On all three projects, the read-back shows: secure email change on, link expiry 43200 seconds (12 hours), email rate limit 30 an hour, refresh-token reuse detection on.
- **AC5.** On all three, the Site URL and Redirect URLs match 0006 §11's table; prod's list has no `localhost` and no `*`.
- **AC6.** After the change, sign-up, a co-owner invite and a sitter invite each still work end to end on dev, and a password reset link still lands on Set New Password (the 0074 redirect test passes).
- **AC7.** The live production site's build is commit `d8888ae` or a later `main` commit with the same app files.
- **AC8 (FR5).** On the reset page, a breached password shows "This password has appeared in a data breach. Please choose a different password."; a too-short or too-long one shows "Password must be between 8 and 72 characters" without calling Supabase. Re-typing the current password (Supabase `same_password`) shows "Your new password must be different from your current one."; an expired or already-used reset link (no valid session) shows "This reset link has expired. Please request a new one from the sign-in page." Neither is reported to Sentry. Any other error shows "Something went wrong. Please try again." and is reported to Sentry.
- **AC9.** The punch list shows PA-19, PA-30, PA-41 and PA-42 Complete with today's results in Notes, and 0006 §11 lists the expected Auth settings.

## Test Plan

- **AC1** → new `supabase/tests/auth_settings.test.ts`, dev only, in CI: reads `/auth/v1/settings` and asserts `disable_signup: true`, `mailer_autoconfirm: false`. A one-off run against staging and prod with each project's Publishable key (read-only, no account created) at rollout.
- **AC2** → same file: creates one scratch user with the Secret key (dev only, refuses any other project, like `account-setup.spec.js`), redeems one recovery link, then tries `updateUser` with `password123` (expects error code `weak_password`, reason `pwned`), a 7-character password (`weak_password`, reason `length`), a 73-character one (refused), then random 8- and 72-character ones (succeed). Deletes the user at the end. One sign-in per file, per the sign-in rate-limit rule in CLAUDE.md.
- **AC2b** → `supabase/functions/finish-account-setup/index.test.ts`: move the existing length tests' upper edge to 72/73.
- **AC3, AC4, AC5** → `[Manual]`: Lynn's dashboard read-back per project. Not automated: reading these needs a Supabase account token, and a test that holds one could also change them.
- **AC6** → existing tests: `supabase/functions/sign-up/index.test.ts`, `invite-co-owner`/`invite-sitter` tests, `finish-account-setup/index.test.ts`, `password_reset_redirect.test.ts`, run on dev after the change, plus `e2e/account-setup.spec.js` locally. Note PA-79: `sign-up/index.test.ts`'s two older tests already fail (missing `accepted_terms`); those two failures don't count against this spec.
- **AC7** → manual, browser pane: open prod, read the Sentry release id from the loaded script, compare with `git log main`. Fallback: Lynn's Cloudflare read-back.
- **AC8** → unit test in `src/components/__tests__/` mocking `supabase.auth.updateUser` to return each `weak_password` reason and a generic error. Playwright not needed: the real refusal is covered by AC2's server test.
- **AC9** → reviewer checks the xlsx and the 0006 diff.
- **Seeding/access constraints:** AC2 needs an account with a reset link, which only the Secret key can create. It uses `DEV_SUPABASE_SECRET_KEY` from `.env` locally and the existing CI secret, never on staging or prod.

## Visual Reference

None. No screens change, apart from the error text in FR5.

## Technical Spec

- **Schema:** none. No migration.
- **Supabase dashboard settings (Lynn), per project, dev → staging → prod:**

  | Where (Supabase dashboard → project) | Setting | Set to |
  |---|---|---|
  | Authentication → Sign In / Providers → User Signups | Allow new users to sign up | **Off** (already off, just confirm) |
  | Authentication → Sign In / Providers → Email | Confirm email | On (already on) |
  | same | Secure email change | **On** |
  | same | Minimum password length | **8** |
  | same | Prevent use of leaked passwords (may be under Authentication → Attack Protection instead) | **On** |
  | same | Email OTP Expiration | **43200** (seconds = 12 hours) |
  | Authentication → URL Configuration | Site URL / Redirect URLs | Match 0006 §11's table. Prod: no `localhost`, no `*` |
  | Authentication → Rate Limits | Rate limit for sending emails | **30** per hour |
  | Authentication → Sessions | Detect and revoke potentially compromised refresh tokens | **On** (reuse interval left at the default 10 seconds) |

  Leave every other setting as it is. Password "requirements" (must include digits/symbols) stay off, matching sign-up's rule.
- **Rollout order:** dev settings → `finish-account-setup` on dev → my dev tests (AC1, AC2, AC2b, AC6) → staging settings + read-back → prod settings + read-back → AC1 one-off on staging/prod → AC7.
- **Code:**
  - `supabase/functions/_shared/passwordPolicy.ts`: `MAX_PASSWORD_LENGTH = 72`, with a comment saying why (Supabase's own limit, tested on dev 2026-11-29). The message follows automatically.
  - `src/lib/accountSetup.js`: `PASSWORD_LENGTH_ERROR` becomes "Password must be between 8 and 72 characters"; export the 8/72 limits next to it. `accountSetup.test.js` (lines ~299–302) already fails if the app's copy and the server's differ; update it to 72.
  - `src/components/SetPasswordForm.jsx`: check the length (8–72) before calling `updateUser`; on `error.code === 'weak_password'` show `PASSWORD_BREACHED_ERROR` if `error.reasons` includes `pwned`, else `PASSWORD_LENGTH_ERROR`; any other error shows `GENERIC_ERROR` and goes to `reportClientError` (spec 0078) instead of Supabase's raw text. All three strings are imported from `accountSetup.js`, never retyped. Fix the stale "shared with AcceptInvite" comment.
  - `finish-account-setup/index.test.ts` line ~259: `'x'.repeat(129)` becomes 73, plus a 72-character success case.
  - **Deploy** `finish-account-setup` to dev, staging and prod, then `scripts/check-functions-start.sh` on each. (`sign-up` doesn't use the password rule since spec 0086, so it isn't redeployed.)
- **New test:** `supabase/tests/auth_settings.test.ts` (AC1, AC2), added to the CI Deno step.
- **Docs:** 0006 §11 states the one password rule (8–72 characters, not breached, and where each part is enforced) and gets an "Auth settings" table (the one above) next to the Redirect URL table; `QA_Test_Plan.md` §5.1 gets AC1–AC4 and AC8 rows; the PA-19 row there is marked done; CLAUDE.md's password-reset bullet gets one line about the settings.
- **Design System compliance:** no new UI. FR5 reuses the existing error line in `SetPasswordForm.jsx` (`text-base text-destructive`). No conflicts.
- **Constraints from CLAUDE.md / locked decisions:** respected. Tests run on dev only. Dashboard changes are Lynn's. No Base44 code touched. Uses "Publishable key"/"Secret key" naming.

## Repo Findings & Risks

- **Duplicate/overlapping functionality:** the app's own breached-password check (`isPasswordPwned`, used by `finish-account-setup`) overlaps Supabase's toggle. They cover different paths (new accounts vs. reset), so both stay. Supabase's toggle doesn't apply to the admin route `finish-account-setup` uses, which is why the app's check exists.
- **Technical debt nearby:** `SetPasswordForm.jsx`'s comment still says it's shared by `AcceptInvite.jsx`; since spec 0086 only `ResetPassword.jsx` imports it. Fixed in the same edit. The reset page has no length check of its own today; FR5 adds one. Sign-up's 128 limit was never tested against Supabase's real 72 limit (item 8).
- **Orphaned features nearby:** Login's "Resend confirmation" button is unreachable (PA-84, B04 candidate). Not touched here.
- **Punch list / known issues:** PA-19 is stale (done, see item 1). PA-79 (two broken sign-up tests) affects AC6's evidence. PA-82–85 (sign-up/invite leftovers from 0086 QA) are unbundled and fit B04 better than this bundle.

## Non-Goals

- Turning Google sign-in back on (PA-20).
- CAPTCHA on Register and other sign-up abuse limits (B04: PA-31, PA-32, PA-39).
- Session time limits or inactivity sign-out (Pro plan options; not on the punch list).
- Requiring digits or symbols in passwords.
- Checking existing passwords against breaches.

## Open Questions

Only Lynn's OK on the new length wording (item 8). Answered 2026-11-29: Pro plan; 12-hour links; reset-page wording approved; one strict password rule everywhere.
