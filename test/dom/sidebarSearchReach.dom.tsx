// Gap audit F29-01 (batch B065): help says the search box above the menu "finds any screen by its
// name", but it searched only the menus: Trial Balance, General Ledger and the Accountant Center's
// tools were not found there. The box now finds reports by name (lib/screenSearch.ts), the
// screens no menu lists (lib/nav.ts SEARCH_ONLY_DESTINATIONS) and the Accountant Center's tools,
// which are on the Admin menu now (F53-07).
import * as React from 'react';
import AppShell from '@/components/AppShell';
import { setTestPathname } from './stubs/next-navigation';
import { $$, check, domTest, focus, press, runDomTests, settle, stubFetch, textOf, typeText, until, mount } from './kit';

/** The sidebar's "Find a page" box on screen (a narrow window has a second copy in the top bar). */
const box = () => $$<HTMLInputElement>('input[aria-label="Find a page"]').find((el) => el.offsetParent !== null) ?? null;
const listbox = () => {
  const b = box();
  const id = b?.getAttribute('aria-controls');
  return id ? document.getElementById(id) : null;
};
const options = () => $$('[role="option"]', listbox() ?? document.createElement('div')).map((o) => textOf(o));

async function search(text: string) {
  const b = await until(box, 'the Find a page box');
  await focus(b, 'the Find a page box');
  await typeText(text);
  await until(() => options().length > 0, `results for "${text}"`);
}

domTest('the sidebar search box finds reports and screens no menu listed, and Enter opens the top one', async () => {
  window.__nav.pushes.length = 0;
  stubFetch({
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/me': { id: 'u1', name: 'Pat', email: 'pat@example.com', permissions: null },
    'GET /api/agent-requests/count': { pending: 0, newest: null, agents: 0, allPaused: false, canPauseAll: false },
  });
  setTestPathname('/dashboard');
  try {
    await mount(
      <AppShell>
        <p>Home</p>
      </AppShell>,
    );
    await until(() => box(), 'the sidebar with its search box');
    await settle(100);

    // A report the Report Center lists, named in full: first, and Enter opens it.
    await search('trial balance');
    check(options()[0]?.startsWith('Trial Balance'), `Trial Balance is first (got ${JSON.stringify(options())})`);
    check(/reports/i.test(options()[0] ?? ''), `it is shown as a report (got ${JSON.stringify(options()[0])})`);
    await press('Enter');
    await until(() => window.__nav.pushes.includes('/reports/trial-balance'), 'Enter opens the Trial Balance');

    // General Ledger, which no menu lists.
    await search('general ledger');
    check(options()[0]?.startsWith('General Ledger'), `General Ledger is first (got ${JSON.stringify(options())})`);
    await press('Enter');
    await until(() => window.__nav.pushes.includes('/reports/general-ledger'), 'Enter opens the General Ledger');

    // An Accountant Center tool.
    await search('reclassify');
    check(options()[0]?.startsWith('Reclassify transactions'), `Reclassify is first (got ${JSON.stringify(options())})`);
    await press('Enter');
    await until(() => window.__nav.pushes.includes('/accountant/reclassify'), 'Enter opens Reclassify Transactions');

    // A screen opened from beside the invoice list.
    await search('statement charges');
    check(options()[0]?.startsWith('Statement Charges'), `Statement Charges is first (got ${JSON.stringify(options())})`);
    await press('Enter');
    await until(() => window.__nav.pushes.includes('/invoices/statement-charges'), 'Enter opens Statement Charges');

    // The menu pages are found as before.
    await search('pay bills');
    check(options()[0]?.startsWith('Pay Bills'), `Pay Bills is first (got ${JSON.stringify(options())})`);
    await press('Escape');
  } finally {
    setTestPathname('/');
  }
});

runDomTests();
