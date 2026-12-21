// Gap audit F59-07: the closing date dialog, the closing date password prompt (and the "changed
// by another user" notice it also hosts), the challenge question card and the backup preview
// were reached by no test. Each is checked here in a browser window, with the API answered by the
// test.
import * as React from 'react';
import { SetClosingDateDialog } from '@/components/SetClosingDateDialog';
import ClosingPasswordProvider from '@/components/ClosingPasswordProvider';
import { ChallengeQuestionCard } from '@/components/ChallengeQuestionCard';
import { BackupPreviewModal, formatBytes, type BackupPreviewDto } from '@/components/BackupPreviewModal';
import { Toaster } from '@/components/ui';
import { api, ApiError, CLOSING_PASSWORD_HEADER } from '@/lib/client';
import { CHALLENGE_QUESTIONS } from '@/lib/challengeQuestions';
import { $, button, check, click, domTest, equal, mount, reply, restoreFetch, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string) {
  check(el, 'the field to fill');
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const patches = (calls: FetchCall[]) =>
  calls.filter((c) => c.method === 'PATCH' && c.path === '/api/company/closing-date').map((c) => c.body as Record<string, unknown>);

// ---------------------------------------------------------------------------
// Set Closing Date and Password
// ---------------------------------------------------------------------------

domTest('Set Closing Date: a non-Admin moves the date and changes the password with the current one', async () => {
  let closed = 0;
  const calls = stubFetch({
    'GET /api/company/closing-date': { closingDate: '2026-03-31', hasPassword: true, currentPasswordRequired: true },
    'PATCH /api/company/closing-date': (c: FetchCall) => ({ closingDate: (c.body as { closingDate: string }).closingDate, hasPassword: true, currentPasswordRequired: true }),
  });
  await mount(
    <>
      <Toaster />
      <SetClosingDateDialog onClose={() => closed++} />
    </>,
  );
  const date = await until(() => ($<HTMLInputElement>('#scd-date')?.value === '2026-03-31' ? $<HTMLInputElement>('#scd-date') : null), 'the current closing date');
  check($('#scd-current'), 'a person who is not an Admin is asked for the current password');
  check(textOf().includes('Remove the password'), 'the password can be removed');
  check(button('Remove Closing Date'), 'the date can be removed');

  // Passwords that do not match are caught before anything is sent.
  await setValue(date, '2026-06-30');
  await setValue($<HTMLInputElement>('#scd-pw'), 'new-secret');
  await setValue($<HTMLInputElement>('#scd-confirm'), 'new-secrex');
  await click(button('OK'), 'OK');
  await until(() => textOf($('[role="alert"]')).includes('do not match'), 'the mismatch message');
  equal(patches(calls).length, 0, 'nothing was saved');

  await setValue($<HTMLInputElement>('#scd-confirm'), 'new-secret');
  await setValue($<HTMLInputElement>('#scd-current'), 'old-secret');
  await click(button('OK'), 'OK');
  await until(() => closed === 1, 'the dialog closes after saving');
  const [body] = patches(calls);
  equal(JSON.stringify(body), JSON.stringify({ closingDate: '2026-06-30', password: 'new-secret', currentPassword: 'old-secret' }), 'the date, the new password and the current one are sent');
  await until(() => textOf().includes('Books are closed through 2026-06-30 (password protected).'), 'the saved message');
});

domTest('Set Closing Date: an Admin is not asked for the current password; Remove Closing Date clears it', async () => {
  let closed = 0;
  const calls = stubFetch({
    'GET /api/company/closing-date': { closingDate: '2026-03-31', hasPassword: false },
    'PATCH /api/company/closing-date': { closingDate: null, hasPassword: false },
  });
  await mount(
    <>
      <Toaster />
      <SetClosingDateDialog onClose={() => closed++} />
    </>,
  );
  await until(() => $<HTMLInputElement>('#scd-date')?.value === '2026-03-31', 'the current closing date');
  check(!$('#scd-current'), 'no current password field without a password to protect');
  check(!textOf().includes('Remove the password'), 'no password to remove');
  await click(button('Remove Closing Date'), 'Remove Closing Date');
  await until(() => closed === 1, 'the dialog closes');
  equal(JSON.stringify(patches(calls)[0]), JSON.stringify({ closingDate: null }), 'only the date is cleared');
  await until(() => textOf().includes('The closing date was removed.'), 'the removed message');
});

domTest('Set Closing Date: a later suggested date is filled in; an earlier one is not; a failed load closes it', async () => {
  stubFetch({ 'GET /api/company/closing-date': { closingDate: '2026-03-31', hasPassword: false } });
  await mount(<SetClosingDateDialog onClose={() => {}} suggestedDate="2026-09-30" />);
  await until(() => $<HTMLInputElement>('#scd-date')?.value === '2026-09-30', 'the later suggested date');
  await mount(<SetClosingDateDialog onClose={() => {}} suggestedDate="2025-12-31" />);
  await until(() => $<HTMLInputElement>('#scd-date')?.value === '2026-03-31', 'the current date, not the earlier suggestion');

  let closed = 0;
  stubFetch({ 'GET /api/company/closing-date': reply(500, { error: 'The company file is busy.' }) });
  await mount(
    <>
      <Toaster />
      <SetClosingDateDialog onClose={() => closed++} />
    </>,
  );
  await until(() => closed === 1, 'the dialog closes when the date cannot be read');
  await until(() => textOf().includes('Could not read the closing date.'), 'the failure is shown');
});

// ---------------------------------------------------------------------------
// Closing date password prompt and the "changed by another user" notice
// ---------------------------------------------------------------------------

/** A save the server refuses as a closed period until the right password comes with it. */
function closedPeriodFetch(right: string) {
  const tried: Array<string | null> = [];
  window.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const pw = headers[CLOSING_PASSWORD_HEADER] ?? null;
    tried.push(pw);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (pw === right) return json(200, { id: 'inv-1' });
    return json(400, { error: 'This transaction is dated on or before the closing date (03/31/2026).', code: 'PERIOD_CLOSED' });
  }) as typeof window.fetch;
  return tried;
}

