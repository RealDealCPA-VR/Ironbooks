/**
 * Gap audit F18-03 (left over from B028): an expense report change, delete or void had no Undo,
 * because expense reports had no record-locking version. Migration 0108 gives them one
 * (updated_at moved by bka_version_expense_reports), and now:
 *
 *  - Undo (lib/services/undo.ts, resource 'expense-reports') reverses a change (a rejected report
 *    goes back to rejected), deletes a new report, and enters a deleted or voided report again as a
 *    new one at its old status (a reimbursed one reimbursed again from the same bank account on the
 *    same day);
 *  - Undo refuses when the report changed again after the action;
 *  - record locking (lib/services/concurrency.ts 'expense_report') refuses a change made on top of
 *    a stale copy, which PATCH / DELETE /api/expense-reports/[id] and Batch Delete/Void use.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { and, eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, expenseReports, journalEntries, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createEmployee } from './payroll';
import { createCompany } from './company';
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
import { commitUndo, performUndo, prepareUndo, UNDOABLE_RESOURCES } from './undo';
import { currentVersion, withVersionCheck, VERSIONED_ENTITIES } from './concurrency';
import { batchVoidTransactions, listBatchTransactions } from './accountant/batchVoid';
import { VERSIONED_RESOURCES } from '@/lib/client';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B302-expense-undo');
let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
const acct: Record<string, string> = {};
let ana: string;
let ben: string;

const balanceOf = async (id: string) => (await db.select({ b: accounts.balance }).from(accounts).where(eq(accounts.id, id)))[0].b;

/** prepare, act, commit: what the Undo toast does around a save. */
async function armed(kind: 'update' | 'void', id: string, act: () => Promise<unknown>) {
  const { token } = await prepareUndo(ctx, { resource: 'expense-reports', kind, id });
  await act();
  return commitUndo(ctx, { resource: 'expense-reports', kind, token });
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b302-undo@test.local', name: 'Dana', passwordHash: 'x' }).returning();
  const [user2] = await db.insert(users).values({ email: 'gf-b302-undo2@test.local', name: 'Sam', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B302 Undo Co', ownerId: user.id, seedCoa: false });
  ctx = { db, companyId: company.id, userId: user.id };
  other = { db, companyId: company.id, userId: user2.id };
  acct.checking = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })).id;
  acct.savings = (await createAccount(ctx, { code: '1010', name: 'Savings', type: 'asset', subtype: 'checking' })).id;
  acct.travel = (await createAccount(ctx, { code: '5100', name: 'Travel', type: 'expense', subtype: 'operating_expenses' })).id;
  acct.meals = (await createAccount(ctx, { code: '5200', name: 'Meals', type: 'expense', subtype: 'operating_expenses' })).id;
  ana = (await createEmployee(ctx, { firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '50000.00' })).id;
  ben = (await createEmployee(ctx, { firstName: 'Ben', lastName: 'Ode', payType: 'salary', payRate: '50000.00' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('expense reports carry a record-locking version (0108)', () => {
  it('is a versioned record type on the server and in the client, and its version moves on every change', async () => {
    expect(VERSIONED_ENTITIES).toContain('expense_report');
    expect(VERSIONED_RESOURCES).toContain('expense-reports');
    expect(UNDOABLE_RESOURCES).toContain('expense-reports');
    const r = await createReport(ctx, { employeeId: ana, title: 'Version', lines: [{ accountId: acct.travel, amount: '5.00' }] });
    const v0 = await currentVersion(ctx, 'expense_report', r.id);
    expect(v0).toBeInstanceOf(Date);
    await submitReport(ctx, r.id);
    const v1 = await currentVersion(ctx, 'expense_report', r.id);
    expect(v1!.getTime()).toBeGreaterThan(v0!.getTime());
  });

  it('a change made on top of a stale copy is refused and changes nothing; the current copy works', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'Stale', lines: [{ accountId: acct.travel, amount: '8.00' }] });
    const read = (await getReport(ctx, r.id)).updatedAt;
    await updateReport(other, r.id, { title: 'Changed by Sam' });
    await expect(
      withVersionCheck(ctx, 'expense_report', r.id, read, (c) => updateReport(c, r.id, { title: 'Mine' })),
    ).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/^This record was changed by Sam at /) });
    await expect(withVersionCheck(ctx, 'expense_report', r.id, read, (c) => deleteReport(c, r.id))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await getReport(ctx, r.id)).title).toBe('Changed by Sam');
    const fresh = (await getReport(ctx, r.id)).updatedAt;
    const saved = await withVersionCheck(ctx, 'expense_report', r.id, fresh, (c) => updateReport(c, r.id, { title: 'Mine' }));
    expect(saved.title).toBe('Mine');
    // The answer carries the new version, so the next save from it is not a false 409.
    expect(new Date(saved.updatedAt).getTime()).toBe((await currentVersion(ctx, 'expense_report', r.id))!.getTime());
  });

  it('Batch Delete/Void lists a reimbursed report with its version and refuses it once the report changed', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'Batch', lines: [{ accountId: acct.travel, amount: '11.00' }] });
    await submitReport(ctx, r.id);
    await approveAndReimburse(ctx, r.id, { bankAccountId: acct.checking, date: new Date('2026-03-20') });
    const row = (await listBatchTransactions(ctx, { type: 'expense_report' })).find((x) => x.docId === r.id)!;
    expect(row.version).toBe((await currentVersion(ctx, 'expense_report', r.id))!.toISOString());
    // Someone touches the report (a direct write stands in for any change): the listed copy is stale.
    await db.update(expenseReports).set({ title: 'Batch (renamed)' }).where(eq(expenseReports.id, r.id));
    const stale = await batchVoidTransactions(ctx, [row.key], { versions: { [row.key]: row.version } });
    expect(stale.results[0]).toMatchObject({ ok: false, error: expect.stringMatching(/^This record was changed by/) });
    expect((await getReport(ctx, r.id)).status).toBe('reimbursed');
  });
});

