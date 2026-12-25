// Gap audit batch B030, in a browser window (test/gapfixB030.dom.test.ts):
//  - F53-04: restoring a condense archive copy never asked for the passwords of a protected copy
//    (the other restores on Back Up and Restore do). It now asks on credentialsRequired and sends
//    them in headers, as the others do, and the prompt is painted over the window that asked.
//  - F59-06: the money screens no test ever opened: Loan Manager (payment, What If, Add a Loan),
//    Year-End Close, Batch Delete/Void (void, delete, restore), Enter Batch Transactions, the
//    Memorized Transaction List, Write Off Invoices, Reclassify Transactions and Budgets (create,
//    grid, vs actual, delete). Writing them found that the
//    Add a Loan form gave the booked exchange rate and the interest rate the same id, so the
//    "Interest rate" label pointed at the exchange rate field; the rate field now has its own id.
//  - F57-08: the FX Adjustment window offered A/R and A/P (and opened on A/R when it came first),
//    which posting always refuses; they are left out and the window points to Home Currency
//    Adjustment for customer and vendor balances.
//  - F20-12: the sandbox page said bank feeds are switched off there; Ironbooks has none.
import * as React from 'react';
import BackupPage from '@/app/backup/page';
import LoansPage from '@/app/loans/page';
import YearEndPage from '@/app/year-end/page';
import BatchVoidPage from '@/app/accountant/batch-void/page';
import WriteOffPage from '@/app/accountant/write-off/page';
import ReclassifyPage from '@/app/accountant/reclassify/page';
import BudgetsPage from '@/app/budgets/page';
import BatchEnterPage from '@/app/accountant/batch-enter/page';
import RecurringPage from '@/app/recurring/page';
import CurrenciesPage from '@/app/currencies/page';
import SandboxPage from '@/app/sandbox/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, focus, mount, press, runDomTests, settle, stubFetch, textOf, typeText, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PREFS = { company: { multiCurrencyEnabled: true, classTrackingEnabled: true }, my: {} };

async function setValue(el: Element | null, value: string, what: string) {
  check(el instanceof HTMLInputElement || el instanceof HTMLSelectElement, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** The control a visible <label> points at (what a click on the label focuses). */
function labelled(text: string, scope: ParentNode = document): HTMLInputElement | HTMLSelectElement | null {
  const label = $$<HTMLLabelElement>('label', scope).find((l) => textOf(l).replace(/\s*\*$/, '').startsWith(text));
  return (label?.control as HTMLInputElement | HTMLSelectElement | null) ?? null;
}

const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;
const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);
const bodyOf = (c: FetchCall | undefined) => (c?.body ?? {}) as Record<string, unknown>;

// ---------------------------------------------------------------------------
// Back Up and Restore: a protected condense archive copy (F53-04)
// ---------------------------------------------------------------------------

const ARCHIVE = {
  id: 'arc-1',
  filename: 'condense-archive-2026-06-30.bka',
  createdAt: '2026-07-01T09:00:00.000Z',
  companyId: id(1),
  companyName: 'Real Co',
  beforeDate: '2025-12-31',
  entriesCondensed: 1200,
  sizeBytes: 5 * 1024 * 1024,
  available: true,
};
// The server's own words (the prompt has its own, so a toast with these is the server's answer).
const PROTECTED = 'This archive copy needs the passwords of the file it came from.';

interface Sent {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

/** Stub the server, and record the headers each request carried. */
function serve(routes: Parameters<typeof stubFetch>[0]): Sent[] {
  stubFetch(routes);
  const answered = window.fetch;
  const sent: Sent[] = [];
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.href);
    const pathname = url.protocol === 'file:' ? url.pathname.replace(/^\/[A-Za-z]:/, '') : url.pathname;
    let body: unknown = init?.body ?? null;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        /* kept as text */
      }
    }
    sent.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: `${pathname}${url.search}`,
      headers: Object.fromEntries(new Headers(init?.headers ?? {}).entries()),
      body,
    });
    return answered(input, init);
  }) as typeof window.fetch;
  return sent;
}

/** The server's answer to an archive restore: asks for credentials until it gets some. */
function archiveRestore(call: FetchCall) {
  void call;
  return { __status: 403, body: { error: PROTECTED, code: 'FORBIDDEN', details: { credentialsRequired: true, companyName: 'Real Co' } } };
}

/** The layout rules of components/ui.tsx Modal that decide which window is on top (no stylesheet is loaded here). */
const MODAL_LAYOUT = `
.fixed{position:fixed}.absolute{position:absolute}.relative{position:relative}
.inset-0{top:0;right:0;bottom:0;left:0}.inset-x-0{left:0;right:0}.bottom-0{bottom:0}
[class*="top-[var(--titlebar-h)]"]{top:0}.z-50{z-index:50}.z-10{z-index:10}
.flex{display:flex}.items-center{align-items:center}.justify-center{justify-content:center}
.w-full{width:100%}.max-w-lg{max-width:32rem}.p-4{padding:1rem}.p-6{padding:1.5rem}
`;

/** True when a click at the middle of `el` lands on it, not on a window painted over it. */
function onTop(el: Element | null): boolean {
  if (!el) return false;
  const style = document.createElement('style');
  style.textContent = MODAL_LAYOUT;
  document.head.appendChild(style);
  try {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return Boolean(hit && el.contains(hit));
  } finally {
    style.remove();
  }
}

async function startArchiveRestore() {
  await mount(
    <>
      <Toaster />
      <BackupPage />
    </>,
  );
  await click(await until(() => button('Restore archive copy…'), 'the archive copy in the list'), 'Restore archive copy…');
  await setValue($('#archive-confirm'), 'RESTORE', 'the RESTORE confirmation');
  await click(button('Restore archive copy'), 'Restore archive copy');
}

domTest('Archive copies: a protected copy asks for the passwords and sends them in headers (F53-04)', async () => {
  let asked = 0;
  const sent = serve({
    'GET /api/condense/archives': { archives: [ARCHIVE] },
    'GET /api/preferences': PREFS,
    'POST /api/condense/archives': (call: FetchCall) => {
      asked += 1;
      // Refused once the credentials come, so the page does not reload itself in the test.
      return asked === 1 ? archiveRestore(call) : { __status: 409, body: { error: 'Someone else is signed in.' } };
    },
  });
  await startArchiveRestore();
  const prompt = await until(() => dialogWith('Protected backup'), 'the credentials prompt');
  check(textOf(prompt).includes('protected with the passwords'), 'it says why it asks');
  // The archive confirmation that asked stays open; the prompt must be painted over it, or no
  // one can reach its fields (it was placed first on the page, so that window covered it).
  check(dialogWith('Restore archive copy?'), 'the archive confirmation is still open');
  check(onTop(button('Open', prompt)), 'the prompt is above the archive confirmation, not hidden beneath it');
  await setValue(labelled('User name', prompt), 'dana', 'User name');
  await setValue(labelled('Password', prompt), 's3cret', 'Password');
  await click(button('Open', prompt), 'Open');
  await until(() => sent.filter((s) => s.method === 'POST' && s.path === '/api/condense/archives').length === 2, 'the restore sent again');
  const [first, second] = sent.filter((s) => s.method === 'POST' && s.path === '/api/condense/archives');
  equal(JSON.stringify(first.body), JSON.stringify({ id: 'arc-1' }), 'the restore names the archive copy');
  check(!first.headers['x-ironbooks-login'], 'the first try carries no credentials');
  equal(second.headers['x-ironbooks-login'], 'dana', 'the user name travels in a header');
  equal(second.headers['x-ironbooks-password'], btoa('s3cret'), 'the password travels in a header (base64url)');
  equal(JSON.stringify(second.body), JSON.stringify({ id: 'arc-1' }), 'the same archive copy');
  check(!second.path.includes('s3cret') && !second.path.includes('dana'), 'nothing in the URL');
  await until(() => textOf().includes('Someone else is signed in.'), "the server's answer is shown");
});

