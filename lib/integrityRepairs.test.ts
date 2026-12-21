/**
 * Verify Data: every failed check offers a repair or says what to do (gap audit F02-10, F23-09,
 * F45-08).
 *
 * The new A/P check had no Rebuild button, and the help said any failed check could be rebuilt
 * while only two of the six had a repair. lib/integrityRepairs.ts now lists every check: the A/P
 * check names "Recompute invoice & bill balances", and the checks no rebuild can repair say what to
 * do instead. These tests keep that list in step with the checks Verify Data runs, and prove the
 * A/P check's repair really repairs it.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, accounts, bills } from '@/lib/db/schema';
import { createCompany } from '@/lib/services/company';
import type { ServiceContext } from '@/lib/services/_base';
import { createVendor } from '@/lib/services/vendors';
import { createBill } from '@/lib/services/bills';
import { payBills } from '@/lib/services/billPayments';
import { AP_CONTROL_CHECK, AR_CONTROL_CHECK, REBUILD_ACTIONS, applyRebuild, previewRebuild, verifyIntegrity } from '@/lib/services/integrity';
import { CHECK_REPAIRS, repairFor } from './integrityRepairs';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B017-integrity-repairs');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const apCheck = async () => (await verifyIntegrity(ctx)).checks.find((c) => c.name === AP_CONTROL_CHECK)!;

describe('Verify Data: what to do about each failed check', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'repairs@integrity.test', name: 'Ada', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'Repairs Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('lists every check Verify Data runs, and nothing else', async () => {
    const names = (await verifyIntegrity(ctx)).checks.map((c) => c.name).sort();
    expect(Object.keys(CHECK_REPAIRS).sort()).toEqual(names);
    const actions = new Set(REBUILD_ACTIONS.map((a) => a.action));
    for (const name of names) {
      const repair = repairFor(name)!;
      // Either a Rebuild Data action that exists, or words saying what to do.
      expect(repair.action || repair.advice, name).toBeTruthy();
      if (repair.action) expect(actions.has(repair.action), `${name}: ${repair.action}`).toBe(true);
    }
    expect(repairFor('Not a check')).toBeUndefined();
  });

  it('maps the A/R and A/P checks to Recompute invoice & bill balances; the other four say what to do', () => {
    expect(repairFor(AR_CONTROL_CHECK)?.action).toBe('document_balances');
    expect(repairFor(AP_CONTROL_CHECK)?.action).toBe('document_balances');
    expect(repairFor('Cached account balances match GL')?.action).toBe('account_balances');
    for (const name of ['Journal entries balanced', 'No cross-company journal entry lines', 'Database ledger guards active']) {
      expect(repairFor(name)?.action, name).toBeUndefined();
      expect(repairFor(name)?.advice, name).toMatch(/No rebuild can repair this/);
    }
  });

  it("a bill's amount paid changed outside a payment fails the A/P check, and the A/P check's own repair fixes it", async () => {
    const vendor = await createVendor(ctx, { displayName: 'Paper Mill' } as never);
    const expense = Object.entries(acct).find(([code]) => code.startsWith('6'))![1];
    const bill = await createBill(ctx, {
      vendorId: vendor.id,
      date: new Date('2026-04-01T00:00:00Z'),
      dueDate: new Date('2026-05-01T00:00:00Z'),
      lines: [{ accountId: expense, amount: '300.00', description: 'Paper' }],
    } as never);
    await payBills(ctx, {
      vendorId: vendor.id,
      date: new Date('2026-04-10T00:00:00Z'),
      method: 'ach',
      paymentAccountId: acct['1000'],
      applications: [{ billId: bill.id, amountApplied: '120.00' }],
    } as never);
    const healthy = await apCheck();
    expect(healthy.ok, healthy.detail).toBe(true);

    // Damage outside Ironbooks: the bill says 200.00 was paid, but only 120.00 was.
    await db
      .update(bills)
      .set({ amountPaid: '200.00', balanceDue: '100.00' })
      .where(and(eq(bills.id, bill.id), eq(bills.companyId, ctx.companyId)));
    const broken = await apCheck();
    expect(broken.ok).toBe(false);

    const action = repairFor(broken.name)!.action!;
    const preview = await previewRebuild(ctx, action);
    expect(preview.fixes.some((f) => f.id === bill.id)).toBe(true);
    await applyRebuild(ctx, action);

    const repaired = await apCheck();
    expect(repaired.ok, repaired.detail).toBe(true);
    const [after] = await db.select({ amountPaid: bills.amountPaid, balanceDue: bills.balanceDue }).from(bills).where(eq(bills.id, bill.id));
    expect(Number(after.amountPaid)).toBe(120);
    expect(Number(after.balanceDue)).toBe(180);
    expect((await verifyIntegrity(ctx)).allOk).toBe(true);
  });
});
