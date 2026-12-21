// Gap audit F55-11: Preferences > Send Forms, the mail server set-up (app/settings/EmailServerSetup.tsx),
// had no screen test. In a real browser window (test/emailServerSetup.dom.test.ts): saving, testing
// typed settings before they are saved, the saved password that must be typed again for another
// server, and the read-only states (no set-up right, another computer than the file's).
import * as React from 'react';
import EmailServerSetup from '@/app/settings/EmailServerSetup';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const NOT_SET_UP = {
  source: 'none',
  configured: false,
  host: '',
  port: null,
  security: 'starttls',
  username: '',
  hasPassword: false,
  passwordReadable: false,
  fromName: '',
  fromEmail: '',
  replyTo: '',
  bcc: '',
  useSenderAddress: true,
  lastTest: null,
  environment: null,
};

const SAVED = {
  ...NOT_SET_UP,
  source: 'file',
  configured: true,
  host: 'smtp.office365.com',
  port: 587,
  username: 'billing@acme.test',
  hasPassword: true,
  passwordReadable: true,
  fromName: 'Acme Billing',
  fromEmail: 'billing@acme.test',
  lastTest: { at: '2026-12-01T10:00:00.000Z', ok: true, message: 'Sent.' },
};

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string) {
  check(el, 'the field to fill');
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const input = (id: string) => $<HTMLInputElement>(`#${id}`);
const sentTo = (calls: FetchCall[], method: string, path: string) =>
  calls.filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);

domTest('Save: a new mail server is saved with what was typed, and the screen says it is ready', async () => {
  const calls = stubFetch({
    'GET /api/email/settings': NOT_SET_UP,
    'PUT /api/email/settings': (c: FetchCall) => {
      const b = c.body as Record<string, unknown>;
      return { ...SAVED, host: b.host, port: b.port, username: b.username, fromEmail: b.fromEmail, fromName: b.fromName ?? '', lastTest: null };
    },
  });
  await mount(
    <>
      <Toaster />
      <EmailServerSetup canEdit />
    </>,
  );
  await until(() => input('mail-host'), 'the set-up form');
  check(textOf().includes('Not set up'), 'the badge says it is not set up');
  check(button('Save email set-up')?.disabled, 'Save waits for a server and a sender');

  // A provider fills the server, port and security.
  await setValue($<HTMLSelectElement>('#mail-preset'), 'Microsoft 365 / Outlook.com');
  equal(input('mail-host')?.value, 'smtp.office365.com', 'the provider fills the server');
  equal(input('mail-port')?.value, '587', 'and the port');
  await setValue(input('mail-user'), 'billing@acme.test');
  await setValue(input('mail-pass'), 'app-password-1');
  await setValue(input('mail-from-name'), 'Acme Billing');
  await setValue(input('mail-from'), 'billing@acme.test');
  await until(() => !button('Save email set-up')?.disabled, 'Save is offered');
  await click(button('Save email set-up'), 'Save email set-up');
  await until(() => textOf().includes('Email set-up saved'), 'the saved message');

  const [body] = sentTo(calls, 'PUT', '/api/email/settings');
  check(body, 'the set-up was sent');
  equal(body.host, 'smtp.office365.com', 'host');
  equal(body.port, 587, 'port as a number');
  equal(body.security, 'starttls', 'security');
  equal(body.username, 'billing@acme.test', 'user name');
  equal(body.password, 'app-password-1', 'the typed password');
  equal(body.fromEmail, 'billing@acme.test', 'sender address');
  equal(body.replyTo, null, 'an empty reply address is sent as none');
  await until(() => textOf().includes('Ready: set up in this company file'), 'the badge says it is ready');
  equal(input('mail-pass')?.value, '', 'the password field is emptied after saving');
  check(input('mail-pass')?.placeholder.includes('Saved'), 'and says a password is saved');
});