domTest('Archive copies: cancelling the prompt restores nothing and says why', async () => {
  const sent = serve({
    'GET /api/condense/archives': { archives: [ARCHIVE] },
    'GET /api/preferences': PREFS,
    'POST /api/condense/archives': archiveRestore,
  });
  await startArchiveRestore();
  const prompt = await until(() => dialogWith('Protected backup'), 'the credentials prompt');
  await click(button('Cancel', prompt), 'Cancel');
  await until(() => textOf().includes(PROTECTED), 'the reason is shown');
  equal(sent.filter((s) => s.method === 'POST' && s.path === '/api/condense/archives').length, 1, 'nothing sent again');
  check(!dialogWith('Protected backup'), 'the prompt closed');
});

// ---------------------------------------------------------------------------
// Loan Manager (F59-06)
// ---------------------------------------------------------------------------

const LOAN = id(50);
const ACCOUNTS = [
  { id: id(1), code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { id: id(2), code: '2600', name: 'Truck Loan', type: 'liability', subtype: 'long_term_liability' },
  { id: id(3), code: '6200', name: 'Interest Expense', type: 'expense', subtype: 'expense' },
];
const VENDORS = [
  { id: id(10), displayName: 'First Bank', currency: null },
  { id: id(11), displayName: 'Euro Bank', currency: 'EUR' },
];
const NEXT = { number: 13, date: '2026-01-15', payment: '579.98', principal: '459.98', interest: '120.00', escrow: '0.00', total: '579.98', balance: '23540.02' };
const LOAN_ROW = {
  id: LOAN,
  name: 'Truck loan',
  lenderName: 'First Bank',
  liabilityAccountName: 'Truck Loan',
  originalAmount: '30000.00',
  annualRate: '6.0000',
  termMonths: 60,
  paymentsPerYear: 12,
  payment: '579.98',
  balance: '24000.00',
  paymentsMade: 12,
  numberOfPayments: 60,
  next: NEXT,
  currency: null,
  exchangeRate: null,
  balanceSource: 'account',
  balanceReason: null,
};
const TOTALS = (payments: number, interest: string) => ({ payments, principal: '24000.00', interest, total: '0.00', payoffDate: '2029-12-15' });
const DETAIL = {
  ...LOAN_ROW,
  lenderVendorId: id(10),
  liabilityAccountId: id(2),
  interestAccountId: id(3),
  escrowAccountId: null,
  paymentAccountId: id(1),
  originDate: '2025-01-01',
  firstPaymentDate: '2025-02-15',
  escrowAmount: '0.00',
  notes: null,
  principalPaid: '6000.00',
  interestPaid: '1500.00',
  schedule: [NEXT, { ...NEXT, number: 14, date: '2026-02-15', principal: '462.28', interest: '117.70', balance: '23077.74' }],
  payments: [],
  balloonAmount: null,
  compounding: 'monthly',
  dayCount: 365,
  paymentAmount: null,
  scheduleStartNumber: 1,
  scheduleStartDate: null,
  scheduleBalance: '24000.00',
  nextNumber: 13,
  remaining: TOTALS(48, '3100.00'),
};

function loanRoutes() {
  return {
    'GET /api/preferences': PREFS,
    'GET /api/accounts': ACCOUNTS,
    'GET /api/vendors': VENDORS,
    'GET /api/loans': { loans: [LOAN_ROW] },
    [`GET /api/loans/${LOAN}`]: DETAIL,
    [`POST /api/loans/${LOAN}/payments`]: { __status: 201, body: { id: id(60) } },
    [`POST /api/loans/${LOAN}/what-if`]: {
      current: { payment: '579.98', balance: '24000.00', totals: TOTALS(48, '3100.00') },
      scenario: { payment: '679.98', balance: '24000.00', totals: TOTALS(40, '2500.00') },
      interestDifference: '-600.00',
      paymentsDifference: -8,
    },
    'POST /api/loans': { __status: 201, body: { id: id(51) } },
  };
}

domTest('Loan Manager: the next payment is written as a check with the split shown, and What If compares', async () => {
  const calls = stubFetch(loanRoutes());
  await mount(
    <>
      <Toaster />
      <LoansPage />
    </>,
  );
  await until(() => textOf().includes('Truck loan'), 'the loan in the list');
  check(textOf().includes('$24,000.00'), 'the balance owed is listed');
  check(textOf().includes('#13 on'), 'the next payment is listed');
  await click(button('Open'), 'Open');
  await until(() => textOf().includes('Balance owed: $24,000.00 (from the loan account)'), 'the loan opened');

  await click(button('Set up payment (check)'), 'Set up payment (check)');
  const pay = await until(() => dialogWith('Write the loan payment check'), 'the payment window');
  equal(($('#lp-prin') as HTMLInputElement).value, '459.98', 'principal of the next payment');
  equal(($('#lp-int') as HTMLInputElement).value, '120.00', 'interest of the next payment');
  equal(($('#lp-bank') as HTMLSelectElement).value, id(1), "the loan's bank account");
  await setValue($('#lp-prin'), '500.00', 'principal');
  await until(() => textOf(pay).includes('Total: $620.00'), 'the total follows the split');
  await click(button('Write Check', pay), 'Write Check');
  await until(() => posts(calls, `/api/loans/${LOAN}/payments`).length === 1, 'the payment request');
  const sent = bodyOf(posts(calls, `/api/loans/${LOAN}/payments`)[0]);
  equal(sent.kind, 'check', 'a check');
  equal(sent.date, '2026-01-15', 'dated on the due date');
  equal(sent.paymentAccountId, id(1), 'from the bank account');
  equal(sent.principal, '500.00', 'the principal typed');
  equal(sent.interest, '120.00', 'the interest');
  equal(sent.escrow, '0.00', 'no escrow');
  await until(() => textOf().includes('Loan payment check written.'), 'the confirmation');
  await until(() => !dialogWith('Write the loan payment check'), 'the payment window closed');

  await setValue($('#wi-extra'), '100', 'extra principal');
  await click(button('Compare'), 'Compare');
  await until(() => textOf().includes('You would save $600.00 in interest and make 8 fewer payments.'), 'the comparison');
  const whatIf = bodyOf(posts(calls, `/api/loans/${LOAN}/what-if`)[0]);
  equal(whatIf.extraPrincipal, '100', 'the extra principal is compared');
  equal(whatIf.annualRate, null, 'blank fields are left as they are');
});

domTest('Add a Loan: the Interest rate label is its own field when the lender has a foreign currency', async () => {
  const calls = stubFetch(loanRoutes());
  await mount(
    <>
      <Toaster />
      <LoansPage />
    </>,
  );
  await until(() => textOf().includes('Truck loan'), 'the list');
  await click(button(/Add a Loan/), 'Add a Loan');
  const form = await until(() => dialogWith('Loan name'), 'the Add a Loan window');
  await setValue($('#ln-name'), 'Euro equipment loan', 'Loan name');
  await setValue($('#ln-lender'), id(11), 'Lender');
  await until(() => textOf(form).includes('Booked rate (1 EUR = ? home)'), 'the booked rate for a EUR lender');
  const rate = labelled('Interest rate (% per year)', form);
  const booked = labelled('Booked rate', form);
  check(rate && booked && rate !== booked, 'each label points at its own field');
  await setValue(rate, '6.5', 'Interest rate');
  await setValue(booked, '1.08', 'Booked rate');
  await setValue($('#ln-liab'), id(2), 'Loan account');
  await setValue($('#ln-amt'), '20000', 'Original amount');
  await setValue($('#ln-term'), '48', 'Term');
  await setValue($('#ln-int'), id(3), 'Interest expense account');
  await click(button('Save Loan', form), 'Save Loan');
  await until(() => posts(calls, '/api/loans').length === 1, 'the new loan sent');
  const b = bodyOf(posts(calls, '/api/loans')[0]);
  equal(b.annualRate, '6.5', 'the interest rate typed');
  equal(b.exchangeRate, '1.08', 'the booked rate typed');
  equal(b.lenderVendorId, id(11), 'the lender');
  equal(b.liabilityAccountId, id(2), 'the loan account');
  equal(b.interestAccountId, id(3), 'the interest account');
  equal(b.termMonths, 48, 'the term as a number');
  equal(b.originalAmount, '20000', 'the amount');
  await until(() => textOf().includes('Loan added.'), 'the confirmation');
});

// ---------------------------------------------------------------------------
// Year-End Close (F59-06)
// ---------------------------------------------------------------------------

domTest('Year-End Close: asks first, posts the year, and shows the closing entry', async () => {
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'POST /api/year-end-close': {
      entryId: id(70),
      entryNumber: 77,
      description: 'Year-end close FY 2025',
      date: '2025-12-31T12:00:00.000Z',
      netIncome: '1250.00',
      totalRevenue: '9000.00',
      totalExpenses: '7750.00',
      retainedEarnings: { code: '3900', name: 'Retained Earnings' },
    },
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await setValue($('#fiscal-year'), '19', 'Fiscal Year');
  check(textOf().includes('Enter a valid year between 1900 and 2100.'), 'a bad year is refused');
  const bad = button(/^Run Year-End Close/);
  check(bad && bad.disabled, 'nothing can be run for a bad year');

  await setValue($('#fiscal-year'), '2025', 'Fiscal Year');
  await click(button('Run Year-End Close for FY 2025'), 'Run Year-End Close for FY 2025');
  const confirm = await until(() => dialogWith('Confirm Year-End Close'), 'the confirmation');
  check(textOf(confirm).includes('Fiscal Year 2025'), 'it names the year');
  equal(posts(calls, '/api/year-end-close').length, 0, 'nothing is posted before Close');
  await click(button('Close FY 2025', confirm), 'Close FY 2025');
  await until(() => textOf().includes('Year-End Close Completed'), 'the result');
  equal(JSON.stringify(bodyOf(posts(calls, '/api/year-end-close')[0])), JSON.stringify({ fiscalYear: 2025 }), 'the year is sent');
  check(textOf().includes('Journal Entry #77'), 'the closing entry number');
  check(textOf().includes('$1,250.00'), 'the net income');
  check(textOf().includes('3900 · Retained Earnings'), 'the account the net income went to');
  check(!dialogWith('Confirm Year-End Close'), 'the confirmation closed');
});

domTest('Year-End Close: a refusal is shown and no result appears', async () => {
  stubFetch({
    'GET /api/preferences': PREFS,
    'POST /api/year-end-close': { __status: 409, body: { error: 'FY 2025 is already closed.', code: 'CONFLICT' } },
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await setValue($('#fiscal-year'), '2025', 'Fiscal Year');
  await click(button('Run Year-End Close for FY 2025'), 'Run');
  await click(button('Close FY 2025', await until(() => dialogWith('Confirm Year-End Close'), 'the confirmation')), 'Close FY 2025');
  await until(() => textOf().includes('FY 2025 is already closed.'), 'the refusal');
  check(!textOf().includes('Year-End Close Completed'), 'no result');
});

// ---------------------------------------------------------------------------
// Batch Delete/Void (F59-06)
// ---------------------------------------------------------------------------

domTest('Batch Delete/Void: voids the selected, keeps the refused ones with their reason, deletes and restores', async () => {
  let deleted = [{ id: 'd1', typeLabel: 'Journal entry', label: 'Journal entry 99', date: '2026-10-01', amount: '15.00', deletedAt: '2026-12-01T10:00:00Z' }];
  let txns = [
    { key: 'invoice:i1', typeLabel: 'Invoice', entryNumber: 101, date: '2026-11-03', description: 'Invoice for Acme', amount: '250.00', status: 'posted', canDelete: false, version: 'v1' },
    { key: 'check:c1', typeLabel: 'Check', entryNumber: 102, date: '2026-11-05', description: 'Paper Co check', amount: '80.00', status: 'posted', canDelete: false, version: 'v2' },
    { key: 'journal:j1', typeLabel: 'Journal entry', entryNumber: 103, date: '2026-11-07', description: 'Accrual', amount: '40.00', status: 'posted', canDelete: true, version: 'v3' },
  ];
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/accountant/batch-void': (c: FetchCall) => (c.path.includes('view=deleted') ? { deleted } : { transactions: txns }),
    'POST /api/accountant/batch-void': (c: FetchCall) => {
      const b = c.body as { keys: string[]; action: string };
      if (b.action === 'void') {
        txns = txns.map((t) => (t.key === 'check:c1' ? { ...t, status: 'void', amount: '0.00' } : t));
        return {
          results: [
            { key: 'invoice:i1', ok: false, action: 'void', error: 'A payment is applied to this invoice.' },
            { key: 'check:c1', ok: true, action: 'void' },
          ],
          succeeded: 1,
          failed: 1,
        };
      }
      txns = txns.filter((t) => t.key !== 'journal:j1');
      deleted = [...deleted, { id: 'd2', typeLabel: 'Journal entry', label: 'Journal entry 103', date: '2026-11-07', amount: '40.00', deletedAt: '2026-12-20T10:00:00Z' }];
      return { results: [{ key: 'journal:j1', ok: true, action: 'delete' }], succeeded: 1, failed: 0 };
    },
    'POST /api/accountant/batch-void/restore': (c: FetchCall) => {
      const ids = (c.body as { ids: string[] }).ids;
      deleted = deleted.filter((d) => !ids.includes(d.id));
      return { results: ids.map((x) => ({ id: x, ok: true })), restored: ids.length };
    },
  });
  await mount(
    <>
      <Toaster />
      <BatchVoidPage />
    </>,
  );
  await until(() => textOf().includes('Journal entry 99'), 'the deleted transactions you can restore');
  await setValue($('#bv-from'), '2026-11-01', 'From');
  await setValue($('#bv-to'), '2026-11-30', 'To');
  await click(button('Show transactions'), 'Show transactions');
  await until(() => textOf().includes('Invoice for Acme'), 'the transactions in the dates');
  const list = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/accountant/batch-void?from='));
  check(list.at(-1)!.path.includes('from=2026-11-01') && list.at(-1)!.path.includes('to=2026-11-30'), `the dates were sent (got ${list.at(-1)?.path})`);

  await click($('input[aria-label="Select Invoice 101"]'), 'Select Invoice 101');
  await click($('input[aria-label="Select Check 102"]'), 'Select Check 102');
  await click(button('Void 2 selected'), 'Void 2 selected');
  const confirm = await until(() => dialogWith('Void the selected transactions?'), 'the confirmation');
  equal(posts(calls, '/api/accountant/batch-void').length, 0, 'nothing is voided before Void');
  await click(button('Void', confirm), 'Void');
  await until(() => textOf().includes('A payment is applied to this invoice.'), 'the reason on the refused row');
  const voided = bodyOf(posts(calls, '/api/accountant/batch-void')[0]);
  equal(JSON.stringify(voided.keys), JSON.stringify(['invoice:i1', 'check:c1']), 'the selected transactions');
  equal(voided.action, 'void', 'voided');
  equal(JSON.stringify(voided.versions), JSON.stringify({ 'invoice:i1': 'v1', 'check:c1': 'v2' }), 'each as it was loaded');
  check(textOf().includes('1 transaction(s) voided; 1 could not be'), 'the count of each');
  check(($('input[aria-label="Select Invoice 101"]') as HTMLInputElement).checked, 'the refused one stays selected');
  check(!($('input[aria-label="Select Check 102"]') as HTMLInputElement).checked, 'the voided one is not');

  // Delete: a journal entry you entered.
  await click($('input[aria-label="Select Invoice 101"]'), 'unselect Invoice 101');
  await click($('input[aria-label="Select Journal entry 103"]'), 'Select Journal entry 103');
  await setValue($('#bv-action'), 'delete', 'Action');
  await click(button('Delete 1 selected'), 'Delete 1 selected');
  await click(button('Delete', await until(() => dialogWith('Delete the selected transactions?'), 'the delete confirmation')), 'Delete');
  await until(() => textOf().includes('Journal entry 103') && textOf().includes('1 transaction(s) deleted'), 'the deleted entry waits to be restored');
  const del = bodyOf(posts(calls, '/api/accountant/batch-void')[1]);
  equal(del.action, 'delete', 'deleted');
  equal(JSON.stringify(del.keys), JSON.stringify(['journal:j1']), 'only the journal entry');

  // Restore the older one.
  await click($('input[aria-label="Select Journal entry 99"]'), 'Select Journal entry 99');
  await click(button('Restore 1 selected'), 'Restore 1 selected');
  await until(() => textOf().includes('1 transaction(s) restored.'), 'the restore');
  equal(JSON.stringify(bodyOf(posts(calls, '/api/accountant/batch-void/restore')[0]).ids), JSON.stringify(['d1']), 'the one picked');
  await until(() => !textOf().includes('Journal entry 99'), 'it left the deleted list');
});

// ---------------------------------------------------------------------------
// Enter Batch Transactions (F59-06)
// ---------------------------------------------------------------------------

domTest('Batch Enter: typed checks are checked as you type; the good row is saved and the bad one stays with its reason', async () => {
  const CHECKING = id(90);
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/accountant/batch-enter/lookups': {
      accounts: [
        { id: CHECKING, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
        { id: id(91), code: '6100', name: 'Office Supplies', type: 'expense', subtype: 'expense' },
        { id: id(92), code: '2100', name: 'Visa', type: 'liability', subtype: 'credit_card' },
      ],
      customers: [],
      vendors: [{ id: id(93), name: 'Staples' }],
      classes: [],
      closingDate: null,
      closingDateHasPassword: false,
      apAccountLabel: null,
    },
    'POST /api/accountant/batch-enter': {
      saved: 1,
      failed: 1,
      rolledBack: false,
      results: [
        { rows: [0], ok: true, id: 'chk-1', errors: [] },
        { rows: [1], ok: false, errors: ['Row 2: account "9999" was not found.'] },
      ],
    },
  });
  await mount(
    <>
      <Toaster />
      <BatchEnterPage />
    </>,
  );
  await until(() => Array.from(($('#be-bank') as HTMLSelectElement | null)?.options ?? [], (o) => o.value).includes(CHECKING), 'the bank accounts');
  check(!Array.from(($('#be-bank') as HTMLSelectElement).options, (o) => o.value).includes(id(92)), 'a credit card is not offered for checks');
  check(button(/^Save transactions/)?.disabled, 'nothing to save on an empty grid');
  await setValue($('#be-bank'), CHECKING, 'Bank account');
  const cell = (row: number, col: string) => $<HTMLInputElement>(`input[aria-label="Row ${row} ${col}"]`);
  await setValue(cell(1, 'Date'), '01/15/2026', 'row 1 date');
  await setValue(cell(1, 'Ref / No.'), '101', 'row 1 ref');
  await setValue(cell(1, 'Payee'), 'Staples', 'row 1 payee');
  await setValue(cell(1, 'Account'), '6100', 'row 1 account');
  await setValue(cell(1, 'Amount'), '45.00', 'row 1 amount');
  await setValue(cell(2, 'Date'), '01/16/2026', 'row 2 date');
  await setValue(cell(2, 'Payee'), 'Staples', 'row 2 payee');
  await setValue(cell(2, 'Account'), '9999', 'row 2 account');
  await setValue(cell(2, 'Amount'), '10.00', 'row 2 amount');
  await until(() => textOf().includes('1 ready') && textOf().includes('1 need fixing'), 'one row ready, one to fix');
  check(textOf().includes('Total $55.00'), `the total of both rows (got ${textOf().match(/Total[^$]*\$[\d,.]+/)?.[0]})`);
  check(textOf($('[aria-label="Row problems"]')).includes('Row 2: account "9999" was not found.'), 'the reason is shown before saving');
  check(cell(2, 'Account')?.getAttribute('aria-invalid') === 'true', 'the bad row is marked');

  await click(button('Save transactions (1)'), 'Save transactions (1)');
  await until(() => textOf().includes('Saved 1 transaction(s); 1 row(s) were not saved and stay in the grid.'), 'the result');
  const b = bodyOf(posts(calls, '/api/accountant/batch-enter')[0]);
  equal(b.type, 'check', 'checks');
  equal(b.bankAccountId, CHECKING, 'from Checking');
  equal(b.mode, 'row', 'save the good rows, report the rest');
  equal(b.validateOnly, false, 'a real save');
  const sent = b.rows as Array<Record<string, string>>;
  equal(sent.length, 2, 'only the filled rows are sent');
  equal(`${sent[0].date}|${sent[0].ref}|${sent[0].name}|${sent[0].account}|${sent[0].amount}`, '01/15/2026|101|Staples|6100|45.00', 'row 1 as typed');
  check(textOf().includes('Results by row') && textOf().includes('Row 1:') && textOf().includes('Saved.'), 'the saved row is reported');
  await until(() => cell(1, 'Account')?.value === '9999', 'the saved row left the grid; the bad one moved up');
  equal(cell(1, 'Date')?.value, '01/16/2026', 'with its own date');
});

