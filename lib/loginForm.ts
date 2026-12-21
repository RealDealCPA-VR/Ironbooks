/**
 * What the sign-in screen (app/login/page.tsx) does after a failed attempt, and which Security
 * page prompt a successful one leads to. Pure, so it is tested in node (lib/loginForm.test.ts).
 *
 * The server checks the password BEFORE the second factor, so "Invalid authentication code" means
 * the password was right: keep it and ask only for the code again (review round 5 leftover — the
 * screen used to clear the password too, and the person had to retype both).
 */
export interface FailedSignInState {
  error: string;
  clearPassword: boolean;
  clearCode: boolean;
  /** Which field gets the cursor. */
  focus: 'password' | 'code';
  /** Stay on the "authentication code" step. */
  keepCodeStep: boolean;
}

/** A Security page prompt that a sign-in leads to once per computer, company file and user. */
export interface SignInPrompt {
  /** The localStorage key that records it was offered on this computer. */
  askedKey: string;
  url: string;
}

/**
 * The Security page prompts a successful sign-in may lead to, in this order. The sign-in screen
 * opens the first one not yet offered on this computer; the others wait for a later sign-in.
 *  - challengeMissing: no challenge question yet (/security?challenge=1).
 *  - challengeSlotMissing: the company file is protected with passwords and the person's challenge
 *    answer cannot open it yet (too short, or set before the file was protected), so "I forgot my
 *    password" would not open the file for them: set the question again (/security?challenge=slot).
 *    The server reported this on every sign-in, but nothing read it.
 *  - offerProtection: an Admin of a single company file without passwords (/security?protect=1).
 */
export function securityPromptsAfterSignIn(
  res: { challengeMissing?: boolean; challengeSlotMissing?: boolean; offerProtection?: boolean },
  fileId: string,
  login: string,
  next: string,
): SignInPrompt[] {
  const n = encodeURIComponent(next);
  const prompts: SignInPrompt[] = [];
  if (res.challengeMissing) prompts.push({ askedKey: `ib:challenge-asked:${fileId}:${login}`, url: `/security?challenge=1&next=${n}` });
  if (res.challengeSlotMissing) {
    prompts.push({ askedKey: `ib:challenge-slot-asked:${fileId}:${login}`, url: `/security?challenge=slot&next=${n}` });
  }
  if (res.offerProtection) prompts.push({ askedKey: `ib:protect-asked:${fileId}:${login}`, url: `/security?protect=1&next=${n}` });
  return prompts;
}

export function afterFailedSignIn(message: string, onCodeStep: boolean): FailedSignInState {
  if (/invalid email or password/i.test(message)) {
    return {
      error: 'The user name or password is not correct. Passwords are case-sensitive.',
      clearPassword: true,
      clearCode: true,
      focus: 'password',
      keepCodeStep: false,
    };
  }
  if (/invalid authentication code/i.test(message)) {
    return {
      error:
        'That code is not right. Enter the current 6-digit code from your authenticator app, or one of your recovery codes.',
      clearPassword: false,
      clearCode: true,
      focus: 'code',
      keepCodeStep: true,
    };
  }
  return {
    error: message || 'Sign-in failed',
    clearPassword: false,
    clearCode: false,
    focus: onCodeStep ? 'code' : 'password',
    keepCodeStep: onCodeStep,
  };
}
