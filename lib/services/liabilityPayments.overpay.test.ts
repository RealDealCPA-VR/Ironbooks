/**
 * A payroll liability cannot be paid twice without a warning (first review): a payment that is
 * more than its account shows owed is refused until the caller says it is intended.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import { ApiError } from '@/lib/client';
import { isOverpaymentError, saveWithOverpaymentCheck } from '@/lib/purchasesClient';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { postJournalEntry } from './posting';
import { payPayrollLiabilities, payrollLiabilitiesDue } from './liabilityPayments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-liability-overpay');

let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};

const accrue = (amount: string, date = '2026-03-31') =>
  postJournalEntry(ctx, {
    date: new Date(date),
    description: 'Payroll taxes withheld',
    lines: [
      { accountId: acct['5100'], debit: amount },
      { accountId: acct['2300'], credit: amount },
    ],
  });
const pay = (extra: Partial<Parameters<typeof payPayrollLiabilities>[1]>) =>
  payPayrollLiabilities(ctx, { date: new Date('2026-04-15'), paymentAccountId: acct['1000'], ...extra });

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'liab-overpay@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Overpay Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  for (const [code, name, type, subtype] of [
    ['1000', 'Checking', 'asset', 'checking'],
    ['2300', 'Payroll Liabilities', 'liability', 'long_term_liability'],
    ['5100', 'Payroll Expense', 'expense', 'payroll'],
  ]) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  await accrue('800.00');
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('paying a payroll liability twice', () => {
  it('a lump-sum payment within what is owed goes through; the same payment again is refused, and nothing is posted', async () => {
    await pay({ amount: '500.00', allowOverpayment: false });
    expect(await payrollLiabilitiesDue(ctx)).toBe('300.00');
    const again = await pay({ amount: '500.00', allowOverpayment: false }).catch((e) => e);
    expect(again).toMatchObject({
      code: 'CONFLICT',
      details: { overpayment: true, accounts: [{ accountId: acct['2300'], account: 'Payroll Liabilities', owed: '300.00', paying: '500.00' }] },
    });
    expect(String(again.message)).toContain('would be paid twice');
    expect(await payrollLiabilitiesDue(ctx)).toBe('300.00');
    // Exactly what is owed is never an overpayment.
    await pay({ amount: '300.00', allowOverpayment: false });
    expect(await payrollLiabilitiesDue(ctx)).toBe('0.00');
    // Nothing owed at all: said so.
    const none = await pay({ amount: '10.00', allowOverpayment: false }).catch((e) => e);
    expect(String(none.message)).toContain('shows nothing owed');
  });

  it('a by-item payment is judged on the total it takes from each account', async () => {
    await accrue('900.00');
    const items = (a: string, b: string) => [
      { name: 'Federal Withholding', amount: a },
      { name: 'Social Security', amount: b },
    ];
    await expect(pay({ items: items('500.00', '500.00'), allowOverpayment: false })).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { overpayment: true, accounts: [{ owed: '900.00', paying: '1000.00' }] },
    });
    await pay({ items: items('500.00', '400.00'), allowOverpayment: false });
    expect(await payrollLiabilitiesDue(ctx)).toBe('0.00');
    // The lump-sum check for the same taxes, written afterwards: refused.
    await expect(pay({ amount: '900.00', allowOverpayment: false })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('a person who was warned can record it anyway, and callers that do not ask are not checked', async () => {
    await pay({ amount: '50.00', allowOverpayment: true });
    expect(await payrollLiabilitiesDue(ctx)).toBe('-50.00');
    await pay({ amount: '25.00' });
    expect(await payrollLiabilitiesDue(ctx)).toBe('-75.00');
  });
});

describe('the screen asks before recording an overpayment', () => {
  const refusal = new ApiError(409, 'This pays 500.00 toward Payroll Liabilities, which shows 300.00 owed.', 'CONFLICT', { overpayment: true });

  it('recognises the refusal by its details, not its wording', () => {
    expect(isOverpaymentError(refusal)).toBe(true);
    expect(isOverpaymentError(new ApiError(409, 'Check number 1001 is already used on this bank account.', 'CONFLICT'))).toBe(false);
    expect(isOverpaymentError(new Error('x'))).toBe(false);
  });

  it('asks once, then sends again with the go-ahead; a "no" records nothing', async () => {
    const confirm = vi.fn((_message?: string) => true);
    vi.stubGlobal('window', { confirm });
    try {
      const send = vi.fn(async (allow: boolean) => {
        if (!allow) throw refusal;
        return 'saved';
      });
      expect(await saveWithOverpaymentCheck(send)).toBe('saved');
      expect(send.mock.calls.map((c) => c[0])).toEqual([false, true]);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(String(confirm.mock.calls[0][0])).toContain('Record this payment anyway?');

      confirm.mockReturnValue(false);
      send.mockClear();
      expect(await saveWithOverpaymentCheck(send)).toBeNull();
      expect(send.mock.calls.map((c) => c[0])).toEqual([false]);
      // Any other failure is passed on untouched.
      await expect(saveWithOverpaymentCheck(async () => Promise.reject(new Error('offline')))).rejects.toThrow('offline');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
