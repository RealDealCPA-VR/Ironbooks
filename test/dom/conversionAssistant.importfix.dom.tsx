// The Conversion Assistant screen (app/qb-import/ConversionAssistant.tsx): regression tests of the
// 1.8.13 import fixes (_vr_tmp/IMPORT-FIX-PLAN.md, items 11, 12 and 2), in a real browser window
// (test/conversionAssistant.importfix.dom.test.ts) against a stubbed /api/conversion.
//
//   11  a rehearsal or a plan that comes back after the files changed is not shown as current;
//       while a rehearsal runs the files and choices cannot be changed; two drops both stay;
//   12  adding a lists file forgets the accounts chosen from the company's chart, and an answer
//       the server asks about again is forgotten too;
//   2   entries dated after the Trial Balance date show as warnings and on the report card.
//
// Review round 2 and Phase 6: a card with later entries does not say "to the penny" (the screen
// and the list of saved conversions), an older card still shows; a choice made while a lists
// file's plan is on its way is forgotten, an IIF without a chart leaves the choices alone; a file
// the server will not read can be removed; the list at the top of the page is read again after
// Convert.
import * as React from 'react';
import { AfterConversion } from '@/app/qb-import/AfterConversion';
import { ConversionAssistant } from '@/app/qb-import/ConversionAssistant';
import { ReportCardView } from '@/app/qb-import/ReportCardView';
import ConversionReportCardPage from '@/app/reports/conversion-report-card/page';
import { chooseSelectValue } from '@/lib/selectSearch';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, sleep, stubFetch, textOf, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RENT = id(1);

const file = (name: string, kind: string, label: string) => ({ name, kind, label, dates: { asOf: '2025-12-31' }, basis: 'accrual', count: 3, problems: [] });

function plan(names: string[]) {
  const files = names.map((n) =>
    n.startsWith('Trial')
      ? file(n, 'trial-balance', 'Trial Balance as of Dec 31, 2025')
      : n.startsWith('Open')
        ? file(n, 'open-invoices', 'Open Invoices as of Dec 31, 2025')
        : n.startsWith('Unpaid')
          ? file(n, 'unpaid-bills', 'Unpaid Bills as of Dec 31, 2025')
          : n.startsWith('Customers')
            ? // An IIF of customers alone: a lists file, but it brings no chart of accounts.
              { ...file(n, 'iif-lists', 'QuickBooks lists: customers'), iifSections: ['CUST'] }
            : { ...file(n, 'iif-lists', 'Lists (chart of accounts, customers, vendors, items)'), iifSections: ['ACCNT', 'CUST', 'VEND', 'INVITEM'] },
  );
  return { path: 'start-fresh', files, steps: [], balancesAsOf: '2025-12-31', problems: [], notes: [] };
}

const steps = [{ key: 'opening', label: 'Opening balances from the Trial Balance', file: 'Trial Balance.csv', summary: '12 account balances as of 2025-12-31' }];

const sub = (side: 'ar' | 'ap') => ({
  side,
  title: side === 'ar' ? 'Accounts receivable' : 'Accounts payable',
  reportName: side === 'ar' ? 'Open Invoices' : 'Unpaid Bills',
  quickbooksTrialBalance: '0.00',
  quickbooksReport: '0.00',
  ironbooksAccount: '0.00',
  ironbooksDocuments: '0.00',
  ties: true,
  note: null,
});

const LATER =
  '10100 Checking has 1 entry dated after the Trial Balance date (2025-12-31), the first on 2026-01-05: a net debit of 5000.00. It is left as it is. If it repeats a balance the Trial Balance already includes, that balance is counted twice.';

function card(later = false) {
  const checking = { label: '10100 · Checking', account: '10100 Checking', quickbooks: '500.00', ironbooks: '500.00', difference: '0.00' };
  return {
    version: 1,
    asOf: '2025-12-31',
    matches: true,
    differences: [],
    trialBalance: { lines: [checking], quickbooksDebits: '500.00', quickbooksCredits: '500.00', ironbooksDebits: '500.00', ironbooksCredits: '500.00', differences: 0 },
    banks: [checking],
    receivables: sub('ar'),
    payables: sub('ap'),
    counts: { accounts: 12, customers: 4, vendors: 0, items: 0, employees: 0, openInvoices: 0, openBills: 0 },
    skipped: [],
    later: later ? [{ account: '10100 Checking', entries: 1, firstDate: '2026-01-05', amount: '5000.00', message: LATER }] : [],
  };
}

