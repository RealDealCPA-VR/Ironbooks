/**
 * Gap audit F33-08 (batch B012): removing a loan from the Loan Manager (deactivateLoan) and
 * deleting a state's payroll tax settings (deleteStateTaxSetting) were reachable only through
 * their API routes and no test called them. These run the routes themselves (DELETE
 * /api/loans/:id, DELETE /api/payroll/state-settings/:id) against a throwaway company file:
 *  - a removed loan leaves the Loan Manager list, takes no new payment, and the check it wrote
 *    stays on the books with the loan account's balance unchanged;
 *  - removing it a second time records in the audit trail that it was already removed (the
 *    audit used to say it had been active every time);
 *  - a state setting is deleted with an audit record, answered with the account number masked
 *    for a role without "view full account numbers";
 *  - another company's id is "not found" and leaves that company's record alone.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, auditLogs, expenses, loanPayments, loans, payrollStateSettings, users, vendors } from '@/lib/db/schema';
import { builtinRole, unionRoles } from '@/lib/permissions/model';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount } from './accounts';
import { createManualEntry } from './journal';
import { trialBalance } from './reports';
import { createLoan, getLoan, listLoans, setUpLoanPayment, type LoanInput } from './loans';
import { listStateTaxSettings, upsertStateTaxSetting } from './payrollAdjustments';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { DELETE as deleteLoanRoute } from '@/app/api/loans/[id]/route';
import { DELETE as deleteStateSettingRoute } from '@/app/api/payroll/state-settings/[id]/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B012-loan-state-deletes');
let db: DB;
let home: ServiceContext;
let other: ServiceContext;
let acct: Record<string, string> = {};
let loanAcct: string;
let lenderId: string;

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });
const del = (url: string) => new NextRequest(`http://localhost${url}`, { method: 'DELETE' });

const loanInput = (name: string): LoanInput => ({
  name,
  lenderVendorId: lenderId,
  liabilityAccountId: loanAcct,
  interestAccountId: acct['6300'],
  paymentAccountId: acct['1000'],
  originalAmount: '12000.00',
  annualRate: '6',
  termMonths: 24,
  originDate: d('2026-01-15'),
  firstPaymentDate: d('2026-02-15'),
});

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b012-loans@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const a = await createCompany(db, { name: 'Removals Co', ownerId: user.id });
  const b = await createCompany(db, { name: 'Other Co', ownerId: user.id });
  home = { db, companyId: a.id, userId: user.id };
  other = { db, companyId: b.id, userId: user.id };
  ctx = home;
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, a.id))) acct[r.code] = r.id;
  loanAcct = (await createAccount(home, { code: '2610', name: 'Van Loan', type: 'liability' as never, subtype: 'long_term_liability' })).id;
  lenderId = (await db.insert(vendors).values({ companyId: home.companyId, displayName: 'Van Lender' }).returning())[0].id;
  // The loan is recorded in its liability account (proceeds into Checking).
  await createManualEntry(home, {
    date: d('2026-01-15'),
    description: 'Loan proceeds',
    lines: [
      { accountId: acct['1000'], debit: '12000.00' },
      { accountId: loanAcct, credit: '12000.00' },
    ],
  });
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* best effort */
  }
});

