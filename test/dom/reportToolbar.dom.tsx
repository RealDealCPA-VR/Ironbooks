// Gap audit B011, the report toolbar (app/reports/_components/ReportToolbar.tsx) in a real browser
// window (test/reportToolbar.dom.test.ts):
//  - F10-03 / F55-02 / F41-06: Email only opened an empty draft in the person's email program, to
//    attach an exported file by hand. It now sends the report as a PDF or Excel attachment through
//    the company's mail server, and says how to set one up when there is none.
//  - F31-03: Excel / PDF / Email name the report (its catalog key, else the page) so the server asks
//    for that report's Print right, not Company & Financial's.
//  - F41-09: the custom header typed under Customize is memorized with a standard report and comes
//    back when the memorized report is opened.
import * as React from 'react';
import ReportToolbar, { type ExportTable } from '@/app/reports/_components/ReportToolbar';
import StdReportView from '@/app/reports/_components/StdReportView';
import { Toaster } from '@/components/ui';
import { setTestPathname } from './stubs/next-navigation';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const TABLE: ExportTable = {
  filename: 'ar-aging-summary',
  title: 'A/R Aging Summary',
  subtitle: 'As of January 31, 2026',
  columns: [{ header: 'Customer' }, { header: 'Total', numeric: true }],
  rows: [
    ['Globex LLC', 120.5],
    ['Initech', 80],
  ],
  totals: [['TOTAL', 200.5]],
};

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
async function setValue(el: Field | null, value: string) {
  check(el, 'the field to fill');
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const posted = (calls: FetchCall[], path: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body as Record<string, unknown>);

domTest('Email sends the report as an attachment through the mail server', async () => {
  setTestPathname('/reports/ar-aging');
  const calls = stubFetch({
    'GET /api/email/status': { configured: true, source: 'file', fromEmail: 'billing@acme.test', useSenderAddress: true },
    'POST /api/export/reports/email': (c: FetchCall) => ({ ok: true, to: (c.body as { to: string }).to, from: 'billing@acme.test', filename: 'ar-aging-summary.xlsx' }),
  });
  await mount(
    <>
      <Toaster />
      <ReportToolbar table={TABLE} reportKey="ar-aging-summary" />
    </>,
  );
  await click(button('Email'), 'Email');
  const dialog = await until(() => $('[role="dialog"]'), 'the Email report dialog');
  check(textOf(dialog).includes('Email report'), 'the dialog is titled Email report');
  equal($<HTMLInputElement>('#report-email-subject')?.value, 'A/R Aging Summary', 'the subject starts as the report title');
  check(button('Send', dialog)?.disabled, 'Send waits for an address');
  check(!$('[data-report-email-setup]'), 'no "not set up" note when the mail server is ready');

  await setValue($<HTMLInputElement>('#report-email-to'), 'ap@globex.test, cfo@globex.test');
  await setValue($<HTMLSelectElement>('#report-email-format'), 'xlsx');
  await setValue($<HTMLTextAreaElement>('#report-email-message'), 'For the March close.');
  await until(() => !button('Send', dialog)?.disabled, 'Send is offered');
  await click(button('Send', dialog), 'Send');
  await until(() => textOf().includes('Report emailed to ap@globex.test, cfo@globex.test.'), 'the "emailed" message');
  await until(() => !$('[role="dialog"]'), 'the dialog closes after sending');

  const [body] = posted(calls, '/api/export/reports/email');
  check(body, 'the report was posted to the email route');
  equal(body.to, 'ap@globex.test, cfo@globex.test', 'the recipients');
  equal(body.format, 'xlsx', 'the attachment type chosen');
  equal(body.subject, 'A/R Aging Summary', 'the subject');
  equal(body.message, 'For the March close.', 'the message');
  equal(body.title, 'A/R Aging Summary', 'the report title');
  equal(body.subtitle, 'As of January 31, 2026', 'the report subtitle');
  equal(body.report, 'ar-aging-summary', "the report's key (its Print right is checked)");
  equal(JSON.stringify(body.rows), JSON.stringify(TABLE.rows), 'the rows on screen');
  equal(JSON.stringify(body.totals), JSON.stringify(TABLE.totals), 'the totals on screen');
});

domTest('Email without a mail server says how to set one up and still offers the email program', async () => {
  setTestPathname('/reports/ar-aging');
  const calls = stubFetch({ 'GET /api/email/status': { configured: false, source: 'none', fromEmail: '', useSenderAddress: true } });
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return null;
  }) as typeof window.open;
  try {
    await mount(<ReportToolbar table={TABLE} reportKey="ar-aging-summary" />);
    await click(button('Email'), 'Email');
    const note = await until(() => $('[data-report-email-setup]'), 'the "email is not set up" note');
    check(textOf(note).includes('Email is not set up for this company file'), `the note says why (got "${textOf(note)}")`);
    equal(note.querySelector('a')?.getAttribute('href'), '/settings?tab=sendForms', 'the note links to Preferences > Send Forms');
    const dialog = $('[role="dialog"]')!;
    await setValue($<HTMLInputElement>('#report-email-to'), 'ap@globex.test');
    check(button('Send', dialog)?.disabled, 'Send stays off without a mail server');

    await click(button('Open in my email program', dialog), 'Open in my email program');
    equal(opened.length, 1, 'one draft opened');
    check(opened[0].startsWith('mailto:?subject=A%2FR%20Aging%20Summary&body='), `a draft with the report title (got ${opened[0]})`);
    await until(() => !$('[role="dialog"]'), 'the dialog closes');
    equal(posted(calls, '/api/export/reports/email').length, 0, 'nothing was posted');
  } finally {
    window.open = realOpen;
  }
});

