// Gap audit F46-11: no test drove the forgot-password screen (user name, challenge question, new
// password), its recovery-key form, or the unlock screen's "Forgot the file password?". These run
// the real pages against canned answers from the routes they call (/api/auth/request-reset,
// /api/auth/reset, /api/auth/recover, /api/unlock, /api/unlock/admin).
import * as React from 'react';
import ResetPasswordPage from '@/app/reset-password/page';
import UnlockPage from '@/app/unlock/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const POLICY = { minLength: 8, requireLettersAndNumbers: true, requireSymbol: false, expiryDays: 0, historyCount: 0 };
const FILE_INFO = { companyName: 'Acme Plumbing', fileName: 'Acme Plumbing.ironbooks', location: 'C:\\Books', singleFile: true, hasUsers: true, fileId: 'f1', protected: true };
const QUESTION = 'Name of your first pet';
const WRONG_ANSWER = "That answer doesn't match. Answers are not case-sensitive; check the spelling.";
const WRONG_KEY = 'That recovery key does not open this company file. Check each group of four characters.';
const KEY = '7K3Q-9XHD-M2PA-4TZB-HV8C-1N6R';

async function setValue(el: HTMLInputElement | null, value: string) {
  check(el, 'the field to fill');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

/** The page sends the browser to the sign-in screen a moment after a reset: that would leave the test page, so the timer is held and only checked for. */
function holdRedirect(): { held: string[]; release: () => void } {
  const real = window.setTimeout;
  const held: string[] = [];
  window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
    if (typeof fn === 'function' && /location/.test(String(fn))) {
      held.push(String(fn));
      return 0;
    }
    return real(fn, ms, ...rest);
  }) as typeof window.setTimeout;
  return { held, release: () => void (window.setTimeout = real) };
}

