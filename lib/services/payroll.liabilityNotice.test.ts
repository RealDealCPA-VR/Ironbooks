/**
 * Voiding or changing a paycheck after payroll liabilities were paid says so (first review):
 * the payment may already hold that check's taxes, and a filed form no longer matches.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee, editPaycheck, runPaycheck, voidPaycheck } from './payroll';
import { ensureDefaultPayrollItems } from './payrollItems';
import { payPayrollLiabilities, voidPaymentCheck, listPaymentChecks } from './liabilityPayments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-payroll-liability-notice');
let db: DB;
let ctx: ServiceContext;
let employeeId: string;
const acct: Record<string, string> = {};
const d = (day: string) => new Date(`${day}T12:00:00.000Z`);
const check = (day: string) => runPaycheck(ctx, { employeeId, payDate: d(day), grossPay: '1000.00' });
const notice = (r: unknown) => (r as { liabilityNotice?: string }).liabilityNotice;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'liab-notice@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Notice Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  for (const [code, name, type, subtype] of [
    ['1000', 'Checking', 'asset', 'checking'],
    ['2300', 'Payroll Liabilities', 'liability', 'other_current_liability'],
    ['6500', 'Payroll Expense', 'expense', 'payroll'],
  ]) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  await ensureDefaultPayrollItems(ctx);
  employeeId = (await createEmployee(ctx, { firstName: 'Ana', lastName: 'Bell', payType: 'salary', payRate: 52000 })).id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('a paycheck voided or changed after its liabilities were paid', () => {
  it('says nothing while no liability payment follows the check', async () => {
    const pc = await check('2026-02-06');
    expect(notice(await editPaycheck(ctx, pc.id, { payDate: d('2026-02-06'), grossPay: '1100.00' }))).toBeUndefined();
    expect(notice(await voidPaycheck(ctx, pc.id))).toBeUndefined();
  });

  it('names the payment when one was made on or after the pay date, on a void and on a change of the withholdings', async () => {
    const feb = await check('2026-02-20');
    const mar = await check('2026-03-06');
    await payPayrollLiabilities(ctx, { amount: '100.00', date: d('2026-02-27'), paymentAccountId: acct['1000'], payeeName: 'United States Treasury' });

    // The March check is dated after the payment: that payment cannot have covered it.
    expect(notice(await editPaycheck(ctx, mar.id, { payDate: d('2026-03-06'), grossPay: '1200.00' }))).toBeUndefined();

    // The February check is dated before it.
    const edited = await editPaycheck(ctx, feb.id, { payDate: d('2026-02-20'), grossPay: '1500.00' });
    expect(notice(edited)).toContain('Payroll liabilities were paid on 2026-02-27 (100.00 to United States Treasury)');
    expect(notice(edited)).toContain('the paycheck you just changed');
    // Saved again with nothing about the withholdings changed: nothing to say.
    expect(notice(await editPaycheck(ctx, feb.id, { payDate: d('2026-02-20'), grossPay: '1500.00' }))).toBeUndefined();

    const voided = await voidPaycheck(ctx, feb.id);
    expect(voided.voidedAt).toBeTruthy();
    expect(notice(voided)).toContain('the paycheck you just voided');
    expect(notice(voided)).toContain('may need to be amended');
  });

  it('a voided liability payment no longer counts', async () => {
    const pc = await check('2026-02-13');
    const [paid] = (await listPaymentChecks(ctx, { kind: 'payroll_liability' })).filter((c) => !c.voidedAt);
    await voidPaymentCheck(ctx, paid.id);
    expect(notice(await voidPaycheck(ctx, pc.id))).toBeUndefined();
  });
});
