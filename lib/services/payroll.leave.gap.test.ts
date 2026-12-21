/**
 * Gap audit 2026-12-20, batch B006:
 *  - F26-03 / F39-09: sick and vacation hours taken come off the leave balances. A paycheck can
 *    carry Sick Pay / Vacation Pay earning lines with their hours; the balance is starting +
 *    accrued − taken, and the hours taken earn no leave themselves.
 *  - F39-03: an earning payroll item picked on a pay run line sends the wages to its expense
 *    account (the single paycheck already took one; the pay run had no way to).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { trialBalance } from './reports';
import { createEmployee, createPayRun, payStubData, runPaycheck, voidPaycheck } from './payroll';
import { createPayrollItem } from './payrollItems';
import { setEmployeeAccrualPolicy, sickVacationBalances } from './payrollReports';
import { createPayRunSchema, runPaycheckSchema } from '@/lib/validation/payroll';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B006-leave');

let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const noTaxes = { taxes: [], employerTaxes: [] };

describe('paid leave taken and earning items on pay runs (gap audit B006)', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b006@test.local', name: 'Owner', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Leave Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['2300', 'Payroll Liabilities', 'liability', 'long_term_liability'],
      ['6500', 'Payroll Expense', 'expense', 'payroll'],
      ['6510', 'Payroll Tax Expense', 'expense', 'payroll'],
      ['6520', 'Officer Wages', 'expense', 'payroll'],
    ];
    for (const [code, name, type, subtype] of defs) {
      acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
    }
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('sick hours taken on an hourly check come off the sick balance and earn no leave', async () => {
    const emp = await createEmployee(ctx, { firstName: 'Hana', lastName: 'Hourly', payType: 'hourly', payRate: '25.00' });
    await setEmployeeAccrualPolicy(ctx, emp.id, { sickRateHrsPerHour: 0.05, vacRateHrsPerHour: 0.04, sickBalance: 10, vacBalance: 20, asOf: '2025-01-01' });

    const first = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2025-02-14'), earnings: [{ kind: 'regular', hours: 80, rate: 25 }], ...noTaxes });
    const second = await runPaycheck(ctx, {
      employeeId: emp.id,
      payDate: d('2025-02-28'),
      earnings: [
        { kind: 'regular', hours: 72, rate: 25 },
        { kind: 'sick', hours: 8, rate: 25 },
      ],
      ...noTaxes,
    });
    expect(second.grossPay).toBe('2000.00');
    expect(second.lines.filter((l) => l.kind === 'earning').map((l) => l.name)).toEqual([
      'Regular (72.00 hrs @ 25.00)',
      'Sick Pay (8.00 hrs @ 25.00)',
    ]);

    const [row] = await sickVacationBalances(ctx, { employeeId: emp.id });
    // Accrual on hours worked only: 80 + 72 = 152, not the 8 sick hours.
    expect(row.sick).toMatchObject({ starting: '10.00', accrued: '7.60', used: '8.00', balance: '9.60' });
    expect(row.vacation).toMatchObject({ starting: '20.00', accrued: '6.08', used: '0.00', balance: '26.08' });

    // Pay stubs: each shows the balance as of its own check.
    expect((await payStubData(ctx, first.id)).accruals).toEqual({ sickBalance: '14.00', vacationBalance: '23.20' });
    expect((await payStubData(ctx, second.id)).accruals).toEqual({ sickBalance: '9.60', vacationBalance: '26.08' });

    // A voided check gives its hours back.
    await voidPaycheck(ctx, second.id);
    const [after] = await sickVacationBalances(ctx, { employeeId: emp.id });
    expect(after.sick).toMatchObject({ accrued: '4.00', used: '0.00', balance: '14.00' });
  });

  it('vacation hours with an amount and no rate come off the vacation balance of a salaried employee', async () => {
    const emp = await createEmployee(ctx, { firstName: 'Sal', lastName: 'Aried', payType: 'salary', payRate: '52000.00' });
    await setEmployeeAccrualPolicy(ctx, emp.id, { sickRateHrsPerHour: 2, vacRateHrsPerHour: 4, sickBalance: 0, vacBalance: 40, asOf: '2025-01-01' });
    const pc = await runPaycheck(ctx, {
      employeeId: emp.id,
      payDate: d('2025-03-14'),
      earnings: [
        { kind: 'regular', amount: '1200.00' },
        { kind: 'vacation', hours: '16', amount: '800.00' },
      ],
      ...noTaxes,
    });
    expect(pc.lines.find((l) => l.name.startsWith('Vacation Pay'))?.name).toBe('Vacation Pay (16.00 hrs @ 50.00)');
    const [row] = await sickVacationBalances(ctx, { employeeId: emp.id });
    expect(row.vacation).toMatchObject({ accrued: '4.00', used: '16.00', balance: '28.00' });
    expect(row.sick).toMatchObject({ accrued: '2.00', used: '0.00', balance: '2.00' });
  });

  it('taking more than is available leaves a balance below zero rather than refusing the check', async () => {
    const emp = await createEmployee(ctx, { firstName: 'Ned', lastName: 'Negative', payType: 'hourly', payRate: '20.00' });
    await setEmployeeAccrualPolicy(ctx, emp.id, { sickBalance: 4, vacBalance: 0, asOf: '2025-01-01' });
    await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2025-04-04'), earnings: [{ kind: 'sick', hours: 6, rate: 20 }], ...noTaxes });
    const [row] = await sickVacationBalances(ctx, { employeeId: emp.id });
    expect(row.sick).toMatchObject({ used: '6.00', balance: '-2.00' });
  });

  it('a leave line needs its hours', async () => {
    const emp = await createEmployee(ctx, { firstName: 'No', lastName: 'Hours', payType: 'hourly', payRate: '20.00' });
    await expect(
      runPaycheck(ctx, { employeeId: emp.id, payDate: d('2025-04-04'), earnings: [{ kind: 'vacation', amount: '160.00' }], ...noTaxes }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('hours taken') });
    await expect(
      runPaycheck(ctx, { employeeId: emp.id, payDate: d('2025-04-04'), earnings: [{ kind: 'sick', hours: 0, rate: 20, amount: '10.00' }], ...noTaxes }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('the paycheck routes accept sick and vacation lines and a pay run line takes an earning item', () => {
    expect(
      runPaycheckSchema.safeParse({ employeeId: '00000000-0000-4000-8000-000000000001', payDate: '2025-01-01', earnings: [{ kind: 'sick', hours: '8', rate: '20' }] }).success,
    ).toBe(true);
    expect(
      runPaycheckSchema.safeParse({ employeeId: '00000000-0000-4000-8000-000000000001', payDate: '2025-01-01', earnings: [{ kind: 'holiday', hours: '8', rate: '20' }] }).success,
    ).toBe(false);
    const run = createPayRunSchema.safeParse({
      payDate: '2025-01-01',
      employees: [{ employeeId: '00000000-0000-4000-8000-000000000001', payrollItemId: '00000000-0000-4000-8000-000000000002' }],
    });
    expect(run.success && run.data.employees[0].payrollItemId).toBe('00000000-0000-4000-8000-000000000002');
  });

  it("a pay run line's earning item sends the wages to the item's expense account", async () => {
    const emp = await createEmployee(ctx, { firstName: 'Olive', lastName: 'Officer', payType: 'salary', payRate: '120000.00' });
    const plain = await createEmployee(ctx, { firstName: 'Pat', lastName: 'Plain', payType: 'salary', payRate: '60000.00' });
    const officer = await createPayrollItem(ctx, { name: 'Officer Salary', kind: 'earning', expenseAccountId: acct['6520'], calcBasis: 'fixed' });
    const tb = async (code: string) => Number((await trialBalance(ctx)).rows.find((r) => r.code === code)?.debit ?? 0);
    const before6520 = await tb('6520');
    const before6500 = await tb('6500');

    const { results } = await createPayRun(ctx, {
      payDate: d('2025-05-15'),
      periodsPerYear: 12,
      employees: [{ employeeId: emp.id, payrollItemId: officer.id }, { employeeId: plain.id }],
    });
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(await tb('6520')).toBeCloseTo(before6520 + 10000, 2); // 120,000 / 12
    expect(await tb('6500')).toBeCloseTo(before6500 + 5000, 2); // the line without an item: default account
  });
});
