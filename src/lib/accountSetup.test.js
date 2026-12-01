import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// accountSetup.js (spec 0086): what it sends to finish-account-setup and
// how it handles the reply. supabase and error reporting are stubbed.
const invoke = vi.fn();
const getSession = vi.fn();
const signInWithPassword = vi.fn();
const signOut = vi.fn();
const updateUser = vi.fn();
vi.mock('@/api/supabaseClient', () => ({
  supabase: { functions: { invoke }, auth: { getSession, signInWithPassword, signOut, updateUser } },
}));
const reportClientError = vi.fn();
vi.mock('@/lib/errorMonitoring', async () => {
  const real = await vi.importActual('@/lib/errorMonitoring');
  return { ...real, reportClientError };
});

const {
  finishAccountSetup,
  getAccountSetupStatus,
  setupScreenFor,
  inviteDestination,
  GENERIC_ERROR,
  PASSWORD_LENGTH_ERROR,
  PASSWORD_BREACHED_ERROR,
  SAME_PASSWORD_ERROR,
  RESET_LINK_EXPIRED_ERROR,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  passwordLengthError,
  setNewPassword,
} = await import('./accountSetup');

// A supabase-js FunctionsHttpError look-alike: the function's JSON body
// sits unread on error.context (a Response).
function httpError(status, body) {
  return {
    error: { message: 'Edge Function returned a non-2xx status code', context: new Response(JSON.stringify(body), { status }) },
    data: null,
  };
}

beforeEach(() => {
  invoke.mockReset();
  getSession.mockReset();
  signInWithPassword.mockReset();
  signOut.mockReset();
  updateUser.mockReset();
  signOut.mockResolvedValue({ error: null });
  reportClientError.mockReset();
  getSession.mockResolvedValue({ data: { session: { user: { email: 'owner@example.com' } } } });
  signInWithPassword.mockResolvedValue({ data: {}, error: null });
});

const sentBody = () => invoke.mock.calls[0][1].body;

describe('finishAccountSetup: request body', () => {
  it('leaves marketing_opt_in out when the caller passes no boolean (decision 4)', async () => {
    invoke.mockResolvedValue({ data: { finished: true }, error: null });
    await finishAccountSetup({ acceptedTerms: true });
    expect(invoke.mock.calls[0][0]).toBe('finish-account-setup');
    expect(sentBody()).toEqual({ action: 'finish', accepted_terms: true });
    expect('marketing_opt_in' in sentBody()).toBe(false);
  });

  it.each([true, false])('sends marketing_opt_in when it is the boolean %s', async (value) => {
    invoke.mockResolvedValue({ data: { finished: true }, error: null });
    await finishAccountSetup({ acceptedTerms: true, marketingOptIn: value });
    expect(sentBody().marketing_opt_in).toBe(value);
  });

  it('sends the password only when one is given', async () => {
    invoke.mockResolvedValue({ data: { finished: true }, error: null });
    await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(sentBody().password).toBe('correct horse battery');
    invoke.mockClear();
    await finishAccountSetup({ acceptedTerms: true });
    expect('password' in sentBody()).toBe(false);
  });
});

