/**
 * The 1099 worksheet and report use the year's own threshold: $2,000 for payments made in 2026,
 * $2,100 for 2027 (lib/form1099Threshold.ts). Both used $2,000 for 2027 and every later year, so
 * a contractor paid $2,050 in 2027 was flagged "Form required" and put in the 1099 data file.
 * A year whose amount is not published yet carries a note saying so.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, users, vendors } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createExpense } from './expenses';
import { vendor1099Report, vendor1099Worksheet } from './statements';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B018-1099-threshold');
let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};
let vendorId = '';

async function pay(year: number, amount: string) {
  await createExpense(ctx, {
    vendorId,
    date: new Date(`${year}-06-15T12:00:00.000Z`),
    method: 'cash',
    paymentAccountId: acct['1000'],
    lines: [{ accountId: acct['6000'], description: 'Work', amount }],
  });
}

describe('1099 threshold by year in the worksheet and report', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b018-1099@test.local', name: 'Threshold', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: '1099 Threshold Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    for (const [code, name, type, subtype] of [
      ['1000', 'Checking', 'asset', 'checking'],
      ['2000', 'Accounts Payable', 'liability', 'accounts_payable'],
      ['6000', 'Subcontractors', 'expense', 'operating_expenses'],
    ] as const) {
      acct[code] = (await createAccount(ctx, { code, name, type, subtype })).id;
    }
    const [v] = await db.insert(vendors).values({ companyId: company.id, displayName: 'Pat Contractor', is1099: true }).returning();
    vendorId = v.id;
    // The same $2,050 in both years.
    await pay(2026, '2050.00');
    await pay(2027, '2050.00');
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('2026: $2,050 reaches the $2,000 threshold', async () => {
    const ws = await vendor1099Worksheet(ctx, { year: 2026 });
    expect(ws.threshold).toBe('2000.00');
    expect(ws.thresholdNote).toBeNull();
    expect(ws.rows.find((r) => r.vendorId === vendorId)?.necEligible).toBe(true);
    expect((await vendor1099Report(ctx, { year: 2026 })).map((r) => r.vendorId)).toEqual([vendorId]);
  });

  it('2027: $2,050 is under the $2,100 threshold, so no form is required', async () => {
    const ws = await vendor1099Worksheet(ctx, { year: 2027 });
    expect(ws.threshold).toBe('2100.00');
    expect(ws.thresholdNote).toBeNull();
    const row = ws.rows.find((r) => r.vendorId === vendorId);
    expect(row?.nec1).toBe('2050.00');
    expect(row?.necEligible).toBe(false);
    expect(await vendor1099Report(ctx, { year: 2027 })).toEqual([]);
  });

  it('2028: the amount is not published yet, and the worksheet says so', async () => {
    const ws = await vendor1099Worksheet(ctx, { year: 2028 });
    expect(ws.threshold).toBe('2100.00');
    expect(ws.thresholdNote).toContain('has not yet published it for 2028');
  });
});
