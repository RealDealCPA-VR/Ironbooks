/**
 * Gap audit F33-07: the payroll and serial / lot reports of the Reports screen (reportsMore.ts,
 * run through runStandardReport) had no test of their rows: only "runs without throwing" on a
 * company with no payroll or serial data. These check what the screen shows for real data: the
 * columns, each row's amounts, the totals, and what a row opens (entry ids and QuickZoom links).
 *
 * Two paychecks with every line given (no computed withholding):
 *   Eve Ewing  2026-03-13  gross 1,000.00  Federal Withholding 100.00, Social Security Employee
 *              62.00, 401k 50.00, Employer Social Security 62.00   net 788.00
 *   Sam Stone  2026-03-20  gross   500.00  Federal Withholding 40.00, Employer Social Security
 *              31.00                                                net 460.00
 * and 100.00 of Federal Withholding paid on 2026-03-25.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, paychecks, users } from '@/lib/db/schema';
import type { StdReport, StdRow } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createItem } from './items';
import { createBill } from './bills';
import { createInvoice } from './invoices';
import { createEmployee, runPaycheck } from './payroll';
import { payPayrollLiabilities } from './liabilityPayments';
import { ensureDefaultSite } from './inventorySites';
import { runStandardReport } from './reportRegistry';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B022-reports-more');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const MARCH = { from: '2026-03-01', to: '2026-03-31' };

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b022-more@test.local', name: 'More', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Payroll Serial Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) A[a.code] = a.id;

  // ---- Payroll ----
  ids.eve = (await createEmployee(ctx, { firstName: 'Eve', lastName: 'Ewing', payType: 'salary', payRate: '52000' } as never)).id;
  ids.sam = (await createEmployee(ctx, { firstName: 'Sam', lastName: 'Stone', payType: 'salary', payRate: '26000' } as never)).id;
  ids.evePay = (
    await runPaycheck(ctx, {
      employeeId: ids.eve,
      payDate: d('2026-03-13'),
      periodStart: d('2026-03-01'),
      periodEnd: d('2026-03-13'),
      grossPay: '1000.00',
      taxes: [
        { kind: 'tax', name: 'Federal Withholding', amount: '100.00' },
        { kind: 'tax', name: 'Social Security Employee', amount: '62.00' },
      ],
      deductions: [{ kind: 'deduction', name: '401k', amount: '50.00' }],
      employerTaxes: [{ kind: 'employer_contribution', name: 'Employer Social Security', amount: '62.00' }],
    })
  ).id;
  ids.samPay = (
    await runPaycheck(ctx, {
      employeeId: ids.sam,
      payDate: d('2026-03-20'),
      periodStart: d('2026-03-14'),
      periodEnd: d('2026-03-20'),
      grossPay: '500.00',
      taxes: [{ kind: 'tax', name: 'Federal Withholding', amount: '40.00' }],
      employerTaxes: [{ kind: 'employer_contribution', name: 'Employer Social Security', amount: '31.00' }],
    })
  ).id;
  await payPayrollLiabilities(ctx, { date: d('2026-03-25'), paymentAccountId: A['1000'], items: [{ name: 'Federal Withholding', amount: '100.00' }] } as never);

  // ---- Serial and lot numbers ----
  ids.vendor = (await createVendor(ctx, { displayName: 'Gadget Supply' } as never)).id;
  ids.customer = (await createCustomer(ctx, { displayName: 'Acme' } as never)).id;
  ids.phone = (await createItem(ctx, { name: 'Phone', type: 'inventory', trackingMode: 'serial', incomeAccountId: A['4000'] } as never)).id;
  ids.syrup = (await createItem(ctx, { name: 'Syrup', type: 'inventory', trackingMode: 'lot', incomeAccountId: A['4000'] } as never)).id;
  await createBill(ctx, {
    vendorId: ids.vendor,
    date: d('2026-02-01'),
    lines: [
      { itemId: ids.phone, quantity: 2, unitCost: 100, serialNumbers: ['SN-1', 'SN-2'] },
      { itemId: ids.syrup, quantity: 10, unitCost: 2, lotNumber: 'L-7', lotExpiration: d('2026-12-31') },
    ],
  } as never);
  ids.invoice = (
    await createInvoice(ctx, {
      customerId: ids.customer,
      date: d('2026-02-05'),
      lines: [
        { itemId: ids.phone, quantity: 1, rate: 300, serialNumbers: ['SN-1'], taxable: false },
        { itemId: ids.syrup, quantity: 4, rate: 5, lotNumber: 'L-7', taxable: false },
      ],
    } as never)
  ).id;
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows may still hold the PGlite files briefly */
  }
});