// ---------------------------------------------------------------------------
// Memorized Transaction List (F59-06)
// ---------------------------------------------------------------------------

domTest('Memorized transactions: run what is due, enter one now, enter a group, change a schedule and delete', async () => {
  const RENT = id(100);
  const CLEANING = id(101);
  let templates = [
    { id: RENT, name: 'Office rent', docType: 'bill', frequency: 'monthly', nextRunDate: '2026-01-01', isActive: true, template: {}, createdAt: '2025-12-01T00:00:00Z', mode: 'automatic', groupName: 'Month End', remaining: 5, daysInAdvance: 0, lastError: 'The vendor is inactive.' },
    { id: CLEANING, name: 'Cleaning invoice', docType: 'invoice', frequency: 'weekly', nextRunDate: '2099-01-04', isActive: true, template: {}, createdAt: '2025-12-01T00:00:00Z', mode: 'remind', groupName: null, remaining: null, daysInAdvance: 0, lastError: null },
  ];
  const made = (n: number) => Array.from({ length: n }, (_, k) => ({ templateId: RENT, templateName: 'Office rent', docType: 'bill', docId: `b${k}` }));
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/recurring': () => templates,
    'GET /api/customers': [],
    'GET /api/vendors': [],
    'GET /api/accounts': [],
    'GET /api/ai/recurring': { suggestions: [] },
    'POST /api/recurring/run': (c: FetchCall) => {
      const b = c.body as { asOf?: string; group?: string; id?: string };
      if (b.asOf) return { generated: made(1), reminders: [{ templateId: CLEANING }], failed: [{ templateName: 'Insurance', error: 'The vendor is inactive.' }] };
      if (b.group) return { generated: made(2) };
      return { generated: made(1) };
    },
    [`PATCH /api/recurring/${RENT}`]: (c: FetchCall) => {
      templates = templates.map((t) => (t.id === RENT ? { ...t, ...(c.body as object) } : t));
      return templates[0];
    },
    [`DELETE /api/recurring/${CLEANING}`]: () => {
      templates = templates.filter((t) => t.id !== CLEANING);
      return { ok: true };
    },
  });
  await mount(
    <>
      <Toaster />
      <RecurringPage />
    </>,
  );
  await until(() => textOf().includes('Cleaning invoice'), 'the memorized transactions');
  const rowOf = (name: string) => $$('tbody tr').find((tr) => textOf(tr).includes(name)) ?? null;
  check(textOf(rowOf('Office rent')).includes('Could not be entered: The vendor is inactive.'), 'why the last automatic entry failed');
  check(textOf(rowOf('Office rent')).includes('(due)'), 'a past date shows as due');
  check(textOf(rowOf('Cleaning invoice')).includes('Reminder') && textOf(rowOf('Cleaning invoice')).includes('No limit'), 'a reminder with no limit');

  await click(button('Run Due Now'), 'Run Due Now');
  await until(() => textOf().includes('Generated 1 document. 1 remind-only template is due — use Run Now to post.'), 'what was entered');
  check(textOf().includes('"Insurance" could not be entered: The vendor is inactive.'), 'what failed is said');
  const asOf = bodyOf(posts(calls, '/api/recurring/run')[0]).asOf;
  check(typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asOf), `run as of today's date (got ${asOf})`);

  await click(button('Enter Now', rowOf('Office rent')!), 'Enter Now');
  const enter = await until(() => dialogWith('Enter Transaction Now'), 'the Enter Now confirmation');
  check(
    textOf(enter).includes('Generate one bill from template "Office rent"') &&
      textOf(enter).includes('This template is overdue') &&
      textOf(enter).includes('missed'),
    `what will be entered (got ${textOf(enter)})`,
  );
  await click(button('Yes, Generate Now', enter), 'Yes, Generate Now');
  await until(() => textOf().includes('Generated 1 bill from "Office rent"'), 'the entry');
  equal(
    JSON.stringify(posts(calls, '/api/recurring/run')[1].body),
    JSON.stringify({ id: RENT, expectedNextRunDate: '2026-01-01' }),
    'the template and displayed next date are sent; the server dates it',
  );

  await click(button('Enter Month End'), 'Enter Month End');
  await until(() => textOf().includes('Entered 2 transaction(s) from group "Month End"'), 'the group entered');
  equal(
    JSON.stringify(posts(calls, '/api/recurring/run')[2].body),
    JSON.stringify({ group: 'Month End', expectedNextRunDates: { [RENT]: '2026-01-01' } }),
    'the group and displayed next dates',
  );

  await click($('button[title="Edit the schedule"]', rowOf('Office rent')!), 'Edit the schedule');
  const sched = await until(() => dialogWith('Schedule: Office rent'), 'the schedule window');
  await setValue($('#edit-name', sched), 'Office rent (HQ)', 'Name');
  await setValue($('#edit-frequency', sched), 'quarterly', 'How often');
  await click(button('Save', sched), 'Save');
  await until(() => textOf().includes('Memorized transaction saved'), 'saved');
  const patch = calls.find((c) => c.method === 'PATCH')!.body as Record<string, unknown>;
  equal(
    `${patch.name}|${patch.isActive}|${patch.frequency}|${patch.nextRunDate}|${patch.mode}|${patch.groupName}|${patch.remaining}|${patch.daysInAdvance}`,
    'Office rent (HQ)|true|quarterly|2026-01-01|automatic|Month End|5|0',
    'the new name and schedule, the rest kept',
  );
  await until(() => textOf().includes('Office rent (HQ)') && textOf(rowOf('Office rent (HQ)')).includes('Quarterly'), 'the list shows the change');

  await click($('button[title="Delete this memorized transaction"]', rowOf('Cleaning invoice')!), 'Delete');
  const del = await until(() => dialogWith('Delete Memorized Transaction'), 'the delete confirmation');
  check(textOf(del).includes('Transactions it already entered stay in your books.'), 'it says entered transactions stay');
  await click(button('Delete', del), 'Delete');
  await until(() => textOf().includes('Deleted "Cleaning invoice"'), 'deleted');
  check(calls.some((c) => c.method === 'DELETE' && c.path === `/api/recurring/${CLEANING}`), 'the delete was sent');
  await until(() => !rowOf('Cleaning invoice'), 'it leaves the list');
});

