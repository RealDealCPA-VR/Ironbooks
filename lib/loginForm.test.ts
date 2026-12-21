/**
 * prefsperms (review 5 leftover): the sign-in screen cleared the PASSWORD after a wrong
 * authenticator code, so the person had to type both again. The decision is a pure function now
 * (lib/loginForm.ts), used by app/login/page.tsx.
 */
import { describe, expect, it } from 'vitest';
import { afterFailedSignIn, securityPromptsAfterSignIn } from './loginForm';

describe('sign-in screen after a failed attempt', () => {
  it('a wrong authenticator code keeps the password and asks for the code again', () => {
    const r = afterFailedSignIn('Invalid authentication code.', true);
    expect(r.clearPassword).toBe(false);
    expect(r.clearCode).toBe(true);
    expect(r.focus).toBe('code');
    expect(r.keepCodeStep).toBe(true);
    expect(r.error).toMatch(/recovery code/i);
  });

  it('a wrong password clears only the password', () => {
    const r = afterFailedSignIn('Invalid email or password.', false);
    expect(r).toMatchObject({ clearPassword: true, clearCode: true, focus: 'password', keepCodeStep: false });
    expect(r.error).toMatch(/case-sensitive/);
  });

  it('anything else (too many attempts, file locked) keeps what was typed', () => {
    const r = afterFailedSignIn('Too many sign-in attempts. Try again in 1 minute.', true);
    expect(r).toMatchObject({ clearPassword: false, clearCode: false, focus: 'code', keepCodeStep: true });
    expect(r.error).toBe('Too many sign-in attempts. Try again in 1 minute.');
  });
});

// Gap audit F46-02: the server reported challengeSlotMissing (a protected company file whose
// challenge answer can't open it yet) on every sign-in, but the sign-in screen never read it.
describe('sign-in screen: Security prompts after a successful sign-in', () => {
  it('a challenge answer that cannot open the protected file leads to setting it again', () => {
    const prompts = securityPromptsAfterSignIn({ challengeSlotMissing: true }, 'f1', 'pat', '/dashboard');
    expect(prompts).toEqual([{ askedKey: 'ib:challenge-slot-asked:f1:pat', url: '/security?challenge=slot&next=%2Fdashboard' }]);
  });

  it('keeps the earlier prompts, their order and their once-per-computer keys', () => {
    const prompts = securityPromptsAfterSignIn({ challengeMissing: true, offerProtection: true }, 'f1', 'pat', '/invoices?id=7');
    expect(prompts).toEqual([
      { askedKey: 'ib:challenge-asked:f1:pat', url: '/security?challenge=1&next=%2Finvoices%3Fid%3D7' },
      { askedKey: 'ib:protect-asked:f1:pat', url: '/security?protect=1&next=%2Finvoices%3Fid%3D7' },
    ]);
  });

  it('nothing to ask: no prompt', () => {
    expect(securityPromptsAfterSignIn({}, 'f1', 'pat', '/dashboard')).toEqual([]);
  });
});
