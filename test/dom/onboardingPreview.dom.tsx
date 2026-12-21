// Gap fix B031 (F02-11): the setup interview's last screen built its summary in the browser, so
// on a re-run it said "Purchase orders: on" although Finish keeps the switch (and the default
// terms) as set in Preferences since. The review now asks the server what Finish would save
// (POST /api/company/setup-interview with preview: true), which saves nothing.
import * as React from 'react';
import OnboardingPage from '@/app/onboarding/page';
import { Toaster } from '@/components/ui';
import { button, check, click, domTest, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

domTest('Setup interview re-run: the review shows what the server keeps', async () => {
  let asked = 0;
  const calls = stubFetch({
    // Answer the company once (a later re-render asks again and gets nothing), so the page settles.
    'GET /api/company': () =>
      asked++ === 0
        ? {
            name: 'Acme Builders',
            settings: {
              industry: 'construction',
              inventoryEnabled: true,
              purchaseOrdersEnabled: false,
              defaultCustomerTerms: 'net_15',
              setupInterview: { status: 'done', at: '2026-01-02T00:00:00.000Z', entityType: 'llc_single' },
            },
          }
        : reply(404, { error: 'once' }),
    'GET /api/company/setup-interview': { status: 'done' },
    'GET /api/accounts': [],
    'POST /api/company/setup-interview': (c: FetchCall) =>
      (c.body as { preview?: boolean }).preview === true
        ? {
            summary: ['Inventory tracking: on (warns before overselling)', 'Purchase orders: off (kept as set in Preferences)', 'Default payment terms: kept as set in Preferences'],
            accounts: [],
          }
        : reply(500, { error: 'Finish was not pressed' }),
  });
  await mount(
    <>
      <Toaster />
      <OnboardingPage />
    </>,
  );
  await click(await until(() => button(/^Start/), 'the re-run Welcome step', 4000), 'Start');
  // Company, business, entity, dates, features, balances: all prefilled from the company.
  for (let i = 0; i < 6; i++) {
    await click(await until(() => button(/^Next/), `Next on step ${i + 2}`), 'Next');
  }
  await until(() => textOf().includes('Ready to set up your books'), 'the review step');
  await until(() => textOf().includes('Purchase orders: off (kept as set in Preferences)'), 'the server summary on the review step', 4000);
  check(textOf().includes('Default payment terms: kept as set in Preferences'), 'the kept default terms are listed');
  check(!textOf().includes('Purchase orders: on'), 'the browser-built "Purchase orders: on" is gone');
  const posts = calls.filter((c) => c.method === 'POST' && c.path === '/api/company/setup-interview');
  check(posts.length >= 1 && posts.every((c) => (c.body as { preview?: boolean }).preview === true), 'only previews were posted (nothing saved)');
  check((posts[0].body as { businessType?: string }).businessType === 'construction', 'the preview carries the answers');
  await settle();
});

runDomTests();
