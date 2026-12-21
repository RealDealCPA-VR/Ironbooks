import { describe, it, expect } from 'vitest';
import * as totp from './totp';
import { generateSecret, generateTotp, matchTotpStep, totpStepAt, otpauthUrl } from './totp';

describe('TOTP', () => {
  it('offers no yes/no check that would accept the same code twice', () => {
    // Gap audit F35-08: verifyTotp had no memory of codes already used; every sign-in and unlock
    // checks codes through lib/services/totpCodes.ts, which refuses a step it already accepted.
    expect('verifyTotp' in totp).toBe(false);
  });

  it('generates a base32 secret', () => {
    const s = generateSecret();
    expect(s.length).toBeGreaterThanOrEqual(32);
    expect(/^[A-Z2-7]+$/.test(s)).toBe(true);
  });

  it('produces a stable 6-digit code for a fixed time and matches it to its time step', () => {
    const s = generateSecret();
    const t = 1_700_000_000_000;
    const code = generateTotp(s, t);
    expect(/^\d{6}$/.test(code)).toBe(true);
    expect(matchTotpStep(s, code, t)).toBe(totpStepAt(t));
  });

  it('accepts codes within the drift window and rejects outside', () => {
    const s = generateSecret();
    const t = 1_700_000_000_000;
    const prev = generateTotp(s, t - 30_000);
    expect(matchTotpStep(s, prev, t, 1)).toBe(totpStepAt(t) - 1); // within window
    const far = generateTotp(s, t - 5 * 30_000);
    expect(matchTotpStep(s, far, t, 1)).toBeNull(); // outside window
  });

  it('rejects malformed tokens', () => {
    const s = generateSecret();
    expect(matchTotpStep(s, 'abc', Date.now())).toBeNull();
    expect(matchTotpStep(s, '12345', Date.now())).toBeNull();
  });

  it('builds an otpauth url', () => {
    expect(otpauthUrl('ABC', 'user@x.com')).toContain('otpauth://totp/');
  });
});