const QUESTIONS = {
  unmatched: [{ key: 'office rent', label: 'Office Rent', balance: '900.00' }],
  accounts: [
    { ref: 'code:10100', code: '10100', name: 'Checking' },
    { ref: 'code:6400', code: '6400', name: 'Rent' },
  ],
};
const asks = () =>
  reply(400, {
    error: '1 Trial Balance line has no matching account in the chart of accounts. Choose an account for it, then rehearse again. Nothing was saved.',
    code: 'VALIDATION',
    details: { questions: QUESTIONS },
  });

interface Sent {
  action: string;
  files: string[];
  accounts: Record<string, string>;
}
/** Every POST /api/conversion, in the order it was made. */
let sent: Sent[] = [];

interface StubOptions {
  /** How long a rehearsal takes to answer. */
  rehearseMs?: number;
  /** How long the plan of exactly these files takes to answer. */
  slowPlan?: { files: string[]; ms: number };
  /** The opening preview's warnings (entries after the Trial Balance date). */
  warnings?: string[];
  /** The report card lists entries after the conversion date. */
  later?: boolean;
  /** A code the server no longer has an account for: it asks about the line again. */
  goneCode?: string;
  /** A file the server will not read at all (an empty one): every request that has it is refused. */
  rejects?: string;
  /** The company has no conversion until Convert is clicked: then "what is left" exists. */
  checklistAfterRun?: boolean;
}

const EMPTY = (name: string) => `"${name}" is empty. Remove it, then export it from QuickBooks again.`;

/** What is left after converting, as GET /api/conversion?checklist=1 answers it. */
function checklist(ticked: ReadonlySet<string>) {
  const step = (key: string, title: string, how: 'auto' | 'manual', done: boolean) => ({ key, title, detail: `${title}: how to do it.`, href: `/${key}`, linkLabel: title, how, done });
  const list = [step('sign', 'Sign the conversion report card', 'auto', false), step('sales-tax', 'Check sales tax', 'manual', ticked.has('sales-tax'))];
  return { runId: id(77), balancesAsOf: '2025-12-31', startsOn: '2026-01-01', convertedAt: '2026-01-02T15:00:00.000Z', steps: list, done: list.filter((x) => x.done).length, total: list.length };
}

function stub(opts: StubOptions = {}) {
  sent = [];
  const ticked = new Set<string>();
  return stubFetch({
    'GET /api/accounts': [{ id: RENT, code: '6400', name: 'Rent' }],
    'GET /api/conversion': () => ({ checklist: opts.checklistAfterRun && sent.some((s) => s.action === 'run') ? checklist(ticked) : null }),
    'POST /api/conversion': async (call: FetchCall) => {
      const b = call.body as { action: string; files: Array<{ name: string }>; accounts?: Record<string, string>; key?: string; done?: boolean };
      if (b.action === 'checklist') {
        if (b.done) ticked.add(b.key!);
        else ticked.delete(b.key!);
        return { checklist: checklist(ticked) };
      }
      const names = b.files.map((f) => f.name);
      sent.push({ action: b.action, files: names, accounts: b.accounts ?? {} });
      if (opts.rejects && names.includes(opts.rejects)) return reply(400, { error: EMPTY(opts.rejects), code: 'VALIDATION' });
      if (b.action === 'plan') {
        if (opts.slowPlan && JSON.stringify(names) === JSON.stringify(opts.slowPlan.files)) await sleep(opts.slowPlan.ms);
        return plan(names);
      }
      if (b.action === 'opening') {
        const chosen = b.accounts?.['office rent'];
        return {
          asOf: '2025-12-31',
          lines: [
            { key: 'checking', label: '10100 · Checking', balance: '500.00', account: { id: id(9), code: '10100', name: 'Checking' }, reason: 'same number and name', current: '0.00', post: '500.00' },
            {
              key: 'office rent',
              label: 'Office Rent',
              balance: '900.00',
              account: chosen ? { id: RENT, code: '6400', name: 'Rent' } : null,
              reason: chosen ? 'your choice' : null,
              current: '0.00',
              post: '0.00',
            },
          ],
          unmatched: chosen ? 0 : 1,
          totals: { debits: '1400.00', credits: '1400.00', balanced: true },
          toPost: 1,
          problems: [],
          warnings: opts.warnings ?? [],
          later: [],
        };
      }
      if (b.action === 'rehearse' && opts.rehearseMs) await sleep(opts.rehearseMs);
      if (names.some((n) => n.startsWith('Lists'))) {
        // With a lists file the chart is the file's: an account of the company's chart (an id) is
        // not in it. 1.8.12's server answered such a choice with this error.
        const chosen = b.accounts?.['office rent'];
        if (chosen && !chosen.startsWith('code:')) {
          return reply(400, { error: '"Office Rent" is mapped to an account that doesn\'t exist.', code: 'VALIDATION' });
        }
        if (!chosen || chosen === `code:${opts.goneCode}`) return asks();
      }
      return { plan: plan(names), rehearsal: b.action === 'rehearse', steps, card: card(opts.later), runId: b.action === 'run' ? id(77) : null };
    },
  });
}

