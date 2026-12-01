/**
 * Conversion Assistant, phase 2 (trialBalanceOpening.ts): a QuickBooks Trial Balance becomes one
 * opening entry that matches it account by account; running it again posts nothing; a line with
 * no account must be chosen; balances already in the books are not doubled.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, like, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from '../_base';
import { createAccount } from '../accounts';
import { postJournalEntry } from '../posting';
import { toBookkeeperType } from '../qbGlParse';
import { SAMPLE_GL, fxEnding, glCsv, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { previewTbOpening, runTbOpening } from './trialBalanceOpening';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-tb-opening');
const enc = (s: string) => new TextEncoder().encode(s);
const TB = { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) };

let db: DB;
let userId: string;

/** A company whose chart is the sample's (as if its chart of accounts was imported first). */
async function companyWithChart(name: string, skip: string[] = []): Promise<{ ctx: ServiceContext; id: Map<string, string> }> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  const ctx = { db, companyId: company.id, userId };
  const id = new Map<string, string>();
  for (const a of SAMPLE_GL.accounts) {
    if (skip.includes(a.number)) continue;
    const t = toBookkeeperType(a.type, a.name);
    const row = await createAccount(ctx, {
      code: a.number,
      name: a.name,
      type: t.type,
      subtype: t.subtype,
      parentId: a.parent ? id.get(a.parent) ?? null : null,
    } as never);
    id.set(a.number, row.id);
  }
  return { ctx, id };
}

async function balanceByCode(ctx: ServiceContext): Promise<Map<string, string>> {
  const rows = await db
    .select({
      code: accounts.code,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
    .groupBy(accounts.code);
  return new Map(rows.map((r) => [r.code, Money.of(r.dr).minus(Money.of(r.cr)).toFixed(2)]));
}

describe('Start fresh: Trial Balance → opening entry', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'tb-open@test.local', name: 'TB', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('posts one entry dated the Trial Balance date that equals it account by account; a re-run posts nothing', async () => {
    const { ctx } = await companyWithChart('TB Co');
    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.asOf).toBe('2024-03-31');
    expect(preview.problems).toEqual([]);
    expect(preview.unmatched).toBe(0);
    expect(preview.totals.balanced).toBe(true);
    expect(preview.lines.every((l) => l.reason === 'same number and name')).toBe(true);

    const r = await runTbOpening(ctx, { file: TB });
    expect(r.posted).toBe(true);
    const bal = await balanceByCode(ctx);
    for (const [num, end] of fxEnding(SAMPLE_GL)) {
      expect([num, bal.get(num) ?? '0.00']).toEqual([num, end.toFixed(2)]);
    }
    const [entry] = await db
      .select()
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, 'qbtb:open:%')));
    expect(entry.date.toISOString().slice(0, 10)).toBe('2024-03-31');

    const again = await runTbOpening(ctx, { file: TB });
    expect(again.posted).toBe(false);
    expect(await balanceByCode(ctx)).toEqual(bal);
  });

  it('a line with no account in the chart must be chosen before anything is posted', async () => {
    const { ctx, id } = await companyWithChart('Missing Co', ['62000']); // no Rent Expense
    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.unmatched).toBe(1);
    const missing = preview.lines.find((l) => !l.account)!;
    expect(missing.label).toMatch(/Rent Expense/);
    await expect(runTbOpening(ctx, { file: TB })).rejects.toThrow(/did not match an account/);
    expect((await balanceByCode(ctx)).size).toBe(0);

    const r = await runTbOpening(ctx, { file: TB, accounts: { [missing.key]: id.get('64000')! } });
    expect(r.posted).toBe(true);
    const bal = await balanceByCode(ctx);
    const end = fxEnding(SAMPLE_GL);
    expect(bal.get('64000')).toBe(end.get('64000')!.plus(end.get('62000')!).toFixed(2));
  });

  it('a balance already in the books is not doubled: only the difference is posted', async () => {
    const { ctx, id } = await companyWithChart('Already Co');
    await postJournalEntry(ctx, {
      date: new Date('2024-01-15T00:00:00Z'),
      description: 'entered by hand before the conversion',
      lines: [
        { accountId: id.get('10100')!, debit: '500.00' },
        { accountId: id.get('30000')!, credit: '500.00' },
      ],
    });
    const preview = await previewTbOpening(ctx, { file: TB });
    const checking = preview.lines.find((l) => l.account?.code === '10100')!;
    expect(checking.current).toBe('500.00');
    await runTbOpening(ctx, { file: TB });
    const bal = await balanceByCode(ctx);
    expect(bal.get('10100')).toBe(fxEnding(SAMPLE_GL).get('10100')!.toFixed(2));
    expect(bal.get('30000')).toBe(fxEnding(SAMPLE_GL).get('30000')!.toFixed(2));
  });

  it('a file that is not a Trial Balance is refused with what to export', async () => {
    const { ctx } = await companyWithChart('Wrong File Co');
    await expect(previewTbOpening(ctx, { file: { name: 'GL.csv', bytes: enc(glCsv(SAMPLE_GL)) } })).rejects.toThrow(/Trial Balance/);
  });
});