describe('finishAccountSetup: signing in again (build note 8)', () => {
  it('signs in again with the email captured before the call and the new password', async () => {
    const order = [];
    getSession.mockImplementation(async () => {
      order.push('getSession');
      return { data: { session: { user: { email: 'owner@example.com' } } } };
    });
    invoke.mockImplementation(async () => {
      order.push('invoke');
      return { data: { finished: true }, error: null };
    });
    signInWithPassword.mockImplementation(async () => {
      order.push('signIn');
      return { data: {}, error: null };
    });
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(result).toEqual({ ok: true });
    expect(order).toEqual(['getSession', 'invoke', 'signIn']);
    expect(signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'correct horse battery' });
  });

  it('does not sign in again when no password was set', async () => {
    invoke.mockResolvedValue({ data: { finished: true }, error: null });
    const result = await finishAccountSetup({ acceptedTerms: true });
    expect(result).toEqual({ ok: true });
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
  });

  it('marks signedOut, clears the ended session and reports when setup finished but the re-sign-in failed', async () => {
    invoke.mockResolvedValue({ data: { finished: true }, error: null });
    signInWithPassword.mockResolvedValue({ data: {}, error: { message: 'Invalid login credentials' } });
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(result).toEqual({ ok: false, error: GENERIC_ERROR, passwordSaved: false, signedOut: true });
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(reportClientError).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ feature: 'account_setup' }));
  });

  it('does not mark signedOut after a successful finish and re-sign-in', async () => {
    invoke.mockResolvedValue({ data: { finished: true }, error: null });
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(result).toEqual({ ok: true });
    expect(signOut).not.toHaveBeenCalled();
  });

  it('refuses to send a password when no signed-in email is known', async () => {
    getSession.mockResolvedValue({ data: { session: null } });
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(result.ok).toBe(false);
    expect(result.error).toBe(GENERIC_ERROR);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('finishAccountSetup: errors', () => {
  it.each([PASSWORD_LENGTH_ERROR, PASSWORD_BREACHED_ERROR])('shows the server password message "%s" without reporting it', async (msg) => {
    invoke.mockResolvedValue(httpError(400, { error: msg }));
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'short' });
    expect(result).toEqual({ ok: false, error: msg, passwordSaved: false, signedOut: false });
    expect(reportClientError).not.toHaveBeenCalled();
    // A 400 is refused before anything changes, so no re-sign-in attempt.
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it('never shows the library wording or unknown server text; reports it', async () => {
    invoke.mockResolvedValue(httpError(400, { error: 'some raw internal detail' }));
    const result = await finishAccountSetup({ acceptedTerms: true });
    expect(result.error).toBe(GENERIC_ERROR);
    expect(result.error).not.toContain('non-2xx');
    expect(reportClientError).toHaveBeenCalledTimes(1);
  });

  it('marks passwordSaved when a server failure came after the password was saved (decision 3)', async () => {
    invoke.mockResolvedValue(httpError(500, { error: GENERIC_ERROR }));
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'correct horse battery' });
    expect(result).toEqual({ ok: false, error: GENERIC_ERROR, passwordSaved: true, signedOut: false });
    expect(reportClientError).toHaveBeenCalled();
  });

  it('does not mark passwordSaved when the new password does not sign in', async () => {
    invoke.mockResolvedValue(httpError(502, { error: GENERIC_ERROR }));
    signInWithPassword.mockResolvedValue({ data: {}, error: { message: 'Invalid login credentials' } });
    const result = await finishAccountSetup({ acceptedTerms: true, password: 'correct horse battery' });
    expect(result).toEqual({ ok: false, error: GENERIC_ERROR, passwordSaved: false, signedOut: false });
    expect(signOut).not.toHaveBeenCalled();
  });

  it.each([
    ['with a password', 'correct horse battery'],
    ['without a password', undefined],
  ])('marks signedOut and clears the session on a 401 (%s): the session is gone', async (_label, password) => {
    invoke.mockResolvedValue(httpError(401, { error: GENERIC_ERROR }));
    const result = await finishAccountSetup({ acceptedTerms: true, password });
    expect(result).toEqual({ ok: false, error: GENERIC_ERROR, passwordSaved: false, signedOut: true });
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    // A 401 is refused before anything changes, so no re-sign-in attempt.
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it('returns the generic error if the call throws', async () => {
    invoke.mockRejectedValue(new Error('network down'));
    const result = await finishAccountSetup({ acceptedTerms: true });
    expect(result).toEqual({ ok: false, error: GENERIC_ERROR, passwordSaved: false, signedOut: false });
    expect(reportClientError).toHaveBeenCalled();
  });
});

describe('getAccountSetupStatus', () => {
  it('asks for status and maps the reply', async () => {
    invoke.mockResolvedValue({ data: { needs_password: true, needs_consent: true }, error: null });
    expect(await getAccountSetupStatus()).toEqual({ ok: true, needsPassword: true, needsConsent: true });
    expect(invoke).toHaveBeenCalledWith('finish-account-setup', { body: { action: 'status' } });
  });

  it('returns the generic error and reports a failure', async () => {
    invoke.mockResolvedValue(httpError(500, { error: GENERIC_ERROR }));
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: false });
    expect(reportClientError).toHaveBeenCalled();
    expect(signOut).not.toHaveBeenCalled();
  });

  it('treats an unexpected reply as the generic error', async () => {
    invoke.mockResolvedValue({ data: { needs_password: 'yes' }, error: null });
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: false });
    expect(reportClientError).toHaveBeenCalled();
  });

  it('treats a thrown error as the generic error', async () => {
    invoke.mockRejectedValue(new Error('network down'));
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: false });
  });

  it('on a 401 that the one retry also gets, reports signedOut and clears the local session', async () => {
    invoke.mockResolvedValue(httpError(401, { error: GENERIC_ERROR }));
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: true });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it('keeps the session when a 401 was passing: the retry succeeds', async () => {
    invoke
      .mockResolvedValueOnce(httpError(401, { error: GENERIC_ERROR }))
      .mockResolvedValueOnce({ data: { needs_password: true, needs_consent: true }, error: null });
    expect(await getAccountSetupStatus()).toEqual({ ok: true, needsPassword: true, needsConsent: true });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('keeps the session when the retry fails some other way (generic error, not signed out)', async () => {
    invoke
      .mockResolvedValueOnce(httpError(401, { error: GENERIC_ERROR }))
      .mockResolvedValueOnce(httpError(500, { error: GENERIC_ERROR }));
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: false });
    expect(signOut).not.toHaveBeenCalled();
  });

  it('on a 401 with no session left in this browser, reports signedOut without retrying', async () => {
    invoke.mockResolvedValue(httpError(401, { error: GENERIC_ERROR }));
    getSession.mockResolvedValue({ data: { session: null } });
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: true });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('keeps the session if checking for it throws after a 401', async () => {
    invoke.mockResolvedValue(httpError(401, { error: GENERIC_ERROR }));
    getSession.mockRejectedValue(new Error('storage unavailable'));
    expect(await getAccountSetupStatus()).toEqual({ ok: false, error: GENERIC_ERROR, signedOut: false });
    expect(signOut).not.toHaveBeenCalled();
  });
});