domTest('Closing date password: asks, says when it is wrong, retries the save with the right one', async () => {
  const tried = closedPeriodFetch('right-pw');
  await mount(
    <>
      <Toaster />
      <ClosingPasswordProvider />
    </>,
  );
  let result: unknown = null;
  const saving = api.post('/api/invoices', { customerId: 'c1' }).then((r) => (result = r));
  await until(() => $('#closing-password-input'), 'the password prompt');
  check(textOf().includes('dated on or before the closing date'), 'the prompt says why');
  check(!textOf().includes("didn't work"), 'no wrong-password message the first time');
  await setValue($<HTMLInputElement>('#closing-password-input'), 'wrong-pw');
  await click(button('OK'), 'OK');
  await until(() => textOf().includes("That password didn't work"), 'the wrong-password message');
  equal($<HTMLInputElement>('#closing-password-input')?.value, '', 'the field is emptied for another try');
  await setValue($<HTMLInputElement>('#closing-password-input'), 'right-pw');
  await click(button('OK'), 'OK');
  await saving;
  equal(JSON.stringify(result), JSON.stringify({ id: 'inv-1' }), 'the save went through');
  equal(JSON.stringify(tried), JSON.stringify([null, 'wrong-pw', 'right-pw']), 'the save was retried with each password');
  await until(() => !$('#closing-password-input'), 'the prompt closes');
  restoreFetch();
});

