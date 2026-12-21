// Review C8 (gap audit F02-12): an edit form fills from the LAST record asked for. A slow answer
// for one opened before it used to arrive afterwards and take the form over, so one record was
// shown and the other one saved. Invoices are tested in everydayForms.dom.tsx and Receive
// Payments in receivePayments.dom.tsx; here Enter Bills and Edit Paycheck.
// Registered in test/lateAnswers.dom.test.ts.
import * as React from 'react';
import BillsPage from '@/app/bills/page';
import { EditPaycheckModal } from '@/app/employees/EditPaycheckModal';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VENDOR = id(1);
const RENT = id(2);
const BANK = id(3);
const FIRST = id(10);
const SECOND = id(11);

/** A promise the test lets go of when it wants the slow answer to arrive. */
function held() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { gate, release: () => release() };
}

domTest('Enter Bills: a slow answer for a bill opened first does not replace the bill opened after it', async () => {
  const bill = (billId: string, billNumber: string, memo: string) => ({
    id: billId,
    vendorId: VENDOR,
    billNumber,
    date: '2026-11-10T00:00:00.000Z',
    dueDate: null,
    total: '1200.00',
    amountPaid: '0',
    amountCredited: '0',
    balanceDue: '1200.00',
    status: 'open',
    memo,
    terms: null,
    classId: null,
  });
  const detail = (billId: string, billNumber: string, memo: string, amount: string, n: number) => ({
    ...bill(billId, billNumber, memo),
    lines: [{ id: id(n), accountId: RENT, itemId: null, description: memo, quantity: '1', amount, classId: null, customerId: null, jobId: null }],
  });
  const slow = held();
  stubFetch({
    'GET /api/bills': [bill(FIRST, 'B-1', 'October rent'), bill(SECOND, 'B-2', 'November rent')],
    [`GET /api/bills/${FIRST}`]: async () => {
      await slow.gate;
      return detail(FIRST, 'B-1', 'October rent', '1100.00', 100);
    },
    [`GET /api/bills/${SECOND}`]: detail(SECOND, 'B-2', 'November rent', '1200.00', 101),
    'GET /api/vendors': [{ id: VENDOR, displayName: 'Landlord LLC', isActive: true }],
    'GET /api/accounts': [
      { id: BANK, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true },
      { id: RENT, code: '6100', name: 'Rent', type: 'expense', subtype: 'operating_expenses', isActive: true },
    ],
    'GET /api/items': { items: [] },
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
  });
  await mount(
    <>
      <BillsPage />
      <Toaster />
    </>,
  );
  const editOf = (number: string) => {
    const row = $$('table tbody tr').find((r) => textOf(r).includes(number));
    return row ? button(/Edit/, row) : null;
  };
  await click(await until(() => editOf('B-1'), 'the Edit button of B-1'), 'Edit B-1');
  await click(await until(() => editOf('B-2'), 'the Edit button of B-2'), 'Edit B-2');
  await until(() => $<HTMLInputElement>('#bill-number')?.value === 'B-2', 'bill B-2 opens');
  equal($<HTMLInputElement>('#bill-memo')?.value, 'November rent', 'B-2 memo');

  slow.release();
  await settle(300);
  equal($<HTMLInputElement>('#bill-number')?.value, 'B-2', 'still bill B-2 after the slow answer for B-1');
  equal($<HTMLInputElement>('#bill-memo')?.value, 'November rent', 'still the memo of B-2');
  check(!$$<HTMLInputElement>('[role="dialog"] input').some((i) => i.value === 'October rent' || i.value === '1100.00'), 'nothing of B-1 in the form');
  check(!$$('table tbody tr').some((r) => r.querySelector('[aria-busy="true"], .animate-spin')), 'no Edit button is left spinning');
  await unmount();
});

let openPaycheck: (id: string) => void = () => {};
function PaycheckHost() {
  const [pcId, setPcId] = React.useState<string | null>(null);
  openPaycheck = setPcId;
  return <EditPaycheckModal paycheckId={pcId} employeeName="Hana Hourly" onClose={() => setPcId(null)} onSaved={() => {}} />;
}

domTest('Edit Paycheck: a slow answer for the paycheck opened first does not fill the window of the one opened after it', async () => {
  const paycheck = (pcId: string, payDate: string, gross: string) => ({
    id: pcId,
    payDate: `${payDate}T00:00:00.000Z`,
    periodStart: null,
    periodEnd: null,
    lines: [
      { kind: 'earning', name: 'Salary', amount: gross, payrollItemId: null },
      { kind: 'tax', name: 'Federal Withholding', amount: '100.00', payrollItemId: null },
    ],
  });
  const slow = held();
  stubFetch({
    'GET /api/payroll-items': [],
    'GET /api/payroll/pc-1': async () => {
      await slow.gate;
      return paycheck('pc-1', '2026-10-30', '1500.00');
    },
    'GET /api/payroll/pc-2': paycheck('pc-2', '2026-11-13', '2000.00'),
  });
  await mount(
    <>
      <PaycheckHost />
      <Toaster />
    </>,
  );
  openPaycheck('pc-1');
  await settle(100);
  openPaycheck('pc-2');
  await until(() => $<HTMLInputElement>('#epc-date')?.value === '2026-11-13', 'the second paycheck opens');
  const shown = () => $$<HTMLInputElement>('[role="dialog"] input').map((i) => i.value);
  check(shown().some((v) => v === '2000.00' || v === '2000'), `the second paycheck's pay is shown (got ${JSON.stringify(shown())})`);

  slow.release();
  await settle(300);
  equal($<HTMLInputElement>('#epc-date')?.value, '2026-11-13', 'still the date of the second paycheck');
  check(!shown().some((v) => v === '1500.00' || v === '1500'), 'nothing of the first paycheck in the window');
  await unmount();
});

void runDomTests();