domTest('Test: typed settings are tested as a draft; a changed server needs the password typed again', async () => {
  const calls = stubFetch({
    'GET /api/email/settings': SAVED,
    'POST /api/email/test': (c: FetchCall) => {
      const b = c.body as { to: string | null };
      return { ok: false, message: 'The mail server refused the sign-in.', to: b.to ?? 'billing@acme.test', from: 'billing@acme.test' };
    },
  });
  await mount(<EmailServerSetup canEdit />);
  await until(() => input('mail-host')?.value === 'smtp.office365.com', 'the saved set-up');
  check(textOf().includes('Last test') && textOf().includes('worked'), 'the last test is shown');
  check(button('Send a test email'), 'unchanged settings send a test through the saved ones');
  check(!$('#mail-pass-retype'), 'no "type the password again" while the server is the same');

  await setValue(input('mail-host'), 'smtp.gmail.com');
  await until(() => $('#mail-pass-retype'), 'the "type the password again" hint');
  equal(input('mail-pass')?.placeholder, 'Type the password again', 'the password field asks for it');
  await setValue(input('mail-test-to'), 'me@acme.test');
  await click(button('Test these settings'), 'Test these settings');
  const status = await until(() => $('[role="status"]'), 'the test result');
  check(textOf(status).includes('The mail server refused the sign-in.'), `the failure is explained (got "${textOf(status)}")`);
  const [body] = sentTo(calls, 'POST', '/api/email/test');
  check(body, 'the test was sent');
  equal(body.to, 'me@acme.test', 'to the typed address');
  const draft = body.draft as Record<string, unknown> | undefined;
  check(draft, 'with the typed settings as a draft');
  equal(draft.host, 'smtp.gmail.com', 'the typed server, not the saved one');
  check(!('password' in draft), 'no password is sent when none was typed (the server asks for it)');
  equal(sentTo(calls, 'PUT', '/api/email/settings').length, 0, 'testing saved nothing');
});

domTest('Read-only: without the set-up right only a test to your own address is offered', async () => {
  const calls = stubFetch({
    'GET /api/email/settings': reply(403, { error: 'You do not have permission', code: 'FORBIDDEN' }),
    'POST /api/email/test': { ok: true, message: 'Test email sent to clerk@acme.test.', to: 'clerk@acme.test', from: 'billing@acme.test' },
  });
  await mount(<EmailServerSetup canEdit />);
  await until(() => textOf().includes('Only someone allowed to set up email'), 'the "not allowed" note');
  check(!input('mail-host'), 'the mail server fields are not shown');
  check(!button('Save email set-up'), 'no Save');
  check(!input('mail-test-to'), 'no address to type: the test goes to your own');
  check(textOf().includes('The test email is sent to your own address.'), 'it says where the test goes');
  await click(button('Send a test email'), 'Send a test email');
  await until(() => textOf().includes('Test email sent to clerk@acme.test.'), 'the test result');
  const [body] = sentTo(calls, 'POST', '/api/email/test');
  equal(JSON.stringify(body), JSON.stringify({ to: null }), 'only the saved set-up is tested, with no draft');
});

domTest('Read-only on another computer and without the right in Preferences: the fields are locked', async () => {
  stubFetch({ 'GET /api/email/settings': { ...SAVED, hostOnly: true } });
  await mount(<EmailServerSetup canEdit />);
  await until(() => textOf().includes('This can only be changed on the computer that holds the company file'), 'the "other computer" note');
  check($<HTMLFieldSetElement>('fieldset')?.disabled, 'the fields are locked');
  check(!button('Save email set-up'), 'no Save');
  check(!button('Remove the mail server'), 'no Remove');
  check(!$('#mail-preset'), 'no provider picker');

  stubFetch({ 'GET /api/email/settings': SAVED });
  await mount(<EmailServerSetup canEdit={false} />);
  await until(() => input('mail-host')?.value === 'smtp.office365.com', 'the saved set-up, shown');
  check($<HTMLFieldSetElement>('fieldset')?.disabled, 'the fields are locked without the Preferences right');
  check(!button('Save email set-up'), 'no Save');
});

domTest('A password saved on another computer asks to be typed here; Remove asks first', async () => {
  const calls = stubFetch({
    'GET /api/email/settings': { ...SAVED, passwordReadable: false },
    'DELETE /api/email/settings': NOT_SET_UP,
  });
  await mount(
    <>
      <Toaster />
      <EmailServerSetup canEdit />
    </>,
  );
  await until(() => textOf().includes('The mail server password is kept on the computer where it was typed'), 'the "type the password here" warning');
  await click(button('Remove the mail server'), 'Remove the mail server');
  const dialog = await until(() => $('[role="dialog"]'), 'the confirmation');
  check(textOf(dialog).includes('Remove the mail server?'), 'it asks first');
  equal(calls.filter((c) => c.method === 'DELETE').length, 0, 'nothing removed before the answer');
  await click(button('Remove', dialog), 'Remove');
  await until(() => textOf().includes('The mail server was removed from this company file.'), 'the removed message');
  equal(calls.filter((c) => c.method === 'DELETE' && c.path === '/api/email/settings').length, 1, 'removed once');
  await until(() => textOf().includes('Not set up'), 'the badge says it is not set up');
});

void runDomTests();