domTest('Closing date password: Cancel gives up the save without sending it again', async () => {
  const tried = closedPeriodFetch('right-pw');
  await mount(<ClosingPasswordProvider />);
  let failed: unknown = null;
  const saving = api.post('/api/invoices', { customerId: 'c1' }).catch((e) => (failed = e));
  await until(() => $('#closing-password-input'), 'the password prompt');
  await click(button('Cancel'), 'Cancel');
  await saving;
  check(failed instanceof ApiError && failed.code === 'PERIOD_CLOSED', 'the save fails with the closed-period reason');
  equal(tried.length, 1, 'nothing more was sent');
  await until(() => !$('#closing-password-input'), 'the prompt closes');
  restoreFetch();
});

domTest('A record saved by someone else meanwhile: the notice names them and nothing is overwritten', async () => {
  stubFetch({
    'PATCH /api/customers/c1': reply(409, {
      error: 'This record was changed by Pat Lee. Reload to see the latest.',
      details: { staleVersion: true, changedBy: 'Pat Lee', changedAt: '2026-12-20T10:00:00.000Z' },
    }),
  });
  await mount(<ClosingPasswordProvider />);
  const saving = api.patch('/api/customers/c1', { name: 'Acme' }).catch((e) => e);
  await saving;
  await until(() => textOf().includes('This record was changed by another user'), 'the notice');
  check(textOf().includes('Pat Lee saved this record'), 'it says who saved it');
  check(textOf().includes('nothing was overwritten'), 'it says nothing was overwritten');
  check(button('Reload'), 'it offers Reload');
  await click(button('Keep my screen'), 'Keep my screen');
  await until(() => !textOf().includes('This record was changed by another user'), 'the notice closes');
});

// ---------------------------------------------------------------------------
// Challenge question
// ---------------------------------------------------------------------------

domTest('Challenge question: chosen after sign-in with the current password; a short answer is explained', async () => {
  let done = 0;
  const calls = stubFetch({
    'GET /api/auth/challenge': { question: null },
    'POST /api/auth/challenge': { opensFile: false, note: 'This answer resets your password but cannot open the file by itself.' },
  });
  await mount(
    <>
      <Toaster />
      <ChallengeQuestionCard prompt onDone={() => done++} />
    </>,
  );
  const save = await until(() => button('Save'), 'the form');
  check(save.disabled, 'Save waits for an answer and the password');
  check(button('Not now'), 'the prompt can be put off');
  await setValue($<HTMLSelectElement>('#cq-question'), CHALLENGE_QUESTIONS[2]);
  await setValue($<HTMLInputElement>('#cq-answer'), 'Springfield');
  check(button('Save')!.disabled, 'still no password');
  await setValue($<HTMLInputElement>('#cq-password'), 'my-password');
  await click(button('Save'), 'Save');
  await until(() => done === 1, 'the prompt is done');
  const posted = calls.find((c) => c.method === 'POST')?.body as Record<string, unknown>;
  equal(JSON.stringify(posted), JSON.stringify({ currentPassword: 'my-password', question: CHALLENGE_QUESTIONS[2], answer: 'Springfield' }), 'the question, answer and password are sent');
  await until(() => textOf().includes('cannot open the file by itself'), 'the short-answer note is shown');
  check(textOf().includes(CHALLENGE_QUESTIONS[2]) && button('Change'), 'the saved question is shown with Change');
});

domTest('Challenge question: a saved one can be changed or left; a wrong password keeps the form', async () => {
  const calls = stubFetch({
    'GET /api/auth/challenge': { question: CHALLENGE_QUESTIONS[0] },
    'POST /api/auth/challenge': reply(400, { error: 'Your current password is not correct.' }),
  });
  await mount(
    <>
      <Toaster />
      <ChallengeQuestionCard />
    </>,
  );
  await until(() => button('Change'), 'the saved question');
  check(textOf().includes(CHALLENGE_QUESTIONS[0]), 'it is named');
  check(!$('#cq-answer'), 'its answer is not shown');
  await click(button('Change'), 'Change');
  check(button('Cancel') && !button('Not now'), 'Cancel, not Not now, outside the sign-in prompt');
  await setValue($<HTMLInputElement>('#cq-answer'), 'Ms Smith');
  await setValue($<HTMLInputElement>('#cq-password'), 'not-it');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Your current password is not correct.'), 'the refusal');
  check($('#cq-answer'), 'the form stays open');
  equal(calls.filter((c) => c.method === 'POST').length, 1, 'one try');
  await click(button('Cancel'), 'Cancel');
  await until(() => button('Change'), 'back to the saved question');
});

