/**
 * The General Ledger import and entries that the reader rebuilds differently from 1.8.13
 * (lib/services/qbGlImport.ts, lib/services/qbGlParse.ts; the reader's side is in
 * qbGlParse.importfix2.test.ts).
 *
 * Unnumbered entries of one day that 1.8.13 put in ONE entry are now rebuilt apart where the
 * report proves it. Each part has a sourceRef of its own and names, as `legacyRefs`, the sourceRef
 * 1.8.13 gave the entry that held its lines. The import takes an entry for imported when its own
 * sourceRef or one of its legacy ones is posted. So:
 *  - a fresh company gets the parts, each once, however often the report is imported;
 *  - a company that imported the report with 1.8.13 (it holds the one merged entry) gets nothing
 *    posted a second time;
 *  - a part that was voided is posted back, and so are both parts after the merged entry was voided;
 *  - the wizard's "imported before" count is the number of entries that will be skipped.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from './_base';
import { postJournalEntry, voidJournalEntry } from './posting';
import { previewGlImport, runGlImport, type GlImportInput } from './qbGlImport';
import { glCsv, upload, type FxAccount, type FxLine, type FxTxn, type GlFixture } from '@/test/fixtures/qbGlFixtures';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix2-qbglimport');

let db: DB;
let userId: string;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'qbglimport-importfix2@test.local', name: 'ImportFix2', passwordHash: 'x' }).returning();
  userId = user.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

// ---------------------------------------------------------------------------
// Ledgers
// ---------------------------------------------------------------------------

const ACCOUNTS: FxAccount[] = [
  { number: '20500', name: 'Accrued Liabilities', type: 'Other Current Liability', begin: '0.00' },
  { number: '62000', name: 'Rent Expense', type: 'Expense', begin: '0.00' },
  { number: '63000', name: 'Insurance Expense', type: 'Expense', begin: '0.00' },
  { number: '64000', name: 'Office Supplies', type: 'Expense', begin: '0.00' },
  { number: '65000', name: 'Utilities', type: 'Expense', begin: '0.00' },
];
const ledger = (txns: FxTxn[]): GlFixture => ({
  company: 'Import Fix Two Co',
  periodLabel: 'January 1 through January 31, 2024',
  accounts: ACCOUNTS,
  txns,
});
/** A General Journal entry with no Num, '-SPLIT-' on its first line. */
const journal = (lines: FxLine[], memo = ''): FxTxn => ({ type: 'General Journal', date: '01/31/2024', name: '', memo, lines });
const fileOf = (f: GlFixture): GlImportInput => ({ file: upload('gl.csv', glCsv(f)) });

/**
 * Two accruals of one day, both with Accrued Liabilities on the first line, 1,000.00 each. 1.8.13
 * posted them as one entry of six lines under MERGED_REF.
 */
const TWO_ACCRUALS = fileOf(
  ledger([
    journal([{ acct: '20500', amount: '-1000.00' }, { acct: '62000', amount: '600.00' }, { acct: '65000', amount: '400.00' }]),
    journal([{ acct: '20500', amount: '-1000.00' }, { acct: '63000', amount: '700.00' }, { acct: '64000', amount: '300.00' }]),
  ]),
);
const MERGED_REF = 'qbgl:da612fe3842b65f195b654dbea3ce617a6339435:0';
const TWO_ACCRUALS_BALANCES = [
  ['Accrued Liabilities', '-2000.00'],
  ['Insurance Expense', '700.00'],
  ['Office Supplies', '300.00'],
  ['Rent Expense', '600.00'],
  ['Utilities', '400.00'],
];

/**
 * Three entries of which the second and third offset each other. 1.8.13 posted the first main line
 * with all six other lines under MIXED_STAR_REF, and the two other main lines under TWO_MAINS_REF.
 */
const TWO_OFFSET_EACH_OTHER = fileOf(
  ledger([
    journal([{ acct: '20500', amount: '-100.00' }, { acct: '62000', amount: '60.00' }, { acct: '65000', amount: '40.00' }], 'E1'),
    journal([{ acct: '20500', amount: '-50.00' }, { acct: '63000', amount: '30.00' }, { acct: '64000', amount: '20.00' }], 'E2'),
    journal([{ acct: '20500', amount: '50.00' }, { acct: '63000', amount: '-35.00' }, { acct: '64000', amount: '-15.00' }], 'E3'),
  ]),
);
const MIXED_STAR_REF = 'qbgl:5c686da371ca11a851cca490af540e4875cd77e9:0';
const TWO_MAINS_REF = 'qbgl:0388f41b4b6c11856f0de4e282839f55eb1d5b55:0';
const TWO_OFFSET_BALANCES = [
  ['Accrued Liabilities', '-100.00'],
  ['Insurance Expense', '-5.00'],
  ['Office Supplies', '5.00'],
  ['Rent Expense', '60.00'],
  ['Utilities', '40.00'],
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function newCompany(name: string): Promise<ServiceContext> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  return { db, companyId: company.id, userId };
}