const dropEvent = (names: string[]) => {
  const dt = new DataTransfer();
  for (const n of names) dt.items.add(new File(['x'], n, { type: 'text/csv' }));
  return new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
};

async function drop(names: string[]) {
  const zone = $('[data-testid="conversion-drop"]');
  check(zone, 'the drop zone');
  zone.dispatchEvent(dropEvent(names));
  await settle(80);
}

const listed = () => textOf($('[aria-label="Files"]'));
const removeButton = (name: string) => {
  const li = $$('[aria-label="Files"] li').find((x) => textOf(x).includes(`(${name})`));
  return li ? button('Remove', li) : null;
};

/** Trial Balance and Open Invoices dropped, the unmatched line answered: ready to rehearse. */
async function readyToRehearse() {
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv', 'Open Invoices.csv']);
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the unmatched line');
  chooseSelectValue(select, RENT);
  await settle();
  check(!button('Rehearse')?.disabled, 'Rehearse is ready');
}

domTest('Item 11: a rehearsal is never shown for files that are no longer the ones on screen', async () => {
  stub({ rehearseMs: 500 });
  await readyToRehearse();
  await click(button('Rehearse'), 'Rehearse');
  // While it runs, the person tries to take a file out.
  await click(removeButton('Open Invoices.csv'), 'Remove on Open Invoices');
  await sleep(900);
  const shown = !!$('[data-testid="conversion-rehearsal"]');
  const stillListed = listed().includes('Open Invoices.csv');
  check(!shown || stillListed, 'a rehearsal made with Open Invoices.csv is shown as current although that file was removed');
  // Convert is only on when the rehearsal on screen is the rehearsal of these files.
  check(shown === !button('Convert')?.disabled, 'Convert follows the rehearsal that is shown');
  const rehearsed = sent.find((s) => s.action === 'rehearse');
  equal(JSON.stringify(rehearsed?.files), JSON.stringify(['Trial Balance.csv', 'Open Invoices.csv']), 'what was rehearsed');
  check(shown && stillListed, 'the rehearsal of the two files is shown, and both are still listed');
});

domTest('Item 11: while a rehearsal runs, the drop zone, Remove and the account choices are off', async () => {
  stub({ rehearseMs: 500 });
  await readyToRehearse();
  const before = sent.length;
  await click(button('Rehearse'), 'Rehearse');
  check(button('Rehearsing…'), 'the rehearsal is running');
  check(removeButton('Open Invoices.csv')?.disabled, 'Remove is off');
  check(button('Choose files')?.disabled, 'Choose files is off');
  check($<HTMLSelectElement>('[aria-label="Account for Office Rent"]')?.disabled, 'the account choice is off');
  equal($('[data-testid="conversion-drop"]')?.getAttribute('aria-disabled'), 'true', 'the drop zone says it is off');
  await drop(['Unpaid Bills.csv']);
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result', 3000);
  check(!listed().includes('Unpaid Bills.csv'), 'a file dropped during the rehearsal is not taken');
  equal(JSON.stringify(sent.slice(before).map((s) => s.action)), JSON.stringify(['rehearse']), 'nothing else was asked of the server');
  // Afterwards everything is on again.
  check(!removeButton('Open Invoices.csv')?.disabled, 'Remove is on again');
  check(!button('Convert')?.disabled, 'Convert is ready');
});