describe('setupScreenFor (spec 0086 finish pages)', () => {
  it('skips the form when nothing is needed (planning decision 2)', () => {
    expect(setupScreenFor({ ok: true, needsPassword: false, needsConsent: false })).toBe('skip');
  });

  it('shows the full finish form when a password is needed', () => {
    expect(setupScreenFor({ ok: true, needsPassword: true, needsConsent: true })).toBe('finish');
    expect(setupScreenFor({ ok: true, needsPassword: true, needsConsent: false })).toBe('finish');
  });

  it('shows the consent-only form when only consent is needed', () => {
    expect(setupScreenFor({ ok: true, needsPassword: false, needsConsent: true })).toBe('consentOnly');
  });

  it('sends a signed-out session to login', () => {
    expect(setupScreenFor({ ok: false, error: GENERIC_ERROR, signedOut: true })).toBe('signedOut');
  });

  it('shows the generic error for any other failure', () => {
    expect(setupScreenFor({ ok: false, error: GENERIC_ERROR, signedOut: false })).toBe('error');
    expect(setupScreenFor({ ok: false, error: GENERIC_ERROR })).toBe('error');
  });
});

describe('inviteDestination', () => {
  it('sends a sitter to the Pet Sitter page, even with a petId', () => {
    expect(inviteDestination({ isSitterInvite: true, petId: null })).toBe('/pet-sitter');
    expect(inviteDestination({ isSitterInvite: true, petId: 'abc' })).toBe('/pet-sitter');
  });

  it("sends a co-owner to Pets with the pet's card highlighted", () => {
    expect(inviteDestination({ isSitterInvite: false, petId: '3f2a-uuid' })).toBe('/pets?highlight=3f2a-uuid');
  });

  it('sends a co-owner with no petId to Home', () => {
    expect(inviteDestination({ isSitterInvite: false, petId: null })).toBe('/');
  });
});

describe('passwordLengthError (spec 0090: 8 characters to 72 UTF-8 bytes)', () => {
  it.each([
    ['8 ASCII characters', 'a'.repeat(8)],
    ['72 ASCII characters', 'a'.repeat(72)],
    ["36 'é' (72 bytes)", 'é'.repeat(36)],
  ])('accepts %s', (_label, pw) => {
    expect(passwordLengthError(pw)).toBeNull();
  });
  it.each([
    ['7 characters', 'a'.repeat(7)],
    ['73 ASCII characters', 'a'.repeat(73)],
    ["40 'é' (40 characters, 80 bytes)", 'é'.repeat(40)],
    ['a non-string', 12345678],
    ['undefined', undefined],
  ])('refuses %s with the approved message', (_label, pw) => {
    expect(passwordLengthError(pw)).toBe(PASSWORD_LENGTH_ERROR);
  });
});

