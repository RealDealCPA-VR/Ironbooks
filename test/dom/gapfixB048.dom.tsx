// Gap audit B048 in a real browser window (test/gapfixB048.dom.test.ts):
//  - F46-02: a protected company file whose challenge answer can't open it yet was only mentioned
//    on Company > Security. Sign-in now sends the person there once (?challenge=slot), where the
//    challenge question form opens with the question filled in and says why.
//  - F46-05: "Forgot the file password?" asked for a numbers-only authentication code; a recovery
//    code (letters and digits) works there now, as at sign-in, and the screen says so.
//  - F31-06: the role editor says which parts of an activity need an Admin of every company in
//    the file whatever the role allows.
//  - F46-10: Password rules no longer say "signs up" (nobody signs up: the first Admin is set up).
import * as React from 'react';
import SecurityPage from '@/app/security/page';
import UnlockPage from '@/app/unlock/page';
import ActivityMatrix, { type CatalogActivity, type Right } from '@/app/users/ActivityMatrix';
import PasswordPolicyEditor from '@/app/users/PasswordPolicyEditor';
import { Toaster } from '@/components/ui';
import { ACTIVITIES, FILE_ADMIN_NOTES, supportedActions, type ActivityKey } from '@/lib/permissions/activities';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const posted = (calls: FetchCall[], path: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body as Record<string, unknown>);

// ---------------------------------------------------------------------------
// Security: ?challenge=slot
// ---------------------------------------------------------------------------

function securityRoutes(question: string | null) {
  return {
    'GET /api/auth/me': { id: 'u1', email: 'pat', name: 'Pat', totpEnabled: false },
    'GET /api/auth/challenge': { question },
    'GET /api/file-protection': {
      singleFile: true,
      protected: true,
      keyAvailable: true,
      protectedAt: '2026-12-01T00:00:00.000Z',
      recoveryCreatedAt: null,
      canManage: false,
      self: { canOpen: true, challenge: question ? 'missing' : 'none' },
      users: null,
    },
    'GET /api/company-file/info': { companyName: 'Acme' },
  };
}

domTest('Security ?challenge=slot: the challenge form opens with the question set, and says why', async () => {
  window.history.replaceState(null, '', `${window.location.pathname}?challenge=slot&next=%2Finvoices`);
  try {
    stubFetch(securityRoutes('Name of your first pet'));
    await mount(
      <>
        <Toaster />
        <SecurityPage />
      </>,
    );
    const answer = await until(() => $<HTMLInputElement>('#cq-answer'), 'the challenge answer field (the form is open although a question is set)');
    check(textOf().includes("your challenge answer can't open it yet"), `the reason is given: ${textOf().slice(0, 600)}`);
    equal(($('#cq-question') as HTMLSelectElement | null)?.value, 'Name of your first pet', 'the current question is picked');
    check(button('Not now'), 'Not now lets the person continue without changing it');
    check(answer.value === '', 'the answer is typed again (only its hash is stored)');
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
  }
});

domTest('Security ?challenge=1 (no question yet) still asks to choose one', async () => {
  window.history.replaceState(null, '', `${window.location.pathname}?challenge=1&next=%2Fdashboard`);
  try {
    stubFetch(securityRoutes(null));
    await mount(<SecurityPage />);
    await until(() => $('#cq-answer'), 'the challenge answer field');
    check(textOf().includes('Choose a challenge question now'), 'the first-time wording');
    check(!textOf().includes("can't open it yet"), 'not the protected-file wording');
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
  }
});

// ---------------------------------------------------------------------------
// Unlock: Forgot the file password? with a recovery code
// ---------------------------------------------------------------------------

