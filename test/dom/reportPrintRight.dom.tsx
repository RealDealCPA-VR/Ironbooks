// Gap audit F31-04, the report toolbar (app/reports/_components/ReportToolbar.tsx) in a real browser
// window (test/reportPrintRight.dom.test.ts): unticking a report's Print right in the role editor
// used to leave CSV and Excel live (PDF / Print / Email were greyed only on some pages). Now all
// five follow the report's Print right, by the same rule the server applies to the files
// (lib/reports/exportRight.ts).
import * as React from 'react';
import ReportToolbar, { type ExportTable } from '@/app/reports/_components/ReportToolbar';
import ReportBuilderPage from '@/app/reports/builder/page';
import { Toaster } from '@/components/ui';
import { unionRoles, type PermissionGrant } from '@/lib/permissions/model';
import { setTestPathname } from './stubs/next-navigation';
import { $, button, check, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const TABLE: ExportTable = {
  filename: 'sales-by-customer-summary',
  title: 'Sales by Customer Summary',
  columns: [{ header: 'Customer' }, { header: 'Total', numeric: true }],
  rows: [['Globex LLC', 120.5]],
};
const FIVE = ['CSV', 'Excel', 'PDF', 'Print', 'Email'];

/** What GET /api/auth/me answers for a person holding this one role. */
function me(grant: PermissionGrant) {
  const access = unionRoles([{ key: 'custom', name: 'Custom', description: '', builtin: false, permissions: grant, flags: {} }]);
  return {
    id: 'u1',
    email: 'clerk@acme.test',
    name: 'Clerk',
    totpEnabled: false,
    companyId: 'c1',
    roleKeys: ['custom'],
    permissions: access.permissions,
    activities: access.activities,
    flags: access.flags,
    isAdmin: false,
  };
}

async function toolbarFor(grant: PermissionGrant, reportKey: string) {
  setTestPathname(`/reports/std/${reportKey}`);
  stubFetch({ 'GET /api/auth/me': me(grant) });
  await mount(
    <>
      <Toaster />
      <ReportToolbar table={{ ...TABLE, filename: reportKey }} reportKey={reportKey} />
    </>,
  );
  // The rights arrive after the first paint.
  await settle(100);
}

const off = (label: string) => Boolean(button(label)?.disabled);

domTest('View without Print: CSV, Excel, PDF, Print and Email are all greyed out, with the reason', async () => {
  await toolbarFor({ 'reports_sales.sales': ['view'] }, 'sales-by-customer-summary');
  for (const label of FIVE) await until(() => off(label) || null, `${label} is greyed out`);
  const note = $('[data-report-print-locked]');
  check(note && textOf(note).includes('Your role cannot print or export this report.'), 'the toolbar says why');
  equal(button('CSV')?.title, 'Your role cannot print or export this report. Ask your administrator for access.', 'CSV tells why');
});

domTest('with the Print right every button is offered', async () => {
  await toolbarFor({ 'reports_sales.sales': ['view', 'print'] }, 'sales-by-customer-summary');
  await settle(100);
  for (const label of FIVE) check(!off(label), `${label} is offered`);
  check(!$('[data-report-print-locked]'), 'no note');
});

domTest("another report's Print right does not count; Company & Financial Print still does", async () => {
  await toolbarFor({ 'reports_sales.receivables': ['view', 'print'], 'reports_sales.sales': ['view'] }, 'sales-by-customer-summary');
  await until(() => off('CSV') || null, 'A/R Print does not print Sales reports');
  await toolbarFor({ 'reports_financial.company': ['view', 'print'], 'reports_sales.sales': ['view'] }, 'sales-by-customer-summary');
  await settle(100);
  for (const label of FIVE) check(!off(label), `${label} is offered with Company & Financial Print`);
});

domTest('a report with no Print box of its own keeps CSV and Print; the files say why they are off', async () => {
  await toolbarFor({ sales_tax: ['view'] }, 'sales-tax-liability');
  await until(() => off('Excel') || null, 'Excel is greyed out (the server refuses it)');
  check(off('PDF') && off('Email'), 'PDF and Email are greyed out');
  check(!off('CSV') && !off('Print'), 'CSV and Print stay, as before');
  const note = $('[data-report-print-locked]');
  check(note && textOf(note).includes('cannot save this report as Excel or PDF or email it'), 'the toolbar says what is held back');
});

domTest('when the rights cannot be read, everything is offered and the server decides', async () => {
  setTestPathname('/reports/std/sales-by-customer-summary');
  stubFetch({});
  await mount(<ReportToolbar table={TABLE} reportKey="sales-by-customer-summary" />);
  await settle(100);
  for (const label of FIVE) check(!off(label), `${label} is offered`);
});

// The Report Builder has its own Download CSV (not the toolbar): it follows Custom Reports' Print.
async function builderFor(grant: PermissionGrant) {
  window.history.replaceState(null, '', '?');
  stubFetch({
    'GET /api/auth/me': me(grant),
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/memorized-reports': [],
    'POST /api/report-builder': {
      rows: [{ key: 'revenue', label: 'Globex Consulting Income', debit: '0.00', credit: '120.50', net: '-120.50' }],
      totals: { debit: '0.00', credit: '120.50', net: '-120.50' },
      generatedAt: '2026-12-20T12:00:00.000Z',
    },
  });
  await mount(
    <>
      <ReportBuilderPage />
      <Toaster />
    </>,
  );
  await settle(100);
  const run = await until(() => button('Run Report'), 'the Run Report button', 4000);
  run.click();
  await until(() => (textOf().includes('Globex Consulting Income') ? true : null), 'the report rows', 4000);
  await settle(100);
}

domTest('Report Builder: Download CSV needs the Print right of Custom Reports', async () => {
  await builderFor({ 'reports_financial.custom': ['view'] });
  check(off('Download CSV'), 'Download CSV is greyed out with View alone');
  equal(button('Download CSV')?.title, 'Your role cannot print or export this report. Ask your administrator for access.', 'it says why');

  await builderFor({ 'reports_financial.custom': ['view', 'print'] });
  check(!off('Download CSV'), 'Download CSV is offered with Print');
});

runDomTests();
