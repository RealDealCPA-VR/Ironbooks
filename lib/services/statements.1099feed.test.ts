/**
 * Gap audit G16: a payment added in Bank Review records no vendor, so the 1099 worksheet cannot
 * count it and a contractor paid that way is short with nothing to say so. The worksheet now
 * reports how many such payments the year has and their total (feedPaymentsWithoutVendor), which
 * the screen shows as a warning. The money is not added to any vendor.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, type DB } from '@/lib/db';
import { bankTransactions, companies, users, vendors } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createBankAccount } from './bankAccounts';
import { categorize, unmatch } from './bankCategorize';
import { createExpense } from './expenses';
import { set1099Mapping, vendor1099Worksheet } from './statements';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-1099-feed-warning');
const YEAR = 2025;
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let checkingFeed = '';
let cardFeed = '';

async function stage(feedId: string, date: string, amount: string, description: string) {
  const [row] = await db
    .insert(bankTransactions)
    .values({ companyId: ctx.companyId, bankAccountId: feedId, date: new Date(`${date}T12:00:00Z`), description, amount, matched: false })
    .returning();
  return row.id;
}
const warning = async () => (await vendor1099Worksheet(ctx, { year: YEAR })).feedPaymentsWithoutVendor;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: '1099-feed@test.local', name: 'Feed', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: '1099 Feed Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['2100', 'Company Card', 'liability', 'credit_card'],
    ['4000', 'Sales', 'revenue', 'sales'],
    ['6000', 'Subcontractors', 'expense', 'operating_expenses'],
    ['6300', 'Office Supplies', 'expense', 'operating_expenses'],
  ];
  for (const [code, name, type, subtype] of defs) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  checkingFeed = (await createBankAccount(ctx, { accountId: acct['1000'], bankName: 'First Bank', accountNumber: '111222333' })).id;
  cardFeed = (await createBankAccount(ctx, { accountId: acct['2100'], bankName: 'Card Co', accountNumber: '444555666' })).id;
  const [vendor] = await db.insert(vendors).values({ companyId: company.id, displayName: 'J. Doe Contracting', is1099: true, taxId: '12-3456789' }).returning();
  await createExpense(ctx, {
    vendorId: vendor.id,
    date: new Date(`${YEAR}-03-15T12:00:00.000Z`),
    method: 'cash',
    paymentAccountId: acct['1000'],
    lines: [{ accountId: acct['6000'], description: 'Contract labor', amount: '700.00' }],
  });
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

describe('1099 worksheet: payments added in Bank Review without a vendor', () => {
  it('none added: nothing to warn about', async () => {
    expect(await warning()).toEqual({ count: 0, total: '0.00' });
  });

  it('a payment added in Bank Review is counted in the warning, and in no vendor’s total', async () => {
    const paid = await stage(checkingFeed, `${YEAR}-05-02`, '-500.00', 'ACH J DOE CONTRACTING');
    await categorize(ctx, { bankTransactionId: paid, accountId: acct['6000'], payee: 'J. Doe Contracting' });
    const ws = await vendor1099Worksheet(ctx, { year: YEAR });
    expect(ws.feedPaymentsWithoutVendor).toEqual({ count: 1, total: '500.00' });
    // The gap itself: the vendor's total is still only the expense entered for them.
    expect(ws.rows).toHaveLength(1);
    expect(ws.rows[0].nec1).toBe('700.00');
  });

  it('money in, a card feed, an income account and another year are not counted', async () => {
    const refund = await stage(checkingFeed, `${YEAR}-06-01`, '200.00', 'REFUND');
    await categorize(ctx, { bankTransactionId: refund, accountId: acct['6000'] });
    const card = await stage(cardFeed, `${YEAR}-06-03`, '-300.00', 'CARD PURCHASE');
    await categorize(ctx, { bankTransactionId: card, accountId: acct['6000'] });
    const sale = await stage(checkingFeed, `${YEAR}-06-05`, '-40.00', 'CHARGEBACK');
    await categorize(ctx, { bankTransactionId: sale, accountId: acct['4000'] });
    const later = await stage(checkingFeed, `${YEAR + 1}-01-10`, '-900.00', 'NEXT YEAR');
    await categorize(ctx, { bankTransactionId: later, accountId: acct['6000'] });
    expect(await warning()).toEqual({ count: 1, total: '500.00' });
  });

  it('with accounts mapped to boxes, only payments on mapped accounts are counted', async () => {
    await set1099Mapping(ctx, { boxes: [{ box: 'nec_1', accountIds: [acct['6300']] }] });
    expect(await warning()).toEqual({ count: 0, total: '0.00' });
    const supplies = await stage(checkingFeed, `${YEAR}-07-01`, '-80.00', 'SUPPLY RUN');
    await categorize(ctx, { bankTransactionId: supplies, accountId: acct['6300'] });
    expect(await warning()).toEqual({ count: 1, total: '80.00' });
    // Undo the Add: the payment is gone from the books, and from the warning.
    await unmatch(ctx, supplies);
    expect(await warning()).toEqual({ count: 0, total: '0.00' });
  });
});