// ---------------------------------------------------------------------------
// Backup preview before a restore
// ---------------------------------------------------------------------------

const PREVIEW: BackupPreviewDto = {
  backupDate: '2026-12-01T09:30:00.000Z',
  appVersion: '1.8.9',
  label: null,
  sizeBytes: 3.5 * 1024 * 1024,
  companies: [
    { name: 'Demo Co', transactions: 1234, invoices: 400, bills: 210, lastTransactionDate: '2026-11-30', trialBalance: { totalDebit: '50000.00', totalCredit: '50000.00', balanced: true } },
  ],
  balanced: true,
  problems: [],
};

function Preview(props: Partial<React.ComponentProps<typeof BackupPreviewModal>> & { log: string[] }) {
  const { log, ...rest } = props;
  return (
    <BackupPreviewModal
      open
      source="ironbooks-backup.bka"
      loading={false}
      preview={null}
      error={null}
      restoring={false}
      onCancel={() => log.push('cancel')}
      onConfirm={() => log.push('confirm')}
      {...rest}
    />
  );
}

domTest('Backup preview: a sound backup shows what is in it and can be restored', async () => {
  const log: string[] = [];
  await mount(<Preview log={log} loading />);
  check(textOf().includes('Your current books are not touched'), 'while it is opened, it says the books are safe');
  check(button('Restore this backup')!.disabled, 'no restore before it has been looked at');

  await mount(<Preview log={log} preview={PREVIEW} />);
  const t = textOf();
  check(t.includes('ironbooks-backup.bka') && t.includes('Demo Co') && t.includes('1,234'), `the backup and its company are shown: ${t.slice(0, 200)}`);
  check(t.includes('400 invoices · 210 bills') && t.includes('Balanced') && t.includes('3.5 MB') && t.includes('1.8.9'), 'counts, balance, size and version');
  check(t.includes('passed the safety checks') && t.includes('Restoring replaces ALL companies'), 'the check result and the warning');
  await click(button('Restore this backup'), 'Restore this backup');
  equal(log.join(','), 'confirm', 'the restore is confirmed');
});

domTest('Backup preview: a damaged backup or an error cannot be restored; Cancel is held while restoring', async () => {
  const log: string[] = [];
  await mount(<Preview log={log} preview={{ ...PREVIEW, balanced: false, problems: ['Debits and credits differ by $10.00 in Demo Co.'] }} />);
  check(textOf().includes('This backup cannot be restored') && textOf().includes('differ by $10.00'), 'the problem is named');
  check(button('Restore this backup')!.disabled, 'a damaged backup cannot be restored');

  await mount(<Preview log={log} error="That file is not an Ironbooks backup." />);
  check(textOf($('[role="alert"]')).includes('not an Ironbooks backup'), 'the error is shown');
  check(button('Restore this backup')!.disabled, 'nothing to restore');
  await click(button('Cancel'), 'Cancel');
  equal(log.join(','), 'cancel', 'Cancel closes it');

  await mount(<Preview log={log} preview={PREVIEW} restoring />);
  check(button('Cancel')!.disabled, 'Cancel waits while the restore runs');
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await settle();
  equal(log.join(','), 'cancel', 'Escape does not cancel a restore under way');

  equal(formatBytes(512), '512 bytes', 'bytes');
  equal(formatBytes(2048), '2 KB', 'kilobytes');
});

runDomTests();