// ---------------------------------------------------------------------------
// Write Off Invoices (F59-06)
// ---------------------------------------------------------------------------

domTest('Write Off Invoices: the open balances picked go to the bad debt account, never a foreign-currency one', async () => {
  const BAD_DEBT = id(31);
  let open = [
    { invoiceId: id(32), invoiceNumber: 1001, number: '1001', customerName: 'Slow Pay Ltd', date: '2026-05-01', dueDate: '2026-05-31', balanceDue: '120.50', daysPastDue: 203, foreignCurrency: false },
    { invoiceId: id(33), invoiceNumber: 1002, number: '1002', customerName: 'Gone Away Inc', date: '2026-06-01', dueDate: '2026-07-01', balanceDue: '80.25', daysPastDue: 172, foreignCurrency: false },
    { invoiceId: id(34), invoiceNumber: 1003, number: '1003', customerName: 'Euro Client', date: '2026-06-10', dueDate: '2026-07-10', balanceDue: '300.00', daysPastDue: 163, foreignCurrency: true },
  ];
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/accounts': [
      { id: id(30), code: '6100', name: 'Office Supplies', type: 'expense', subtype: 'expense', isActive: true },
      { id: BAD_DEBT, code: '6150', name: 'Bad Debt Expense', type: 'expense', subtype: 'expense', isActive: true },
      { id: id(35), code: '1200', name: 'Accounts Receivable', type: 'asset', subtype: 'accounts_receivable', isActive: true },
    ],
    'GET /api/accountant/write-off': () => ({ invoices: open }),
    'POST /api/accountant/write-off': (c: FetchCall) => {
      const ids = (c.body as { invoiceIds: string[] }).invoiceIds;
      open = open.filter((r) => !ids.includes(r.invoiceId));
      return { total: '200.75', results: ids.map((x) => ({ invoiceId: x })) };
    },
  });
  await mount(
    <>
      <Toaster />
      <WriteOffPage />
    </>,
  );
  await until(() => textOf().includes('Slow Pay Ltd'), 'the open invoices');
  check(calls.some((c) => c.method === 'GET' && c.path.includes('minDaysPastDue=90')), 'at least 90 days past due by default');
  const foreign = $('input[aria-label="Select invoice 1003"]') as HTMLInputElement;
  check(foreign && foreign.disabled, 'a foreign-currency invoice cannot be picked');
  await until(() => ($('#wo-acct') as HTMLInputElement | null)?.value.includes('Bad Debt Expense'), 'the bad debt account is picked for you');
  await focus($('#wo-acct'), 'Bad debt account');
  await settle();
  const woOptionsText = textOf($('[role="listbox"]'));
  check(!woOptionsText.includes('Accounts Receivable'), 'only expense accounts are offered');
  await press('Escape');
  await click($('input[aria-label="Select all"]'), 'Select all');
  check(!foreign.checked, 'Select all leaves the foreign-currency invoice out');
  await click(await until(() => button('Write off $200.75'), 'the total of the two picked'), 'Write off $200.75');
  const confirm = await until(() => dialogWith('Write off these invoices?'), 'the confirmation');
  check(textOf(confirm).includes('2 invoice(s), $200.75 in total'), 'it says how many and how much');
  await click(button('Write off', confirm), 'Write off');
  await until(() => textOf().includes('Wrote off 2 invoice(s) totalling $200.75.'), 'the result');
  const b = bodyOf(posts(calls, '/api/accountant/write-off')[0]);
  equal(JSON.stringify(b.invoiceIds), JSON.stringify([id(32), id(33)]), 'the two picked');
  equal(b.badDebtAccountId, BAD_DEBT, 'to the bad debt account');
  equal(b.memo, null, 'no memo');
  await until(() => !textOf().includes('Slow Pay Ltd'), 'the list is read again');
});