domTest('Item 11: a plan that comes back late does not replace the plan of the files now held', async () => {
  // The plan of the first drop alone is slow; the plan of both files answers at once.
  stub({ slowPlan: { files: ['Trial Balance.csv'], ms: 500 } });
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv']);
  await drop(['Open Invoices.csv']);
  await until(() => listed().includes('Open Invoices.csv') || null, 'the plan of both files');
  await sleep(800);
  check(listed().includes('Open Invoices.csv'), 'the late plan of the first file alone replaced the plan of both files');
  equal($$('[aria-label="received"]').length, 2, 'both checklist lines stay ticked');
});

domTest('Item 11: two drops at the same moment both stay', async () => {
  stub();
  await mount(<ConversionAssistant />);
  const zone = $('[data-testid="conversion-drop"]');
  check(zone, 'the drop zone');
  // The second drop arrives while the first file is still being read.
  zone.dispatchEvent(dropEvent(['Trial Balance.csv']));
  zone.dispatchEvent(dropEvent(['Open Invoices.csv']));
  await until(() => listed().includes('Trial Balance.csv') || listed().includes('Open Invoices.csv') || null, 'the files to be recognised');
  await settle(300);
  check(listed().includes('Trial Balance.csv') && listed().includes('Open Invoices.csv'), `one of the two drops was lost (listed: ${listed()})`);
  const last = sent.filter((s) => s.action === 'plan').pop();
  equal(JSON.stringify([...(last?.files ?? [])].sort()), JSON.stringify(['Open Invoices.csv', 'Trial Balance.csv']), 'the plan is of both files');
});

domTest('Item 12: adding a lists file forgets the accounts chosen from the company chart; the rehearsal asks again', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv']);
  const first = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the unmatched line');
  // Chosen from the company's chart, by id.
  chooseSelectValue(first, RENT);
  await settle();
  // Now the lists file arrives: the chart is the file's, and that account may not be in it.
  await drop(['Lists.IIF']);
  await until(() => listed().includes('Lists.IIF') || null, 'the lists file');
  await settle(150);
  check(!$('[data-testid="conversion-questions"]'), 'nothing to ask yet: the chart is in the lists file');
  await click(button('Rehearse'), 'Rehearse');
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the question, asked again');
  check(!$('[role="alert"]'), `a question, not an error (${textOf($('[role="alert"]'))})`);
  equal(JSON.stringify(sent.filter((s) => s.action === 'rehearse').map((s) => s.accounts)), JSON.stringify([{}]), 'the choice made from the company chart was not sent');
  equal(select.value, '', 'no account is chosen');
  check(button('Rehearse')?.disabled, 'Rehearse waits for the account');
  chooseSelectValue(select, 'code:6400');
  await settle();
  await click(button('Rehearse'), 'Rehearse again');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
});

domTest('Item 12: an answer the server asks about again is forgotten, so Rehearse waits for a new one', async () => {
  // The account numbered 10100 is not in the chart any more (the files changed on the server side).
  stub({ goneCode: '10100' });
  await mount(<ConversionAssistant />);
  await drop(['Lists.IIF', 'Trial Balance.csv']);
  await until(() => listed().includes('Lists.IIF') || null, 'the files');
  await click(button('Rehearse'), 'Rehearse');
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the question');
  chooseSelectValue(select, 'code:10100');
  await settle();
  await click(button('Rehearse'), 'Rehearse with 10100');
  await settle(150);
  equal(sent.filter((s) => s.action === 'rehearse').length, 2, 'it was rehearsed with the answer');
  check(!$('[data-testid="conversion-rehearsal"]'), 'the line was asked about again');
  equal($<HTMLSelectElement>('[aria-label="Account for Office Rent"]')?.value, '', 'the answer that could not be used is gone');
  check(button('Rehearse')?.disabled, 'Rehearse waits for a new answer instead of sending the same one again');
});

