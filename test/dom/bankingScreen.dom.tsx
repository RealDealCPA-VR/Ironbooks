// Gap audit F02-07 / F33-02 / F38-11: the Banking screen (app/banking/page.tsx) had no screen test;
// the Edit Bank Account box added in the review was type-checked only. Driven here in a browser
// window (test/bankingScreen.dom.test.ts):
//  - Edit Bank Account saves a new account number; a number left alone is not sent (someone who
//    sees it masked keeps it); a blank bank name is refused;
//  - an OFX file chosen is imported and the lines waiting in Review bank transactions are pointed to;
//  - a statement PDF is read on the server, reviewed (tie-out, Import anyway) and imported.
import * as React from 'react';
import BankingPage from '@/app/banking/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** Choose a file in the page's hidden file input, as the file chooser does. */
async function chooseFile(file: File) {
  const input = $<HTMLInputElement>('input[type="file"]');
  check(input, 'the file input');
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await settle(100);
}

const BA = 'ba-1';
const bankAccount = (over: Record<string, unknown> = {}) => ({
  id: BA,
  accountId: 'gl-1',
  bankName: 'First Bank',
  accountNumber: '123456789',
  glAccountName: 'Checking',
  glAccountCode: '1000',
  lastReconciledDate: null,
  lastReconciledBalance: null,
  ...over,
});

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/bank-accounts': [bankAccount()],
    'GET /api/rules': [],
    'GET /api/accounts': [{ id: 'gl-1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/currencies': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': [],
    ...extra,
  };
}

const patches = (calls: FetchCall[]) => calls.filter((c) => c.method === 'PATCH' && c.path === `/api/bank-accounts/${BA}`);
const editBox = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Edit Bank Account')) ?? null;

domTest('Banking: Edit Bank Account saves a new number; a number left alone is not sent', async () => {
  let current = bankAccount();
  // After the first save the list is read by someone who sees numbers masked ("••••4321").
  let masked = false;
  const shown = () => (masked ? { ...current, accountNumber: `••••${String(current.accountNumber).slice(-4)}` } : current);
  const calls = stubFetch(
    routes({
      'GET /api/bank-accounts': () => [shown()],
      [`PATCH /api/bank-accounts/${BA}`]: (call: FetchCall) => {
        current = { ...current, ...(call.body as Record<string, string>) };
        masked = true;
        return shown();
      },
    }),
  );
  await mount(
    <>
      <Toaster />
      <BankingPage />
    </>,
  );
  await click(await until(() => $('[aria-label="Edit First Bank"]'), 'the Edit link of the account'), 'Edit');
  const box = await until(editBox, 'the Edit Bank Account box');
  equal($<HTMLInputElement>('#ba-edit-bank-name')?.value, 'First Bank', 'the bank name is filled in');
  equal($<HTMLInputElement>('#ba-edit-account-number')?.value, '123456789', 'the account number is filled in');
  check(textOf(box).includes('Linked to 1000 Checking'), 'it names the linked chart account');

  // A blank bank name is refused.
  await setValue($<HTMLInputElement>('#ba-edit-bank-name'), '  ', 'the bank name');
  await click(button('Save', box), 'Save');
  await until(() => textOf().includes('Bank name is required.'), 'a blank name is refused');
  equal(patches(calls).length, 0, 'nothing is saved');

  // A new number is sent with the name.
  await setValue($<HTMLInputElement>('#ba-edit-bank-name'), 'First Bank', 'the bank name');
  await setValue($<HTMLInputElement>('#ba-edit-account-number'), '987654321', 'the account number');
  await click(button('Save', box), 'Save');
  await until(() => patches(calls).length === 1, 'the change is saved');
  const first = patches(calls)[0].body as Record<string, unknown>;
  equal(first.bankName, 'First Bank', 'the bank name');
  equal(first.accountNumber, '987654321', 'the new number');
  await until(() => !editBox(), 'the box closes');
  await until(() => textOf($('table')).includes('••••4321'), 'the list is read again, with the new number (masked)');

  // Someone who sees the number masked changes the name only: the masked text is never sent.
  await click(await until(() => $('[aria-label="Edit First Bank"]'), 'the Edit link again'), 'Edit');
  const box2 = await until(editBox, 'the Edit Bank Account box again');
  equal($<HTMLInputElement>('#ba-edit-account-number')?.value, '••••4321', 'the number shows masked');
  await setValue($<HTMLInputElement>('#ba-edit-bank-name'), 'First Bank NA', 'the bank name');
  await click(button('Save', box2), 'Save');
  await until(() => patches(calls).length === 2, 'the name change is saved');
  const second = patches(calls)[1].body as Record<string, unknown>;
  equal(second.bankName, 'First Bank NA', 'the new name');
  check(!('accountNumber' in second), `a number left alone is not sent (got ${JSON.stringify(second)})`);
  await unmount();
});

const OFX = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-42.10<FITID>A1<NAME>SHELL OIL</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261106<TRNAMT>500.00<FITID>A2<NAME>DEPOSIT</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