// ---------------------------------------------------------------------------
// Reclassify Transactions (F59-06)
// ---------------------------------------------------------------------------

domTest('Reclassify: moves the lines picked to another account and class; a control account cannot be reclassified', async () => {
  const SUPPLIES = id(40);
  const REPAIRS = id(41);
  const AR = id(42);
  const EAST = id(43);
  const acctSummaries = [
    { id: SUPPLIES, code: '6100', name: 'Office Supplies', type: 'expense', isActive: true, isControl: false, isUncategorized: false, balance: '125.00', periodDebit: '125.00', periodCredit: '0.00', periodNet: '125.00', lineCount: 2, unclassifiedCount: 2 },
    { id: REPAIRS, code: '6300', name: 'Repairs', type: 'expense', isActive: true, isControl: false, isUncategorized: false, balance: '0.00', periodDebit: '0.00', periodCredit: '0.00', periodNet: '0.00', lineCount: 0, unclassifiedCount: 0 },
    { id: AR, code: '1200', name: 'Accounts Receivable', type: 'asset', subtype: 'accounts_receivable', isActive: true, isControl: true, isUncategorized: false, balance: '50.00', periodDebit: '50.00', periodCredit: '0.00', periodNet: '50.00', lineCount: 1, unclassifiedCount: 1 },
  ];
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/accounts': acctSummaries,
    'GET /api/classes': [{ id: EAST, name: 'East', isActive: true }],
    'GET /api/accountant/reclassify/history': { batches: [] },
    'GET /api/accountant/reclassify': (c: FetchCall) => {
      if (c.path.includes('view=accounts')) {
        return { accounts: acctSummaries, controlAccountIds: [AR], totalNonControlLines: 2, totalUnclassifiedLines: 2 };
      }
      if (c.path.includes(`accountId=${AR}`)) {
        return {
          lines: [
            { lineId: 'ar1', entryId: 'e9', entryNumber: 19, date: '2026-10-02', description: 'Invoice 1001', sourceType: 'Invoice', docNum: '1001', name: 'Acme', split: '4000 · Sales', memo: null, accountId: AR, accountCode: '1200', accountName: 'Accounts Receivable', debit: '50.00', credit: null, classId: null, className: null, cleared: null, isControl: true, isReconciled: false, isClosedFiscalPeriod: false, isClosingDateLocked: false, isItemLine: false, canReclassifyAccount: false, canReclassifyClass: true, blockReason: 'Control account', classBlockReason: null },
          ],
          isControlAccount: true,
          truncated: false,
          controlAccountIds: [AR],
          closingDate: null,
        };
      }
      return {
        lines: [
          { lineId: 'l1', entryId: 'e1', entryNumber: 11, date: '2026-10-05', description: 'Printer repair', sourceType: 'Check / Expense', docNum: '#11', name: 'Printer repair', split: '1000 · Checking', memo: null, accountId: SUPPLIES, accountCode: '6100', accountName: 'Office Supplies', debit: '95.00', credit: null, classId: null, className: null, cleared: null, isControl: false, isReconciled: false, isClosedFiscalPeriod: false, isClosingDateLocked: false, isItemLine: false, canReclassifyAccount: true, canReclassifyClass: true, blockReason: null, classBlockReason: null },
          { lineId: 'l2', entryId: 'e2', entryNumber: 12, date: '2026-10-09', description: 'Paper', sourceType: 'Bill', docNum: '#12', name: 'Paper', split: '2000 · A/P', memo: null, accountId: SUPPLIES, accountCode: '6100', accountName: 'Office Supplies', debit: '30.00', credit: null, classId: null, className: null, cleared: null, isControl: false, isReconciled: false, isClosedFiscalPeriod: false, isClosingDateLocked: false, isItemLine: false, canReclassifyAccount: true, canReclassifyClass: true, blockReason: null, classBlockReason: null },
        ],
        isControlAccount: false,
        truncated: false,
        controlAccountIds: [AR],
        closingDate: null,
      };
    },
    'POST /api/accountant/reclassify': { batchId: id(99), linesChanged: 1, entriesChanged: 1, documentsUpdated: 1, skipped: [], impact: { debit: '95.00', credit: '0.00', net: '95.00' } },
  });
  await mount(
    <>
      <Toaster />
      <ReclassifyPage />
    </>,
  );
  await until(() => ($('#rc-acct') as HTMLSelectElement | null)?.options.length === 5, 'the accounts');
  await setValue($('#rc-acct'), SUPPLIES, 'Account to look in');
  await setValue($('#rc-from'), '2026-10-01', 'From');
  await setValue($('#rc-to'), '2026-10-31', 'To');
  await click(button('Show transactions'), 'Show transactions');
  await until(() => textOf().includes('Printer repair'), 'the lines posted to Office Supplies');
  const shown = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/accountant/reclassify?') && !c.path.includes('view=accounts')).at(-1)!;
  check(shown.path.includes(`accountId=${SUPPLIES}`) && shown.path.includes('from=2026-10-01') && shown.path.includes('to=2026-10-31'), `account and dates sent (got ${shown.path})`);

  await click($('input[aria-label^="Select entry 11"]'), 'Select entry 11');
  const apply = () => button(/^Reclassify \d+ line/);
  await until(() => Boolean(apply()), 'the reclassify bar');
  check(apply()?.disabled, 'nothing to apply until a new account or class is chosen');

  await focus($('#rc-new'), 'Change account to');
  await settle();
  check(!textOf($('[role="listbox"]')).includes('Office Supplies'), 'the account itself is not offered as the new one');
  await typeText('6300');
  await press('Tab');
  await setValue($('#rc-class'), EAST, 'Change class to');
  await click(button('Reclassify 1 line'), 'Reclassify 1 line');
  const confirm = await until(() => dialogWith('Confirm reclassification'), 'the confirmation');
  check(textOf(confirm).includes('6300 · Repairs'), 'it says where they go');
  await click(button('Reclassify 1 line', confirm), 'Reclassify 1 line');
  await until(() => textOf().includes('Reclassified 1 line(s) in 1 transaction(s) and updated 1 source form(s)'), 'the result');
  equal(JSON.stringify(bodyOf(posts(calls, '/api/accountant/reclassify')[0])), JSON.stringify({ lineIds: ['l1'], mode: 'skip_ineligible', newAccountId: REPAIRS, newClassId: EAST }), 'what was sent');

  await setValue($('#rc-acct'), AR, 'Account to look in');
  await click(button('Show transactions'), 'Show transactions');
  await until(() => textOf().includes("its lines can’t be reclassified here"), 'the control account warning');
  await click($('input[aria-label^="Select entry 19"]'), 'Select entry 19');
  await until(() => textOf().includes('Control accounts cannot move accounts'), 'control account picker is locked');
  check(!$('#rc-new'), 'no target account picker for a control account');
  check(apply()?.disabled, 'a control account’s lines cannot change account without picking a class');
  equal(posts(calls, '/api/accountant/reclassify').length, 1, 'nothing more was sent');
});