domTest('Item 2: entries dated after the Trial Balance date show as warnings, and on the report card', async () => {
  stub({ warnings: [LATER], later: true });
  await readyToRehearse();
  check(textOf($('[aria-label="Warnings"]')).includes('10100 Checking has 1 entry dated after the Trial Balance date'), 'the warning shows with the files');
  await click(button('Rehearse'), 'Rehearse');
  const rehearsal = await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  const later = $('[data-testid="conversion-later"]', rehearsal);
  check(later, 'the report card lists the entries after the conversion date');
  // The verdict says what it did not compare, and does not say "to the penny" (round 2).
  const verdict = textOf($('[data-testid="conversion-report-card"] [role="status"]', rehearsal));
  check(verdict.includes('Ironbooks would match QuickBooks as of 2025-12-31. One account has later entries that are not compared.'), `the verdict (${verdict})`);
  check(!verdict.includes('to the penny'), 'a card with later entries does not say "to the penny"');
  check(textOf(later).includes('Dated after 2025-12-31, not compared:'), 'the list is headed');
  check(textOf(later).includes('a net debit of 5000.00'), 'the account, the amount and the date');
  // It is a warning, not a stop.
  check(!button('Convert')?.disabled, 'Convert is ready');
});

// ---- Review round 2 ----

domTest('Round 2: the list of saved conversions marks one whose later entries were not compared', async () => {
  const run = (n: number, matches: boolean, laterAccounts: number) => ({
    id: id(n),
    path: 'start-fresh',
    balancesAsOf: '2025-12-31',
    matches,
    laterAccounts,
    createdAt: `2026-01-0${n}T15:00:00.000Z`,
    signedOffName: null,
    signedOffAt: null,
  });
  // One as an older server answered it, before the count existed.
  const { laterAccounts: _none, ...old } = run(1, true, 0);
  const runs = [run(4, true, 1), run(3, true, 0), run(2, false, 0), old];
  stubFetch({
    'GET /api/conversion': (call: FetchCall) => (call.path.includes('id=') ? { ...runs[0], files: [], steps, card: card(true) } : { runs }),
  });
  await mount(<ConversionReportCardPage />);
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Conversion"]'), 'the list of conversions');
  const marks = Array.from(select.options).map((o) => /\(([^)]*)\)$/.exec(o.textContent ?? '')?.[1] ?? '');
  equal(JSON.stringify(marks), JSON.stringify(['later entries not compared', '', 'differences', '']), 'how each conversion is marked');
  // The latest one is shown: its verdict is the screen's.
  const verdict = await until(() => textOf($('[data-testid="conversion-report-card"] [role="status"]')) || null, 'the card');
  check(verdict.includes('Ironbooks matches QuickBooks as of 2025-12-31. One account has later entries that are not compared.'), `the verdict (${verdict})`);
  check(!verdict.includes('to the penny'), 'not "to the penny"');
});

domTest('Round 2: a report card saved before later entries were listed still shows, with its verdict', async () => {
  const { later: _none, ...oldCard } = card();
  await mount(<ReportCardView card={oldCard as never} />);
  const verdict = textOf($('[data-testid="conversion-report-card"] [role="status"]'));
  check(verdict.includes('Ironbooks matches QuickBooks to the penny as of 2025-12-31.'), `the verdict (${verdict})`);
  check(!$('[data-testid="conversion-later"]'), 'no list of later entries');
});

domTest('Round 2: an account chosen while the plan of a lists file is on its way is forgotten too', async () => {
  stub({ slowPlan: { files: ['Trial Balance.csv', 'Lists.IIF'], ms: 500 } });
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv']);
  await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the unmatched line');
  await drop(['Lists.IIF']);
  // The plan of both files is still on its way: the person chooses from the company's chart.
  const select = $<HTMLSelectElement>('[aria-label="Account for Office Rent"]');
  check(select, 'the line can still be answered while the files are read');
  equal(sent.filter((s) => s.action === 'plan').length, 2, 'the plan of both files was asked for');
  chooseSelectValue(select, RENT);
  await sleep(900);
  check(!$('[data-testid="conversion-questions"]'), 'nothing to ask yet: the chart is in the lists file');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the question, asked by the rehearsal');
  check(!$('[role="alert"]'), `a question, not an error (${textOf($('[role="alert"]'))})`);
  equal(JSON.stringify(sent.filter((s) => s.action === 'rehearse').map((s) => s.accounts)), JSON.stringify([{}]), 'the choice made from the company chart was not sent');
});