describe('Undo for expense reports', () => {
  it('reverses a change: the employee, title and lines come back', async () => {
    const r = await createReport(ctx, {
      employeeId: ana,
      title: 'March',
      lines: [
        { accountId: acct.travel, amount: '10.00', description: 'Taxi', date: new Date('2026-03-02') },
        { accountId: acct.meals, amount: '6.50' },
      ],
    });
    const undo = await armed('update', r.id, () =>
      updateReport(ctx, r.id, { employeeId: ben, title: 'April', lines: [{ accountId: acct.meals, amount: '99.00' }] }),
    );
    expect(undo.message).toBe('Expense report “March” changed.');
    const res = await performUndo(ctx, undo.token);
    expect(res.message).toBe('Undone: your changes to expense report “March” were reversed.');
    const back = await getReport(ctx, r.id);
    expect(back).toMatchObject({ employeeId: ana, title: 'March', total: '16.50', status: 'draft' });
    expect(back.lines.map((l) => [l.accountId, l.amount, l.description, l.date?.toISOString().slice(0, 10) ?? null])).toEqual([
      [acct.travel, '10.00', 'Taxi', '2026-03-02'],
      [acct.meals, '6.50', null, null],
    ]);
  });

  it('a change to a rejected report (which sends it back to draft) is undone back to rejected', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'Sent back', lines: [{ accountId: acct.travel, amount: '20.00' }] });
    await submitReport(ctx, r.id);
    await rejectReport(ctx, r.id);
    const undo = await armed('update', r.id, () => updateReport(ctx, r.id, { lines: [{ accountId: acct.travel, amount: '18.00' }] }));
    expect((await getReport(ctx, r.id)).status).toBe('draft');
    await performUndo(ctx, undo.token);
    expect(await getReport(ctx, r.id)).toMatchObject({ status: 'rejected', total: '20.00' });
  });

  it('a new report is deleted by Undo', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'Oops', lines: [{ accountId: acct.travel, amount: '3.00' }] });
    const undo = await commitUndo(ctx, { resource: 'expense-reports', kind: 'create', id: r.id });
    expect(undo.message).toBe('Expense report “Oops” saved.');
    expect((await performUndo(ctx, undo.token)).message).toBe('Undone: expense report “Oops” was deleted.');
    expect(await db.select().from(expenseReports).where(eq(expenseReports.id, r.id))).toEqual([]);
  });

  it('a deleted (never reimbursed) report is entered again as a new one at its old status', async () => {
    const r = await createReport(ctx, { employeeId: ben, title: 'Deleted by mistake', lines: [{ accountId: acct.meals, amount: '14.25' }] });
    await submitReport(ctx, r.id);
    const undo = await armed('void', r.id, () => deleteReport(ctx, r.id));
    // The toast says what the person did: the report was deleted, not voided.
    expect(undo.message).toBe('Expense report “Deleted by mistake” deleted.');
    const res = await performUndo(ctx, undo.token);
    expect(res.copy).toBe(true);
    expect(res.message).toMatch(/entered expense report “Deleted by mistake” again as a new report with the same lines \(status submitted\)/);
    const copy = await getReport(ctx, res.newId!);
    expect(copy).toMatchObject({ employeeId: ben, title: 'Deleted by mistake', status: 'submitted', total: '14.25', postedEntryId: null });
  });

  it('a voided reimbursement is entered again and reimbursed from the same bank account on the same day', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'Conference', lines: [{ accountId: acct.travel, amount: '250.00' }] });
    await submitReport(ctx, r.id);
    await approveAndReimburse(ctx, r.id, { bankAccountId: acct.savings, date: new Date('2026-04-10') });
    const savingsPaid = await balanceOf(acct.savings);
    const undo = await armed('void', r.id, () => voidReport(ctx, r.id));
    expect(undo.message).toBe('Expense report “Conference” voided.');
    expect(Number(await balanceOf(acct.savings))).toBe(Number(savingsPaid) + 250);

    const res = await performUndo(ctx, undo.token);
    expect(res.copy).toBe(true);
    expect(res.message).toMatch(/reimbursed it again \(a new entry\)\. The voided report stays in your records marked VOID\.$/);
    expect((await getReport(ctx, r.id)).status).toBe('void');
    const copy = await getReport(ctx, res.newId!);
    expect(copy).toMatchObject({ employeeId: ana, title: 'Conference', status: 'reimbursed', total: '250.00' });
    const [entry] = await db.select().from(journalEntries).where(and(eq(journalEntries.id, copy.postedEntryId!), eq(journalEntries.companyId, ctx.companyId)));
    expect(entry.date.toISOString().slice(0, 10)).toBe('2026-04-10');
    expect(entry.status).toBe('posted');
    expect(await balanceOf(acct.savings)).toBe(savingsPaid);
  });

  it('refuses when the report was changed again after the action', async () => {
    const r = await createReport(ctx, { employeeId: ana, title: 'Twice', lines: [{ accountId: acct.travel, amount: '9.00' }] });
    const undo = await armed('update', r.id, () => updateReport(ctx, r.id, { title: 'Twice, first' }));
    await updateReport(other, r.id, { title: 'Twice, by Sam' });
    await expect(performUndo(ctx, undo.token)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: "Can't undo: this expense report was changed again by Sam after your change, so undoing could overwrite that. Open it to check and change it by hand.",
    });
    expect((await getReport(ctx, r.id)).title).toBe('Twice, by Sam');
  });
});