describe('DELETE /api/loans/:id (deactivateLoan)', () => {
  it('removes the loan from the Loan Manager; the check it wrote stays on the books', async () => {
    ctx = home;
    const loan = await createLoan(home, loanInput('Van'));
    const lp = await setUpLoanPayment(home, loan.id, { kind: 'check' });
    const before = await getLoan(home, loan.id);
    expect(before.paymentsMade).toBe(1);

    const res = await deleteLoanRoute(del(`/api/loans/${loan.id}`), idParams(loan.id));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { isActive: boolean }).isActive).toBe(false);

    expect((await listLoans(home)).map((l) => l.id)).not.toContain(loan.id);
    expect((await listLoans(home, { includeInactive: true })).map((l) => l.id)).toContain(loan.id);
    // The check is not voided, the payment record is kept, and the balance still counts it.
    const [check] = await db.select().from(expenses).where(eq(expenses.id, lp.expenseId!));
    expect(check.voidedAt).toBeNull();
    expect(await db.select().from(loanPayments).where(eq(loanPayments.loanId, loan.id))).toHaveLength(1);
    expect((await getLoan(home, loan.id)).balance).toBe(before.balance);
    expect((await trialBalance(home)).balanced).toBe(true);
    // No further payments through the Loan Manager.
    await expect(setUpLoanPayment(home, loan.id, { kind: 'check' })).rejects.toMatchObject({ code: 'CONFLICT' });

    const audit = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, loan.id), eq(auditLogs.entityType, 'loan'), eq(auditLogs.action, 'update')));
    expect(audit.map((r) => [r.oldValues, r.newValues])).toEqual([[{ isActive: true }, { isActive: false }]]);
  });

  it('removing it again records that it was already removed', async () => {
    ctx = home;
    const loan = await createLoan(home, loanInput('Trailer'));
    expect((await deleteLoanRoute(del(`/api/loans/${loan.id}`), idParams(loan.id))).status).toBe(200);
    expect((await deleteLoanRoute(del(`/api/loans/${loan.id}`), idParams(loan.id))).status).toBe(200);
    const audit = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, loan.id), eq(auditLogs.entityType, 'loan'), eq(auditLogs.action, 'update')));
    expect(audit.map((r) => r.oldValues)).toEqual(expect.arrayContaining([{ isActive: true }, { isActive: false }]));
    expect(audit).toHaveLength(2);
  });

  it("answers 404 for another company's loan and leaves it alone", async () => {
    ctx = home;
    const loan = await createLoan(home, loanInput('Not theirs'));
    ctx = other;
    const res = await deleteLoanRoute(del(`/api/loans/${loan.id}`), idParams(loan.id));
    expect(res.status).toBe(404);
    const [row] = await db.select().from(loans).where(eq(loans.id, loan.id));
    expect(row.isActive).toBe(true);
  });
});

describe('DELETE /api/payroll/state-settings/:id (deleteStateTaxSetting)', () => {
  it('deletes the setting, records it, and answers with the account number masked for an Accountant', async () => {
    ctx = home;
    const saved = await upsertStateTaxSetting(home, { state: 'OH', year: 2026, suiRate: '0.027', suiWageBase: '9000', accountNumber: '55512345678' });
    const kept = await upsertStateTaxSetting(home, { state: 'OH', year: 2025, suiRate: '0.027', suiWageBase: '9000' });

    ctx = { ...home, access: unionRoles([builtinRole('accountant')!]), role: 'accountant' };
    const res = await deleteStateSettingRoute(del(`/api/payroll/state-settings/${saved.id}`), idParams(saved.id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string; state: string; year: number; accountNumber: string };
    expect(body).toMatchObject({ id: saved.id, state: 'OH', year: 2026 });
    expect(body.accountNumber).toBe('••••5678');

    expect(await db.select().from(payrollStateSettings).where(eq(payrollStateSettings.id, saved.id))).toHaveLength(0);
    // Only that state and year: the 2025 row stays.
    expect((await listStateTaxSettings(home)).map((r) => r.id)).toEqual([kept.id]);
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, saved.id), eq(auditLogs.action, 'delete')));
    expect(audit.entityType).toBe('payroll_state_setting');
    expect(audit.oldValues).toMatchObject({ state: 'OH', year: 2026, suiRate: '0.027000' });

    // Deleting it again: not found.
    ctx = home;
    expect((await deleteStateSettingRoute(del(`/api/payroll/state-settings/${saved.id}`), idParams(saved.id))).status).toBe(404);
  });

  it("answers 404 for another company's setting and leaves it alone", async () => {
    const theirs = await upsertStateTaxSetting(other, { state: 'TX', year: 2026, suiRate: '0.027', suiWageBase: '9000' });
    ctx = home;
    const res = await deleteStateSettingRoute(del(`/api/payroll/state-settings/${theirs.id}`), idParams(theirs.id));
    expect(res.status).toBe(404);
    expect(await db.select().from(payrollStateSettings).where(eq(payrollStateSettings.id, theirs.id))).toHaveLength(1);
  });
});
