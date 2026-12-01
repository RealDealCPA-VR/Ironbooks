// The Conversion Assistant screen (app/qb-import/ConversionAssistant.tsx) in a real browser window
// (test/conversionAssistant.dom.test.ts), against a stubbed /api/conversion: dropped files are
// recognised and tick the checklist, a file with a problem says so, an unmatched Trial Balance
// line needs an account, Convert waits for a rehearsal, and Convert shows the result.
import * as React from 'react';
import { ConversionAssistant } from '@/app/qb-import/ConversionAssistant';
import { chooseSelectValue } from '@/lib/selectSearch';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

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
        : file(n, 'unknown', 'Not recognised', ['This file is not one of the QuickBooks reports the conversion uses.']),
  );
  const problems = files.flatMap((f) => f.problems.map((p) => `${f.name}: ${p}`));
  return { path: 'start-fresh', files, steps: [], balancesAsOf: '2025-12-31', problems, notes: ['No Unpaid Bills report: any A/P balance comes in as one total, without the bills behind it.'] };
}

const steps = [
  { key: 'opening', label: 'Opening balances from the Trial Balance', file: 'Trial Balance.csv', summary: '12 account balances as of 2025-12-31' },
  { key: 'open-invoices', label: 'Open invoices', file: 'Open Invoices.csv', summary: '4 invoices' },
];

let actions: string[] = [];

function stub() {
  actions = [];
  return stubFetch({
    'GET /api/accounts': [{ id: RENT, code: '6400', name: 'Rent' }],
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
      return { plan: plan(b.files.map((f) => f.name)), rehearsal: b.action === 'rehearse', steps };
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
  await click(button('Convert'), 'Convert');
  await until(() => $('[data-testid="conversion-done"]'), 'the result');
  equal(JSON.stringify(actions), JSON.stringify(['plan', 'opening', 'rehearse', 'run']), 'plan, opening, rehearse, run');
});

domTest('A file that is not a QuickBooks report says so, and blocks the conversion', async () => {
  stub();
  await mount(<ConversionAssistant />);
  await drop(['Trial Balance.csv', 'notes.csv']);
  await until(() => textOf().includes('Needs a new export') || null, 'the problem file');
  check(textOf().includes('not one of the QuickBooks reports'), 'the reason shows');
  check(button('Rehearse')?.disabled, 'nothing can run while a file has a problem');
});

void runDomTests();