// ---------------------------------------------------------------------------
// Budgets (F59-06)
// ---------------------------------------------------------------------------

domTest('Budgets: a new budget is created, an amount typed in the grid is saved, compared with actuals, then deleted', async () => {
  const BUDGET = id(80);
  const SALES = id(81);
  const RENT = id(82);
  let lines: Array<{ id: string; budgetId: string; accountId: string; month: number; amount: string; customerId: null; classId: null }> = [];
  let budgets: unknown[] = [];
  const head = { id: BUDGET, name: 'FY2027 Plan', fiscalYear: 2027, kind: 'profit_loss', isForecast: false, createdAt: '2026-12-20T10:00:00Z' };
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/budgets': () => budgets,
    'GET /api/accounts': [
      { id: SALES, code: '4000', name: 'Sales', type: 'revenue', isActive: true },
      { id: RENT, code: '6400', name: 'Rent', type: 'expense', isActive: true },
      { id: id(83), code: '1000', name: 'Checking', type: 'asset', isActive: true },
    ],
    'GET /api/reports/filter-options': { customers: [], classes: [] },
    'POST /api/budgets': () => {
      budgets = [head];
      return { __status: 201, body: head };
    },
    [`GET /api/budgets/${BUDGET}`]: () => ({ ...head, lines }),
    [`PATCH /api/budgets/${BUDGET}`]: (c: FetchCall) => {
      const b = c.body as { accountId: string; month: number; amount: string };
      lines = [{ id: 'bl1', budgetId: BUDGET, accountId: b.accountId, month: b.month, amount: b.amount, customerId: null, classId: null }];
      return { ok: true };
    },
    [`GET /api/budgets/${BUDGET}/vs-actual`]: {
      budgetId: BUDGET,
      budgetName: 'FY2027 Plan',
      fiscalYear: 2027,
      rows: [{ accountId: RENT, code: '6400', name: 'Rent', budget: '1500.00', actual: '1234.56', variance: '265.44' }],
      totalBudget: '1500.00',
      totalActual: '1234.56',
      totalVariance: '265.44',
    },
    [`DELETE /api/budgets/${BUDGET}`]: () => {
      budgets = [];
      return { ok: true };
    },
  });
  await mount(
    <>
      <Toaster />
      <BudgetsPage />
    </>,
  );
  await until(() => textOf().includes('No budgets yet'), 'the empty list');
  await click(button(/New Budget/), 'New Budget');
  const modal = await until(() => dialogWith('Budget Name'), 'the New Budget window');
  await setValue($('#budgetName'), 'FY2027 Plan', 'Budget Name');
  await setValue($('#fiscalYear'), '2027', 'Fiscal Year');
  await click(button('Create Budget', modal), 'Create Budget');
  await until(() => posts(calls, '/api/budgets').length === 1, 'the new budget sent');
  equal(
    JSON.stringify(bodyOf(posts(calls, '/api/budgets')[0])),
    JSON.stringify({ name: 'FY2027 Plan', fiscalYear: 2027, kind: 'profit_loss', isForecast: false }),
    'a profit and loss budget for 2027',
  );
  const cell = await until(() => $<HTMLInputElement>('input[aria-label="Rent Jan"]'), 'the grid opened on the new budget');
  check($('input[aria-label="Sales Jan"]'), 'income accounts are in the grid');
  check(!$('input[aria-label="Checking Jan"]'), 'a balance sheet account is not in a profit and loss budget');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(cell, '1500');
  cell.dispatchEvent(new FocusEvent('blur'));
  cell.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  await until(() => calls.some((c) => c.method === 'PATCH'), 'the amount saved when leaving the cell');
  const saved = calls.find((c) => c.method === 'PATCH')!;
  equal(JSON.stringify(saved.body), JSON.stringify({ accountId: RENT, month: 1, amount: '1500', customerId: null, classId: null }), 'Rent for January, whole company');

  // After saving, the page reads the budget again (and drops any report already loaded).
  await until(() => calls.filter((c) => c.method === 'GET' && c.path === `/api/budgets/${BUDGET}`).length === 2, 'the budget read again');
  await settle();
  await click(button('Budget vs Actual'), 'Budget vs Actual');
  await until(() => textOf().includes('$1,234.56'), 'the actual amount beside the budget');
  check(textOf().includes('$1,500.00'), 'the budget amount');

  await click(button('Delete'), 'Delete');
  await click(button('Yes, Delete', await until(() => dialogWith('Delete Budget'), 'the delete confirmation')), 'Yes, Delete');
  await until(() => textOf().includes('"FY2027 Plan" deleted'), 'the budget deleted');
  check(calls.some((c) => c.method === 'DELETE' && c.path === `/api/budgets/${BUDGET}`), 'the delete was sent');
});