// The reset page (SetPasswordForm.jsx) saves through setNewPassword()
// (spec 0090 FR5, AC8). supabase-js's AuthWeakPasswordError carries
// code 'weak_password' and a reasons list.
const weakPassword = (reasons) => ({
  data: { user: null },
  error: { name: 'AuthWeakPasswordError', message: 'Supabase raw text', status: 422, code: 'weak_password', reasons },
});

describe('setNewPassword (reset page, spec 0090 AC8)', () => {
  it.each([
    ['7 characters', 'a'.repeat(7)],
    ['73 characters', 'a'.repeat(73)],
  ])('refuses %s with the length message without calling Supabase', async (_label, pw) => {
    expect(await setNewPassword(pw)).toEqual({ ok: false, error: PASSWORD_LENGTH_ERROR });
    expect(updateUser).not.toHaveBeenCalled();
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it('shows the breached message when Supabase refuses a pwned password', async () => {
    updateUser.mockResolvedValue(weakPassword(['pwned']));
    expect(await setNewPassword('password123')).toEqual({ ok: false, error: PASSWORD_BREACHED_ERROR });
    expect(updateUser).toHaveBeenCalledWith({ password: 'password123' });
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it('shows the length message when Supabase refuses on length', async () => {
    updateUser.mockResolvedValue(weakPassword(['length']));
    expect(await setNewPassword('a'.repeat(8))).toEqual({ ok: false, error: PASSWORD_LENGTH_ERROR });
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it("shows the generic message and reports any other error, never Supabase's text", async () => {
    const err = { name: 'AuthApiError', message: 'Supabase raw text', status: 500, code: 'unexpected_failure' };
    updateUser.mockResolvedValue({ data: { user: null }, error: err });
    const result = await setNewPassword('a'.repeat(8));
    expect(result).toEqual({ ok: false, error: GENERIC_ERROR });
    expect(JSON.stringify(result)).not.toContain('Supabase raw text');
    expect(reportClientError).toHaveBeenCalledTimes(1);
    expect(reportClientError).toHaveBeenCalledWith(
      err,
      expect.objectContaining({ feature: expect.any(String), note: expect.any(String) }),
    );
  });

  it('shows the generic message and reports when updateUser throws', async () => {
    updateUser.mockRejectedValue(new Error('network down'));
    expect(await setNewPassword('a'.repeat(8))).toEqual({ ok: false, error: GENERIC_ERROR });
    expect(reportClientError).toHaveBeenCalledTimes(1);
  });

  it('returns ok when Supabase saves the password (72 characters accepted)', async () => {
    updateUser.mockResolvedValue({ data: { user: {} }, error: null });
    expect(await setNewPassword('a'.repeat(72))).toEqual({ ok: true });
    expect(updateUser).toHaveBeenCalledWith({ password: 'a'.repeat(72) });
    expect(reportClientError).not.toHaveBeenCalled();
  });
});

describe('spec 0090 QA edge cases', () => {
  it.each([
    ['18 four-byte emoji (36 UTF-16 units, 72 bytes)', '🐾'.repeat(18), null],
    ['18 emoji + 1 ASCII (73 bytes)', `${'🐾'.repeat(18)}a`, PASSWORD_LENGTH_ERROR],
    ['an empty string', '', PASSWORD_LENGTH_ERROR],
    ['null', null, PASSWORD_LENGTH_ERROR],
    ['8 spaces (not trimmed, same as the server)', ' '.repeat(8), null],
  ])('passwordLengthError: %s', (_label, pw, expected) => {
    expect(passwordLengthError(pw)).toBe(expected);
  });

  it('refuses a 73-byte accented password (37 letters) without calling Supabase', async () => {
    expect(await setNewPassword(`${'é'.repeat(36)}a`)).toEqual({ ok: false, error: PASSWORD_LENGTH_ERROR });
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('breached wins when Supabase gives both reasons', async () => {
    updateUser.mockResolvedValue(weakPassword(['length', 'pwned']));
    expect(await setNewPassword('a'.repeat(8))).toEqual({ ok: false, error: PASSWORD_BREACHED_ERROR });
  });

  it('weak_password with no reasons list falls back to the length message, not the raw text', async () => {
    updateUser.mockResolvedValue(weakPassword(undefined));
    const result = await setNewPassword('a'.repeat(8));
    expect(result).toEqual({ ok: false, error: PASSWORD_LENGTH_ERROR });
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it('same_password (re-typing the current password) shows the same-password message and is not reported (AC8)', async () => {
    const err = { name: 'AuthApiError', message: 'New password should be different from the old password.', status: 422, code: 'same_password' };
    updateUser.mockResolvedValue({ data: { user: null }, error: err });
    const result = await setNewPassword('a'.repeat(8));
    expect(result).toEqual({ ok: false, error: SAME_PASSWORD_ERROR });
    expect(SAME_PASSWORD_ERROR).toBe('Your new password must be different from your current one.');
    expect(JSON.stringify(result)).not.toContain('different from the old password');
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it('a missing reset session (AuthSessionMissingError, as auth-js returns it) shows the expired-link message and is not reported (AC8)', async () => {
    const err = Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError', status: 400, __isAuthError: true });
    updateUser.mockResolvedValue({ data: { user: null }, error: err });
    expect(await setNewPassword('a'.repeat(8))).toEqual({ ok: false, error: RESET_LINK_EXPIRED_ERROR });
    expect(RESET_LINK_EXPIRED_ERROR).toBe('This reset link has expired. Please request a new one from the sign-in page.');
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it('a thrown AuthSessionMissingError also shows the expired-link message and is not reported', async () => {
    updateUser.mockRejectedValue(Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' }));
    expect(await setNewPassword('a'.repeat(8))).toEqual({ ok: false, error: RESET_LINK_EXPIRED_ERROR });
    expect(reportClientError).not.toHaveBeenCalled();
  });

  it.each(['session_not_found', 'session_expired', 'bad_jwt', 'refresh_token_not_found'])(
    'server code %s (dead session) shows the expired-link message and is not reported',
    async (code) => {
      const err = { name: 'AuthApiError', message: 'Supabase raw text', status: 403, code };
      updateUser.mockResolvedValue({ data: { user: null }, error: err });
      const result = await setNewPassword('a'.repeat(8));
      expect(result).toEqual({ ok: false, error: RESET_LINK_EXPIRED_ERROR });
      expect(JSON.stringify(result)).not.toContain('Supabase raw text');
      expect(reportClientError).not.toHaveBeenCalled();
    },
  );
});

describe('SetPasswordForm uses setNewPassword (spec 0090 FR5)', () => {
  const form = readFileSync(fileURLToPath(new URL('../components/SetPasswordForm.jsx', import.meta.url)), 'utf8');
  it('saves through setNewPassword and never calls updateUser or shows error.message itself', () => {
    expect(form).toContain('setNewPassword(password)');
    expect(form).not.toContain('updateUser');
    expect(form).not.toContain('error.message');
  });
});

describe('app/server parity: password messages (spec 0086)', () => {
  const policy = readFileSync(
    fileURLToPath(new URL('../../supabase/functions/_shared/passwordPolicy.ts', import.meta.url)),
    'utf8',
  );
  it('uses the server breached-password text', () => {
    expect(policy).toContain(`'${PASSWORD_BREACHED_ERROR}'`);
  });
  it('uses the server length limits and text (8 to 72, spec 0090)', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(8);
    expect(MAX_PASSWORD_LENGTH).toBe(72);
    expect(policy).toContain(`MIN_PASSWORD_LENGTH = ${MIN_PASSWORD_LENGTH};`);
    expect(policy).toContain(`MAX_PASSWORD_LENGTH = ${MAX_PASSWORD_LENGTH};`);
    expect(PASSWORD_LENGTH_ERROR).toBe('Password must be between 8 and 72 characters');
    expect(PASSWORD_LENGTH_ERROR).toBe(
      `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
    );
    expect(policy).toContain('`Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`');
  });
  it('counts the upper bound in UTF-8 bytes on both sides, like Supabase Auth', () => {
    expect(policy).toContain('new TextEncoder().encode(password).length > MAX_PASSWORD_LENGTH');
    expect(policy).toContain('password.length < MIN_PASSWORD_LENGTH');
  });
});
