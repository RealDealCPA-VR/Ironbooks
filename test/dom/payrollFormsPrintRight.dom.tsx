// Gap audit F31-04, Payroll Tax Forms (app/payroll-forms/page.tsx) in a real browser window
// (test/payrollFormsPrintRight.dom.test.ts): the W-2, 941, 940 and W-3 PDFs need the Print right of
// Payroll Tax Forms, and the server refuses them without it. The four Download buttons used to stay
// live, so such a person got the refusal in a new window; now they are greyed out with the reason.
import * as React from 'react';
import PayrollFormsPage from '@/app/payroll-forms/page';
import { Toaster } from '@/components/ui';
import { unionRoles, type PermissionGrant } from '@/lib/permissions/model';
import { $, button, check, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const FOUR = ['Download W-2', 'Download 941', 'Download 940', 'Download W-3'];
const EMPLOYEES = [{ id: 'emp-1', firstName: 'Ada', lastName: 'Lovelace', isActive: true }];
const REASON = 'Your role cannot print payroll tax forms. Ask your administrator for access.';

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

/** The windows the page asked to open (the PDFs). */
let opened: string[] = [];
window.open = ((url?: string | URL) => {
  opened.push(String(url ?? ''));
  return null;
}) as typeof window.open;

/** The page for a person with this role (null: the rights cannot be read). */
async function pageFor(grant: PermissionGrant | null) {
  opened = [];
  stubFetch({
    ...(grant ? { 'GET /api/auth/me': me(grant) } : {}),
    'GET /api/employees': EMPLOYEES,
  });
  await mount(
    <>
      <PayrollFormsPage />
      <Toaster />
    </>,
  );
  await until(() => (textOf().includes('Ada Lovelace') ? true : null), 'the employee list');
  // The rights arrive after the first paint.
  await settle(100);
}

const off = (label: string) => Boolean(button(label)?.disabled);

domTest('View without Print: the four Download buttons are greyed out, with the reason', async () => {
  await pageFor({ 'reports_payroll.tax_forms': ['view'] });
  for (const label of FOUR) await until(() => off(label) || null, `${label} is greyed out`);
  for (const label of FOUR) equal(button(label)?.title, REASON, `${label} says why`);
  const note = $('[data-payroll-forms-print-locked]');
  check(note && textOf(note).includes(REASON), 'the page says why');
  button('Download 941')!.click();
  button('Download W-2')!.click();
  await settle();
  equal(opened.length, 0, 'no window opens for the refusal');
});

domTest('with the Print right every form downloads', async () => {
  await pageFor({ 'reports_payroll.tax_forms': ['view', 'print'] });
  for (const label of FOUR) check(!off(label), `${label} is offered`);
  check(!$('[data-payroll-forms-print-locked]'), 'no note');
  for (const label of FOUR) button(label)!.click();
  await settle();
  equal(opened.length, 4, 'each button opens its PDF');
  check(opened[0].startsWith('/api/payroll/w2?employeeId=emp-1&year='), `the W-2 of the chosen employee (${opened[0]})`);
  check(opened[1].startsWith('/api/payroll/941?quarter='), `the 941 (${opened[1]})`);
  check(opened[2].startsWith('/api/payroll/940?year='), `the 940 (${opened[2]})`);
  check(opened[3].startsWith('/api/payroll/w3?year='), `the W-3 (${opened[3]})`);
});

domTest("another payroll report's Print right does not print the tax forms", async () => {
  await pageFor({ 'reports_payroll.payroll': ['view', 'print'], 'reports_payroll.tax_forms': ['view'] });
  for (const label of FOUR) await until(() => off(label) || null, `${label} is greyed out`);
});

domTest('when the rights cannot be read, the buttons are offered and the server decides', async () => {
  await pageFor(null);
  for (const label of FOUR) check(!off(label), `${label} is offered`);
  check(!$('[data-payroll-forms-print-locked]'), 'no note');
});

runDomTests();
