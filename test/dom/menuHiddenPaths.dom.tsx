// Gap audit F29-09 (batch B069): with payroll or multiple currencies off, the desktop app's own
// menus still offered Pay Employees and Currency List; only the sidebar hid them. The page now
// tells the desktop shell what the sidebar hides (window.bookkeeper.chrome.setHiddenMenuPaths), and
// the shell leaves those pages off its menus (electron/menuRoutes.js, test/menuFeatureGates.gf-B069.test.ts).
import * as React from 'react';
import AppShell from '@/components/AppShell';
import { setTestPathname } from './stubs/next-navigation';
import { check, domTest, mount, runDomTests, settle, stubFetch, until } from './kit';

domTest('the page tells the desktop menus which pages are turned off', async () => {
  const sent: string[][] = [];
  (window as unknown as { bookkeeper?: unknown }).bookkeeper = {
    isDesktop: true,
    chrome: {
      setHiddenMenuPaths: async (paths: string[]) => {
        sent.push(paths);
        return true;
      },
    },
  };
  stubFetch({
    // Payroll and estimates off; Multiple Currencies is off by default.
    'GET /api/preferences': { company: { payrollEnabled: false, estimatesEnabled: false }, my: {} },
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
    await until(() => sent.length > 0, 'the hidden pages sent to the desktop menus');
    await settle(200);
    const last = sent[sent.length - 1];
    for (const page of ['/pay-runs', '/pay-liabilities', '/payroll-forms', '/reports/payroll-summary', '/currencies', '/estimates']) {
      check(last.includes(page), `${page} is hidden from the menus (got ${JSON.stringify(last)})`);
    }
    for (const page of ['/employees', '/time-tracking', '/purchase-orders', '/sales-orders']) {
      check(!last.includes(page), `${page} stays on the menus (got ${JSON.stringify(last)})`);
    }
    // The same list is not sent again while nothing changes.
    const count = sent.length;
    await settle(300);
    check(sent.length === count, `sent once per change (${count} then ${sent.length})`);
  } finally {
    setTestPathname('/');
    delete (window as unknown as { bookkeeper?: unknown }).bookkeeper;
  }
});

runDomTests();