domTest('Excel names the page when the report key is not known, with the custom header; an error is shown', async () => {
  setTestPathname('/reports/open-invoices');
  const calls = stubFetch({
    'POST /api/export/reports': reply(403, { error: 'You do not have permission to print or export A/R reports.', code: 'FORBIDDEN' }),
  });
  await mount(
    <>
      <Toaster />
      <ReportToolbar table={{ ...TABLE, filename: 'open-invoices', title: 'Open Invoices' }} />
    </>,
  );
  await click(button('Customize'), 'Customize');
  await setValue($<HTMLInputElement>('#report-custom-title'), 'Open items for Globex');
  await click(button('Excel'), 'Excel');
  await until(() => textOf().includes('You do not have permission to print or export A/R reports.'), 'the refusal is shown');
  const [body] = posted(calls, '/api/export/reports');
  check(body, 'the table was posted');
  equal(body.report, '/reports/open-invoices', 'the page names the report');
  equal(body.title, 'Open items for Globex', 'the custom header is the title');
});

const REPORT = {
  key: 'profit-loss',
  title: 'Profit & Loss',
  subtitle: 'January 2026',
  columns: [
    { key: 'label', header: '' },
    { key: 'amount', header: 'Amount', type: 'money' },
  ],
  rows: [{ id: 'income', depth: 0, kind: 'data', cells: { label: 'Total Income', amount: '1000.00' } }],
  basis: 'accrual',
  range: { from: '2026-01-01', to: '2026-01-31', asOf: '2026-01-31' },
};

domTest('Memorize keeps the custom header of a standard report', async () => {
  setTestPathname('/reports/std/profit-loss');
  window.history.replaceState(null, '', window.location.pathname);
  const calls = stubFetch({
    'GET /api/reports/std/profit-loss': REPORT,
    'GET /api/memorized-reports/groups': [],
    'POST /api/memorized-reports': (c: FetchCall) => {
      const b = c.body as { name: string; config: unknown };
      return { id: 'm1', name: b.name, reportType: 'profit-loss', groupId: null, config: b.config };
    },
  });
  await mount(
    <>
      <Toaster />
      <StdReportView reportKey="profit-loss" />
    </>,
  );
  await until(() => textOf().includes('Total Income'), 'the report on screen', 5000);
  await click(button('Customize'), 'Customize');
  await setValue($<HTMLInputElement>('#report-custom-title'), 'Board P&L');
  await setValue($<HTMLInputElement>('#report-custom-subtitle'), 'March board meeting');
  await click(button('Memorize'), 'Memorize');
  const dialog = await until(() => $('[role="dialog"]'), 'the Memorize dialog');
  await click(button('Memorize', dialog), 'Memorize in the dialog');
  const body = await until(() => posted(calls, '/api/memorized-reports')[0], 'the memorized report is saved');
  const display = (body.config as { display?: Record<string, unknown> }).display ?? {};
  equal(display.title, 'Board P&L', 'the custom header is saved');
  equal(display.subtitle, 'March board meeting', 'the custom subtitle is saved');
});

domTest('Opening a memorized report brings its custom header back, on screen and in the files', async () => {
  setTestPathname('/reports/std/profit-loss');
  window.history.replaceState(null, '', `${window.location.pathname}?mem=m1`);
  try {
    const calls = stubFetch({
      'GET /api/reports/std/profit-loss': REPORT,
      'GET /api/memorized-reports': {
        reports: [
          { id: 'm1', name: 'Board pack', reportType: 'profit-loss', groupId: null, config: { params: {}, display: { title: 'Saved header', subtitle: 'Saved subtitle' } } },
        ],
      },
      'POST /api/export/reports': reply(500, { error: 'Export stopped by the test.' }),
    });
    await mount(
      <>
        <Toaster />
        <StdReportView reportKey="profit-loss" />
      </>,
    );
    await until(() => textOf().includes('Saved header') && textOf().includes('Saved subtitle'), 'the saved header on screen', 5000);
    await click(button('Customize'), 'Customize');
    equal($<HTMLInputElement>('#report-custom-title')?.value, 'Saved header', 'Customize shows the saved header');
    equal($<HTMLInputElement>('#report-custom-subtitle')?.value, 'Saved subtitle', 'Customize shows the saved subtitle');
    await click(button('Excel'), 'Excel');
    const body = await until(() => posted(calls, '/api/export/reports')[0], 'the Excel export');
    equal(body.title, 'Saved header', 'the file has the saved header');
    equal(body.subtitle, 'Saved subtitle', 'the file has the saved subtitle');
    equal(body.report, 'profit-loss', "the report's key");
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
  }
});

void runDomTests();
