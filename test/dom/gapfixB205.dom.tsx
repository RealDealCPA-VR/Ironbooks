// Gap audit batch B205 (F42-12, follow-up of B029), in a browser window (test/gapfixB205.dom.test.ts):
// the Year-End Close screen listed no years already closed, started on the browser's calendar year
// minus one (the wrong year for a June 30 fiscal year end) and let a year still running be sent,
// which the server then refused. It now reads GET /api/year-end-close: it starts on the most
// recent fiscal year that has ended, lists the closing entries, warns and disables Run for a year
// that has not ended, and says when the chosen year is already closed.
import * as React from 'react';
import YearEndPage from '@/app/year-end/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function setValue(el: Element | null, value: string, what: string) {
  check(el instanceof HTMLInputElement, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const yearField = () => $<HTMLInputElement>('#fiscal-year');
const runButton = () => button(/^Run Year-End Close for FY/);
const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;
const gets = (calls: FetchCall[]) => calls.filter((c) => c.method === 'GET' && c.path === '/api/year-end-close');
const closedList = () => $('[aria-label="Years already closed"]');

// A June 30 fiscal year end in December 2027: FY 2027 (July 2026 to June 2027) has ended, FY 2028
// is running. The browser's "this year minus one" would be a different year.
function status(closedYears: unknown[]) {
  return {
    today: '2027-12-20',
    fiscalYearEnd: '06-30',
    lastEndedFiscalYear: 2027,
    runningFiscalYear: { fiscalYear: 2028, endsOn: '2028-06-30', closableFrom: '2028-07-01' },
    closedYears,
  };
}
const CLOSED_2026 = { fiscalYear: 2026, entryId: id(26), entryNumber: 77, date: '2026-06-30', reference: 'CLOSE-2026' };

domTest('Year-End Close starts on the last year ended and lists the years already closed', async () => {
  stubFetch({
    'GET /api/company/closing-date': { closingDate: null, hasPassword: false },
    'GET /api/year-end-close': status([CLOSED_2026]),
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await until(() => yearField()?.value === '2027' || null, 'the Fiscal Year starts at the last year that has ended');
  const run = runButton();
  check(run && !run.disabled, 'FY 2027 can be closed');
  equal(run.textContent?.trim(), 'Run Year-End Close for FY 2027', 'the button names the year');

  const list = await until(closedList, 'the list of years already closed');
  check(textOf().includes('Years Already Closed'), 'the list has a heading');
  check(textOf(list).includes('FY 2026'), 'the closed year');
  const link = $<HTMLAnchorElement>('a', list);
  check(link, 'a link to the closing entry');
  equal(textOf(link), 'Journal Entry #77', 'the closing entry number');
  check(link.getAttribute('href') === `/journal?focus=${id(26)}`, 'the link opens the closing entry in the journal');
  check(!textOf().includes('is already closed'), 'FY 2027 is not closed yet');
});

domTest('Year-End Close: a year still running is warned about and cannot be run', async () => {
  const calls = stubFetch({
    'GET /api/company/closing-date': { closingDate: null, hasPassword: false },
    'GET /api/year-end-close': status([CLOSED_2026]),
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await until(() => yearField()?.value === '2027' || null, 'the status is read');

  await setValue(yearField(), '2028', 'Fiscal Year');
  const warning = await until(() => $('[role="alert"]'), 'a warning for the running year');
  check(
    textOf(warning).includes('Fiscal year 2028 ends on Jun 30, 2028 and has not ended yet. You can close it on or after Jul 1, 2028'),
    `the warning says when the year ends and can be closed (got "${textOf(warning)}")`,
  );
  const run = runButton();
  check(run && run.disabled, 'Run is disabled for the running year');
  await click(run, 'Run (disabled)');
  check(!dialogWith('Confirm Year-End Close'), 'no confirmation for a running year');

  await setValue(yearField(), '2031', 'Fiscal Year');
  check(
    textOf($('[role="alert"]')).includes('Fiscal year 2031 has not ended yet. The most recent fiscal year that has ended is FY 2027.'),
    'a later year is warned about too',
  );
  check(runButton()?.disabled, 'Run is disabled for a later year');

  // An earlier year already closed: allowed, and the page says so.
  await setValue(yearField(), '2026', 'Fiscal Year');
  check(!$('[role="alert"]'), 'no warning for a year that has ended');
  check(runButton() && !runButton()!.disabled, 'FY 2026 can be run');
  check(
    textOf().includes('FY 2026 is already closed (Journal Entry #77). Running the close again only closes what has been entered for that year since.'),
    `the page says FY 2026 is already closed (got "${textOf()}")`,
  );
  equal(calls.filter((c) => c.method === 'POST').length, 0, 'nothing was posted');
});

domTest('Year-End Close: after a close the list is read again and shows the new year', async () => {
  let closed: unknown[] = [CLOSED_2026];
  const calls = stubFetch({
    'GET /api/company/closing-date': { closingDate: null, hasPassword: false },
    'GET /api/year-end-close': () => status(closed),
    'POST /api/year-end-close': () => {
      closed = [{ fiscalYear: 2027, entryId: id(27), entryNumber: 91, date: '2027-06-30', reference: 'CLOSE-2027' }, CLOSED_2026];
      return {
        __status: 201,
        body: {
          entryId: id(27), entryNumber: 91, description: 'Year-End Closing Entry — Fiscal Year 2027', date: '2027-06-30T23:59:59.000Z',
          netIncome: '50.00', totalRevenue: '50.00', totalExpenses: '0.00', retainedEarnings: { code: '3900', name: 'Retained Earnings' },
        },
      };
    },
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await until(() => yearField()?.value === '2027' || null, 'the status is read');
  await click(runButton(), 'Run Year-End Close for FY 2027');
  await click(await until(() => button('Close FY 2027'), 'the confirm button'), 'Close FY 2027');
  await until(() => textOf().includes('Year-End Close Completed'), 'the result');
  equal(JSON.stringify(calls.find((c) => c.method === 'POST')?.body), JSON.stringify({ fiscalYear: 2027 }), 'FY 2027 was sent');
  await until(() => gets(calls).length >= 2 || null, 'the status is read again');
  await until(() => textOf(closedList()).includes('FY 2027') || null, 'the new closing entry is listed');
  check(textOf(closedList()).includes('Journal Entry #91'), 'with its entry number');
  equal(yearField()?.value, '2027', 'the year just closed stays on screen');
});

domTest('Year-End Close: a year typed before the status arrives is kept', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  stubFetch({
    'GET /api/company/closing-date': { closingDate: null, hasPassword: false },
    'GET /api/year-end-close': async () => {
      await gate;
      return status([]);
    },
  });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await setValue(yearField(), '2024', 'Fiscal Year');
  release();
  await until(() => textOf().includes('No fiscal year has been closed with a closing entry yet.') || null, 'the status arrives');
  equal(yearField()?.value, '2024', 'the typed year is kept');
});

domTest('Year-End Close: when the status cannot be read, the page still works as before', async () => {
  // (Every route not stubbed answers 404.)
  stubFetch({ 'GET /api/company/closing-date': { closingDate: null, hasPassword: false } });
  await mount(
    <>
      <Toaster />
      <YearEndPage />
    </>,
  );
  await settle(100);
  const fy = new Date().getFullYear() - 1;
  equal(yearField()?.value, String(fy), 'the calendar default stays');
  check(!textOf().includes('Years Already Closed'), 'no list');
  check(runButton() && !runButton()!.disabled, 'Run is offered (the server still refuses a year not ended)');
});

runDomTests();
