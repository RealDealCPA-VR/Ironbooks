// Gap audit G11: the Journal Entries list stopped at the newest 100 entries, with no dates and no
// way to load more, so an older entry could not be reached (opened, voided or reversed) from the
// screen. The list now has From / To dates and "Show older entries".
import * as React from 'react';
import JournalPage from '@/app/journal/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const TOTAL = 230;
/** Entry n of 230, newest first: #230 is 2026-08-18, #1 is 2026-01-01 (one a day). */
const entry = (n: number) => {
  const d = new Date(Date.UTC(2026, 0, 1));
  d.setUTCDate(d.getUTCDate() + (n - 1));
  return {
    id: `je${n}`,
    entryNumber: n,
    date: d.toISOString(),
    description: `Entry ${n}`,
    reference: null,
    status: 'posted',
    sourceRef: 'manual',
    createdAt: d.toISOString(),
    voidedAt: null,
  };
};
const ALL = Array.from({ length: TOTAL }, (_, i) => entry(TOTAL - i));

/** The server's list: newest first, From / To inclusive, limit / offset. */
function listAnswer(call: { path: string }) {
  const sp = new URL(call.path, 'http://x').searchParams;
  const from = sp.get('from');
  const to = sp.get('to');
  const rows = ALL.filter((e) => (!from || e.date.slice(0, 10) >= from) && (!to || e.date.slice(0, 10) <= to));
  const offset = Number(sp.get('offset') ?? 0);
  const limit = Number(sp.get('limit') ?? 100);
  return { entries: rows.slice(offset, offset + limit) };
}

async function setValue(el: HTMLInputElement | null, value: string) {
  check(el, 'the field to fill');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const rows = () => $$('tr[data-journal-entry]').length;
const count = () => textOf($('[data-journal-count]'));

domTest('Journal Entries: older entries can be reached with Show older entries and with dates', async () => {
  const calls = stubFetch({
    'GET /api/journal-entries': listAnswer,
    'GET /api/accounts': [],
    'GET /api/classes': [],
    'GET /api/customers': [],
    'GET /api/vendors': [],
    'GET /api/employees': [],
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': {},
  });
  await mount(
    <>
      <Toaster />
      <JournalPage />
    </>,
  );
  await until(() => rows() === 100, 'the newest 100 entries');
  check(textOf().includes('Entry 230') && !textOf().includes('Entry 130.'), 'the newest entries are listed');
  check(count().includes('Showing the newest 100 entries'), `the list says it is not everything (got "${count()}")`);
  check(!$('tr[data-journal-entry="je1"]'), 'the oldest entry is not on the first page');

  // Show older entries: 100 more each time, then the rest, then no button.
  await click(await until(() => button('Show older entries'), 'Show older entries'), 'Show older entries');
  await until(() => rows() === 200, '200 entries after one Show older entries');
  await click(await until(() => button('Show older entries'), 'Show older entries again'), 'Show older entries');
  await until(() => rows() === TOTAL, 'every entry after the second Show older entries');
  await until(() => !button('Show older entries'), 'no Show older entries once everything is listed');
  check($('tr[data-journal-entry="je1"]'), 'the oldest entry is listed');
  check(count().includes(`${TOTAL} entries`), `the count of everything (got "${count()}")`);

  // Dates: January only. The oldest entry is on the list, with its Void and Reverse.
  await setValue($<HTMLInputElement>('#journal-from'), '2026-01-01');
  await setValue($<HTMLInputElement>('#journal-to'), '2026-01-31');
  await until(() => rows() === 31, "January's 31 entries");
  const last = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/journal-entries?')).pop();
  check(last && last.path.includes('from=2026-01-01') && last.path.includes('to=2026-01-31'), `the dates were sent (got ${last?.path})`);
  check(count().includes('31 entries in these dates'), `the count in the dates (got "${count()}")`);
  const oldest = $('tr[data-journal-entry="je1"]');
  check(oldest, 'the oldest entry is in the dated list');
  check(/Void/.test(textOf(oldest)) || oldest.querySelector('button'), 'the oldest entry has its row actions');

  // Dates with nothing in them say so (not "No journal entries yet").
  await setValue($<HTMLInputElement>('#journal-from'), '2027-01-01');
  await setValue($<HTMLInputElement>('#journal-to'), '2027-01-31');
  await until(() => textOf().includes('No journal entries in these dates'), 'the empty dated list');
  check(!textOf().includes('No journal entries yet'), 'it does not say the books have no entries');

  // All Dates: back to the newest 100.
  await click(button('All Dates'), 'All Dates');
  await until(() => rows() === 100, 'the newest 100 again');
  equal($<HTMLInputElement>('#journal-from')?.value, '', 'From is cleared');
});

runDomTests();