/** Open the page at this query (the pages read window.location.search). */
function atQuery(q: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${q}`);
}

const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);
const alertText = () => textOf($('[role=alert]'));

async function mountReset() {
  await mount(
    <>
      <Toaster />
      <ResetPasswordPage />
    </>,
  );
}

domTest('Forgot password: user name, then the challenge question, then a new password', async () => {
  atQuery('');
  const redirect = holdRedirect();
  try {
    const calls = stubFetch({
      'GET /api/company-file/info': { ...FILE_INFO, remote: false },
      'GET /api/auth/password-policy': POLICY,
      'POST /api/auth/request-reset': (call: FetchCall) => {
        const b = call.body as { email: string; challengeAnswer?: string };
        // The server's generic answer for a user name it can't reset from here.
        if (b.email !== 'Admin') return { ok: true, message: 'If that account exists, a reset token has been generated.' };
        if (b.challengeAnswer === undefined) return { ok: false, challengeQuestion: QUESTION };
        if (b.challengeAnswer.trim().toLowerCase() === 'rex') return { ok: true, token: 'tok-1' };
        return reply(403, { error: WRONG_ANSWER, code: 'FORBIDDEN', challengeQuestion: QUESTION });
      },
      'POST /api/auth/reset': { ok: true },
    });
    await mountReset();
    await until(() => $('#rp-user'), 'the user name field');
    check(textOf().includes('Enter your user name for this company file.'), 'the first step asks for the user name');
    check(button('Next')?.disabled, 'Next waits for a user name');

    // A user name this screen can't reset: it says what to do instead and stays on the first step.
    await setValue($<HTMLInputElement>('#rp-user'), 'nobody');
    await click(button('Next'), 'Next');
    await until(() => alertText().includes("can't reset that user's password from this screen"), 'the message for an unknown user name');
    check($('#rp-user') && !$('#rp-answer'), 'still on the user name step');

    // The right user name: the challenge question is asked (nothing else was sent).
    await setValue($<HTMLInputElement>('#rp-user'), 'Admin');
    await click(button('Next'), 'Next');
    await until(() => $('#rp-answer'), 'the challenge question step');
    equal(textOf($('label[for="rp-answer"]')), QUESTION, 'the question is the label of the answer field');
    check(!$('[role=alert]'), 'the earlier message is gone');
    const first = posts(calls, '/api/auth/request-reset')[1];
    equal(JSON.stringify(first?.body), JSON.stringify({ email: 'Admin' }), 'asking for the question sends only the user name');

    // A wrong answer is refused, and the question stays.
    await setValue($<HTMLInputElement>('#rp-answer'), 'Fido');
    await click(button('Next'), 'Next');
    await until(() => alertText().includes("doesn't match"), 'the wrong-answer message');
    check($('#rp-answer') && !$('#rp-new'), 'still on the question step');

    // The right answer (any capitals) leads to the new password.
    await setValue($<HTMLInputElement>('#rp-answer'), 'REX');
    await click(button('Next'), 'Next');
    await until(() => $('#rp-new'), 'the new password step');
    equal(
      JSON.stringify(posts(calls, '/api/auth/request-reset').pop()?.body),
      JSON.stringify({ email: 'Admin', challengeAnswer: 'REX' }),
      'the answer is sent with the user name',
    );
    check(textOf().includes('Choose a new password.'), 'the last step asks for the new password');

    // The password rules hold the button until they are met.
    await setValue($<HTMLInputElement>('#rp-new'), 'short');
    await setValue($<HTMLInputElement>('#rp-confirm'), 'short');
    check(button('Set new password')?.disabled, 'a password that breaks the rules cannot be sent');

    // Two different passwords: said on the screen, nothing is sent.
    await setValue($<HTMLInputElement>('#rp-new'), 'newpass123');
    await setValue($<HTMLInputElement>('#rp-confirm'), 'newpass124');
    check(!button('Set new password')?.disabled, 'a password that meets the rules can be sent');
    await click(button('Set new password'), 'Set new password');
    await until(() => alertText().includes('The two passwords are different'), 'the mismatch message');
    equal(posts(calls, '/api/auth/reset').length, 0, 'no reset was sent for two different passwords');

    // The same password twice: the reset carries the token from the answer, then back to sign in.
    await setValue($<HTMLInputElement>('#rp-confirm'), 'newpass123');
    await click(button('Set new password'), 'Set new password');
    await until(() => textOf().includes('Password changed. Sign in with the new password.'), 'the confirmation');
    const reset = posts(calls, '/api/auth/reset');
    equal(reset.length, 1, 'one reset sent');
    equal(JSON.stringify(reset[0].body), JSON.stringify({ token: 'tok-1', password: 'newpass123' }), 'the reset body');
    equal(redirect.held.length, 1, 'the page goes back to the sign-in screen');
    check(redirect.held[0].includes('/login'), `to /login (got ${redirect.held[0]})`);
  } finally {
    redirect.release();
    atQuery('');
  }
});

domTest("Recovery key: from the unlock screen's link, it sets an Admin's password and removes the file password", async () => {
  atQuery('?recovery=1&file=1');
  const redirect = holdRedirect();
  try {
    const calls = stubFetch({
      'GET /api/company-file/info': { ...FILE_INFO, remote: false },
      'GET /api/auth/password-policy': POLICY,
      'POST /api/auth/recover': (call: FetchCall) =>
        (call.body as { recoveryKey: string }).recoveryKey === KEY
          ? { login: 'admin', twoFactorTurnedOff: true, filePasswordRemoved: true }
          : reply(403, { error: WRONG_KEY, code: 'FORBIDDEN' }),
    });
    await mountReset();
    await until(() => $('#rp-key'), 'the recovery key form');
    check(!$('#rp-user'), 'the user name step is not shown');
    const clearBox = $<HTMLInputElement>('input[type=checkbox]');
    check(clearBox?.checked, 'coming from "Forgot the file password?", removing the file password is ticked');
    const submit = () => button('Set the new password');
    check(submit()?.disabled, 'nothing can be sent before the form is filled');

    await setValue($<HTMLInputElement>('#rp-key'), 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF');
    await setValue($<HTMLInputElement>('#rp-admin'), 'Admin');
    await setValue($<HTMLInputElement>('#rp-rnew'), 'newpass123');
    check(submit()?.disabled, 'still waiting for the password to be confirmed');
    await setValue($<HTMLInputElement>('#rp-rconfirm'), 'newpass123');
    await click(submit(), 'Set the new password');
    await until(() => alertText().includes('does not open this company file'), 'the wrong-key message');
    equal(redirect.held.length, 0, 'a wrong key stays on the screen');
    equal(
      JSON.stringify(posts(calls, '/api/auth/recover')[0]?.body),
      JSON.stringify({ recoveryKey: 'AAAA-BBBB-CCCC-DDDD-EEEE-FFFF', login: 'Admin', password: 'newpass123', clearFilePassword: true }),
      'the recovery body',
    );

    await setValue($<HTMLInputElement>('#rp-key'), KEY);
    await click(submit(), 'Set the new password');
    await until(() => textOf().includes('New password set for admin.'), 'the confirmation');
    check(textOf().includes('Two-factor sign-in was turned off for this user'), 'it says two-factor sign-in was turned off');
    check(textOf().includes('The company file password was removed.'), 'it says the file password was removed');
    equal(redirect.held.length, 1, 'the page goes back to the sign-in screen');
    check(redirect.held[0].includes('/login'), `to /login (got ${redirect.held[0]})`);
  } finally {
    redirect.release();
    atQuery('');
  }
});

domTest('The challenge question and the recovery key lead to each other; the file password is kept unless ticked', async () => {
  atQuery('');
  const calls = stubFetch({
    'GET /api/company-file/info': { ...FILE_INFO, remote: false },
    'GET /api/auth/password-policy': POLICY,
    'POST /api/auth/recover': reply(403, { error: WRONG_KEY, code: 'FORBIDDEN' }),
  });
  await mountReset();
  await until(() => $('#rp-user'), 'the user name step');
  await click(button("Use the company file's recovery key instead"), 'the recovery key link');
  await until(() => $('#rp-key'), 'the recovery key form');
  check(!$<HTMLInputElement>('input[type=checkbox]')?.checked, 'removing the file password is not ticked when nobody asked for it');
  await setValue($<HTMLInputElement>('#rp-key'), KEY);
  await setValue($<HTMLInputElement>('#rp-admin'), 'Admin');
  await setValue($<HTMLInputElement>('#rp-rnew'), 'newpass123');
  await setValue($<HTMLInputElement>('#rp-rconfirm'), 'newpass123');
  await click(button('Set the new password'), 'Set the new password');
  await until(() => posts(calls, '/api/auth/recover').length === 1, 'the recovery was sent');
  equal((posts(calls, '/api/auth/recover')[0].body as { clearFilePassword: boolean }).clearFilePassword, false, 'the file password is kept');
  await click(button('Answer my challenge question instead'), 'back to the challenge question');
  await until(() => $('#rp-user'), 'the user name step again');
  check(!$('[role=alert]'), 'the recovery message is cleared');
});

domTest('A teammate connected over the network is told to ask an Admin, and gets no form', async () => {
  atQuery('?recovery=1');
  try {
    stubFetch({
      'GET /api/company-file/info': { ...FILE_INFO, location: null, remote: true },
      'GET /api/auth/password-policy': POLICY,
    });
    await mountReset();
    await until(() => $('[data-reset-remote]'), 'the message for a teammate');
    check(textOf().includes('Ask an Admin of the company file to reset your password'), 'it says who can reset it');
    check(!$('#rp-user') && !$('#rp-key') && !$('form'), 'neither form is offered');
  } finally {
    atQuery('');
  }
});

async function mountUnlock() {
  await mount(<UnlockPage />);
  await until(() => $('#file-password'), 'the file password prompt');
}

domTest('Unlock: "Forgot the file password?" on a protected file leads to the recovery key form', async () => {
  stubFetch({ 'POST /api/unlock': reply(401, { companyName: 'Acme Plumbing', recovery: 'recovery-key' }) });
  await mountUnlock();
  check(textOf().includes('Acme Plumbing'), 'the prompt names the company file');
  const link = await until(
    () => Array.from(document.querySelectorAll('a')).find((a) => a.textContent?.includes('Forgot the file password? Use the recovery key')),
    'the recovery key link',
  );
  equal(link.getAttribute('href'), '/reset-password?recovery=1&file=1', 'the link opens the recovery key form, removing the file password');
});

domTest('Unlock: an Admin signs in to remove a forgotten file password (with the two-factor code)', async () => {
  const calls = stubFetch({
    'POST /api/unlock': reply(401, { companyName: 'Acme Plumbing', recovery: 'admin' }),
    'POST /api/unlock/admin': (call: FetchCall) =>
      (call.body as { totp?: string }).totp ? reply(401, { error: 'That code is not correct.' }) : { ok: true, requires2fa: true },
  });
  await mountUnlock();
  await click(await until(() => button('Forgot the file password?'), 'the forgot button'), 'Forgot the file password?');
  await until(() => $('#admin-login'), 'the Admin sign-in form');
  const remove = () => button('Remove File Password');
  check(remove()?.disabled, 'nothing can be sent before the user name and password');
  await setValue($<HTMLInputElement>('#admin-login'), 'Admin');
  await setValue($<HTMLInputElement>('#admin-password'), 'secret123');
  await click(remove(), 'Remove File Password');
  await until(() => $('#admin-code'), 'the authentication code field');
  equal(
    JSON.stringify(posts(calls, '/api/unlock/admin')[0]?.body),
    JSON.stringify({ login: 'Admin', password: 'secret123' }),
    'the Admin sign-in body',
  );
  check(remove()?.disabled, 'the code is needed before sending again');
  await setValue($<HTMLInputElement>('#admin-code'), '123456');
  await click(remove(), 'Remove File Password');
  await until(() => textOf().includes('That code is not correct.'), 'the wrong-code message');
  equal(
    JSON.stringify(posts(calls, '/api/unlock/admin')[1]?.body),
    JSON.stringify({ login: 'Admin', password: 'secret123', totp: '123456' }),
    'the code is sent with the sign-in',
  );
  await click(button('Cancel'), 'Cancel');
  await until(() => $('#file-password'), 'back to the file password');
  check(!$('#admin-login'), 'the Admin form is gone');
});

domTest('Unlock: a teammate over the network is told the file password is removed on the computer that has the file', async () => {
  stubFetch({ 'POST /api/unlock': reply(401, { companyName: 'Acme Plumbing', recovery: 'host' }) });
  await mountUnlock();
  const note = await until(() => $('[data-forgot-file-password="host"]'), 'the note for a teammate');
  check(textOf(note).includes('on the computer that has the company file open'), 'it says where');
  check(!button('Forgot the file password?'), 'no Admin form is offered');
});

void runDomTests();
