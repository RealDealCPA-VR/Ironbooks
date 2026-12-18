// The Conversion Assistant screen (app/qb-import/ConversionAssistant.tsx) in a real browser window
// (test/conversionAssistant.dom.test.ts), against a stubbed /api/conversion: dropped files are
// recognised and tick the checklist, a file with a problem says so, an unmatched Trial Balance
// line needs an account, Convert waits for a rehearsal, and Convert shows the result. Rehearse and
// Convert both end with the report card (Ironbooks against QuickBooks); the saved card opens under
// Reports (app/reports/conversion-report-card/page.tsx), where the reviewer signs it off.
import * as React from 'react';
import { ConversionAssistant } from '@/app/qb-import/ConversionAssistant';
import ConversionReportCardPage from '@/app/reports/conversion-report-card/page';
import { AfterConversion } from '@/app/qb-import/AfterConversion';
import { chooseSelectValue } from '@/lib/selectSearch';
import { $, $$, button, check, click, domTest, equal, focus, mount, reply, runDomTests, settle, stubFetch, textOf, typeText, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RENT = id(1);

const file = (name: string, kind: string, label: string, problems: string[] = []) => ({
  name,
  kind,
  label,
  dates: { asOf: '2025-12-31' },
  basis: 'accrual',
  count: 3,
  problems,
});

function plan(names: string[]) {
  const files = names.map((n) =>
    n.startsWith('Trial')
      ? file(n, 'trial-balance', 'Trial Balance as of Dec 31, 2025')
      : n.startsWith('Open')
        ? file(n, 'open-invoices', 'Open Invoices as of Dec 31, 2025')
        : n.startsWith('Lists')
          ? // As the server answers for an IIF: its sections (ACCNT = it brings the chart of accounts).
            { ...file(n, 'iif-lists', 'Lists (chart of accounts, customers, vendors, items)'), iifSections: ['ACCNT', 'CUST', 'VEND', 'INVITEM'] }
          : n.endsWith('.xls')
            ? // A file the server cannot read: it stays a problem.
              { ...file(n, 'unknown', 'Not recognised', ['This is an old-style Excel .xls file. In Excel choose File → Save As → Excel Workbook (.xlsx).']), unreadable: true }
            : // A file the server reads and does not use: left out, with the reason in the notes.
              { ...file(n, 'unknown', 'Not recognised'), notUsed: true },
  );
  const problems = files.flatMap((f) => f.problems.map((p) => `${f.name}: ${p}`));
  const leftOut = files.filter((f) => 'notUsed' in f).map((f) => `${f.name} is left out. This file is not one of the QuickBooks reports the conversion uses.`);
  return {
    path: 'start-fresh',
    files,
    steps: [],
    balancesAsOf: '2025-12-31',
    problems,
    notes: [...leftOut, 'No Unpaid Bills report: any A/P balance comes in as one total, without the bills behind it.'],
  };
}

const steps = [
  { key: 'opening', label: 'Opening balances from the Trial Balance', file: 'Trial Balance.csv', summary: '12 account balances as of 2025-12-31' },
  { key: 'open-invoices', label: 'Open invoices', file: 'Open Invoices.csv', summary: '4 invoices' },
];

const RUN = id(77);

const sub = (side: 'ar' | 'ap', amount: string) => ({
  side,
  title: side === 'ar' ? 'Accounts receivable' : 'Accounts payable',
  reportName: side === 'ar' ? 'Open Invoices' : 'Unpaid Bills',
  quickbooksTrialBalance: amount,
  quickbooksReport: amount,
  ironbooksAccount: amount,
  ironbooksDocuments: amount,
  ties: true,
  note: null,
});

/** A report card: every check ties, or (different) the checking account is 25.00 short. */
function card(different = false) {
  const checking = {
    label: '10100 · Checking',
    account: '10100 Checking',
    quickbooks: '500.00',
    ironbooks: different ? '475.00' : '500.00',
    difference: different ? '-25.00' : '0.00',
  };
  const rent = { label: 'Office Rent', account: '6400 Rent', quickbooks: '900.00', ironbooks: '900.00', difference: '0.00' };
  return {
    version: 1,
    asOf: '2025-12-31',
    matches: !different,
    differences: different ? ['10100 · Checking: QuickBooks 500.00, Ironbooks 475.00 (10100 Checking), a difference of -25.00.'] : [],
    trialBalance: {
      lines: [checking, rent],
      quickbooksDebits: '1400.00',
      quickbooksCredits: '1400.00',
      ironbooksDebits: different ? '1375.00' : '1400.00',
      ironbooksCredits: '1400.00',
      differences: different ? 1 : 0,
    },
    banks: [checking],
    receivables: sub('ar', '300.00'),
    payables: sub('ap', '0.00'),
    counts: { accounts: 12, customers: 4, vendors: 0, items: 0, employees: 0, openInvoices: 4, openBills: 0 },
    skipped: [],
  };
}

/** What is left after converting, as GET /api/conversion?checklist=1 answers it (app/qb-import/AfterConversion.tsx). */
function checklist(ticked: ReadonlySet<string> = new Set()) {
  const step = (key: string, title: string, href: string, linkLabel: string, how: 'auto' | 'manual', done: boolean) => ({
    key,
    title,
    detail: `${title}: how to do it.`,
    href,
    linkLabel,
    how,
    done,
  });
  const list = [
    step('sign', 'Sign the conversion report card', `/reports/conversion-report-card?id=${RUN}`, 'Open the report card', 'auto', true),
    step('sales-tax', 'Check sales tax', '/sales-tax-components', 'Sales tax items', 'manual', ticked.has('sales-tax')),
    step('bank', 'Bring in bank activity from Jan 1, 2026', '/bank-feeds', 'Bank Feeds', 'manual', ticked.has('bank')),
    step('closing-date', 'Set the closing date to Dec 31, 2025', '/month-end', 'Close the month', 'auto', false),
  ];
  return { runId: RUN, balancesAsOf: '2025-12-31', startsOn: '2026-01-01', convertedAt: '2026-01-02T15:00:00.000Z', steps: list, done: list.filter((x) => x.done).length, total: list.length };
}

let actions: string[] = [];
/** The `accounts` of each rehearse / run that went through. */
let sent: Array<Record<string, string>> = [];

function stub() {
  actions = [];
  sent = [];
  return stubFetch({
    'GET /api/accounts': [{ id: RENT, code: '6400', name: 'Rent' }],
    'GET /api/conversion': { checklist: checklist() },
    'POST /api/conversion': (call: FetchCall) => {
      const b = call.body as { action: string; files: Array<{ name: string }>; accounts?: Record<string, string> };
      actions.push(b.action);
      if (b.action === 'plan') return plan(b.files.map((f) => f.name));
      if (b.action === 'opening') {
        return {
          asOf: '2025-12-31',
          lines: [
            { key: 'checking', label: '10100 · Checking', balance: '500.00', account: { id: id(9), code: '10100', name: 'Checking' }, reason: 'same number and name', current: '0.00', post: '500.00' },
            { key: 'office rent', label: 'Office Rent', balance: '900.00', account: null, reason: null, current: '0.00', post: '0.00' },
          ],
          unmatched: 1,
          totals: { debits: '1400.00', credits: '1400.00', balanced: true },
          toPost: 1,
          problems: [],
        };
      }
      // With a lists file the chart is only known during the conversion: it stops to ask.
      if (b.files.some((f) => f.name.startsWith('Lists')) && !b.accounts?.['office rent']) {
        return reply(400, {
          error: '1 Trial Balance line has no matching account in the chart of accounts. Choose an account for it, then rehearse again. Nothing was saved.',
          code: 'VALIDATION',
          details: {
            questions: {
              unmatched: [{ key: 'office rent', label: 'Office Rent', balance: '900.00' }],
              accounts: [
                { ref: 'code:10100', code: '10100', name: 'Checking' },
                { ref: 'code:6400', code: '6400', name: 'Rent' },
              ],
            },
          },
        });
      }
      sent.push(b.accounts ?? {});
      return { plan: plan(b.files.map((f) => f.name)), rehearsal: b.action === 'rehearse', steps, card: card(), runId: b.action === 'run' ? RUN : null };
    },
  });
}

async function drop(names: string[]) {
  const dt = new DataTransfer();
  for (const n of names) dt.items.add(new File(['x'], n, { type: 'text/csv' }));
  const zone = $('[data-testid="conversion-drop"]');
  check(zone, 'the drop zone');
  for (const type of ['dragenter', 'dragover', 'drop']) {
    zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  }
  await settle(80);
}

domTest('Dropped files are recognised; an unmatched line needs an account; rehearse, then convert', async () => {
  stub();
  await mount(<ConversionAssistant />);
  check(button('Rehearse')?.disabled, 'Rehearse waits for files');
  await drop(['Trial Balance.csv', 'Open Invoices.csv']);
  await until(() => textOf().includes('Trial Balance as of Dec 31, 2025') || null, 'the files to be recognised');
  equal($$('[aria-label="received"]').length, 2, 'two checklist lines are ticked');
  check(textOf().includes('No Unpaid Bills report'), 'the note about the missing report shows');
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the unmatched line');
  check(button('Rehearse')?.disabled, 'Rehearse waits for the account');
  chooseSelectValue(select, RENT);
  await settle();
  check(!button('Rehearse')?.disabled, 'Rehearse is ready');
  check(button('Convert')?.disabled, 'Convert waits for a rehearsal');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  check(textOf().includes('12 account balances as of 2025-12-31'), 'what Convert would do');
  check(textOf().includes('Ironbooks would match QuickBooks to the penny as of 2025-12-31'), 'the rehearsal ends with the report card');
  check(textOf().includes('12 accounts, 4 customers'), 'the card counts what would be in the books');
  await click(button('Convert'), 'Convert');
  const done = await until(() => $('[data-testid="conversion-done"]'), 'the result');
  check(textOf(done).includes('Ironbooks matches QuickBooks to the penny as of 2025-12-31'), 'the result is the report card');
  equal($<HTMLAnchorElement>('a', done)?.getAttribute('href'), `/reports/conversion-report-card?id=${RUN}`, 'a link to the saved card');
  const left = await until(() => $('[data-testid="after-conversion"]', done), 'what is left after converting');
  check(textOf(left).includes("What's left after converting (1 of 4 done)"), 'the result ends with what is still to do');
  equal(JSON.stringify(actions), JSON.stringify(['plan', 'opening', 'rehearse', 'run']), 'plan, opening, rehearse, run');
});

domTest('With a lists file, a rehearsal that finds a line with no account asks for it, then goes through', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['Lists.IIF', 'Trial Balance.csv']);
  await until(() => textOf().includes('Trial Balance as of Dec 31, 2025') || null, 'the files to be recognised');
  check(!$('[data-testid="conversion-questions"]'), 'nothing to ask yet: the chart is in the lists file');
  check(!button('Rehearse')?.disabled, 'Rehearse is ready');
  await click(button('Rehearse'), 'Rehearse');
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the question');
  check(textOf($('[data-testid="conversion-questions"]')).includes('The rehearsal stopped here'), 'why it stopped');
  check(!$('[role="alert"]'), 'a question, not an error');
  check(!$('[data-testid="conversion-rehearsal"]'), 'no rehearsal result yet');
  equal(JSON.stringify(Array.from(select.options).map((o) => o.textContent)), JSON.stringify(['Choose an account…', '10100 Checking', '6400 Rent']), 'the chart from the lists file');
  check(button('Rehearse')?.disabled, 'Rehearse waits for the account');
  chooseSelectValue(select, 'code:6400');
  await settle();
  await click(button('Rehearse'), 'Rehearse again');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  await click(button('Convert'), 'Convert');
  await until(() => $('[data-testid="conversion-done"]'), 'the result');
  equal(JSON.stringify(actions), JSON.stringify(['plan', 'rehearse', 'rehearse', 'run']), 'plan, rehearse (asked), rehearse, run');
  equal(JSON.stringify(sent), JSON.stringify([{ 'office rent': 'code:6400' }, { 'office rent': 'code:6400' }]), 'the answer goes with the rehearsal and the run');
});

