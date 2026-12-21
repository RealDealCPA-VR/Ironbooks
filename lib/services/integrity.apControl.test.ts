/**
 * Verify Data: Accounts Payable is checked against what the vendors are owed.
 *
 * There was no A/P check: an amount on Accounts Payable that no bill or vendor explains was
 * reported by nothing, while the same on Accounts Receivable failed Verify Data.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { eq } from 'drizzle-orm';
import { users, accounts } from '@/lib/db/schema';
import { createCompany } from './company';
import type { ServiceContext } from './_base';
import { createVendor } from './vendors';
import { createBill } from './bills';
import { payBills } from './billPayments';
import { postJournalEntry } from './posting';
import { verifyIntegrity } from './integrity';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-integrity-ap-control');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const apCheck = async () => (await verifyIntegrity(ctx)).checks.find((c) => /^A\/P control account/.test(c.name))!;

describe('Verify Data A/P check', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'ap@integrity.test', name: 'Ada', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'Payables Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
  });

  afterAll(async () => {
    await closeDb();
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('passes on bills, a part payment and a post-dated bill; fails on an amount no vendor explains', async () => {
    const empty = await apCheck();
    expect(empty.ok).toBe(true);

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
    // A bill dated years ahead is on the account today, and counts.
    await createBill(ctx, {
      vendorId: vendor.id,
      date: new Date('2031-01-15T00:00:00Z'),
      dueDate: new Date('2031-02-15T00:00:00Z'),
      lines: [{ accountId: expense, amount: '45.00', description: 'Later' }],
    } as never);
    const healthy = await apCheck();
    expect(healthy.ok, healthy.detail).toBe(true);
    expect(healthy.detail).toMatch(/225\.00/);

    // An amount on Accounts Payable with no vendor (an imported ledger or a repair tool).
    await postJournalEntry(ctx, {
      date: new Date('2026-04-12T00:00:00Z'),
      description: 'Unexplained A/P',
      allowUnnamedControl: true,
      lines: [
        { accountId: expense, debit: '50.00' },
        { accountId: acct['2000'], credit: '50.00' },
      ],
    });
    const broken = await apCheck();
    expect(broken.ok).toBe(false);
    expect(broken.detail).toMatch(/275\.00/);
    expect(broken.detail).toMatch(/225\.00/);
    expect(broken.detail).toMatch(/difference 50\.00/);
    expect((await verifyIntegrity(ctx)).allOk).toBe(false);
  });
});
