// The General Ledger wizard (app/qb-import/GlWizard.tsx) in a real browser window
// (test/glWizard.importfix.dom.test.ts), against a stubbed /api/qb-import/gl: what was read from or
// decided for one report belongs to that report. Reading report A, going Back and choosing report
// B used to send A's dates with B, so B was read (and its opening balances dated) in A's period;
// A's account choices and the tick that accepted A's differences went out with B as well.
import * as React from 'react';
import { GlWizard } from '@/app/qb-import/GlWizard';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, sleep, stubFetch, textOf, until, type FetchCall } from './kit';

/** The period each report's own title block gives. */
const PERIODS: Record<string, { start: string; end: string }> = {
  'gl-2024.csv': { start: '2024-01-01', end: '2024-12-31' },
  'gl-2025.csv': { start: '2025-01-01', end: '2025-12-31' },
};

interface GlBody {
  action: string;
  file: { name: string; data: string } | null;
  periodStart: string | null;
  periodEnd: string | null;
  accounts: Record<string, { qbType?: string; mapTo?: string }>;
  acceptVariance: boolean;
  acceptExistingEntries: boolean;
}

/** The one account of each report, and the one account already in the chart it can be put in. */
const SALES = {
  key: 'k-sales', number: '40000', name: 'Sales', fullName: 'Sales', label: '40000 · Sales', depth: 0, order: 0, parentKey: null,
  qbType: 'Income', typeReason: 'from its number', confidence: 'high', bkType: 'revenue', bkSubtype: 'income', match: null, mapTo: 'new',
  beginning: '0.00', ending: '-100.00',
};
const IN_CHART = { id: 'acc-1', code: '4000', name: 'Sales Income', type: 'revenue', subtype: 'income', parentId: null };

/** A practice run that found a difference on Sales (so the "import anyway" tick is offered). */
function practiceRun(b: GlBody) {
  return {
    ok: b.acceptVariance,
    dryRun: true,
    rolledBack: true,
    message: b.acceptVariance ? 'Dry run passed: every account matches after moving 100.00 to QB Import Suspense.' : "Nothing was saved: 1 account(s) don't match the report.",
    proof: {
      asOf: b.periodEnd,
      rows: [{ accountId: 'acc-1', code: '4000', name: 'Sales Income', qbAccounts: ['Sales'], expected: '-100.00', actual: '0.00', difference: '-100.00', trialBalance: null, trialBalanceDifference: null }],
      allMatch: false,
      mismatches: 1,
      trialBalanceCompared: false,
      trialBalanceMatches: true,
      ledger: { debits: '100.00', credits: '100.00', balanced: true },
      suspense: null,
      tbUnmatched: [],
    },
    counts: {
      accountsCreated: 0, accountsMapped: 1, classesCreated: 0, customersCreated: 0, vendorsCreated: 0, employeesCreated: 0,
      entriesPosted: 1, entriesAlreadyImported: 0, openingEntryPosted: false, reviewItems: 0, payeePatterns: 0,
    },
    review: [],
    variancePosted: null,
    importId: null,
    warnings: [],
    existingEntries: [],
  };
}

/** POST /api/qb-import/gl as the server answers: for a preview, dates sent with the request win over the report's own. */
function stub(): FetchCall[] {
  return stubFetch({
    'POST /api/qb-import/gl': (call: FetchCall) => {
      const b = call.body as GlBody;
      if (b.action === 'dry-run') return practiceRun(b);
      const own = PERIODS[b.file?.name ?? ''];
      const periodStart = b.periodStart ?? own.start;
      const periodEnd = b.periodEnd ?? own.end;
      return {
        format: 'csv',
        meta: { companyName: 'Two Years Co', firstDate: periodStart, lastDate: periodEnd, periodStart, periodEnd },
        accounts: [{ ...SALES, mapTo: b.accounts?.[SALES.key]?.mapTo ?? 'new' }],
        totals: { lineDebits: '100.00', lineCredits: '100.00' },
        stats: { transactions: 1, reviewItems: 0 },
        review: [],
        names: { customers: 0, vendors: 0, employees: 0, other: 0, list: [] },
        classes: [],
        reference: null,
        tbUnmatched: [],
        errors: [],
        warnings: [],
        existingAccounts: [IN_CHART],
        qbTypes: ['Income', 'Expense'],
        otherPostedEntries: 0,
        alreadyImported: 0,
        existingEntries: [],
      };
    },
  });
}

// POSTs only: the wizard also reads the list of past imports (GET) whenever it is at the start.
const sent = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/qb-import/gl').map((c) => c.body as GlBody);
const previews = (calls: FetchCall[]) => sent(calls).filter((b) => b.action === 'preview');
const last = (calls: FetchCall[]) => sent(calls)[sent(calls).length - 1];

