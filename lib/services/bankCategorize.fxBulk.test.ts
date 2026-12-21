/**
 * Gap audit G5: "Auto-add Suggested" on a foreign-currency bank feed ignored the rate typed on
 * the review screen, so those lines posted at the currency list's rate while a single Add and a
 * bulk accept used the typed one. categorizeSuggested now takes the rate, and a rate that cannot
 * be used is refused once instead of silently adding nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { bankTransactions, companies, journalEntryLines, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createBankAccount } from './bankAccounts';
import { bulkApplyRules, categorizeSuggested } from './bankCategorize';
import { setAccountCurrency, setBaseCurrency, upsertCurrency } from './currencies';
import { createRule } from './rules';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-bank-categorize-fx-bulk');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let eurBankId = '';
const d = (s: string) => new Date(`${s}T12:00:00Z`);

async function stage(date: string, amount: string, description: string) {
  const [row] = await db
    .insert(bankTransactions)
    .values({ companyId: ctx.companyId, bankAccountId: eurBankId, date: d(date), description, amount, matched: false })
    .returning();
  return row;
}

async function bankLineOf(feedId: string) {
  const [feed] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, feedId));
  if (!feed.matchedEntryId) return null;
  const lines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, feed.matchedEntryId));
  return lines.find((l) => l.accountId === acct['1020']) ?? null;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'fx-bulk@test.local', name: 'FX Bulk', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'FX Bulk Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  const defs: Array<[string, string, string, string]> = [
    ['1000', 'Checking', 'asset', 'checking'],
    ['1020', 'Euro Bank', 'asset', 'checking'],
    ['3000', "Owner's Equity", 'equity', 'owners_equity'],
    ['6100', 'Bank Fees', 'expense', 'operating_expenses'],
  ];
  for (const [code, name, type, subtype] of defs) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
  await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.10' });
  await setAccountCurrency(ctx, acct['1020'], 'EUR');
  eurBankId = (await createBankAccount(ctx, { accountId: acct['1020'], bankName: 'Euro Bank', accountNumber: '111222333' })).id;
  await createRule(ctx, {
    name: 'Bank fees',
    matchField: 'description',
    matchOperator: 'contains',
    matchValue: 'wire fee',
    setAccountId: acct['6100'],
    priority: 5,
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

describe('Auto-add Suggested on a foreign-currency bank feed', () => {
  it('posts every line at the rate given for the run', async () => {
    const fee = await stage('2026-02-01', '-50.00', 'Wire fee February');
    await bulkApplyRules(ctx, eurBankId);
    expect(await categorizeSuggested(ctx, eurBankId, { exchangeRate: '1.2' })).toBe(1);
    const line = await bankLineOf(fee.id);
    expect(line?.credit).toBe('60.00'); // 50.00 EUR at 1.2, not the list's 1.10 (55.00)
    expect(line?.foreignAmount).toBe('50.00');
  });

  it('with no rate given it keeps using the currency list’s rate', async () => {
    const fee = await stage('2026-03-15', '-70.00', 'Wire fee again'); // another amount: a line that could be the entry above is held back
    await bulkApplyRules(ctx, eurBankId);
    expect(await categorizeSuggested(ctx, eurBankId)).toBe(1);
    expect((await bankLineOf(fee.id))?.credit).toBe('77.00');
  });

  it('a rate that cannot be used is refused once and nothing is added', async () => {
    const fee = await stage('2026-04-20', '-90.00', 'Wire fee third');
    await bulkApplyRules(ctx, eurBankId);
    await expect(categorizeSuggested(ctx, eurBankId, { exchangeRate: 'abc' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(categorizeSuggested(ctx, eurBankId, { exchangeRate: 0 })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await bankLineOf(fee.id)).toBeNull();
  });
});
