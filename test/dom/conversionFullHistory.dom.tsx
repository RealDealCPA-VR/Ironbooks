// The Conversion Assistant's "How much history?" choice (app/qb-import/ConversionAssistant.tsx,
// gap audit F03-01 / F16-03 / F43-03), in a real browser window
// (test/conversionFullHistory.dom.test.ts), against a stubbed /api/conversion: Full history shows
// its own checklist (General Ledger and Trial Balance needed), every request carries the choice,
// nothing asks for Trial Balance accounts, and Rehearse then Convert end with the report card.
import * as React from 'react';
import { ConversionAssistant } from '@/app/qb-import/ConversionAssistant';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const RUN = '00000000-0000-4000-8000-000000000077';

const file = (name: string, kind: string, label: string, dates: Record<string, string>) => ({ name, kind, label, dates, basis: 'accrual', count: 3, problems: [] });

function plan(path: string, names: string[]) {
  const files = names.map((n) =>
    n.startsWith('General')
      ? file(n, 'general-ledger', 'General Ledger, Jan 1, 2025 to Dec 31, 2025', { start: '2025-01-01', end: '2025-12-31' })
      : n.startsWith('Trial')
        ? file(n, 'trial-balance', 'Trial Balance as of Dec 31, 2025', { asOf: '2025-12-31' })
        : file(n, 'open-invoices', 'Open Invoices as of Dec 31, 2025', { asOf: '2025-12-31' }),
  );
  const full = path === 'full-history';
  return {
    path,
    files: full ? files : files.map((f) => (f.kind === 'general-ledger' ? { ...f, notUsed: true } : f)),
    steps: [],
    balancesAsOf: '2025-12-31',
    problems: [],
    notes: full ? [] : ['General Ledger.csv: a General Ledger is not needed to start fresh (the Trial Balance brings the balances); it is left out. To bring every transaction instead, choose Full history.'],
  };
}

const steps = [
  { key: 'history', label: 'Every transaction from the General Ledger', file: 'General Ledger.csv', summary: '240 transactions from 2025-01-01 to 2025-12-31' },
  { key: 'open-invoices', label: 'Open invoices', file: 'Open Invoices.csv', summary: '4 invoices' },
];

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

const checking = { label: '10100 · Checking', account: '10100 Checking', quickbooks: '500.00', ironbooks: '500.00', difference: '0.00' };
const card = {
  version: 1,
  asOf: '2025-12-31',
  matches: true,
  differences: [],
  trialBalance: { lines: [checking], quickbooksDebits: '500.00', quickbooksCredits: '500.00', ironbooksDebits: '500.00', ironbooksCredits: '500.00', differences: 0 },
  banks: [checking],
  receivables: sub('ar', '300.00'),
  payables: sub('ap', '0.00'),
  counts: { accounts: 30, customers: 4, vendors: 2, items: 0, employees: 0, openInvoices: 4, openBills: 0 },
  skipped: [],
};

/** Each POST /api/conversion as [action, path]. */
let sent: Array<[string, string | undefined]> = [];

function stub() {
  sent = [];
  stubFetch({
    'GET /api/accounts': [],
    'GET /api/conversion': { checklist: null },
    'POST /api/conversion': (call: FetchCall) => {
      const b = call.body as { action: string; path?: string; files: Array<{ name: string }> };
      sent.push([b.action, b.path]);
      const p = plan(b.path ?? 'start-fresh', b.files.map((f) => f.name));
      if (b.action === 'plan') return p;
      if (b.action === 'opening') {
        return { asOf: '2025-12-31', lines: [], unmatched: 0, totals: { debits: '500.00', credits: '500.00', balanced: true }, toPost: 1, problems: [], warnings: [], later: [] };
      }
      return { plan: p, rehearsal: b.action === 'rehearse', steps, card, runId: b.action === 'run' ? RUN : null };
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

const radio = (value: string) => $<HTMLInputElement>(`input[name="conversion-path"][value="${value}"]`);

domTest('Full history: its own checklist, the choice goes with every request, rehearse, then convert', async () => {
  stub();
  await mount(<ConversionAssistant />);
  check(textOf().includes('How much history do you want to bring?'), 'the choice comes first');
  check(radio('start-fresh')?.checked, 'Start fresh is the default');
  check(textOf().includes('Trial Balance as of the day before you start in Ironbooks'), 'the start-fresh checklist');
  check(!textOf().includes('General Ledger with every transaction to bring'), 'no General Ledger to export to start fresh');

  await click(radio('full-history'), 'Full history');
  await settle();
  check(radio('full-history')?.checked, 'Full history is chosen');
  check(textOf().includes('General Ledger with every transaction to bring'), 'the General Ledger is on the checklist');
  check(textOf().includes("Trial Balance as of the General Ledger's last day"), 'and the Trial Balance as of its last day');
  equal($$('[aria-label="not yet"]').length, 5, 'five exports for a full history');

  await drop(['General Ledger.csv', 'Trial Balance.csv', 'Open Invoices.csv']);
  await until(() => textOf().includes('General Ledger, Jan 1, 2025 to Dec 31, 2025') || null, 'the files to be recognised');
  equal($$('[aria-label="received"]').length, 3, 'the General Ledger, the Trial Balance and Open Invoices are ticked');
  check(!textOf().includes('Not used'), 'the General Ledger is used');
  check(!$('[data-testid="conversion-questions"]'), 'nothing to choose an account for');
  check(!button('Rehearse')?.disabled, 'Rehearse is ready');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  check(textOf().includes('Every transaction from the General Ledger: 240 transactions from 2025-01-01 to 2025-12-31'), 'what Convert would bring');
  check(textOf().includes('Ironbooks would match QuickBooks to the penny as of 2025-12-31'), 'the rehearsal ends with the report card');
  await click(button('Convert'), 'Convert');
  const done = await until(() => $('[data-testid="conversion-done"]'), 'the result');
  equal($<HTMLAnchorElement>('a', done)?.getAttribute('href'), `/reports/conversion-report-card?id=${RUN}`, 'a link to the saved card');
  // No Trial Balance preview for a full history (no "opening"), and every request says which path.
  equal(
    JSON.stringify(sent),
    JSON.stringify([
      ['plan', 'full-history'],
      ['rehearse', 'full-history'],
      ['run', 'full-history'],
    ]),
    'plan, rehearse and run, each for a full history',
  );
});

domTest('Changing the choice reads the files again for it and drops a rehearsal made for the other', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['General Ledger.csv', 'Trial Balance.csv']);
  await until(() => textOf().includes('Not used') || null, 'start fresh leaves the General Ledger out');
  check(textOf().includes('To bring every transaction instead, choose Full history'), 'and says how to bring it');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => $('[data-testid="conversion-rehearsal"]'), 'the rehearsal result');
  check(!button('Convert')?.disabled, 'Convert is ready after the rehearsal');

  await click(radio('full-history'), 'Full history');
  await until(() => (sent.length && sent[sent.length - 1][1] === 'full-history' && !textOf().includes('Not used')) || null, 'the files read again for a full history');
  check(!$('[data-testid="conversion-rehearsal"]'), 'the start-fresh rehearsal is gone');
  check(button('Convert')?.disabled, 'Convert waits for a rehearsal of the full history');
  equal(JSON.stringify(sent.map((s) => s[0])), JSON.stringify(['plan', 'opening', 'rehearse', 'plan']), 'plan, opening, rehearse, then plan again');
});

void runDomTests();