domTest('Round 2: an IIF with no chart of accounts (customers alone) leaves the chosen accounts alone', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv']);
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the unmatched line');
  chooseSelectValue(select, RENT);
  await settle();
  // The chart is still the company's: the account chosen from it stands.
  await drop(['Customers.IIF']);
  await until(() => textOf($('[aria-label="Files"]')).includes('QuickBooks lists: customers') || null, 'the customers file');
  await settle(150);
  check(!button('Rehearse')?.disabled, 'Rehearse is ready: the line has its account');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  equal(JSON.stringify(sent.filter((s) => s.action === 'rehearse').map((s) => s.accounts)), JSON.stringify([{ 'office rent': RENT }]), 'the choice goes with the rehearsal');
  // The Trial Balance is still matched against the company's chart, with the choice.
  equal(JSON.stringify(sent.filter((s) => s.action === 'opening').pop()), JSON.stringify({ action: 'opening', files: ['Trial Balance.csv', 'Customers.IIF'], accounts: { 'office rent': RENT } }), 'the preview of both files');
});

domTest('Round 2: a file the server will not read can be removed, and the next drop works', async () => {
  stub({ rejects: 'Empty.csv' });
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv']);
  await until(() => listed().includes('Trial Balance as of Dec 31, 2025') || null, 'the Trial Balance');
  await drop(['Empty.csv']);
  const alert = await until(() => $('[role="alert"]'), 'why the file was not read');
  equal(textOf(alert), EMPTY('Empty.csv'), 'the reason');
  check(button('Rehearse')?.disabled, 'nothing can run with a file that was not read');
  const held = $$('[aria-label="Files"] li').find((x) => textOf(x).includes('Empty.csv'));
  check(held, 'the file that was not read is listed');
  // 1.8.12 listed only the files of the last plan that worked: this one could not be removed, and
  // every drop after it failed the same way.
  await click(button('Remove', held), 'Remove on the file that was not read');
  await until(() => (!$('[role="alert"]') && !listed().includes('Empty.csv')) || null, 'the file and the error to go');
  await drop(['Open Invoices.csv']);
  await until(() => listed().includes('Open Invoices as of Dec 31, 2025') || null, 'the next file');
  check(!$('[role="alert"]'), `no error (${textOf($('[role="alert"]'))})`);
  equal(JSON.stringify(sent.filter((s) => s.action === 'plan').pop()?.files), JSON.stringify(['Trial Balance.csv', 'Open Invoices.csv']), 'the plan is of the two good files');
});

domTest('Round 2: after Convert the list at the top of the page is read again, and the two lists stay in step', async () => {
  stub({ checklistAfterRun: true });
  // As on Migrate from QuickBooks: the list of the latest conversion above the assistant.
  await mount(
    <>
      <AfterConversion card />
      <ConversionAssistant />
    </>,
  );
  await drop(['Trial Balance.csv', 'Open Invoices.csv']);
  const select = await until(() => $<HTMLSelectElement>('[aria-label="Account for Office Rent"]'), 'the unmatched line');
  chooseSelectValue(select, RENT);
  await settle();
  check(!$('[data-testid="after-conversion"]'), 'a company that was never converted has no list');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  await click(button('Convert'), 'Convert');
  const done = await until(() => $('[data-testid="conversion-done"]'), 'the result');
  const lists = await until(() => ($$('[data-testid="after-conversion"]').length === 2 ? $$('[data-testid="after-conversion"]') : null), 'the list at the top as well as the one under the result');
  check(!done.contains(lists[0]) && done.contains(lists[1]), 'one at the top of the page, one under the result');
  check(textOf(lists[0]).includes('(0 of 2 done)'), 'the list at the top is of this conversion');
  // Ticked at the top: the one under the result follows.
  await click($('[aria-label="Done: Check sales tax"]', lists[0]), 'the sales tax box at the top');
  await until(() => $$('[data-testid="after-conversion"]').every((l) => textOf(l).includes('(1 of 2 done)')) || null, 'both lists to show the tick');
});

void runDomTests();
