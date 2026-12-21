// Gap audit (B007): the how-to "Where is the report I need?" says "Know its name, or its
// QuickBooks name? Press Ctrl+K and type it", but the command bar searched only the menu pages:
// "trial balance" offered the Conversion Report Card, and General Ledger or Scheduled Reports
// were not found at all. The bar now has a Reports group, and a report named in full comes first.
import * as React from 'react';
import CommandPalette, { openCommandBar } from '@/components/CommandPalette';
import { refreshPreferences } from '@/lib/usePreferences';
import { $, $$, check, domTest, equal, mount, press, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const commandBar = () => $('[role="combobox"][aria-controls="cb-results"]')?.closest<HTMLElement>('[role="dialog"]') ?? null;
const options = () => $$('[role="option"]', commandBar() ?? document).map((o) => textOf(o));
const groups = () => $$('[role="group"]', commandBar() ?? document).map((g) => g.getAttribute('aria-labelledby'));
const groupRows = (name: string) =>
  $$('[role="option"]', $(`[aria-labelledby="cb-g-${name}"]`, commandBar() ?? document) ?? document.createElement('div')).map((o) => textOf(o));

function stub(company: Record<string, unknown> = {}): FetchCall[] {
  return stubFetch({
    'GET /api/preferences': { company, my: {} },
    'GET /api/search': { results: [] },
    'POST /api/command-bar': { type: 'unknown', source: 'grammar', message: 'Not found.', examples: [] },
  });
}

async function commandBarWith(text: string) {
  openCommandBar(text);
  await until(commandBar, 'the command bar opens');
  await until(() => document.activeElement?.getAttribute('aria-controls') === 'cb-results', 'the command bar has the cursor');
  await settle(60);
}

async function closeBar() {
  await press('Escape');
  await until(() => !commandBar(), 'Escape closes it');
}

domTest('"trial balance": the Trial Balance report is the first row, and Enter opens it', async () => {
  stub();
  window.__nav.pushes.length = 0;
  await mount(<CommandPalette />);
  await commandBarWith('trial balance');
  check(options()[0]?.startsWith('Trial Balance'), `Trial Balance is first (got ${JSON.stringify(options())})`);
  equal(groups()[0], 'cb-g-Reports', 'the Reports group is first');
  check(groupRows('Pages').some((o) => o.startsWith('Conversion Report Card')), 'the pages are still offered below');
  equal(options().filter((o) => o.startsWith('Trial Balance')).length, 1, 'offered once');
  await press('Enter');
  await until(() => window.__nav.pushes.includes('/reports/trial-balance'), 'Enter opens the Trial Balance');
});

domTest('"go to general ledger" opens the General Ledger, without asking the server', async () => {
  const calls = stub();
  window.__nav.pushes.length = 0;
  await mount(<CommandPalette />);
  await commandBarWith('go to general ledger');
  check(/^go to .general ledger/i.test(options()[0] ?? ''), `the command is first (got ${JSON.stringify(options())})`);
  await press('Enter');
  await until(() => window.__nav.pushes.includes('/reports/general-ledger'), 'the General Ledger opens');
  equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/command-bar').length, 0, 'no command sent to the server');
});

domTest('a report not named in full is offered under Reports, after the pages', async () => {
  stub();
  await mount(<CommandPalette />);
  await commandBarWith('scheduled rep');
  // Scheduled Reports is on the Reports menu now (as "Report schedules"), so it is offered as a page.
  check(options().some((o) => o.startsWith('Report schedules')), `Scheduled Reports is offered, as its menu page (got ${JSON.stringify(options())})`);
  await closeBar();
  await commandBarWith('transaction list');
  check(groupRows('Reports').some((o) => o.startsWith('Transaction List by Date')), `a catalog report (got ${JSON.stringify(options())})`);
  await closeBar();
});

domTest('a report of a feature switched off, or one the person may not view, is not offered', async () => {
  stub({ payrollEnabled: false });
  await refreshPreferences();
  await mount(<CommandPalette />);
  await commandBarWith('payroll detail');
  check(!options().some((o) => o.startsWith('Payroll Detail')), `payroll is off (got ${JSON.stringify(options())})`);
  await closeBar();

  stub();
  await refreshPreferences();
  const perms = { reports_financial: ['view'], 'reports_financial.company': ['view'] } as never;
  await mount(<CommandPalette permissions={perms} />);
  await commandBarWith('trial balance');
  check(!options().some((o) => o.startsWith('Trial Balance')), `no Accountant & Taxes reports (got ${JSON.stringify(options())})`);
  await closeBar();
  await commandBarWith('profit & loss standard');
  check(options().some((o) => o.startsWith('Profit & Loss Standard')), `a Company & Financial report is (got ${JSON.stringify(options())})`);
  await closeBar();
});

void runDomTests();
