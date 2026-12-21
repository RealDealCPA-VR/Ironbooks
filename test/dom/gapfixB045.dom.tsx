// Gap audit B045 in a real browser window (test/gapfixB045.dom.test.ts):
//  - F56-11, the standard report viewer's files (app/reports/_components/StdReportView.tsx):
//    CSV / Excel / PDF of a collapsed report came out expanded. They now hold the rows on screen:
//    a collapsed heading with its rolled-up amount, no sub-accounts and no "Total" row under it.
//    Fonts & Numbers never reached the files. The PDF (a printed copy) now prints the amounts in
//    that format; Excel and CSV keep plain amounts a spreadsheet can add up, as the panel says.
//  - F41-08 / F55-08: Preferences > Send Forms offers the Scheduled Report email's wording.
import * as React from 'react';
import StdReportView from '@/app/reports/_components/StdReportView';
import PreferencePane from '@/app/settings/PreferencePane';
import { Toaster } from '@/components/ui';
import { setTestPathname } from './stubs/next-navigation';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setSelect(el: HTMLSelectElement | null, value: string) {
  check(el, 'the select to set');
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const posted = (calls: FetchCall[], path: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body as Record<string, unknown>);

/** The export buttons are offered again (an export in progress greys them out). */
const exportsReady = () => until(() => button('Excel') && !button('Excel')!.disabled && button('PDF') && !button('PDF')!.disabled, 'the export buttons are ready', 5000);

/** A Profit & Loss with Utilities (two sub-accounts) that Collapse rows folds. */
const REPORT = {
  key: 'profit-loss',
  title: 'Profit & Loss',
  subtitle: 'January 2026',
  columns: [
    { key: 'label', header: '' },
    { key: 'amount', header: 'Amount', type: 'money' },
  ],
  rows: [
    { id: 'pl:income', depth: 0, kind: 'data', cells: { label: 'Sales', amount: '1234567.50' } },
    { id: 'pl:a:util', depth: 0, kind: 'section', collapseKind: 'account', cells: { label: 'Utilities', amount: null }, collapsedCells: { label: 'Utilities', amount: '-150.00' } },
    { id: 'pl:a:gas', parentId: 'pl:a:util', depth: 1, kind: 'data', cells: { label: 'Gas', amount: '-100.00' } },
    { id: 'pl:a:water', parentId: 'pl:a:util', depth: 1, kind: 'data', cells: { label: 'Water', amount: '-50.00' } },
    { id: 'pl:a:util:total', depth: 0, kind: 'subtotal', totalOf: 'pl:a:util', cells: { label: 'Total Utilities', amount: '-150.00' } },
    { id: 'pl:net', depth: 0, kind: 'grand', cells: { label: 'Net Income', amount: '1234417.50' } },
  ],
  basis: 'accrual',
  range: { from: '2026-01-01', to: '2026-01-31', asOf: '2026-01-31' },
};

domTest('Excel and PDF of a collapsed report hold the rows on screen; the PDF uses the number format', async () => {
  setTestPathname('/reports/std/profit-loss');
  window.history.replaceState(null, '', window.location.pathname);
  try {
    window.localStorage.removeItem('bk.reports.numberFormat');
  } catch {
    /* storage unavailable: the defaults */
  }
  const calls = stubFetch({
    'GET /api/reports/std/profit-loss': REPORT,
    'POST /api/export/reports': reply(500, { error: 'Export stopped by the test.' }),
  });
  await mount(
    <>
      <Toaster />
      <StdReportView reportKey="profit-loss" />
    </>,
  );
  await until(() => textOf().includes('Water'), 'the report on screen', 5000);

  // Expanded: the files hold every row, as before.
  await exportsReady();
  await click(button('Excel'), 'Excel');
  const expanded = await until(() => posted(calls, '/api/export/reports')[0], 'the first Excel export');
  equal((expanded.rows as unknown[][]).length, 6, 'the expanded report has six rows');
  await exportsReady();

  await click(button('Collapse rows'), 'Collapse rows');
  await until(() => !textOf().includes('Water'), 'the sub-accounts fold on screen');
  await click(button('Fonts & numbers'), 'Fonts & numbers');
  await setSelect($<HTMLSelectElement>('select[aria-label="Negative number style"]'), 'parens');
  const note = await until(() => $('[data-number-format-exports]'), 'the note on what the files keep');
  check(textOf(note).includes('CSV and Excel files keep plain amounts'), `the panel says what the files keep (got "${textOf(note)}")`);

  await click(button('Excel'), 'Excel');
  const xlsx = await until(() => posted(calls, '/api/export/reports')[1], 'the Excel export of the collapsed report');
  equal(xlsx.format, 'xlsx', 'an Excel file');
  equal(
    JSON.stringify(xlsx.rows),
    JSON.stringify([
      ['Sales', '1234567.50'],
      ['Utilities', '-150.00'],
      ['Net Income', '1234417.50'],
    ]),
    'Excel holds the collapsed rows with plain amounts',
  );
  await exportsReady();

  await click(button('PDF'), 'PDF');
  const pdf = await until(() => posted(calls, '/api/export/reports')[2], 'the PDF export of the collapsed report');
  equal(pdf.format, 'pdf', 'a PDF');
  equal(
    JSON.stringify(pdf.rows),
    JSON.stringify([
      ['Sales', '1,234,567.50'],
      ['Utilities', '(150.00)'],
      ['Net Income', '1,234,417.50'],
    ]),
    'the PDF holds the collapsed rows in the number format',
  );
});

// F41-08 / F55-08: the email a report schedule sends is a Send Forms template people can change.
domTest('Preferences > Send Forms offers the Scheduled Report email and saves its wording', async () => {
  setTestPathname('/settings');
  const calls = stubFetch({
    'GET /api/preferences': { company: {}, my: {} },
    'PATCH /api/company': (c: FetchCall) => c.body,
  });
  await mount(
    <>
      <Toaster />
      <PreferencePane categoryId="sendForms" accounts={[]} />
    </>,
  );
  const form = await until(() => $<HTMLSelectElement>('#sf-form'), 'the Send Forms template list', 5000);
  check(
    [...form.options].some((o) => o.value === 'report' && o.textContent === 'Scheduled Report'),
    'the list offers the Scheduled Report email',
  );
  await setSelect(form, 'report');
  const subject = $<HTMLInputElement>('#sf-subject');
  equal(subject?.value, '{{report.name}} — {{date}} from {{company.name}}', 'its subject starts as the wording schedules always sent');
  check(textOf().includes('{{report.list}}') && textOf().includes('{{schedule.frequency}}'), 'its fill-in fields are listed');

  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(subject, 'Month-end pack: {{report.list}}');
  subject!.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  await click(button('Save company preferences'), 'Save company preferences');
  const body = await until(() => calls.find((c) => c.method === 'PATCH' && c.path === '/api/company')?.body as Record<string, unknown> | undefined, 'the preferences are saved');
  const sendForms = (body.settings as { sendForms?: Record<string, { subject: string }> }).sendForms;
  equal(sendForms?.report?.subject, 'Month-end pack: {{report.list}}', 'the Scheduled Report subject is saved');
});

void runDomTests();
