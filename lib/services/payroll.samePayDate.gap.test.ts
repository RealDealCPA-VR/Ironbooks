/**
 * Gap audit F02-04 (REVIEW-TODO F3, "screen only"): a pay run already warned about a second
 * paycheck for the same employee and pay date (payRuns.secondCheck.gap.test.ts), but a single
 * paycheck (Run Payroll on Employees, POST /api/payroll for agents and the API) went through
 * runPaycheck, which said nothing. The warning now lives in runPaycheck, so every way of paying an
 * employee is told. The check still posts: a separate bonus check on the same day can be right.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee, createPayRun, runPaycheck, voidPaycheck } from './payroll';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B050-same-pay-date');
let db: DB;
let ctx: ServiceContext;
let hana: { id: string };
let omar: { id: string };

const SECOND = /^This employee already had a paycheck dated 2026-04-10 \(net pay [\d.]+\), so this is a second paycheck for the same pay date\. If it was not meant, void it from the employee's paychecks under Employees & payroll\.$/;

describe('A second paycheck for the same employee and pay date is flagged on every path', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b050-pay@test.local', name: 'GF B050', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Same Pay Date Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['2300', 'Payroll Liabilities', 'liability', 'long_term_liability'],
      ['6500', 'Payroll Expense', 'expense', 'payroll'],
      ['6510', 'Payroll Tax Expense', 'expense', 'payroll'],
    ];
    for (const [code, name, type, subtype] of defs) await createAccount(ctx, { code, name, type: type as never, subtype });
    hana = await createEmployee(ctx, { firstName: 'Hana', lastName: 'Hourly', payType: 'hourly', payRate: '20.00' });
    omar = await createEmployee(ctx, { firstName: 'Omar', lastName: 'Other', payType: 'hourly', payRate: '30.00' });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('a single paycheck says nothing the first time and warns the second time, but still posts', async () => {
    const payDate = new Date('2026-04-10');
    const first = await runPaycheck(ctx, { employeeId: hana.id, payDate, earnings: [{ kind: 'regular', hours: '40', rate: '20.00' }] });
    expect(first.warning).toBeUndefined();

    // Same employee, same day, a later time of day: still the same pay date.
    const second = await runPaycheck(ctx, {
      employeeId: hana.id,
      payDate: new Date('2026-04-10T17:45:00Z'),
      earnings: [{ kind: 'bonus', amount: '150.00' }],
    });
    expect(second.id).toBeTruthy();
    expect(second.postedEntryId).toBeTruthy();
    expect(second.warning).toMatch(SECOND);
    expect(second.warning).toContain(`net pay ${first.netPay}`);
  });

  it('another employee, another day or a voided earlier check is no second paycheck', async () => {
    const other = await runPaycheck(ctx, { employeeId: omar.id, payDate: new Date('2026-04-10'), earnings: [{ kind: 'regular', hours: '10', rate: '30.00' }] });
    expect(other.warning).toBeUndefined();

    const nextWeek = await runPaycheck(ctx, { employeeId: omar.id, payDate: new Date('2026-04-17'), earnings: [{ kind: 'regular', hours: '10', rate: '30.00' }] });
    expect(nextWeek.warning).toBeUndefined();

    // Voided: paying again for that day is the fix, not a duplicate.
    await voidPaycheck(ctx, nextWeek.id);
    const redo = await runPaycheck(ctx, { employeeId: omar.id, payDate: new Date('2026-04-17'), earnings: [{ kind: 'regular', hours: '12', rate: '30.00' }] });
    expect(redo.warning).toBeUndefined();
  });

  it('a pay run after single paychecks on the same day warns for each employee paid that day', async () => {
    const run = await createPayRun(ctx, {
      payDate: new Date('2026-04-10'),
      employees: [{ employeeId: hana.id, hours: '40' }, { employeeId: omar.id, hours: '5' }],
    });
    expect(run.results.every((r) => r.ok)).toBe(true);
    const hanaResult = run.results.find((r) => r.employeeId === hana.id)!;
    const omarResult = run.results.find((r) => r.employeeId === omar.id)!;
    // Hana has two checks that day already (the regular one and the bonus).
    expect(hanaResult.warning).toMatch(/already had 2 paychecks dated 2026-04-10 \(net pay [\d.]+, [\d.]+\)/);
    expect(omarResult.warning).toMatch(/already had a paycheck dated 2026-04-10/);
  });
});
