/**
 * Gap fix B031 (F48-03): a loan can be removed from the Loan Manager and restored.
 *
 * DELETE /api/loans/:id (deactivateLoan) had no caller, and nothing could list a removed loan or
 * put it back. The Loan Manager now has Remove loan, Show removed loans (GET ?includeInactive=true)
 * and Restore (POST /api/loans/:id/restore, reactivateLoan).
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, auditLogs, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount } from './accounts';
import { createLoan, listLoans, reactivateLoan, setUpLoanPayment } from './loans';
import { API_ROUTE_PERMISSIONS } from '@/lib/permissions/routes';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { DELETE as loanDELETE } from '@/app/api/loans/[id]/route';
import { GET as loansGET } from '@/app/api/loans/route';
import { POST as restorePOST } from '@/app/api/loans/[id]/restore/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B031-loans-remove');
let db: DB;
let userId: string;
let acct: Record<string, string> = {};
let loanAcct: string;
let seq = 0;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (url: string, method = 'GET') => new NextRequest(new URL(url, 'http://localhost'), { method });

async function newLoan(name = 'Truck') {
  return createLoan(ctx, {
    name,
    lenderVendorId: null,
    liabilityAccountId: loanAcct,
    interestAccountId: acct['6300'],
    paymentAccountId: acct['1000'],
    originalAmount: '12000.00',
    annualRate: '6',
    termMonths: 24,
    originDate: d('2026-01-15'),
    firstPaymentDate: d('2026-02-15'),
  });
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b031-loans@test.local', name: 'GF', passwordHash: 'x' }).returning();
  userId = u.id;
});

beforeEach(async () => {
  seq += 1;
  const company = await createCompany(db, { name: `GF B031 loans ${seq}`, ownerId: userId });
  ctx = { db, companyId: company.id, userId };
  acct = {};
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
  loanAcct = (await createAccount(ctx, { code: '2610', name: 'Truck Loan', type: 'liability' as never, subtype: 'long_term_liability' })).id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* best effort */
  }
});

describe('Loan Manager: remove and restore a loan (gap fix B031)', () => {
  it('Remove takes the loan off the list; Show removed loans lists it; Restore puts it back', async () => {
    const loan = await newLoan('Truck');
    const other = await newLoan('Van');

    const removed = await loanDELETE(req(`/api/loans/${loan.id}`, 'DELETE'), params(loan.id));
    expect(removed.status).toBe(200);
    expect((await removed.json()).isActive).toBe(false);

    const list = await (await loansGET(req('/api/loans'))).json();
    expect(list.loans.map((l: { id: string }) => l.id)).toEqual([other.id]);
    const all = await (await loansGET(req('/api/loans?includeInactive=true'))).json();
    const listed = all.loans.find((l: { id: string }) => l.id === loan.id);
    expect(listed?.isActive).toBe(false);

    // A removed loan takes no payments until it is restored.
    await expect(setUpLoanPayment(ctx, loan.id, { kind: 'check' })).rejects.toThrow(/no longer in the Loan Manager/);

    const restored = await restorePOST(req(`/api/loans/${loan.id}/restore`, 'POST'), params(loan.id));
    expect(restored.status).toBe(200);
    expect((await restored.json()).isActive).toBe(true);
    expect((await listLoans(ctx)).map((l) => l.id).sort()).toEqual([loan.id, other.id].sort());

    // Both changes are in the audit trail.
    const trail = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'loan'), eq(auditLogs.entityId, loan.id)));
    expect(trail.map((t) => (t.newValues as { isActive?: boolean } | null)?.isActive).filter((v) => v !== undefined)).toEqual(
      expect.arrayContaining([false, true]),
    );
  });

  it('restore only finds a loan of the open company', async () => {
    const loan = await newLoan();
    const company = await createCompany(db, { name: `GF B031 other ${seq}`, ownerId: userId });
    await expect(reactivateLoan({ db, companyId: company.id, userId }, loan.id)).rejects.toThrow(/not found/i);
    const res = await restorePOST(req(`/api/loans/${loan.id}/restore`, 'POST'), params(loan.id));
    expect(res.status).toBe(200);
  });

  it('the restore route is in the permission map with the right to remove a loan', () => {
    expect(API_ROUTE_PERMISSIONS['/api/loans/[id]/restore']).toEqual({ POST: { area: 'banking', action: 'delete' } });
    expect(API_ROUTE_PERMISSIONS['/api/loans/[id]'].DELETE).toEqual({ area: 'banking', action: 'delete' });
  });
});