domTest('Forgot the file password?: the code field takes a recovery code and says so', async () => {
  let adminCalls = 0;
  const calls = stubFetch({
    'POST /api/unlock': reply(401, { ok: false, enabled: true, companyName: 'Acme', recovery: 'admin' }),
    // First the password step (asks for the code), then a refusal so the page stays (a success
    // would move the window to the next page).
    'POST /api/unlock/admin': () => (++adminCalls === 1 ? { requires2fa: true } : reply(403, { error: 'Invalid authentication code.', code: 'FORBIDDEN' })),
  });
  await mount(<UnlockPage />);
  await click(await until(() => button('Forgot the file password?'), 'Forgot the file password?'), 'Forgot the file password?');
  await setValue(await until(() => $<HTMLInputElement>('#admin-login'), 'the Admin user name'), 'owner', 'the Admin user name');
  await setValue($<HTMLInputElement>('#admin-password'), 'ownerPass123', 'the Admin password');
  await click(button('Remove File Password'), 'Remove File Password');

  const code = await until(() => $<HTMLInputElement>('#admin-code'), 'the authentication code field');
  check(code.inputMode !== 'numeric', `the field is not numbers-only (inputMode "${code.inputMode}")`);
  check(textOf().includes('Type one of your recovery codes'), 'the screen says a recovery code works');

  await setValue(code, 'ABCDE-12345', 'the recovery code');
  await click(button('Remove File Password'), 'Remove File Password with the code');
  await until(() => posted(calls, '/api/unlock/admin').length === 2, 'the second request');
  equal(posted(calls, '/api/unlock/admin')[1].totp, 'ABCDE-12345', 'the recovery code is sent as typed');
  await until(() => textOf().includes('Invalid authentication code.'), 'the refusal is shown');
});

// ---------------------------------------------------------------------------
// Role editor: what needs an Admin of every company in the file
// ---------------------------------------------------------------------------

function catalogOf(area: string): CatalogActivity[] {
  return ACTIVITIES.filter((a) => a.area === area).map((a) => ({
    key: a.key,
    area: a.area,
    label: a.label,
    description: a.description,
    actions: supportedActions(a) as Right[],
    ...(FILE_ADMIN_NOTES[a.key as ActivityKey] ? { fileAdminNote: FILE_ADMIN_NOTES[a.key as ActivityKey] } : {}),
  }));
}

domTest('Edit Role: Company File Password and Back Up say what needs an Admin of every company', async () => {
  await mount(
    <ActivityMatrix
      areas={[
        { key: 'users', label: 'Users & Roles', group: 'Company', description: 'Users, roles and passwords' },
        { key: 'file_utilities', label: 'File Utilities', group: 'Company', description: 'Back up, restore and more' },
      ]}
      activities={[...catalogOf('users'), ...catalogOf('file_utilities')]}
      flags={[]}
      value={{}}
      flagValues={{}}
      onChange={() => undefined}
    />,
  );
  await click(button(/Users & Roles/), 'the Users & Roles area');
  const filePassword = await until(() => $('[data-file-admin-note="users.file_password"]'), 'the note under Company File Password');
  check(textOf(filePassword).includes('needs an Admin of every company in this file'), textOf(filePassword));
  check(!$('[data-file-admin-note="users.users"]'), 'no note under Users (a role grant there works)');

  await click(button(/File Utilities/), 'the File Utilities area');
  const backup = await until(() => $('[data-file-admin-note="file_utilities.backup"]'), 'the note under Back Up');
  check(textOf(backup).includes('back up one company'), `what the right still allows: ${textOf(backup)}`);
  check($('[data-file-admin-note="file_utilities.sandbox"]'), 'the note under Try It on a Copy');
  check(!$('[data-file-admin-note="file_utilities.integrity"]'), 'no note under Verify & Rebuild Data');
});

// ---------------------------------------------------------------------------
// Password rules wording
// ---------------------------------------------------------------------------

domTest('Password rules: no "signs up" (the first Admin is set up)', async () => {
  stubFetch({
    'GET /api/users/password-policy': { minLength: 8, requireLettersAndNumbers: true, requireSymbol: false, expiryDays: 0, historyCount: 0 },
  });
  await mount(<PasswordPolicyEditor />);
  await until(() => textOf().includes('Password rules for this company file'), 'the password rules');
  check(!/signs up/.test(textOf()), 'no "signs up"');
  check(textOf().includes("when the file's first Admin is set up"), textOf().slice(0, 500));
});

runDomTests();