async function chooseReport(name: string) {
  const input = $<HTMLInputElement>('#gl-file');
  check(input, 'the General Ledger file field');
  const dt = new DataTransfer();
  dt.items.add(new File([`General Ledger ${name}`], name, { type: 'text/csv' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => (textOf().includes(`${name} (`) ? true : null), `${name} to be read`);
  // The file is read off the page's thread; give a file of the same name time to arrive too.
  await sleep(150);
  await settle();
}

async function readReport() {
  await click(button('Read my report'), 'Read my report');
  await until(() => $<HTMLInputElement>('#ps'), 'the preview with its period dates');
  await settle();
}

const dates = () => `${$<HTMLInputElement>('#ps')?.value} to ${$<HTMLInputElement>('#pe')?.value}`;

/** Type into a controlled field, or pick in a controlled list, the way React hears it. */
async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string) {
  check(el, 'the field to fill');
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const whereSalesGoes = () => $<HTMLSelectElement>('select[aria-label="Where Sales goes"]');
const acceptTick = () =>
  $$<HTMLInputElement>('input[type="checkbox"]').find((c) => (c.closest('label')?.textContent ?? '').includes('QB Import Suspense')) ?? null;

async function practiceRunFromPreview() {
  await click(button(/^Next: account types/), 'Next: account types');
  await until(whereSalesGoes, 'the account step');
}

async function doPracticeRun(calls: FetchCall[]) {
  const before = sent(calls).length;
  await click(button(/^Do a practice run/), 'Do a practice run');
  await until(() => (sent(calls).length > before && textOf().includes('Practice run found differences') ? true : null), 'the practice run');
  await settle();
}

domTest('Preview report A, go Back, choose report B: the dates are report B\'s', async () => {
  const calls = stub();
  await mount(<GlWizard />);
  await chooseReport('gl-2024.csv');
  await readReport();
  equal(dates(), '2024-01-01 to 2024-12-31', "report A's own period");

  await click(button('Back'), 'Back');
  await chooseReport('gl-2025.csv');
  await readReport();
  const b = last(calls);
  equal(b.file?.name, 'gl-2025.csv', 'the last request is for report B');
  equal(JSON.stringify([b.periodStart, b.periodEnd]), JSON.stringify([null, null]), "report A's dates are not sent with report B");
  equal(dates(), '2025-01-01 to 2025-12-31', "report B's own period");
  check(!button('Use these dates'), 'nothing to re-check: the dates are the report\'s own');
});

domTest('Dates typed for a report stay with it: re-check, Back and forward without choosing another file', async () => {
  const calls = stub();
  await mount(<GlWizard />);
  await chooseReport('gl-2024.csv');
  await readReport();
  await setValue($<HTMLInputElement>('#ps'), '2024-02-01');
  await click(button('Use these dates'), 'Use these dates');
  await until(() => (previews(calls).length === 2 ? true : null), 'the re-check');
  await settle();
  equal(previews(calls)[1].periodStart, '2024-02-01', 'the typed start date is sent');
  equal(dates(), '2024-02-01 to 2024-12-31', 'and kept');

  await click(button('Back'), 'Back');
  await readReport();
  equal(previews(calls)[2].periodStart, '2024-02-01', 'the same file, read again, keeps the typed date');
  equal(dates(), '2024-02-01 to 2024-12-31', 'still the typed date');
});

domTest('The same file chosen again (same name, same contents) keeps the dates typed for it', async () => {
  const calls = stub();
  await mount(<GlWizard />);
  await chooseReport('gl-2024.csv');
  await readReport();
  await setValue($<HTMLInputElement>('#ps'), '2024-02-01');
  await click(button('Use these dates'), 'Use these dates');
  await until(() => (previews(calls).length === 2 ? true : null), 'the re-check');
  await settle();

  await click(button('Back'), 'Back');
  await chooseReport('gl-2024.csv');
  await readReport();
  equal(last(calls).periodStart, '2024-02-01', 'the typed date is still sent');
  equal(dates(), '2024-02-01 to 2024-12-31', 'and still shown');
});

domTest('What was decided for report A is not carried to report B: where an account goes, and the tick that accepts differences', async () => {
  const calls = stub();
  await mount(<GlWizard />);
  await chooseReport('gl-2024.csv');
  await readReport();
  await practiceRunFromPreview();
  await setValue(whereSalesGoes(), IN_CHART.id);
  await click(button('Re-check with my changes'), 'Re-check with my changes');
  await until(() => (previews(calls).length === 2 ? true : null), 'the re-check');
  await settle();
  await doPracticeRun(calls);
  await click(acceptTick(), 'the tick that accepts the difference');
  await until(() => (last(calls).acceptVariance ? true : null), 'the practice run with the difference accepted');
  await settle();
  const a = last(calls);
  equal(JSON.stringify([a.file?.name, a.accounts, a.acceptVariance]), JSON.stringify(['gl-2024.csv', { 'k-sales': { mapTo: 'acc-1' } }, true]), 'report A goes out with its choices');

  await click(button('Back'), 'Back to the accounts');
  await click(button('Back'), 'Back to the preview');
  await click(button('Back'), 'Back to the files');
  await chooseReport('gl-2025.csv');
  await readReport();
  const b = last(calls);
  equal(
    JSON.stringify([b.file?.name, b.action, b.accounts, b.acceptVariance, b.acceptExistingEntries]),
    JSON.stringify(['gl-2025.csv', 'preview', {}, false, false]),
    "report B is read without report A's choices",
  );

  await practiceRunFromPreview();
  equal(whereSalesGoes()?.value, 'new', "report B's account is where the report puts it");
  await doPracticeRun(calls);
  const run = last(calls);
  equal(
    JSON.stringify([run.file?.name, run.action, run.accounts, run.acceptVariance]),
    JSON.stringify(['gl-2025.csv', 'dry-run', {}, false]),
    "report B's practice run does not accept differences nobody has seen",
  );
  equal(acceptTick()?.checked, false, 'the tick is clear');
  check(button('Import now')?.disabled, 'and the import waits for the differences to be dealt with');
});

runDomTests();