domTest('A file that is not a QuickBooks report is left out, with the reason, and does not block the conversion', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['Lists.IIF', 'Trial Balance.csv', 'notes.csv']);
  await until(() => textOf().includes('Not used') || null, 'the file left out');
  check(textOf().includes('notes.csv is left out. This file is not one of the QuickBooks reports'), 'the reason shows');
  check(!textOf().includes('Needs a new export'), 'it is not a problem');
  check(!button('Rehearse')?.disabled, 'the conversion can go on');
});

domTest('A file that cannot be read says so, and blocks the conversion', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['Lists.IIF', 'Trial Balance.csv', 'Unpaid Bills.xls']);
  await until(() => textOf().includes('Needs a new export') || null, 'the problem file');
  check(textOf().includes('old-style Excel .xls'), 'the reason shows');
  check(button('Rehearse')?.disabled, 'nothing can run while a file has a problem');
});

domTest("What's left after converting: steps Ironbooks sees tick themselves, the person ticks the rest", async () => {
  const ticked = new Set<string>();
  const calls = stubFetch({
    'GET /api/conversion': () => ({ checklist: checklist(ticked) }),
    'POST /api/conversion': (call: FetchCall) => {
      const b = call.body as { key: string; done: boolean };
      if (b.done) ticked.add(b.key);
      else ticked.clear();
      return { checklist: checklist(ticked) };
    },
  });
  await mount(<AfterConversion card />);
  const list = await until(() => $('[data-testid="after-conversion"]'), 'the list');
  check(textOf(list).includes("What's left after converting (1 of 4 done)"), 'how far along it is');
  equal(calls[0]?.path, '/api/conversion?checklist=1', 'the latest conversion is asked for');
  equal($$('li', list).length, 4, 'one line per step');
  check($('li[data-done] [aria-label="done"]', list), 'a signed report card shows as done, with no box to tick');
  check(textOf(list).includes('Ironbooks ticks this when it is done'), 'the closing date is for Ironbooks to tick');
  equal($<HTMLAnchorElement>('a[href="/bank-feeds"]', list)?.textContent, 'Bank Feeds', 'each step links to its screen');
  const box = $<HTMLInputElement>('[aria-label="Done: Check sales tax"]', list);
  check(box && !box.checked, 'sales tax has a box, not ticked');
  await click(box, 'the sales tax box');
  await until(() => textOf().includes('(2 of 4 done)') || null, 'the tick to be saved');
  const post = calls.find((c) => c.method === 'POST');
  equal(JSON.stringify(post?.body), JSON.stringify({ action: 'checklist', id: RUN, key: 'sales-tax', done: true }), 'what was sent');
  check($<HTMLInputElement>('[aria-label="Done: Check sales tax"]')?.checked, 'the box stays ticked');
  await click($('[aria-label="Done: Check sales tax"]'), 'the sales tax box again');
  await until(() => textOf().includes('(1 of 4 done)') || null, 'the tick to be taken back');
});

