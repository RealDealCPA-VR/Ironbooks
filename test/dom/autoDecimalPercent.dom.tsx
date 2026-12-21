// Review C1 (gap audit F02-12): "Automatically place the decimal point" is for amounts only. A rate
// or a quantity typed as 18 or 3 used to become 0.18 or 0.03 when the field was left, because the
// field's own <label> ("Annual interest rate (%)") was not read and the Sales Receipt quantity box
// had no name at all. Registered in test/autoDecimalPercent.dom.test.ts.
import * as React from 'react';
import PreferenceBehaviors from '@/components/PreferenceBehaviors';
import FinanceChargePreference from '@/app/settings/FinanceChargePreference';
import SalesReceiptsPage from '@/app/sales-receipts/page';
import { Toaster } from '@/components/ui';
import { refreshPreferences } from '@/lib/usePreferences';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, typeText, unmount, until } from './kit';

/** Type into a field the way a person does (trusted input), then leave it. */
async function typeAndLeave(el: HTMLInputElement | null, text: string, what: string): Promise<string> {
  check(el, `missing ${what}`);
  el.focus();
  el.select();
  await settle(50);
  await typeText(text);
  el.blur();
  await settle(100);
  return el.value;
}

domTest('Finance charge preference: the interest rate keeps 18, the minimum charge becomes 25.00', async () => {
  stubFetch({
    'GET /api/preferences': { company: {}, my: { autoDecimalPoint: true } },
    'GET /api/finance-charges/settings': {
      annualRate: '',
      minCharge: '',
      graceDays: 0,
      accountId: null,
      assessOnFinanceCharges: false,
      calculateFrom: 'due_date',
      markToBePrinted: false,
    },
  });
  await refreshPreferences();
  await mount(
    <>
      <PreferenceBehaviors />
      <Toaster />
      <FinanceChargePreference accounts={[]} />
    </>,
  );
  await until(() => $('#fc-rate'), 'the finance charge settings');
  await settle(100);
  equal(await typeAndLeave($<HTMLInputElement>('#fc-rate'), '18', 'the interest rate'), '18', 'a percentage is not an amount');
  equal(await typeAndLeave($<HTMLInputElement>('#fc-min'), '2500', 'the minimum charge'), '25.00', 'the minimum charge is an amount');
  await unmount();
});

domTest('Sales receipt: the line quantity keeps 3, the line rate becomes 12.50', async () => {
  stubFetch({
    'GET /api/preferences': { company: {}, my: { autoDecimalPoint: true } },
    'GET /api/sales-receipts': [],
    'GET /api/customers': [{ id: 'c1', displayName: 'Marisol Okafor' }],
    'GET /api/items': { items: [{ id: 'p1', name: 'Mug', type: 'service', description: null, salesPrice: '8.00', taxable: false, isActive: true }] },
    'GET /api/accounts': [],
    'GET /api/tax-rates': [],
  });
  await refreshPreferences();
  await mount(
    <>
      <PreferenceBehaviors />
      <SalesReceiptsPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button(/New Sales Receipt/), 'the New button'), 'New Sales Receipt');
  const form = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('New Sales Receipt')) ?? null, 'the form');
  const qty = await until(() => $<HTMLInputElement>('[aria-label="Line 1 quantity"]', form), 'line 1 quantity');
  equal(await typeAndLeave(qty, '3', 'line 1 quantity'), '3', 'a quantity is not an amount');
  const rate = qty.closest('[data-grid-row]')?.querySelector<HTMLInputElement>('input[placeholder="0.00"]') ?? null;
  equal(await typeAndLeave(rate, '1250', 'line 1 rate'), '12.50', 'the rate is an amount');
  await unmount();
});

void runDomTests();