// ---------------------------------------------------------------------------
// Currencies: FX Adjustment (F57-08)
// ---------------------------------------------------------------------------

domTest('FX Adjustment offers no A/R, A/P or non-posting account and points to Home Currency Adjustment', async () => {
  const AR = { id: id(21), code: '1200', name: 'Accounts Receivable', type: 'asset', subtype: 'accounts_receivable' };
  const CHECKING = { id: id(22), code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' };
  const EUR_BANK = { id: id(23), code: '1010', name: 'Euro Checking', type: 'asset', subtype: 'checking' };
  const AP = { id: id(24), code: '2000', name: 'Accounts Payable', type: 'liability', subtype: 'accounts_payable' };
  const ESTIMATES = { id: id(25), code: '9000', name: 'Estimates', type: 'asset', subtype: 'non_posting' };
  const calls = stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/currencies': [
      { id: 'c1', code: 'USD', name: 'US Dollar', rateToBase: '1', isBase: true, updatedAt: '2026-12-01T00:00:00Z' },
      { id: 'c2', code: 'EUR', name: 'Euro', rateToBase: '1.08', isBase: false, updatedAt: '2026-12-01T00:00:00Z' },
    ],
    'GET /api/accounts': [AR, CHECKING, EUR_BANK, AP, ESTIMATES],
    'GET /api/currencies/home-currency-adjustment': [],
    'POST /api/currencies/fx-adjustment': { entryId: id(26) },
  });
  await mount(
    <>
      <Toaster />
      <CurrenciesPage />
    </>,
  );
  await until(() => textOf().includes('Euro'), 'the currency list');
  await click(button('FX Adjustment'), 'FX Adjustment');
  const modal = await until(() => dialogWith('Record FX Adjustment'), 'the FX Adjustment window');
  const select = await until(() => ($('#fx-account') as HTMLSelectElement | null)?.options.length ? $('#fx-account') as HTMLSelectElement : null, 'the account list');
  const offered = Array.from(select.options, (o) => o.value);
  equal(JSON.stringify(offered), JSON.stringify([CHECKING.id, EUR_BANK.id]), 'only accounts an FX adjustment can post to');
  await until(() => select.value === CHECKING.id, 'it opens on the first account it can post to');
  check(!/A\/R/.test(($('#fx-memo') as HTMLInputElement).placeholder), 'the memo example is not an A/R revaluation');
  check(textOf(modal).includes('use Home Currency Adjustment instead'), 'it points to Home Currency Adjustment for A/R and A/P');
  await setValue($('#fx-amount'), '150', 'Amount');
  await click(button('Post Entry', modal), 'Post Entry');
  await until(() => posts(calls, '/api/currencies/fx-adjustment').length === 1, 'the adjustment sent');
  equal(bodyOf(posts(calls, '/api/currencies/fx-adjustment')[0]).accountId, CHECKING.id, 'posted to the bank account, not A/R');
  await until(() => textOf().includes('FX adjustment posted.'), 'the confirmation');
});

