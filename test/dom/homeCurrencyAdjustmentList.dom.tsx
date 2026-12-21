// Gap audit F57-10: the Home Currency Adjustment window never sent updateCurrencyList, so posting
// always saved the rates typed there to the currency list (the server default), with no way to
// keep the list's rates. The window now has a tick box for it, on by default, and sends it.
import * as React from 'react';
import { HomeCurrencyAdjustmentModal } from '@/app/currencies/HomeCurrencyAdjustment';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, fetchLog, mount, runDomTests, stubFetch, until } from './kit';

const CURRENCIES = [
  { code: 'USD', name: 'US Dollar', rateToBase: '1', isBase: true },
  { code: 'EUR', name: 'Euro', rateToBase: '1.10', isBase: false },
];
const PREVIEW = {
  date: '2026-06-30',
  homeCurrency: 'USD',
  lines: [{ kind: 'account', accountName: 'Euro Bank', entityName: null, currency: 'EUR', foreignBalance: '100.00', homeBalance: '110.00', newHomeBalance: '115.00', gainLoss: '5.00', reversible: false }],
  total: '5.00',
};

async function postWith(untick: boolean) {
  stubFetch({ 'POST /api/currencies/home-currency-adjustment': (c: { body: { preview?: boolean } }) => (c.body.preview ? PREVIEW : { id: 'h1' }) });
  await mount(
    <>
      <HomeCurrencyAdjustmentModal open onClose={() => {}} onPosted={() => {}} currencies={CURRENCIES} />
      <Toaster />
    </>,
  );
  const box = await until(() => $<HTMLInputElement>('#hca-update-list'), 'the "save these rates" tick box');
  check(box.checked, 'starts ticked (the rates are saved to the list, as before)');
  if (untick) await click(box, 'the tick box');
  await click(button('Calculate'), 'Calculate');
  await until(() => button('Post adjustment') && !button('Post adjustment')!.disabled, 'the preview');
  await click(button('Post adjustment'), 'Post adjustment');
  return until(() => fetchLog().filter((c) => c.method === 'POST' && !(c.body as { preview?: boolean }).preview)[0] ?? null, 'the post');
}

domTest('Home Currency Adjustment: the rates are saved to the currency list unless the box is cleared', async () => {
  const kept = await postWith(false);
  equal((kept.body as { updateCurrencyList?: unknown }).updateCurrencyList, true, 'ticked: saves the rates to the list');
  const once = await postWith(true);
  equal((once.body as { updateCurrencyList?: unknown }).updateCurrencyList, false, 'cleared: the list keeps its rates');
  const calc = fetchLog().find((c) => (c.body as { preview?: boolean }).preview);
  check(calc, 'the Calculate call');
  equal((calc.body as { updateCurrencyList?: unknown }).updateCurrencyList, false, 'the preview is asked the same way');
});

runDomTests();