const entryOf = async (paycheckId: string) => (await db.select().from(paychecks).where(eq(paychecks.id, paycheckId)))[0].postedEntryId;
const data = (r: StdReport) => r.rows.filter((x) => x.kind === 'data');
const rowById = (r: StdReport, id: string) => r.rows.find((x) => x.id === id)!;
/** A row's cells by column header (the employee and tax columns are made from the data). */
const byHeader = (r: StdReport, row: StdRow) => Object.fromEntries(r.columns.map((c) => [c.header || c.key, row.cells[c.key] ?? null]));
const qs = (href: string | null | undefined) => Object.fromEntries(new URL(`http://x${href}`).searchParams);

describe('Payroll reports on the Reports screen', () => {
  it('Payroll Summary: one column per employee and TOTAL, a row per payroll item, Gross and Net Pay', async () => {
    const r = await runStandardReport(ctx, 'payroll-summary', MARCH);
    expect(r.title).toBe('Payroll Summary');
    expect(r.columns.map((c) => c.header)).toEqual(['', 'Eve Ewing', 'Sam Stone', 'TOTAL']);
    // QuickBooks' order: earnings, deductions from gross pay, taxes withheld, employer taxes.
    expect(data(r).map((x) => [x.cells.label, x.cells.e0, x.cells.e1, x.cells.total])).toEqual([
      ['Gross Pay', '1000.00', '500.00', '1500.00'],
      ['401k', '50.00', null, '50.00'],
      ['Federal Withholding', '100.00', '40.00', '140.00'],
      ['Social Security Employee', '62.00', null, '62.00'],
      ['Employer Social Security', '62.00', '31.00', '93.00'],
    ]);
    // Each section's total, per employee and overall.
    expect(r.rows.filter((x) => x.kind === 'subtotal').map((x) => [x.cells.label, x.cells.e0, x.cells.e1, x.cells.total])).toEqual([
      ['Total Earnings', '1000.00', '500.00', '1500.00'],
      ['Total Deductions from gross pay', '50.00', '0.00', '50.00'],
      ['Total Taxes withheld', '162.00', '40.00', '202.00'],
      ['Total Employer taxes and contributions', '62.00', '31.00', '93.00'],
    ]);
    expect(byHeader(r, rowById(r, 'prs:gross'))).toMatchObject({ label: 'Gross Pay', 'Eve Ewing': '1000.00', 'Sam Stone': '500.00', TOTAL: '1500.00' });
    expect(byHeader(r, rowById(r, 'prs:net'))).toMatchObject({ label: 'Net Pay', 'Eve Ewing': '788.00', 'Sam Stone': '460.00', TOTAL: '1248.00' });
    // An employee's amount opens Payroll Item Detail for that employee and the same dates.
    const fed = data(r).find((x) => x.cells.label === 'Federal Withholding')!;
    expect(qs(fed.hrefs?.e1)).toMatchObject({ employeeId: ids.sam, from: '2026-03-01', to: '2026-03-31' });
    // The Employee filter.
    const one = await runStandardReport(ctx, 'payroll-summary', { ...MARCH, employeeId: ids.sam });
    expect(one.columns.map((c) => c.header)).toEqual(['', 'Sam Stone', 'TOTAL']);
    expect(rowById(one, 'prs:net').cells.total).toBe('460.00');
  });

  it('Employee Earnings Summary: one row per employee, taxes and deductions as reductions, a TOTAL row', async () => {
    const r = await runStandardReport(ctx, 'employee-earnings-summary', MARCH);
    const eve = byHeader(r, rowById(r, `ees:${ids.eve}`));
    expect(eve).toMatchObject({
      Employee: 'Eve Ewing',
      Paychecks: 1,
      'Gross Pay': '1000.00',
      'Federal Withholding': '-100.00',
      'Social Security Employee': '-62.00',
      '401k': '-50.00',
      'Net Pay': '788.00',
      'Employer Social Security': '62.00',
      'Employer Taxes': '62.00',
    });
    const sam = byHeader(r, rowById(r, `ees:${ids.sam}`));
    expect(sam).toMatchObject({ 'Gross Pay': '500.00', 'Federal Withholding': '-40.00', 'Social Security Employee': null, '401k': null, 'Net Pay': '460.00', 'Employer Taxes': '31.00' });
    expect(byHeader(r, rowById(r, 'ees:grand'))).toMatchObject({
      Employee: 'TOTAL',
      'Gross Pay': '1500.00',
      'Federal Withholding': '-140.00',
      'Social Security Employee': '-62.00',
      '401k': '-50.00',
      'Net Pay': '1248.00',
      'Employer Social Security': '93.00',
      'Employer Taxes': '93.00',
    });
    // A row opens that employee's Payroll Detail.
    expect(qs(rowById(r, `ees:${ids.eve}`).href)).toMatchObject({ employeeId: ids.eve, from: '2026-03-01', to: '2026-03-31' });
  });

  it('Payroll Detail: one row per paycheck with its entry, and a TOTAL row', async () => {
    const r = await runStandardReport(ctx, 'payroll-detail', MARCH);
    expect(r.columns.map((c) => c.header)).toEqual(['Employee', 'Pay Date', 'Pay Period', 'Gross Pay', 'Taxes Withheld', 'Deductions', 'Net Pay', 'Employer Taxes']);
    const eve = rowById(r, `prd:${ids.evePay}`);
    expect(eve.cells).toMatchObject({ label: 'Eve Ewing', date: '2026-03-13', period: '2026-03-01 – 2026-03-13', gross: '1000.00', taxes: '-162.00', deductions: '-50.00', net: '788.00', employer: '62.00' });
    expect(eve.entryId).toBe(await entryOf(ids.evePay));
    expect(eve.entryId).toBeTruthy();
    expect(rowById(r, `prd:${ids.samPay}`).entryId).toBe(await entryOf(ids.samPay));
    expect(rowById(r, 'prd:grand').cells).toMatchObject({ gross: '1500.00', taxes: '-202.00', deductions: '-50.00', net: '1248.00', employer: '93.00' });
  });

  it('Payroll Item Detail: each item’s paycheck lines with their entries, and its total', async () => {
    const r = await runStandardReport(ctx, 'payroll-item-detail', MARCH);
    const group = (item: string) => {
      const head = r.rows.find((x) => x.kind === 'section' && x.cells.label === item)!;
      return {
        lines: r.rows.filter((x) => x.parentId === head.id).map((x) => [x.cells.name, x.cells.date, x.cells.amount, x.entryId]),
        total: r.rows.find((x) => x.totalOf === head.id)!.cells.amount,
      };
    };
    const [eveEntry, samEntry] = [await entryOf(ids.evePay), await entryOf(ids.samPay)];
    expect(group('Federal Withholding')).toEqual({
      lines: [
        ['Eve Ewing', '2026-03-13', '100.00', eveEntry],
        ['Sam Stone', '2026-03-20', '40.00', samEntry],
      ],
      total: '140.00',
    });
    expect(group('401k')).toEqual({ lines: [['Eve Ewing', '2026-03-13', '50.00', eveEntry]], total: '50.00' });
    expect(group('Employer Social Security').total).toBe('93.00');
    // The same order as Payroll Summary.
    expect(r.rows.filter((x) => x.kind === 'section').map((x) => x.cells.label)).toEqual([
      'Gross Pay',
      '401k',
      'Federal Withholding',
      'Social Security Employee',
      'Employer Social Security',
    ]);
  });

  it('Payroll Liability Balances: accrued, paid and owed per item as of a date, and the TOTAL', async () => {
    const r = await runStandardReport(ctx, 'payroll-liability-balances', { asOf: '2026-03-31' });
    expect(r.columns.map((c) => c.header)).toEqual(['Payroll Item', 'Kind', 'Accrued', 'Paid', 'Balance']);
    const row = (kind: string, name: string) => rowById(r, `plb:${kind}:${name}`).cells;
    expect(row('tax', 'Federal Withholding')).toMatchObject({ kind: 'Taxes', accrued: '140.00', paid: '100.00', balance: '40.00' });
    expect(row('tax', 'Social Security Employee')).toMatchObject({ accrued: '62.00', paid: '0.00', balance: '62.00' });
    expect(row('deduction', '401k')).toMatchObject({ kind: 'Deductions', accrued: '50.00', balance: '50.00' });
    expect(row('employer_contribution', 'Employer Social Security')).toMatchObject({ kind: 'Employer contributions', accrued: '93.00', balance: '93.00' });
    expect(rowById(r, 'plb:grand').cells).toMatchObject({ accrued: '345.00', paid: '100.00', balance: '245.00' });
    // Before the payment nothing is paid.
    const before = await runStandardReport(ctx, 'payroll-liability-balances', { asOf: '2026-03-24' });
    expect(rowById(before, 'plb:grand').cells).toMatchObject({ accrued: '345.00', paid: '0.00', balance: '345.00' });
  });
});