// ---------------------------------------------------------------------------
// Try it on a copy (F20-12)
// ---------------------------------------------------------------------------

const SANDBOX_STATUS = { active: false, kind: null, sourceName: 'Real Co', createdAt: null, trainingName: null, realFileFound: true, leftovers: [] };

domTest('Try it on a copy names no bank feed among what is switched off', async () => {
  stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/sandbox/status': { active: false, kind: null, text: null },
    'GET /api/sandbox': SANDBOX_STATUS,
  });
  await mount(<SandboxPage />);
  await until(() => textOf().includes('Turned off in the sandbox'), 'the list of what is switched off');
  const off = $$('ul').find((u) => textOf(u).includes('Scheduled reports'));
  check(off, 'the list');
  check(textOf(off).includes('Sending email'), 'email is listed');
  check(!/bank.?feed/i.test(textOf()), 'no bank feed is named');

  stubFetch({
    'GET /api/preferences': PREFS,
    'GET /api/sandbox/status': { active: true, kind: 'training', text: 'TRAINING FILE' },
    'GET /api/sandbox': { ...SANDBOX_STATUS, active: true, kind: 'training', trainingName: 'Practice' },
  });
  await mount(<SandboxPage />);
  await until(() => textOf().includes('This is a training file'), 'the training file page');
  check(textOf().includes('emails, scheduled reports and automatic backups stay off'), 'what stays off');
  check(!/bank.?feed/i.test(textOf()), 'no bank feed is named');
});

runDomTests();