domTest('A company that was never converted has no list', async () => {
  stubFetch({ 'GET /api/conversion': { checklist: null } });
  await mount(<AfterConversion card />);
  await settle(120);
  check(!$('[data-testid="after-conversion"]'), 'nothing is shown');
});

domTest('The saved report card lists each difference, and the reviewer signs it off', async () => {
  let signedBy: string | null = null;
  const run = () => ({
    id: RUN,
    path: 'start-fresh',
    balancesAsOf: '2025-12-31',
    matches: false,
    createdAt: '2026-01-02T15:00:00.000Z',
    signedOffName: signedBy,
    signedOffAt: signedBy ? '2026-01-03T15:00:00.000Z' : null,
    files: [],
    steps,
    card: card(true),
  });
  const calls = stubFetch({
    'GET /api/conversion': (call: FetchCall) => (call.path.includes('id=') ? run() : { runs: [run()] }),
    'POST /api/conversion': (call: FetchCall) => {
      signedBy = (call.body as { name: string }).name;
      return run();
    },
  });
  await mount(<ConversionReportCardPage />);
  await until(() => $('[data-testid="conversion-report-card"]'), 'the card');
  check(textOf().includes('1 difference between Ironbooks and QuickBooks as of 2025-12-31'), 'the verdict');
  check(textOf().includes('a difference of -25.00'), 'the difference, in words');
  equal($$('[aria-label="Trial Balance, line by line"] tbody tr').length, 2, 'every Trial Balance line is printed');
  check($<HTMLAnchorElement>('a[download]')?.getAttribute('href')?.endsWith(`id=${RUN}&format=pdf`), 'the PDF link');
  check(button('Sign off')?.disabled, 'Sign off waits for a name');
  await focus($('[aria-label="Reviewed by"]'), 'the Reviewed by box');
  await typeText('Dana Reyes');
  await click(button('Sign off'), 'Sign off');
  await until(() => textOf($('[data-testid="conversion-sign-off"]')).includes('Reviewed by Dana Reyes') || null, 'the signed line');
  const post = calls.find((c) => c.method === 'POST');
  equal(JSON.stringify(post?.body), JSON.stringify({ action: 'sign-off', id: RUN, name: 'Dana Reyes' }), 'what was sent');
});

void runDomTests();