domTest('Banking: an OFX file is imported and the lines waiting for review are pointed to', async () => {
  let imported = false;
  const calls = stubFetch(
    routes({
      'POST /api/import': () => {
        imported = true;
        return { imported: 2, skippedDupes: 0, parsed: 2, errors: 0, autoPosted: 0 };
      },
      'GET /api/bank-transactions': () => (imported ? [{ id: 't1' }, { id: 't2' }] : []),
    }),
  );
  await mount(
    <>
      <Toaster />
      <BankingPage />
    </>,
  );
  await until(() => $<HTMLSelectElement>('#import-bank-account')?.value === BA, 'the first account is picked for the import');
  equal($<HTMLSelectElement>('#import-file-type')?.value, 'ofx', 'OFX by default');
  await chooseFile(new File([OFX], 'november.ofx', { type: 'application/x-ofx' }));
  await until(() => $<HTMLTextAreaElement>('#import-content')?.value === OFX, 'the file is read into the form');
  check(textOf().includes('Loaded: november.ofx'), 'the file name is shown');

  await click(button('Import'), 'Import');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/import'), 'the file is imported');
  const b = sent.body as Record<string, unknown>;
  equal(b.bankAccountId, BA, 'into the account picked');
  equal(b.fileType, 'ofx', 'as OFX');
  equal(b.content, OFX, 'the file as read');
  equal(b.filename, 'november.ofx', 'with its name');
  await until(() => textOf().includes('2 imported'), 'the summary');
  await until(() => textOf().includes('2 imported transactions are not in your books yet.'), 'the lines waiting for review');
  check($(`a[href="/bank-review?bankAccountId=${BA}"]`), 'a link to Review bank transactions for the account');
  await unmount();
});

domTest('Banking: a statement PDF is read, reviewed and imported with its balances', async () => {
  const extract = {
    kind: 'statement',
    statementKind: 'bank',
    rows: [
      { date: '2026-11-03', description: 'Customer deposit', amount: '200.00', signFrom: 'column' },
      { date: '2026-11-09', description: 'Office Depot', amount: '-50.00', signFrom: 'column' },
    ],
    openingBalance: '1000.00',
    closingBalance: '1150.00',
    period: { start: '2026-11-01', end: '2026-11-30' },
    warnings: [],
    method: 'text',
    pages: 1,
  };
  const calls = stubFetch(
    routes({
      'POST /api/import/extract': extract,
      'POST /api/import': { imported: 2, skippedDupes: 0, parsed: 2, errors: 0, autoPosted: 0 },
    }),
  );
  await mount(
    <>
      <Toaster />
      <BankingPage />
    </>,
  );
  await until(() => $<HTMLSelectElement>('#import-bank-account')?.value === BA, 'the first account is picked for the import');
  await setValue($<HTMLSelectElement>('#import-file-type'), 'statement', 'the file type');
  await chooseFile(new File(['%PDF-1.4 statement'], 'november.pdf', { type: 'application/pdf' }));
  const read = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/import/extract'), 'the statement is sent to be read');
  const rb = read.body as Record<string, unknown>;
  equal(rb.bankAccountId, BA, 'read for the account picked');
  equal(rb.filename, 'november.pdf', 'with its name');
  check(typeof rb.data === 'string' && (rb.data as string).length > 0, 'with the file bytes');

  // The review: both rows, the balances, and the tie-out.
  await until(() => $$('input[aria-label="Amount"]').length === 2, 'the rows to review');
  equal($<HTMLInputElement>('#stmt-opening')?.value, '1000.00', 'the opening balance');
  equal($<HTMLInputElement>('#stmt-closing')?.value, '1150.00', 'the ending balance');
  await until(() => textOf($('[role="status"]')).includes('Ties out'), 'the statement ties out');
  check(!(button('Import 2 rows') as HTMLButtonElement).disabled, 'Import is offered when it ties out');

  // A row corrected so it no longer ties: Import waits for "Import anyway".
  await setValue($$<HTMLInputElement>('input[aria-label="Amount"]')[1], '-60.00', 'the second amount');
  await until(() => textOf($('[role="status"]')).includes('Off by'), 'the difference is shown');
  check((button('Import 2 rows') as HTMLButtonElement).disabled, 'no import while it does not tie');
  const anyway = $$('label').find((l) => textOf(l).includes('Import anyway'))?.querySelector('input');
  await click(anyway ?? null, 'Import anyway');
  await until(() => !(button('Import 2 rows') as HTMLButtonElement).disabled, 'Import anyway allows it');
  await click(button('Import 2 rows'), 'Import 2 rows');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/import'), 'the reviewed rows are imported');
  const b = sent.body as { bankAccountId: string; fileType: string; filename: string; rows: Array<{ amount: string; description: string }>; statement: Record<string, unknown> };
  equal(b.bankAccountId, BA, 'into the account it was read for');
  equal(b.fileType, 'rows', 'as reviewed rows');
  equal(b.filename, 'november.pdf', 'with the file name');
  equal(JSON.stringify(b.rows.map((r) => r.amount)), JSON.stringify(['200.00', '-60.00']), 'the amounts as corrected');
  equal(b.statement.kind, 'bank', 'a bank statement');
  equal(b.statement.openingBalance, '1000.00', 'with the opening balance');
  equal(b.statement.closingBalance, '1150.00', 'and the ending balance');
  equal(b.statement.acknowledgeDifference, true, 'the difference was acknowledged');
  await until(() => textOf().includes('2 imported'), 'the summary');
  check(!$('#stmt-opening'), 'the review closes');
  await unmount();
});

runDomTests();
