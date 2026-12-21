/**
 * Gap audit F23-04 (REVIEW-TODO F3, "screen only"): the Pay Runs screen leaves an employee it
 * just paid unticked, but an API or agent caller could pay the same employee twice for one pay
 * date and nothing said so. A second check on one day can be right (a separate bonus check), so
 * it still posts; the run's result for that employee now carries a warning.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee, createPayRun, voidPaycheck } from './payroll';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B034-second-check');
let db: DB;
let ctx: ServiceContext;
let hank: { id: string };
let sally: { id: string };

describe('Pay runs: a second paycheck for the same employee and pay date is flagged', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b034-pay@test.local', name: 'GF B034', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Second Check Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['2300', 'Payroll Liabilities', 'liability', 'long_term_liability'],
      ['6500', 'Payroll Expense', 'expense', 'payroll'],
      ['6510', 'Payroll Tax Expense', 'expense', 'payroll'],
    ];
    for (const [code, name, type, subtype] of defs) await createAccount(ctx, { code, name, type: type as never, subtype });
    hank = await createEmployee(ctx, { firstName: 'Hank', lastName: 'Hourly', payType: 'hourly', payRate: '25.00' });
    sally = await createEmployee(ctx, { firstName: 'Sally', lastName: 'Salaried', payType: 'salary', payRate: '52000.00' });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('the first run says nothing; running it again posts but warns for each employee paid before', async () => {
    const payDate = new Date('2026-03-13');
    const first = await createPayRun(ctx, {
      payDate,
      employees: [{ employeeId: hank.id, hours: '40' }, { employeeId: sally.id }],
    });
    expect(first.results.every((r) => r.ok)).toBe(true);
    expect(first.results.map((r) => r.warning)).toEqual([undefined, undefined]);
    const hankNet = first.results.find((r) => r.employeeId === hank.id)!.netPay;

    // The same run sent again (an agent retrying, a second API call): Hank only this time.
    const again = await createPayRun(ctx, { payDate, employees: [{ employeeId: hank.id, hours: '40' }] });
    const [r] = again.results;
    expect(r.ok).toBe(true);
    expect(r.paycheckId).toBeTruthy();
    expect(r.warning).toBe(
      `This employee already had a paycheck dated 2026-03-13 (net pay ${hankNet}), so this is a second paycheck for the same pay date. ` +
        "If it was not meant, void it from the employee's paychecks under Employees & payroll.",
    );

    // A third: both earlier checks are named.
    const third = await createPayRun(ctx, { payDate: new Date('2026-03-13T18:30:00Z'), employees: [{ employeeId: hank.id, hours: '40' }] });
    expect(third.results[0].warning).toMatch(/already had 2 paychecks dated 2026-03-13 \(net pay [\d.]+, [\d.]+\)/);
  });

  it('another pay date, or an earlier check that was voided, is no second paycheck', async () => {
    const other = await createPayRun(ctx, { payDate: new Date('2026-03-27'), employees: [{ employeeId: sally.id }] });
    expect(other.results[0].ok).toBe(true);
    expect(other.results[0].warning).toBeUndefined();

    // Voided: paying the employee again for that day is the fix, not a duplicate.
    await voidPaycheck(ctx, other.results[0].paycheckId!);
    const redo = await createPayRun(ctx, { payDate: new Date('2026-03-27'), employees: [{ employeeId: sally.id }] });
    expect(redo.results[0].ok).toBe(true);
    expect(redo.results[0].warning).toBeUndefined();
  });
});
