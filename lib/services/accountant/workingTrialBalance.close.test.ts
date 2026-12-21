/**
 * Working Trial Balance and the year-end close.
 *
 * The closing entry is dated the last day of the year it closes. The working trial balance of
 * that year counted it among the year's transactions, so once the year was closed every income
 * and expense account ended at zero. Closing the year must not change the year's own working
 * trial balance; the NEXT year starts with income and expenses at zero and the profit in
 * Retained Earnings, closed or not.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createAccount } from '../accounts';
import { postJournalEntry } from '../posting';
import { yearEndClose } from '../fiscalClose';
import { workingTrialBalance } from './workingTrialBalance';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-wtb-close');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
// The screen's range ends at the END of the last day (the route's dayParam), which is where the
// closing entry is dated (23:59:59).
const year = (y: number) => ({ from: day(`${y}-01-01`), to: new Date(`${y}-12-31T23:59:59.999Z`) });

async function columns(y: number) {
  const wtb = await workingTrialBalance(ctx, year(y));
  const by = (code: string) => wtb.rows.find((r) => r.code === code);
  const pick = (code: string) => {
    const r = by(code);
    return r ? [r.beginning, r.transactions, r.adjustments, r.ending] : null;
  };
  return { wtb, sales: pick('4000'), rent: pick('6000'), retained: pick('3200'), bank: pick('1000') };
}

describe('working trial balance of a closed year', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'wtb-close@test.local', name: 'Wtb', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'WTB Close Co', ownerId: user.id }).returning();
    ctx = { db, companyId: company.id, userId: user.id };
    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['3200', 'Retained Earnings', 'equity', 'retained_earnings'],
      ['4000', 'Sales', 'revenue', 'sales'],
      ['6000', 'Rent', 'expense', 'operating_expenses'],
    ];
    for (const [code, name, type, subtype] of defs) acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
    await postJournalEntry(ctx, {
      date: day('2025-06-01'),
      description: 'Cash sale',
      lines: [
        { accountId: acct['1000'], debit: '1000.00' },
        { accountId: acct['4000'], credit: '1000.00' },
      ],
    });
    await postJournalEntry(ctx, {
      date: day('2025-07-01'),
      description: 'Rent',
      lines: [
        { accountId: acct['6000'], debit: '400.00' },
        { accountId: acct['1000'], credit: '400.00' },
      ],
    });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('closing the year leaves the year and the next year as they were', async () => {
    const before2025 = await columns(2025);
    const before2026 = await columns(2026);
    // The year's activity is there to begin with.
    expect(before2025.sales?.[1]).not.toBe('0.00');
    expect(before2025.rent?.[1]).not.toBe('0.00');
    expect(before2025.wtb.balanced).toBe(true);

    await yearEndClose(ctx, { fiscalYear: 2025 });

    const after2025 = await columns(2025);
    // Income and expenses of the closed year: unchanged, not zeroed by the closing entry.
    expect(after2025.sales).toEqual(before2025.sales);
    expect(after2025.rent).toEqual(before2025.rent);
    expect(after2025.retained).toEqual(before2025.retained);
    expect(after2025.bank).toEqual(before2025.bank);
    expect(after2025.wtb.balanced).toBe(true);

    // The next year: income and expenses start at zero and the profit is in Retained Earnings,
    // the same whether the close was posted or only implied.
    const after2026 = await columns(2026);
    expect(after2026.sales).toEqual(before2026.sales);
    expect(after2026.rent).toEqual(before2026.rent);
    expect(after2026.retained).toEqual(before2026.retained);
    // (An account with nothing in the period has no row at all.)
    expect(after2026.sales?.[0] ?? '0.00').toBe('0.00');
    expect(after2026.retained?.[0]).not.toBe('0.00');
    expect(after2026.wtb.balanced).toBe(true);
  });
});
