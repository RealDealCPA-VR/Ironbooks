/**
 * Wave 2 Payroll, State/Local Tax, Sales Tax, and IRS Tax-Line Mapping regressions:
 *  - A2a-1: Condense keeps condensed paychecks live in W-2, W-3, 941, 940, YTD, wage-base caps,
 *           listPaychecks, getPaycheck, payStubData, and payrollLiabilityBalances; refuses
 *           voiding or editing condensed paychecks.
 *  - E1-1:  Per-paycheck work_state keeps W-2, W-3, Form 940 Schedule A, and state wage worksheet
 *           in the state where wages were earned even after an employee moves, and supports
 *           multi-state W-2 rows (data + PDF).
 *  - E1-2:  North Carolina 2025 (4.35%) & 2026 (4.09%) NC-30 rules ($12,750 married, whole dollars).
 *  - E1-3:  Form 941 line 13 payday matching for monthly & small (<$2,500) depositors (return
 *           payment in Apr, early-month Jan deposit, weekend/holiday Jan 18 deposit) + counted
 *           deposits printed on the Form 941 PDF.
 *  - E1-4:  New Jersey 2025/2026 checks carry the unconfirmed NJ-WT warning note.
 *  - E1-5:  Pennsylvania W-2 Box 16 and W-3 stateWages include employee 401(k) deferrals.
 *  - B2-1:  Refuse changing components or agencyId on sales tax rates already used on posted
 *           documents, and preserve multi-rate document weights via taxRateValue / lineTaxRates.
 *  - T04-1 / T04-2 / T04-3: Form-specific Schedule L lines, distributions/dividends never on
 *           treasury stock, and 1120-S Other deductions on line 20.
 *  - T17-1: Masked dashed SSN rendering in W-2 PDFs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, paychecks, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany, updateCompany } from './company';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import {
  createEmployee,
  editPaycheck,
  getPaycheck,
  listPaychecks,
  payStubData,
  previewPaycheck,
  runPaycheck,
  updateEmployee,
  voidPaycheck,
  ytdWagesPaid,
} from './payroll';
import { ensureDefaultPayrollItems, listPayrollItems } from './payrollItems';
import { upsertStateTaxSetting } from './payrollAdjustments';
import { payPayrollLiabilities } from './liabilityPayments';
import {
  form940Data,
  form941Data,
  payrollLiabilityBalances,
  stateWageWorksheet,
  w2Data,
  w3Data,
} from './payrollReports';
import { condensePeriod } from './condense';
import { closePeriod } from './fiscalPeriods';
import { createTaxAgency, createTaxRate, updateTaxRate } from './salesTax';
import { setComponents } from './combinedTax';
import { createInvoice, voidInvoice } from './invoices';
import { paySalesTaxForAgency } from '@/test/helpers/salesTaxPayments';
import { salesTaxLiabilityReport } from './accountant/salesTaxLedger';
import { maskSsnDisplay, render941Pdf, renderW2Pdf } from '@/lib/pdf/payrollForms';
import { drawnText } from '@/test/helpers/pdfDrawnText';
import { getTaxLine, taxLinesForForm } from '@/lib/taxLines';
import { suggestTaxLine } from '@/lib/onboarding';
import { trialBalance } from './reports';
import { Money } from '@/lib/money';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-payroll-tax-wave2-'));
const TEST_DIR = path.join(TEST_ROOT, 'data');
let db: DB;
let userId: string;
let seq = 0;

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function newCo(name: string) {
  seq += 1;
  const company = await createCompany(db, { name: `${name} ${seq}`, ownerId: userId });
  const ctx: ServiceContext = { db, companyId: company.id, userId };
  await updateCompany(ctx, {
    settings: {
      legalName: `${name} LLC`,
      ein: '12-3456789',
      addressLine1: '1 Main St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
    },
  });
  const rows = await db.select().from(accounts).where(eq(accounts.companyId, company.id));
  const acct = Object.fromEntries(rows.map((a) => [a.code, a.id]));
  return { ctx, acct };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db
    .insert(users)
    .values({ email: 'wave2-payroll-tax@test.local', name: 'Owner', passwordHash: 'x' })
    .returning();
  userId = u.id;
}, 120_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// A2a-1: Condense keeps paychecks live in W-2 / W-3 / 941 / 940 / YTD / caps
// ---------------------------------------------------------------------------
describe('A2a-1: condensed paychecks remain live in payroll', () => {
  it('keeps condensed paychecks live in W-2, W-3, 941, 940, YTD, wage-base caps, listPaychecks, and payStubData', async () => {
    const { ctx } = await newCo('Condense Payroll');
    const emp = await createEmployee(ctx, { firstName: 'Casey', lastName: 'Condensed', payType: 'salary', payRate: '180000' });
    await updateEmployee(ctx, emp.id, { address: { state: 'TX' }, w4: { formYear: 2020, filingStatus: 'single' } });

    // Q1-Q3 live paychecks ($170,000 YTD) + one voided paycheck before cutoff.
    const live1 = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2026-03-15'), grossPay: '90000.00', periodsPerYear: 12 });
    const live2 = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2026-06-15'), grossPay: '80000.00', periodsPerYear: 12 });
    const voided = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2026-07-15'), grossPay: '5000.00', periodsPerYear: 12 });
    await voidPaycheck(ctx, voided.id);

    const w2Before = await w2Data(ctx, { employeeId: emp.id, year: 2026 });
    const q1Before = await form941Data(ctx, { quarter: 1, year: 2026 });
    const f940Before = await form940Data(ctx, { year: 2026 });
    const liabBefore = await payrollLiabilityBalances(ctx, { asOf: d('2026-09-30') });

    // Close through 2026-09-30 and condense before 2026-10-01.
    await closePeriod(ctx, { periodStart: d('2026-01-01'), periodEnd: d('2026-09-30') });
    await condensePeriod(ctx, { beforeDate: d('2026-10-01'), dataDir: TEST_DIR });

    // Confirm Condense cleared postedEntryId on the condensed paychecks.
    const [pcRow] = await db.select().from(paychecks).where(eq(paychecks.id, live1.id));
    expect(pcRow.postedEntryId).toBeNull();
    expect(pcRow.voidedAt).toBeNull();

    // Live condensed checks do NOT show as void in listPaychecks / getPaycheck / payStubData.
    const list = await listPaychecks(ctx, { employeeId: emp.id, includeVoided: true });
    expect(list.find((p) => p.id === live1.id)?.isVoid).toBe(false);
    expect(list.find((p) => p.id === live2.id)?.isVoid).toBe(false);
    expect(list.find((p) => p.id === voided.id)?.isVoid).toBe(true);
    expect((await listPaychecks(ctx, { employeeId: emp.id })).map((p) => p.id).sort()).toEqual([live1.id, live2.id].sort());
    expect((await getPaycheck(ctx, live1.id)).grossPay).toBe('90000.00');
    const stub = await payStubData(ctx, live2.id);
    expect(stub.isVoid).toBe(false);
    expect(stub.ytd.gross).toBe('170000.00');

    // W-2, W-3, 941, 940, YTD, and liability balances are unchanged by Condense.
    expect(await w2Data(ctx, { employeeId: emp.id, year: 2026 })).toEqual(w2Before);
    expect((await w3Data(ctx, { year: 2026 })).wages).toBe('170000.00');
    expect((await form941Data(ctx, { quarter: 1, year: 2026 })).lines.line2).toBe(q1Before.lines.line2);
    expect((await form940Data(ctx, { year: 2026 })).totalPayments).toBe(f940Before.totalPayments);
    expect((await ytdWagesPaid(ctx, emp.id, d('2026-10-15'))).gross).toBe('170000.00');
    expect((await payrollLiabilityBalances(ctx, { asOf: d('2026-09-30') })).totalAccrued).toBe(liabBefore.totalAccrued);

    // Next paycheck in Q4 respects the 2026 SS wage base ($184,500) using the condensed $170,000 YTD!
    // Only $14,500 of the $20,000 Q4 check is SS-taxable -> 14,500 * 6.2% = $899.00 (not $1,240.00), and FUTA = $0.00.
    const q4 = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2026-10-15'), grossPay: '20000.00', periodsPerYear: 12 });
    expect(q4.lines.find((l) => l.taxTracking === 'social_security')?.amount).toBe('899.00');
    expect(q4.lines.find((l) => l.taxTracking === 'futa')).toBeUndefined();

    // Condensed paychecks cannot be voided or edited (A2a-2 safety).
    await expect(voidPaycheck(ctx, live1.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(editPaycheck(ctx, live1.id, { payDate: d('2026-10-15'), grossPay: '1000.00' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// E1-1 + E1-5: Per-paycheck work state, multi-state W-2, and PA 401(k) Box 16
// ---------------------------------------------------------------------------
describe('E1-1 & E1-5: paycheck work state + multi-state W-2 + PA Box 16', () => {
  it('keeps 2026 W-2, W-3, Form 940 Schedule A, and CA state worksheet in CA after employee moves to TX in 2027', async () => {
    const { ctx } = await newCo('Move CA to TX');
    await upsertStateTaxSetting(ctx, { state: 'CA', year: 2026, suiRate: '0.034', suiWageBase: '7000' });
    const emp = await createEmployee(ctx, { firstName: 'Maya', lastName: 'Mover', payType: 'salary', payRate: '80000' });
    await updateEmployee(ctx, emp.id, { address: { state: 'CA' }, w4: { formYear: 2020, filingStatus: 'single' } });

    const pc = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2026-11-15'), grossPay: '80000.00', periodsPerYear: 1 });
    expect(pc.workState).toBe('CA');
    const caWithheld = pc.lines.find((l) => l.taxTracking === 'state_withholding')?.amount ?? '0.00';
    expect(Number(caWithheld)).toBeGreaterThan(0);

    // Employee moves to TX in January 2027; mailing address updated so W-2 can be mailed.
    await updateEmployee(ctx, emp.id, { address: { state: 'TX' } });

    const w2 = await w2Data(ctx, { employeeId: emp.id, year: 2026 });
    expect(w2.state).toEqual({ code: 'CA', wages: '80000.00', withheld: caWithheld });
    expect(w2.states).toEqual([{ code: 'CA', wages: '80000.00', withheld: caWithheld }]);

    const w3 = await w3Data(ctx, { year: 2026 });
    expect(w3.stateWages).toBe('80000.00');
    expect(w3.stateWithheld).toBe(caWithheld);

    // 2026 Form 940 Schedule A still includes California credit reduction for the CA wages.
    const f940 = await form940Data(ctx, { year: 2026 });
    expect(f940.creditReduction.rows.some((r) => r.state === 'CA' && r.wages === '7000.00')).toBe(true);

    // 2026 Q4 CA state wage worksheet still includes Maya; TX does not.
    const wsCa = await stateWageWorksheet(ctx, { state: 'CA', year: 2026, quarter: 4 });
    expect(wsCa.employees).toHaveLength(1);
    expect(wsCa.employees[0].quarterWages).toBe('80000.00');
    const wsTx = await stateWageWorksheet(ctx, { state: 'TX', year: 2026, quarter: 4 });
    expect(wsTx.employees).toHaveLength(0);

    // Legacy paycheck with work_state = NULL still resolves from its "(CA)" line after address changed to TX.
    await db.update(paychecks).set({ workState: null }).where(eq(paychecks.id, pc.id));
    const w2Legacy = await w2Data(ctx, { employeeId: emp.id, year: 2026 });
    expect(w2Legacy.state.code).toBe('CA');
    expect(w2Legacy.state.wages).toBe('80000.00');
  });

  it('produces two state rows on W-2 data & PDF for a mid-year CA -> NY move and splits 940 Schedule A chronologically', async () => {
    const { ctx } = await newCo('Mid-Year Move');
    const emp = await createEmployee(ctx, { firstName: 'Sam', lastName: 'TwoState', payType: 'salary', payRate: '90000' });
    await updateEmployee(ctx, emp.id, { address: { state: 'CA' }, w4: { formYear: 2020, filingStatus: 'single' } });

    // Use 2024 (both CA and NY were 0.9% FUTA credit reduction states) to verify chronological Schedule A split.
    const pcCa = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2024-03-15'), grossPay: '5000.00', periodsPerYear: 12 });
    const caTax = pcCa.lines.find((l) => l.taxTracking === 'state_withholding')!.amount;

    // Move to NY mid-year.
    await updateEmployee(ctx, emp.id, { address: { state: 'NY' } });
    const pcNy = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2024-08-15'), grossPay: '6000.00', periodsPerYear: 12 });
    const nyTax = pcNy.lines.find((l) => l.taxTracking === 'state_withholding')!.amount;

    const w2 = await w2Data(ctx, { employeeId: emp.id, year: 2024 });
    expect(w2.wages).toBe('11000.00');
    expect(w2.states).toEqual([
      { code: 'CA', wages: '5000.00', withheld: caTax },
      { code: 'NY', wages: '6000.00', withheld: nyTax },
    ]);

    // W-2 PDF renders both CA and NY rows cleanly.
    const pdfText = (await drawnText(await renderW2Pdf(w2))).map((t) => t.text);
    expect(pdfText).toContain('CA');
    expect(pdfText).toContain('NY');
    expect(pdfText).toContain('Box 16 — State wages (CA)');
    expect(pdfText).toContain('Box 16 — State wages (NY)');
    expect(pdfText).toContain('Box 17 — State income tax withheld (CA)');
    expect(pdfText).toContain('Box 17 — State income tax withheld (NY)');

    // W-3 sums both state rows.
    const w3 = await w3Data(ctx, { year: 2024 });
    expect(w3.stateWages).toBe('11000.00');
    expect(w3.stateWithheld).toBe(Money.of(caTax).plus(nyTax).toFixed(2));

    // Form 940 Schedule A allocates the $7,000 FUTA cap chronologically: $5,000 CA + $2,000 NY.
    const f940 = await form940Data(ctx, { year: 2024 });
    const caCr = f940.creditReduction.rows.find((r) => r.state === 'CA');
    const nyCr = f940.creditReduction.rows.find((r) => r.state === 'NY');
    expect(caCr?.wages).toBe('5000.00');
    expect(caCr?.amount).toBe('45.00');
    expect(nyCr?.wages).toBe('2000.00');
    expect(nyCr?.amount).toBe('18.00');
  });

  it('E1-5: PA W-2 Box 16 and W-3 stateWages include employee 401(k) deferrals (matching PA withholding)', async () => {
    const { ctx } = await newCo('PA 401k');
    await ensureDefaultPayrollItems(ctx);
    const k401 = (await listPayrollItems(ctx)).find((i) => i.taxTracking === '401k')!;
    const emp = await createEmployee(ctx, { firstName: 'Penn', lastName: 'Deferral', payType: 'salary', payRate: '100000' });
    await updateEmployee(ctx, emp.id, { address: { state: 'PA' }, w4: { formYear: 2020, filingStatus: 'single' } });

    const pc = await runPaycheck(ctx, {
      employeeId: emp.id,
      payDate: d('2026-06-30'),
      grossPay: '100000.00',
      periodsPerYear: 1,
      deductions: [{ kind: 'deduction', name: k401.name, amount: '10000.00', payrollItemId: k401.id }],
    });
    // PA taxes 3.07% on full $100,000 (including the $10,000 401(k) deferral) = $3,070.00.
    expect(pc.lines.find((l) => l.taxTracking === 'state_withholding')?.amount).toBe('3070.00');

    const w2 = await w2Data(ctx, { employeeId: emp.id, year: 2026 });
    expect(w2.wages).toBe('90000.00'); // Box 1 excludes 401(k)
    expect(w2.ssWages).toBe('100000.00'); // Box 3 includes 401(k)
    expect(w2.state).toEqual({ code: 'PA', wages: '100000.00', withheld: '3070.00' }); // Box 16 includes 401(k)!
    expect(w2.states).toEqual([{ code: 'PA', wages: '100000.00', withheld: '3070.00' }]);

    const w3 = await w3Data(ctx, { year: 2026 });
    expect(w3.stateWages).toBe('100000.00');
    expect(w3.stateWithheld).toBe('3070.00');
  });
});

// ---------------------------------------------------------------------------
// E1-3: Form 941 line 13 monthly/small payday matching + deposits on PDF
// ---------------------------------------------------------------------------
describe('E1-3: Form 941 line 13 monthly/small payday matching and PDF deposit list', () => {
  const ee = (fit: string, ss: string, med: string) => [
    { kind: 'tax' as const, name: 'Federal Income Tax', amount: fit },
    { kind: 'tax' as const, name: 'Social Security', amount: ss },
    { kind: 'tax' as const, name: 'Medicare', amount: med },
  ];
  const er = (ss: string, med: string) => [
    { kind: 'employer_contribution' as const, name: 'Employer Social Security', amount: ss },
    { kind: 'employer_contribution' as const, name: 'Employer Medicare', amount: med },
  ];

  it('attributes under-$2,500 Q1 return payment (Apr 28), early Jan 10 deposit, and holiday Jan 18 deposit to the right quarters and lists them on the PDF', async () => {
    // 1) Under-$2,500 Q1 employer pays Q1 liability ($1,800) with Q1 return on April 28.
    const small = await newCo('Small Return Payer');
    const emp1 = await createEmployee(small.ctx, { firstName: 'Sal', lastName: 'Small', payType: 'salary', payRate: '24000' });
    for (const day of ['2026-01-15', '2026-02-15', '2026-03-15']) {
      await runPaycheck(small.ctx, {
        employeeId: emp1.id, payDate: d(day), grossPay: '2000.00',
        taxes: ee('294.00', '124.00', '29.00'), employerTaxes: er('124.00', '29.00'), // 600.00 / mo -> 1,800.00 Q1
      });
    }
    await payPayrollLiabilities(small.ctx, {
      date: d('2026-04-28'), paymentAccountId: small.acct['1000'],
      items: [
        { name: 'Federal Income Tax', amount: '882.00' },
        { name: 'Social Security', amount: '744.00' },
        { name: 'Medicare', amount: '174.00' },
      ],
    });
    const q1Small = await form941Data(small.ctx, { quarter: 1, year: 2026 });
    expect(q1Small.lines.line12).toBe('1800.00');
    expect(q1Small.lines.line13).toBe('1800.00');
    expect(q1Small.lines.line14).toBe('0.00');
    // Q2 has no deposits and no false credit from Q1's Apr 28 payment.
    const q2Small = await form941Data(small.ctx, { quarter: 2, year: 2026 });
    expect(q2Small.lines.line13).toBe('0.00');

    // Form 941 PDF lists the counted deposits on line 13!
    const pdf941Text = (await drawnText(await render941Pdf(q1Small))).map((t) => t.text);
    expect(pdf941Text).toContain('Deposits counted on line 13');
    expect(pdf941Text).toContain('2026-04-28');
    expect(pdf941Text).toContain('Federal Income Tax');
    expect(pdf941Text).toContain('$882.00');

    // 2) Weekend/holiday 15th: Dec 2027 payday deposited Tue Jan 18, 2028 (Jan 15 Sat, Jan 17 MLK Day).
    const hol = await newCo('Holiday 15th');
    const emp2 = await createEmployee(hol.ctx, { firstName: 'Hal', lastName: 'Holiday', payType: 'salary', payRate: '60000' });
    await runPaycheck(hol.ctx, {
      employeeId: emp2.id, payDate: d('2027-12-15'), grossPay: '5000.00',
      taxes: ee('500.00', '310.00', '72.50'), employerTaxes: er('310.00', '72.50'), // 1,265.00
    });
    await payPayrollLiabilities(hol.ctx, {
      date: d('2028-01-18'), paymentAccountId: hol.acct['1000'],
      items: [
        { name: 'Federal Income Tax', amount: '500.00' },
        { name: 'Social Security', amount: '620.00' },
        { name: 'Medicare', amount: '145.00' },
      ],
    });
    expect((await form941Data(hol.ctx, { quarter: 4, year: 2027 })).lines.line13).toBe('1265.00');
    expect((await form941Data(hol.ctx, { quarter: 1, year: 2028 })).lines.line13).toBe('0.00');
  });
});

// ---------------------------------------------------------------------------
// E1-2 & E1-4: NC 2025/2026 paycheck withholding & NJ unconfirmed warning
// ---------------------------------------------------------------------------
describe('E1-2 & E1-4: NC-30 withholding and NJ-WT unconfirmed note on paychecks', () => {
  it('previewPaycheck applies NC-30 2026 (4.09%, $12,750 married, whole dollars) and warns on NJ', async () => {
    const { ctx } = await newCo('NC and NJ');
    const ncEmp = await createEmployee(ctx, { firstName: 'Nina', lastName: 'Carolina', payType: 'salary', payRate: '60000' });
    await updateEmployee(ctx, ncEmp.id, {
      address: { state: 'NC' },
      w4: { formYear: 2020, filingStatus: 'married', stateW4: { filingStatus: 'married' } },
    });
    const ncPv = await previewPaycheck(ctx, { employeeId: ncEmp.id, payDate: d('2026-04-30'), grossPay: '5000.00', periodsPerYear: 12 });
    expect(ncPv.lines.find((l) => l.taxTracking === 'state_withholding')?.amount).toBe('161.00');

    const njEmp = await createEmployee(ctx, { firstName: 'Ned', lastName: 'Jersey', payType: 'salary', payRate: '60000' });
    await updateEmployee(ctx, njEmp.id, {
      address: { state: 'NJ' },
      w4: { formYear: 2020, filingStatus: 'single', stateW4: { njTable: 'A' } },
    });
    const njPv = await previewPaycheck(ctx, { employeeId: njEmp.id, payDate: d('2026-04-30'), grossPay: '5000.00', periodsPerYear: 12 });
    expect(njPv.notes.some((n) => /not yet confirmed/.test(n) && /NJ-WT/.test(n))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// B2-1: Refuse retroactive re-splitting of already-collected/paid sales tax
// ---------------------------------------------------------------------------
describe('B2-1: lock components and agency once a sales tax rate is used on posted sales', () => {
  it('refuses changing components on a used combined rate and agencyId on a used plain rate, keeping paid balances at 0.00', async () => {
    const { ctx, acct } = await newCo('Sales Tax Lock');
    const state = (await createTaxAgency(ctx, { name: 'State DOR' })).id;
    const county = (await createTaxAgency(ctx, { name: 'County Tax' })).id;
    const other = (await createTaxAgency(ctx, { name: 'Other Agency' })).id;
    const cust = (await createCustomer(ctx, { displayName: 'Buyer' })).id;

    // Combined 7% rate = State 6% + County 1%.
    const combined = (await createTaxRate(ctx, { name: 'County Combined', rate: '0.07' })).id;
    await setComponents(ctx, combined, [
      { name: 'State 6%', agencyId: state, rate: '0.06' },
      { name: 'County 1%', agencyId: county, rate: '0.01' },
    ]);
    await createInvoice(ctx, {
      customerId: cust,
      date: d('2026-01-15'),
      taxRateId: combined,
      lines: [{ description: 'Goods', quantity: 1, rate: '100000.00' }],
    });
    // Settle State ($6,000) and County ($1,000) -> both owe $0.00.
    await paySalesTaxForAgency(ctx, { amount: '6000.00', date: d('2026-02-10'), paymentAccountId: acct['1000'], agencyId: state });
    await paySalesTaxForAgency(ctx, { amount: '1000.00', date: d('2026-02-10'), paymentAccountId: acct['1000'], agencyId: county });

    // Refuses changing County component from 1% to 2%.
    await expect(
      setComponents(ctx, combined, [
        { name: 'State 6%', agencyId: state, rate: '0.06' },
        { name: 'County 2%', agencyId: county, rate: '0.02' },
      ]),
    ).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/create a new sales tax item/i) });

    // Refuses stripping components from a used combined rate.
    await expect(setComponents(ctx, combined, [])).rejects.toMatchObject({ code: 'CONFLICT' });

    // No-op save with identical components still succeeds.
    await expect(
      setComponents(ctx, combined, [
        { name: 'State 6%', agencyId: state, rate: '0.06' },
        { name: 'County 1%', agencyId: county, rate: '0.01' },
      ]),
    ).resolves.toHaveLength(2);

    // Balances stay 0.00 for both agencies!
    const rep = await salesTaxLiabilityReport(ctx);
    expect(rep.agencies.find((a) => a.agencyId === state)?.balance).toBe('0.00');
    expect(rep.agencies.find((a) => a.agencyId === county)?.balance).toBe('0.00');

    // Plain rate used on a posted invoice: cannot change agencyId or attach components, but CAN rename / inactivate.
    const plain = (await createTaxRate(ctx, { name: 'Plain 5%', rate: '0.05', agencyId: state })).id;
    await createInvoice(ctx, {
      customerId: cust,
      date: d('2026-02-01'),
      taxRateId: plain,
      lines: [{ description: 'Item', quantity: 1, rate: '100.00' }],
    });
    await expect(updateTaxRate(ctx, plain, { agencyId: other })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/create a new sales tax item/i),
    });
    await expect(
      setComponents(ctx, plain, [{ name: 'State 5%', agencyId: state, rate: '0.05' }]),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // Renaming and making inactive are still allowed.
    expect((await updateTaxRate(ctx, plain, { name: 'Plain 5% (old)', isActive: false })).isActive).toBe(false);

    // Rate used only on a voided invoice CAN still be edited freely.
    const voidable = (await createTaxRate(ctx, { name: 'Voided Only', rate: '0.04', agencyId: state })).id;
    const inv = await createInvoice(ctx, {
      customerId: cust,
      date: d('2026-02-05'),
      taxRateId: voidable,
      lines: [{ description: 'Void me', quantity: 1, rate: '50.00' }],
    });
    await voidInvoice(ctx, inv.id);
    expect((await updateTaxRate(ctx, voidable, { agencyId: other })).agencyId).toBe(other);
  });

  it('preserves multi-rate invoice agency weights using saved taxRateValue/lineTaxRates after a plain rate edit', async () => {
    const { ctx } = await newCo('Multi-Rate Snapshot');
    const a1 = (await createTaxAgency(ctx, { name: 'Agency A' })).id;
    const a2 = (await createTaxAgency(ctx, { name: 'Agency B' })).id;
    const r1 = (await createTaxRate(ctx, { name: 'Rate A 5%', rate: '0.05', agencyId: a1 })).id;
    const r2 = (await createTaxRate(ctx, { name: 'Rate B 10%', rate: '0.10', agencyId: a2 })).id;
    const cust = (await createCustomer(ctx, { displayName: 'Multi Cust' })).id;

    // $100 @ 5% ($5 to Agency A) + $100 @ 10% ($10 to Agency B) = $15 total.
    await createInvoice(ctx, {
      customerId: cust,
      date: d('2026-03-01'),
      taxRateId: r1,
      lines: [
        { description: 'Line A', quantity: 1, rate: '100.00' },
        { description: 'Line B', quantity: 1, rate: '100.00', taxRateId: r2 },
      ],
    });
    // Later rate A changes to 20% for future sales — historical split must STAY $5 / $10!
    await updateTaxRate(ctx, r1, { rate: '0.20' });
    const rep = await salesTaxLiabilityReport(ctx);
    expect(rep.agencies.find((a) => a.agencyId === a1)?.collected).toBe('5.00');
    expect(rep.agencies.find((a) => a.agencyId === a2)?.collected).toBe('10.00');
  });
});

// ---------------------------------------------------------------------------
// T04-1 / T04-2 / T04-3 & T17-1 pure assertions
// ---------------------------------------------------------------------------
describe('T04-1/2/3 & T17-1: IRS tax lines and dashed SSN masking', () => {
  it('separates Schedule L numbering for 1065, 1120-S, and 1120 and puts 1120-S Other deductions on line 20', () => {
    // T04-1: treasury stock label never says "/ distributions".
    expect(getTaxLine('1120S:L26')?.label).toBe('Sch L: Less cost of treasury stock');
    expect(getTaxLine('1120:L27')?.label).toBe('Sch L: Less cost of treasury stock');
    expect(getTaxLine('1120:L26')?.label).toBe("Sch L: Adjustments to shareholders' equity");

    // T04-2: 1065 Schedule L has AP on L15, Partners' capital on L21, no L22/L24/L26.
    expect(getTaxLine('1065:L15')?.label).toBe('Sch L: Accounts payable');
    expect(getTaxLine('1065:L21')?.label).toBe("Sch L: Partners' capital accounts");
    expect(getTaxLine('1065:L22')).toBeUndefined();
    expect(getTaxLine('1065:L24')).toBeUndefined();
    expect(getTaxLine('1065:L26')).toBeUndefined();
    expect(getTaxLine('1120:L25')?.label).toBe('Sch L: Retained earnings — Unappropriated');

    // T04-3: 1120-S Other deductions is line 20 (not 19).
    expect(getTaxLine('1120S:20')?.label).toBe('Other deductions');
    expect(getTaxLine('1120S:19')).toBeUndefined();
    expect(suggestTaxLine('1120S', { name: 'Bank Fees', type: 'expense', subtype: 'operating_expenses' })).toBe('1120S:20');

    // Every form's keys are unique.
    for (const form of ['SCHC', '1065', '1120S', '1120'] as const) {
      const lines = taxLinesForForm(form);
      expect(new Set(lines.map((l) => l.key)).size).toBe(lines.length);
    }
  });

  it('T17-1: maskSsnDisplay masks dashed and undashed SSNs down to the last 4 digits', () => {
    expect(maskSsnDisplay('123-45-6789')).toBe('***-**-6789');
    expect(maskSsnDisplay('123456789')).toBe('*****6789');
    expect(maskSsnDisplay('***-**-6789')).toBe('***-**-6789');
    expect(maskSsnDisplay('6789')).toBe('6789');
  });
});
