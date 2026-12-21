/**
 * Gap audit F18-03 / F37-03: an expense report entered by mistake used to stay for good. A report
 * that was not reimbursed can now be changed, rejected (submitted only) or deleted, and a
 * reimbursed one is voided: its entry is voided (closing date respected) and the report stays on
 * file marked void. Batch Delete/Void lists and voids it too.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accountantCopies, accounts, auditLogs, expenseReportLines, expenseReports, journalEntries, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee } from './payroll';
import { createCompany, setClosingDate } from './company';
import {
  approveAndReimburse,
  createReport,
  deleteReport,
  getReport,
  rejectReport,
  submitReport,
  updateReport,
  voidReport,
} from './expenseReports';
import { batchVoidTransactions, listBatchTransactions, voidOrDeleteEntryTransaction } from './accountant/batchVoid';
import { voidedDeletedTransactions } from './accountant/auditReports';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B028-expense-lifecycle');
let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};
let ana: string;
let ben: string;

const balanceOf = async (id: string) => (await db.select({ b: accounts.balance }).from(accounts).where(eq(accounts.id, id)))[0].b;

async function reimbursed(amount: string, date = '2026-03-15') {
  const r = await createReport(ctx, { employeeId: ana, title: `Trip ${amount}`, lines: [{ accountId: acct.travel, amount }] });
  await submitReport(ctx, r.id);
  return approveAndReimburse(ctx, r.id, { bankAccountId: acct.checking, date: new Date(date) });
}

describe('expense reports: change, reject, delete and void', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'er28@test.local', name: 'ER', passwordHash: 'x' }).returning();
    // createCompany makes the user the owner (the closing date needs the owner's right to set it).
    const company = await createCompany(db, { name: 'ER28 Co', ownerId: user.id, seedCoa: false });
    ctx = { db, companyId: company.id, userId: user.id };
    acct.checking = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })).id;
    acct.travel = (await createAccount(ctx, { code: '5100', name: 'Travel', type: 'expense', subtype: 'operating_expenses' })).id;
    acct.meals = (await createAccount(ctx, { code: '5200', name: 'Meals', type: 'expense', subtype: 'operating_expenses' })).id;
    ana = (await createEmployee(ctx, { firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '50000.00' })).id;
    ben = (await createEmployee(ctx, { firstName: 'Ben', lastName: 'Ode', payType: 'salary', payRate: '50000.00' })).id;
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('changes a draft: the lines are replaced and the total follows them; a field left out is kept', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'March', lines: [{ accountId: acct.travel, amount: '10.00' }] });
    const changed = await updateReport(ctx, r.id, {
      employeeId: ben,
      title: ' April ',
      lines: [
        { accountId: acct.travel, amount: '12.345', description: 'Taxi' },
        { accountId: acct.meals, amount: '7.50', date: new Date('2026-04-02') },
      ],
    });
    expect(changed).toMatchObject({ employeeId: ben, title: 'April', status: 'draft', total: '19.85' });
    expect(changed.lines.map((l) => [l.accountId, l.amount, l.description])).toEqual([
      [acct.travel, '12.35', 'Taxi'],
      [acct.meals, '7.50', null],
    ]);
    // Only the title: the employee and the lines stay.
    const titled = await updateReport(ctx, r.id, { title: null });
    expect(titled).toMatchObject({ employeeId: ben, title: null, total: '19.85' });
    expect(titled.lines).toHaveLength(2);
    // The same checks as a new report.
    await expect(updateReport(ctx, r.id, { lines: [] })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateReport(ctx, r.id, { lines: [{ accountId: acct.travel, amount: '-1' }] })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateReport(ctx, r.id, { employeeId: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await getReport(ctx, r.id)).total).toBe('19.85');
  });

  it('rejects a submitted report; changing it sends it back to draft, to be submitted again', async () => {
    const r = await createReport(ctx, { employeeId: ana, lines: [{ accountId: acct.travel, amount: '30.00' }] });
    await expect(rejectReport(ctx, r.id)).rejects.toMatchObject({ code: 'VALIDATION' }); // a draft is not rejected
    await submitReport(ctx, r.id);
    // A submitted report can be changed and stays submitted.
    expect((await updateReport(ctx, r.id, { title: 'Fixed' })).status).toBe('submitted');
    expect((await rejectReport(ctx, r.id)).status).toBe('rejected');
    await expect(approveAndReimburse(ctx, r.id)).rejects.toMatchObject({ code: 'VALIDATION' });
    const back = await updateReport(ctx, r.id, { lines: [{ accountId: acct.travel, amount: '25.00' }] });
    expect(back).toMatchObject({ status: 'draft', total: '25.00', submittedAt: null });
    expect((await submitReport(ctx, r.id)).status).toBe('submitted');
  });

  it('deletes a report that was never reimbursed, with its lines, and keeps it in the audit trail', async () => {
    for (const end of ['draft', 'submitted', 'rejected'] as const) {
      const r = await createReport(ctx, { employeeId: ana, title: `Gone ${end}`, lines: [{ accountId: acct.meals, amount: '4.00' }] });
      if (end !== 'draft') await submitReport(ctx, r.id);
      if (end === 'rejected') await rejectReport(ctx, r.id);
      expect(await deleteReport(ctx, r.id)).toEqual({ id: r.id, deleted: true });
      expect(await db.select().from(expenseReports).where(eq(expenseReports.id, r.id))).toHaveLength(0);
      expect(await db.select().from(expenseReportLines).where(eq(expenseReportLines.expenseReportId, r.id))).toHaveLength(0);
      const [log] = await db
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.entityId, r.id), eq(auditLogs.action, 'delete')));
      expect(log.oldValues).toMatchObject({ status: end, total: '4.00', payeeName: 'Ana Ruiz', title: `Gone ${end}` });
      await expect(deleteReport(ctx, r.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
    await expect(getReport(ctx, 'not-a-uuid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('voids a reimbursed report: its entry is voided, the bank gets the money back and the report stays marked void', async () => {
    const bankBefore = await balanceOf(acct.checking);
    const done = await reimbursed('42.50');
    expect(await balanceOf(acct.checking)).not.toBe(bankBefore);

    // Posted: no change, no delete.
    await expect(updateReport(ctx, done.id, { title: 'x' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(deleteReport(ctx, done.id)).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/Void it instead/) });

    const voided = await voidReport(ctx, done.id);
    expect(voided.status).toBe('void');
    const [je] = await db.select().from(journalEntries).where(eq(journalEntries.id, done.postedEntryId!));
    expect(je.status).toBe('void');
    expect(await balanceOf(acct.checking)).toBe(bankBefore);
    // Still on file, and a second void changes nothing (one audit row).
    expect((await getReport(ctx, done.id)).status).toBe('void');
    await voidReport(ctx, done.id);
    const voids = await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, done.id), eq(auditLogs.action, 'void')));
    expect(voids).toHaveLength(1);
    expect(voids[0].oldValues).toMatchObject({ status: 'reimbursed', total: '42.50', payeeName: 'Ana Ruiz' });
    await expect(deleteReport(ctx, done.id)).rejects.toMatchObject({ code: 'CONFLICT' });

    // Only a reimbursed report is voided.
    const draft = await createReport(ctx, { employeeId: ana, lines: [{ accountId: acct.travel, amount: '1.00' }] });
    await expect(voidReport(ctx, draft.id)).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('the Voided/Deleted Transactions report lists the void and the delete', async () => {
    const { rows } = await voidedDeletedTransactions(ctx);
    const mine = rows.filter((r) => r.entityType === 'expense_report');
    expect(mine.some((r) => r.action === 'void' && r.amount === '42.50' && r.name === 'Ana Ruiz')).toBe(true);
    expect(mine.some((r) => r.action === 'delete' && r.amount === '4.00')).toBe(true);
  });

  it('a void in a closed period needs the closing-date password', async () => {
    const done = await reimbursed('9.00', '2026-01-10');
    await setClosingDate(ctx, { closingDate: '2026-01-31' });
    try {
      await expect(voidReport(ctx, done.id)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
      expect((await getReport(ctx, done.id)).status).toBe('reimbursed');
      expect((await voidReport({ ...ctx, closingDateOverride: true }, done.id)).status).toBe('void');
    } finally {
      await setClosingDate({ ...ctx, closingDateOverride: true }, { closingDate: null });
    }
  });

  it('Batch Delete/Void lists a reimbursed report as an Expense Report and voids it through voidReport', async () => {
    const done = await reimbursed('15.00');
    const rows = await listBatchTransactions(ctx, { type: 'expense_report' });
    const row = rows.find((r) => r.docId === done.id);
    expect(row).toMatchObject({ key: `expense_report:${done.id}`, typeLabel: 'Expense Report', entryId: done.postedEntryId, canDelete: false });
    const res = await batchVoidTransactions(ctx, [row!.key]);
    expect(res.results).toEqual([{ key: row!.key, ok: true, action: 'void' }]);
    expect((await getReport(ctx, done.id)).status).toBe('void');
    expect((await listBatchTransactions(ctx, { type: 'expense_report' })).some((r) => r.docId === done.id)).toBe(false);
  });

  it("an Accountant's Copy refuses the void (its changes file cannot carry expense reports), also from a register", async () => {
    const done = await reimbursed('6.00');
    const [copy] = await db
      .insert(accountantCopies)
      .values({ companyId: ctx.companyId, side: 'accountant', status: 'open', dividingDate: '2026-12-31', fileToken: 'gf-b028-token' })
      .returning();
    try {
      await expect(voidReport(ctx, done.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The register's Void goes through Batch Delete/Void to voidReport.
      await expect(voidOrDeleteEntryTransaction(ctx, done.postedEntryId!, 'void')).rejects.toThrow(/Accountant's Copy/);
      expect((await getReport(ctx, done.id)).status).toBe('reimbursed');
      const [je] = await db.select().from(journalEntries).where(eq(journalEntries.id, done.postedEntryId!));
      expect(je.status).toBe('posted');
    } finally {
      await db.delete(accountantCopies).where(eq(accountantCopies.id, copy.id));
    }
    expect((await voidReport(ctx, done.id)).status).toBe('void');
  });
});
