/**
 * Gap audit F08-02: a vendor credit's A/P journal line had the memo "Vendor credit <uuid>", the
 * credit's internal id, which registers and the reports' Memo column showed as is. Bills already
 * use their number and vendor ("Bill #123 — Vendor"). The A/P line now reads
 * "Vendor Credit #<Ref. No.> — <vendor>" (no "#" part without a Ref. No.), and an edit keeps it
 * in step, also on a credit saved before the change.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, journalEntryLines, users, vendors } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createVendorCredit, updateVendorCredit, vendorCreditApMemo } from './vendorCredits';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B035-vendor-credit-memo');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let vendorId: string;

/** The memo of the credit's A/P line in its posted entry. */
async function apMemo(entryId: string | null): Promise<string | null> {
  const [line] = await db
    .select({ memo: journalEntryLines.memo })
    .from(journalEntryLines)
    .where(and(eq(journalEntryLines.journalEntryId, entryId!), eq(journalEntryLines.accountId, acct['2000'])));
  return line.memo;
}

const input = (amount: string, refNumber: string | null, memo = 'Returned paper') => ({
  vendorId,
  date: new Date('2026-03-02T12:00:00Z'),
  refNumber,
  memo,
  lines: [{ accountId: acct['6300'], description: 'Returned paper', amount }],
});

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b035-vc@test.local', name: 'VC Owner', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'B035 VC Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['2000', 'Accounts Payable', 'liability', 'accounts_payable'],
    ['6300', 'Office Supplies', 'expense', 'operating_expenses'],
  ];
  for (const [code, name, type, subtype] of defs) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  vendorId = (await db.insert(vendors).values({ companyId: ctx.companyId, displayName: 'Acme Supplies' }).returning())[0].id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('vendor credit A/P line memo (F08-02)', () => {
  it('names the Ref. No. and the vendor, never the internal id', async () => {
    const credit = await createVendorCredit(ctx, input('80.00', 'RMA-77'));
    const memo = await apMemo(credit.postedEntryId);
    expect(memo).toBe('Vendor Credit #RMA-77 — Acme Supplies');
    expect(memo).not.toContain(credit.id);
  });

  it('without a Ref. No. it names the vendor only', async () => {
    const credit = await createVendorCredit(ctx, input('40.00', null));
    expect(await apMemo(credit.postedEntryId)).toBe('Vendor Credit — Acme Supplies');
    expect(vendorCreditApMemo('  ', 'Acme Supplies')).toBe('Vendor Credit — Acme Supplies');
  });

  it('a Ref. No. edit keeps the entry and changes the memo; one saved before the change is corrected too', async () => {
    const credit = await createVendorCredit(ctx, input('55.00', 'RMA-80'));
    // A credit saved before this fix: its A/P line still carries the id.
    await db
      .update(journalEntryLines)
      .set({ memo: `Vendor credit ${credit.id}` })
      .where(and(eq(journalEntryLines.journalEntryId, credit.postedEntryId!), eq(journalEntryLines.accountId, acct['2000'])));
    const edited = await updateVendorCredit(ctx, credit.id, input('55.00', 'RMA-81'));
    expect(edited.postedEntryId).toBe(credit.postedEntryId); // ledger-neutral: the entry stays
    expect(await apMemo(edited.postedEntryId)).toBe('Vendor Credit #RMA-81 — Acme Supplies');
  });

  it('an amount edit re-posts with the new Ref. No. in the memo', async () => {
    const credit = await createVendorCredit(ctx, input('60.00', 'RMA-90'));
    const edited = await updateVendorCredit(ctx, credit.id, input('65.00', 'RMA-91'));
    expect(edited.postedEntryId).not.toBe(credit.postedEntryId);
    const memo = await apMemo(edited.postedEntryId);
    expect(memo).toBe('Vendor Credit #RMA-91 — Acme Supplies');
    expect(memo).not.toContain(credit.id);
  });
});