describe('Serial / lot reports on the Reports screen', () => {
  it('Serial/Lot Numbers in Stock: the serial still on hand and the lot’s remaining quantity, by site', async () => {
    const site = await ensureDefaultSite(ctx);
    const r = await runStandardReport(ctx, 'serial-lot-in-stock', {});
    expect(r.columns.map((c) => c.header)).toEqual(['Item', 'Tracking', 'Serial / Lot', 'Site', 'Bin', 'Qty', 'Received / Expires']);
    expect(data(r).map((x) => [x.id, x.cells.label, x.cells.kind, x.cells.number, x.cells.site, x.cells.qty, x.cells.date])).toEqual([
      [`sls:s:${ids.phone}:SN-2`, 'Phone', 'Serial', 'SN-2', site.name, '1.0000', '2026-02-01'],
      [`sls:l:${ids.syrup}:L-7:${site.id}:`, 'Syrup', 'Lot', 'L-7', site.name, '6.0000', '2026-12-31'],
    ]);
    // The Item filter.
    const phones = await runStandardReport(ctx, 'serial-lot-in-stock', { itemId: ids.phone });
    expect(data(phones).map((x) => x.cells.number)).toEqual(['SN-2']);
  });

  it('Transactions by Serial/Lot Number: every movement of the number asked for, in date order', async () => {
    const sold = await runStandardReport(ctx, 'transactions-by-serial-lot', { number: 'SN-1' });
    expect(sold.subtitle).toBe('Serial / lot SN-1');
    expect(data(sold).map((x) => [x.cells.label, x.cells.date, x.cells.number, x.cells.qty])).toEqual([
      ['Phone', '2026-02-01', 'SN-1', '1.0000'],
      ['Phone', '2026-02-05', 'SN-1', '-1.0000'],
    ]);
    expect(data(sold).every((x) => x.id.startsWith('tsl:'))).toBe(true);
    const lot = await runStandardReport(ctx, 'transactions-by-serial-lot', { number: 'L-7' });
    expect(data(lot).map((x) => [x.cells.label, x.cells.qty])).toEqual([
      ['Syrup', '10.0000'],
      ['Syrup', '-4.0000'],
    ]);
    // With no number it lists nothing and says what to type.
    const none = await runStandardReport(ctx, 'transactions-by-serial-lot', {});
    expect(none.rows).toEqual([]);
    expect(none.notes).toEqual(['Type a serial or lot number in the Number filter.']);
  });
});