interface ImportedLine {
  accountId: string;
  account: string;
  debit: string | null;
  credit: string | null;
  memo: string | null;
}
/** The posted entries the General Ledger import made, oldest first. */
async function importedEntries(ctx: ServiceContext) {
  const heads = await ctx.db
    .select({ id: journalEntries.id, ref: journalEntries.sourceRef, date: journalEntries.date })
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), like(journalEntries.sourceRef, 'qbgl:%')))
    .orderBy(asc(journalEntries.entryNumber));
  const out: Array<{ id: string; ref: string; date: Date; lines: ImportedLine[] }> = [];
  for (const h of heads) {
    const lines = await ctx.db
      .select({
        accountId: journalEntryLines.accountId,
        account: accounts.name,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        memo: journalEntryLines.memo,
      })
      .from(journalEntryLines)
      .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
      .where(eq(journalEntryLines.journalEntryId, h.id));
    out.push({ id: h.id, ref: h.ref!, date: h.date, lines });
  }
  return out;
}
const refsAndSizes = async (ctx: ServiceContext) => (await importedEntries(ctx)).map((e) => [e.ref, e.lines.length]);

/** Debit-positive balance of every account with posted lines, by name. */
async function balances(ctx: ServiceContext) {
  const rows = await ctx.db
    .select({
      name: accounts.name,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
    .groupBy(accounts.name);
  return rows.map((r) => [r.name, Money.of(r.dr).minus(Money.of(r.cr)).toFixed(2)]).sort();
}

/** What the wizard's "N of these transactions were imported before and will be skipped" shows. */
const importedBefore = async (ctx: ServiceContext, file: GlImportInput) => (await previewGlImport(ctx, file)).alreadyImported;

/** What one run of the import did: ok, rolled back, entries posted, entries skipped as imported before. */
async function run(ctx: ServiceContext, file: GlImportInput) {
  const r = await runGlImport(ctx, file);
  return { ok: r.ok, rolledBack: r.rolledBack, posted: r.counts.entriesPosted, skipped: r.counts.entriesAlreadyImported, proofMatches: r.proof.allMatch, message: r.message };
}

/** Post lines as one General Ledger import entry under `sourceRef`, the way 1.8.13 posted its entries. */
async function postAs(ctx: ServiceContext, sourceRef: string, date: Date, lines: ImportedLine[]) {
  await postJournalEntry(ctx, {
    date,
    description: 'General Journal',
    sourceRef,
    lines: lines.map((l) => ({
      accountId: l.accountId,
      debit: l.debit === null || Money.isZero(l.debit) ? null : l.debit,
      credit: l.credit === null || Money.isZero(l.credit) ? null : l.credit,
      memo: l.memo,
    })),
  });
}

/**
 * A company whose books are as 1.8.13 left them after importing TWO_ACCRUALS: the six lines as ONE
 * entry under MERGED_REF. (The import makes the accounts; its two entries are then replaced by the
 * merged one.)
 */
async function companyImportedWith1813(name: string): Promise<ServiceContext> {
  const ctx = await newCompany(name);
  expect((await run(ctx, TWO_ACCRUALS)).ok).toBe(true);
  const parts = await importedEntries(ctx);
  expect(parts).toHaveLength(2);
  for (const p of parts) await voidJournalEntry(ctx, p.id);
  await postAs(ctx, MERGED_REF, parts[0].date, parts.flatMap((p) => p.lines));
  expect(await refsAndSizes(ctx)).toEqual([[MERGED_REF, 6]]);
  expect(await balances(ctx)).toEqual(TWO_ACCRUALS_BALANCES);
  return ctx;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('entries the reader now tells apart: posted once, however often the report is imported', () => {
  it('fresh company: both entries are posted under their own sourceRefs; importing again posts nothing', async () => {
    const ctx = await newCompany('Fresh Co');
    expect(await importedBefore(ctx, TWO_ACCRUALS)).toBe(0);
    expect(await run(ctx, TWO_ACCRUALS)).toMatchObject({ ok: true, posted: 2, skipped: 0 });
    const posted = await refsAndSizes(ctx);
    expect(posted.map(([, size]) => size)).toEqual([3, 3]);
    expect(new Set(posted.map(([ref]) => ref)).size).toBe(2);
    expect(posted.map(([ref]) => ref)).not.toContain(MERGED_REF);
    expect(await balances(ctx)).toEqual(TWO_ACCRUALS_BALANCES);

    expect(await importedBefore(ctx, TWO_ACCRUALS)).toBe(2);
    expect(await run(ctx, TWO_ACCRUALS)).toMatchObject({ ok: true, posted: 0, skipped: 2, proofMatches: true });
    expect(await refsAndSizes(ctx)).toEqual(posted);
    expect(await balances(ctx)).toEqual(TWO_ACCRUALS_BALANCES);
  }, 180_000);

  it('company holding the one merged entry of 1.8.13: importing again posts nothing, and the wizard says 2 were imported before', async () => {
    const ctx = await companyImportedWith1813('Imported With 1.8.13 Co');
    expect(await importedBefore(ctx, TWO_ACCRUALS)).toBe(2);
    expect(await run(ctx, TWO_ACCRUALS)).toMatchObject({ ok: true, rolledBack: false, posted: 0, skipped: 2, proofMatches: true });
    // Still the one merged entry, and every balance as the report has it: no money was posted twice.
    expect(await refsAndSizes(ctx)).toEqual([[MERGED_REF, 6]]);
    expect(await balances(ctx)).toEqual(TWO_ACCRUALS_BALANCES);
  }, 180_000);

  it('one of the two entries voided: importing again posts that entry back, and nothing is refused', async () => {
    const ctx = await newCompany('Voided One Co');
    expect((await run(ctx, TWO_ACCRUALS)).ok).toBe(true);
    const parts = await importedEntries(ctx);
    await voidJournalEntry(ctx, parts[0].id);
    expect(await importedBefore(ctx, TWO_ACCRUALS)).toBe(1);
    expect(await run(ctx, TWO_ACCRUALS)).toMatchObject({ ok: true, rolledBack: false, posted: 1, skipped: 1, proofMatches: true });
    expect((await refsAndSizes(ctx)).sort()).toEqual(parts.map((p) => [p.ref, 3]).sort());
    expect(await balances(ctx)).toEqual(TWO_ACCRUALS_BALANCES);
  }, 180_000);

  it('the merged entry of 1.8.13 voided: importing again posts both entries', async () => {
    const ctx = await companyImportedWith1813('Voided Merged Co');
    const [merged] = await importedEntries(ctx);
    await voidJournalEntry(ctx, merged.id);
    expect(await importedBefore(ctx, TWO_ACCRUALS)).toBe(0);
    expect(await run(ctx, TWO_ACCRUALS)).toMatchObject({ ok: true, rolledBack: false, posted: 2, skipped: 0, proofMatches: true });
    const posted = await refsAndSizes(ctx);
    expect(posted.map(([, size]) => size)).toEqual([3, 3]);
    expect(posted.map(([ref]) => ref)).not.toContain(MERGED_REF);
    expect(await balances(ctx)).toEqual(TWO_ACCRUALS_BALANCES);
    expect(await importedBefore(ctx, TWO_ACCRUALS)).toBe(2);
  }, 180_000);
});

describe('three entries of which two offset each other (1.8.13 gave the first every line)', () => {
  it('fresh company: the three entries are posted; importing again posts nothing', async () => {
    const ctx = await newCompany('Three Entries Co');
    expect(await run(ctx, TWO_OFFSET_EACH_OTHER)).toMatchObject({ ok: true, posted: 3, skipped: 0 });
    const posted = await importedEntries(ctx);
    // One memo an entry: no line of one entry under another.
    expect(posted.map((e) => [...new Set(e.lines.map((l) => l.memo))])).toEqual([['E1'], ['E2'], ['E3']]);
    expect(await balances(ctx)).toEqual(TWO_OFFSET_BALANCES);
    expect(await importedBefore(ctx, TWO_OFFSET_EACH_OTHER)).toBe(3);
    expect(await run(ctx, TWO_OFFSET_EACH_OTHER)).toMatchObject({ ok: true, posted: 0, skipped: 3, proofMatches: true });
    expect(await importedEntries(ctx)).toHaveLength(3);
  }, 180_000);

  /**
   * A company whose books are as 1.8.13 left them after importing TWO_OFFSET_EACH_OTHER: the first
   * main line with all six other lines, and the two other main lines as an entry of their own.
   */
  async function companyWithTheTwoEntriesOf1813(name: string): Promise<ServiceContext> {
    const ctx = await newCompany(name);
    expect((await run(ctx, TWO_OFFSET_EACH_OTHER)).ok).toBe(true);
    const three = await importedEntries(ctx);
    expect(three).toHaveLength(3);
    for (const e of three) await voidJournalEntry(ctx, e.id);
    const isMain = (l: ImportedLine) => l.account === 'Accrued Liabilities';
    const mains = three.map((e) => e.lines.find(isMain)!);
    const others = three.flatMap((e) => e.lines.filter((l) => !isMain(l)));
    await postAs(ctx, MIXED_STAR_REF, three[0].date, [mains[0], ...others]);
    await postAs(ctx, TWO_MAINS_REF, three[0].date, [mains[1], mains[2]]);
    expect(await refsAndSizes(ctx)).toEqual([
      [MIXED_STAR_REF, 7],
      [TWO_MAINS_REF, 2],
    ]);
    expect(await balances(ctx)).toEqual(TWO_OFFSET_BALANCES);
    return ctx;
  }

  it('one of the two entries of 1.8.13 voided, the other still in the books: the refusal names the entry to void, and the import then goes through', async () => {
    const ctx = await companyWithTheTwoEntriesOf1813('Half Voided Co');
    const [mixed, pair] = await ctx.db
      .select({ id: journalEntries.id, number: journalEntries.entryNumber })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), like(journalEntries.sourceRef, 'qbgl:%')))
      .orderBy(asc(journalEntries.entryNumber));
    await voidJournalEntry(ctx, mixed.id);

    // The second and third entry are skipped because of the pair still in the books, but their
    // other lines went with the voided entry: the accounts cannot match, and nothing is saved.
    const refused = await run(ctx, TWO_OFFSET_EACH_OTHER);
    expect(refused).toMatchObject({ ok: false, rolledBack: true, proofMatches: false });
    expect(refused.message).toBe(
      `Nothing was saved: 2 account(s) don't match the report. An earlier import of this report recorded some of its entries together. Part of what it recorded has been voided and part is still in the books: journal entry ${pair.number} dated 2024-01-31 ("General Journal"). Void that entry too, then import again. Review the differences, or choose to post the difference to "QB Import Suspense" so you can sort it out later.`,
    );
    expect(await refsAndSizes(ctx)).toEqual([[TWO_MAINS_REF, 2]]);

    // Doing what it says: the three entries are posted.
    await voidJournalEntry(ctx, pair.id);
    expect(await run(ctx, TWO_OFFSET_EACH_OTHER)).toMatchObject({ ok: true, rolledBack: false, posted: 3, skipped: 0, proofMatches: true });
    expect(await balances(ctx)).toEqual(TWO_OFFSET_BALANCES);
  }, 180_000);

  it('the other way round (the pair voided): every amount is still in the books, so nothing is refused and nothing is said', async () => {
    const ctx = await companyWithTheTwoEntriesOf1813('Pair Voided Co');
    const entriesNow = await importedEntries(ctx);
    await voidJournalEntry(ctx, entriesNow.find((e) => e.ref === TWO_MAINS_REF)!.id);
    const again = await run(ctx, TWO_OFFSET_EACH_OTHER);
    expect(again).toMatchObject({ ok: true, rolledBack: false, posted: 0, skipped: 3, proofMatches: true });
    expect(again.message).not.toMatch(/earlier import/);
    expect(await balances(ctx)).toEqual(TWO_OFFSET_BALANCES);
  }, 180_000);

  it('company holding the two entries of 1.8.13: importing again posts nothing', async () => {
    const ctx = await companyWithTheTwoEntriesOf1813('Two Entries Of 1.8.13 Co');

    expect(await importedBefore(ctx, TWO_OFFSET_EACH_OTHER)).toBe(3);
    expect(await run(ctx, TWO_OFFSET_EACH_OTHER)).toMatchObject({ ok: true, rolledBack: false, posted: 0, skipped: 3, proofMatches: true });
    expect(await refsAndSizes(ctx)).toEqual([
      [MIXED_STAR_REF, 7],
      [TWO_MAINS_REF, 2],
    ]);
    expect(await balances(ctx)).toEqual(TWO_OFFSET_BALANCES);
  }, 180_000);
});
