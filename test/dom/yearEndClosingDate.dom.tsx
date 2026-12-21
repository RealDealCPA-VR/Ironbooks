// Gap audit F29-04: with QuickBooks names on, the sidebar calls the Year-End Close page "Set Closing
// Date", but the page had no closing date at all, only the closing entry. It now shows the closing
// date and opens the Set Closing Date dialog; after a close, the dialog starts at the closed year's
// last day.
import * as React from 'react';
import YearEndPage from '@/app/year-end/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until } from './kit';

async function setValue(el: HTMLInputElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Set Closing Date and Password')) ?? null;

domTest('Year-End Close: the page shows the closing date and sets it', async () => {
  const state: { closingDate: string | null } = { closingDate: '2024-12-31' };
  const calls = stubFetch({
    'GET /api/company/closing-date': () => ({ closingDate: state.closingDate, hasPassword: false }),
    'PATCH /api/company/closing-date': (call: { body: unknown }) => {
      state.closingDate = (call.body as { closingDate: string | null }).closingDate;
      return { closingDate: state.closingDate, hasPassword: false };
    },
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await until(() => textOf().includes('Books are closed through'), 'the current closing date');
  check(textOf().includes('Run Year-End Close'), 'the closing entry is still offered');

  await click(button('Set Closing Date…'), 'Set Closing Date');
  const box = await until(dialog, 'the Set Closing Date dialog');
  const date = await until(() => $<HTMLInputElement>('#scd-date', box), 'the closing date field');
  await until(() => date.value === '2024-12-31' || null, 'the field shows the current closing date');
  await setValue(date, '2025-12-31', 'the closing date');
  await click(button('OK', box), 'OK');
  await until(() => !dialog(), 'the dialog closes');

  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/company/closing-date');
  equal(sent.length, 1, 'one save');
  equal((sent[0].body as { closingDate: string }).closingDate, '2025-12-31', 'the date sent');
  // The card reads the closing date again after the dialog closes.
  await until(
    () => calls.filter((c) => c.method === 'GET' && c.path === '/api/company/closing-date').length >= 2 || null,
    'the closing date is read again',
  );
});

domTest('Year-End Close: after a close, Set Closing Date starts at the closed year\u2019s last day', async () => {
  const fy = new Date().getFullYear() - 1;
  stubFetch({
    'GET /api/company/closing-date': { closingDate: null, hasPassword: false },
    'POST /api/year-end-close': {
      __status: 201,
      body: {
        entryId: 'je1', entryNumber: 7, description: `Year-end close FY ${fy}`, date: `${fy}-12-31T00:00:00.000Z`,
        netIncome: '100.00', totalRevenue: '300.00', totalExpenses: '200.00',
      },
    },
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await until(() => textOf().includes('No closing date is set'), 'no closing date yet');
  await click(button(new RegExp(`^Run Year-End Close for FY ${fy}`)), 'Run Year-End Close');
  await click(await until(() => button(`Close FY ${fy}`), 'the confirm button'), 'Close FY');
  await until(() => textOf().includes('Year-End Close Completed'), 'the close result');

  await click(button('Set Closing Date…'), 'Set Closing Date');
  const box = await until(dialog, 'the Set Closing Date dialog');
  const date = await until(() => $<HTMLInputElement>('#scd-date', box), 'the closing date field');
  await until(() => date.value === `${fy}-12-31` || null, 'the field starts at the closed year\u2019s last day');
});

domTest('Year-End Close: without access to the closing date the card is not shown', async () => {
  stubFetch({
    'GET /api/company/closing-date': reply(403, { error: 'Forbidden', code: 'FORBIDDEN' }),
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await until(() => textOf().includes('Run Year-End Close'), 'the page');
  await settle(100);
  check(!button('Set Closing Date…'), 'no Set Closing Date button');
});

runDomTests();
