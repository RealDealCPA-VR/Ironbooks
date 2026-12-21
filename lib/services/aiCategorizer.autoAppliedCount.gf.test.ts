/**
 * Gap audit F44-10: the AI page's "AI auto-posted" figure was the length of a 25-row list
 * (GET /api/ai/categorizer), so it stopped at 25. countAutoApplied counts every line the AI
 * auto-posted in the company, and only that company's.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, aiAutoApplied, bankAccounts, bankTransactions, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { postJournalEntry } from './posting';
import { countAutoApplied, listAutoApplied } from './aiCategorizer';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B046-ai-autocount');
let db: DB;

async function companyWithAutoPosts(name: string, n: number): Promise<ServiceContext> {
  const [owner] = await db.insert(users).values({ email: `${name.replace(/\W/g, '')}@test.local`, name, passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name, ownerId: owner.id });
  const ctx: ServiceContext = { db, companyId: company.id, userId: owner.id, role: 'owner' };
  const coa = await db.select().from(accounts).where(eq(accounts.companyId, company.id));
  const bank = coa.find((a) => a.subtype === 'checking') ?? coa.find((a) => a.type === 'asset')!;
  const expense = coa.find((a) => a.type === 'expense')!;
  const [ba] = await db.insert(bankAccounts).values({ companyId: company.id, accountId: bank.id, bankName: 'Count Bank', accountNumber: '0001' }).returning();
  for (let i = 1; i <= n; i++) {
    const entry = await postJournalEntry(ctx, {
      date: new Date('2026-05-01T00:00:00Z'),
      description: `Bank feed: Coffee ${i}`,
      sourceRef: `bank_transaction:gf-${i}`,
      lines: [
        { accountId: expense.id, debit: '4.50' },
        { accountId: bank.id, credit: '4.50' },
      ],
    });
    const [txn] = await db
      .insert(bankTransactions)
      .values({ companyId: company.id, bankAccountId: ba.id, date: new Date('2026-05-01T00:00:00Z'), payee: `Coffee ${i}`, description: `Coffee ${i}`, amount: '-4.50', matched: true, matchedEntryId: entry.id })
      .returning();
    await db.insert(aiAutoApplied).values({ companyId: company.id, bankTransactionId: txn.id, journalEntryId: entry.id, accountId: expense.id, confidence: '0.9700' });
  }
  return ctx;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
}, 120_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('how many lines the AI auto-posted', () => {
  it('counts every one, past the 25 the page lists, and none of another company', async () => {
    const busy = await companyWithAutoPosts('Busy Feed Co', 30);
    const other = await companyWithAutoPosts('Other Feed Co', 2);
    expect(await listAutoApplied(busy, 25)).toHaveLength(25);
    expect(await countAutoApplied(busy)).toBe(30);
    expect(await countAutoApplied(other)).toBe(2);
  }, 120_000);
});
