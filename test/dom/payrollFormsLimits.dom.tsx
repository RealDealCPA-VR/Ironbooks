// Gap audit F26-10 / F39-06: the Payroll Tax Forms screen did not say which Form 941 and Form 940
// lines it never fills in, and a lump-sum payment on Pay Liabilities was not counted as a 941 /
// 940 deposit with nothing said where the payment is made. Both screens now say so.
import * as React from 'react';
import PayrollFormsPage from '@/app/payroll-forms/page';
import PayLiabilitiesPage from '@/app/pay-liabilities/page';
import { button, check, click, domTest, mount, runDomTests, stubFetch, textOf, until } from './kit';

domTest('Payroll Tax Forms: says which 941 and 940 lines are always zero, and that lump sums are not deposits', async () => {
  stubFetch({ 'GET /api/employees': [{ id: 'e1', firstName: 'Ann', lastName: 'Lee', isActive: true }] });
  await mount(<PayrollFormsPage />);
  await until(() => textOf().includes('Download 941'), 'the 941 card');
  const text = textOf();
  check(
    text.includes('lines 5f, 8, 9 and 11 are always zero, because tips, third-party sick pay and payroll tax credits are not tracked'),
    'the 941 card names the lines it never fills in',
  );
  check(text.includes('A lump-sum payment on Pay Liabilities names no tax, so it is not counted as a deposit'), 'the 941 card says lump sums are not deposits');
  check(
    text.includes('lines 9 and 10 are always zero, because wages excluded from state unemployment tax and state unemployment tax paid late are not tracked'),
    'the 940 card names the lines it never fills in',
  );
});

domTest('Pay Liabilities: the lump-sum payment window says it is not a 941 / 940 deposit', async () => {
  stubFetch({
    'GET /api/pay-liabilities': { payrollLiabilitiesDue: '500.00' },
    'GET /api/accounts': [{ id: 'a1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/pay-liabilities/by-item': { asOf: '2026-12-20', items: [], totalAccrued: '0.00', totalPaid: '0.00', balance: '0.00' },
    'GET /api/pay-liabilities/checks': { items: [] },
  });
  await mount(<PayLiabilitiesPage />);
  const payNow = await until(() => button('Pay Now'), 'the lump-sum Pay Now button');
  check(!textOf().includes('does not say which tax it pays'), 'the note is in the payment window, not on the page');
  await click(payNow, 'Pay Now');
  await until(() => textOf().includes('Record Payment'), 'the payment window');
  check(
    textOf().includes('A lump-sum payment does not say which tax it pays, so Form 941 and Form 940 do not count it as a deposit on line 13. To pay a tax deposit, use Pay Payroll Liabilities by Item instead.'),
    'the payment window says a lump sum is not a deposit',
  );
});

void runDomTests();
