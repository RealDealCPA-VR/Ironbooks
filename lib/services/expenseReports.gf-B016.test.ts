/**
 * Gap audit F37-02: an expense report reimbursement is paid from the bank account and dated the day
 * chosen in the Reimburse window. It used to always post to 1000 (or the first checking account)
 * on today's date, and a wrong one could only be fixed with a journal entry by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, journalEntries, journalEntryLines } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee } from './payroll';
import { approveAndReimburse, createReport, submitReport } from './expenseReports';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B016-expense');
let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};
let employeeId: string;

async function submitted(amount: string) {
  const r = await createReport(ctx, { employeeId, title: `Trip ${amount}`, lines: [{ accountId: acct.travel, amount }] });
  await submitReport(ctx, r.id);
  return r.id;
}

async function entryOf(entryId: string) {
  const [je] = await db.select().from(journalEntries).where(eq(journalEntries.id, entryId));
  const lines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, entryId));
  return { je, credit: lines.find((l) => l.credit && Number(l.credit) > 0)! };
}

describe('expense report reimbursement: bank account and date', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'er16@test.local', name: 'ER', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'ER16 Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    acct.checking = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })).id;
    acct.payroll = (await createAccount(ctx, { code: '1020', name: 'Payroll Checking', type: 'asset', subtype: 'checking' })).id;
    acct.travel = (await createAccount(ctx, { code: '5100', name: 'Travel', type: 'expense', subtype: 'operating_expenses' })).id;
    employeeId = (await createEmployee(ctx, { firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '50000.00' })).id;
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('posts to the bank account and on the date chosen', async () => {
    const id = await submitted('42.50');
    const done = await approveAndReimburse(ctx, id, { bankAccountId: acct.payroll, date: new Date('2026-03-15') });
    const { je, credit } = await entryOf(done.postedEntryId!);
    expect(credit.accountId).toBe(acct.payroll);
    expect(credit.credit).toBe('42.50');
    expect(je.date.toISOString()).toBe('2026-03-15T00:00:00.000Z');
  });

  it('a date with a time of day is stored as that calendar day', async () => {
    const id = await submitted('10.00');
    const done = await approveAndReimburse(ctx, id, { bankAccountId: acct.checking, date: new Date('2026-04-02T12:00:00.000Z') });
    expect((await entryOf(done.postedEntryId!)).je.date.toISOString()).toBe('2026-04-02T00:00:00.000Z');
  });

  it('nothing chosen: 1000 Checking, today', async () => {
    const id = await submitted('5.00');
    const done = await approveAndReimburse(ctx, id);
    const { je, credit } = await entryOf(done.postedEntryId!);
    expect(credit.accountId).toBe(acct.checking);
    const now = new Date();
    expect(je.date.toISOString().slice(0, 10)).toBe(
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
    );
  });

  it('an account that is not a bank is refused, and the report stays submitted', async () => {
    const id = await submitted('7.00');
    await expect(approveAndReimburse(ctx, id, { bankAccountId: acct.travel, date: new Date('2026-03-15') })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    await expect(approveAndReimburse(ctx, id, { date: new Date('not a date') })).rejects.toMatchObject({ code: 'VALIDATION' });
    const again = await approveAndReimburse(ctx, id, { bankAccountId: acct.checking, date: new Date('2026-03-16') });
    expect(again.status).toBe('reimbursed');
  });
});
