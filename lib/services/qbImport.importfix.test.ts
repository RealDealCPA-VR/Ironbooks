/**
 * Import fix plan, package E (IIF import): items 4, 18, 21, 22, 23 and 24.
 *
 *   4  the duplicate check ignored which accounts a transaction hits (a second account's bank fee
 *      was skipped as "already imported"; a fixed transaction took its twin's place);
 *  18  a day-first file (Canada / UK / Australia) was read month-first;
 *  21  assembly component quantities were rounded to cents, and unreadable ones became 1;
 *  22  importing a file again put its components back over edited ones;
 *  23  COMPTAX sales tax items got no tax rate, and a sales tax item pointing at Sales Tax
 *      Payable got a "not a revenue account" warning;
 *  24  opening stock was valued from a cost already rounded to cents.
 *
 * Round 2 adds importIIF({ postOpeningStock }) and the review findings on the above: a numbered
 * transaction keeps the reference 1.8.12 gave it; books 1.8.12 wrote are matched by rows, then by
 * order; a transaction is the same one whichever way its file's dates were read; a list refused
 * for a bad quantity is saved once the file is corrected; a customer of the same file gets its
 * sales tax rate; the report says when a file was read day-first and which date decided it.
 *
 * Round 3: a numbered transaction posted behind a refused twin is found by a later file that
 * holds it alone; a customer 1.8.12 left without its sales tax rate is linked on the next import;
 * and the phase 6 small items: an unreadable OBAMOUNT is said, a class a transaction row names
 * is added, an account whose name has no Latin letters or digits is created, and the note on
 * stock imported without a journal entry is true in each case. (The other lists' phase 6 items
 * are in qbIifLists.importfix.test.ts.)
 *
 * Everything goes through importIIF / importItemsCSV, so the same file runs against the released
 * code (1.8.12) to show what failed there.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, like } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  accounts,
  assemblyComponents,
  classes,
  customers,
  invoices,
  items,
  journalEntries,
  journalEntryLines,
  taxRates,
  users,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importIIF, importItemsCSV } from './qbImport';
import { postJournalEntry } from './posting';
import { setBom } from './assemblies';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-qbimport-iif');
let db: DB;
let userId: string;

async function newCo(name: string): Promise<ServiceContext> {
  const co = await createCompany(db, { name, ownerId: userId });
  return { db, companyId: co.id, userId };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'importfix-iif@test.local', name: 'Fix E', passwordHash: 'x' }).returning();
  userId = user.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

// ---------------------------------------------------------------------------
// Building IIF text
// ---------------------------------------------------------------------------

const row = (...cells: string[]) => cells.join('\t');
const file = (...parts: Array<string | string[]>) => parts.flat().join('\r\n');

/** The accounts the transaction tests post to (names no starter chart has). */
const CHART = [
  row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
  row('ACCNT', 'Fix Checking', 'BANK', '81010'),
  row('ACCNT', 'Fix Savings', 'BANK', '81020'),
  row('ACCNT', 'Fix Bank Fees', 'EXP', '86010'),
  row('ACCNT', 'Fix Supplies', 'EXP', '86020'),
  row('ACCNT', 'Fix Sales', 'INC', '84010'),
  row('ACCNT', 'Fix Receivables', 'AR', '81200'),
];

const TRNS_HEAD = [
  row('!TRNS', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO'),
  row('!SPL', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO'),
  row('!ENDTRNS'),
];

/** One TRNS block: the first row is the TRNS row, the rest SPL rows. */
function txn(
  type: string,
  date: string,
  rows: Array<[account: string, amount: string]>,
  opts: { num?: string; name?: string; memo?: string } = {},
): string[] {
  return [
    ...rows.map(([account, amount], i) => row(i === 0 ? 'TRNS' : 'SPL', type, date, account, opts.name ?? '', amount, opts.num ?? '', i === 0 ? opts.memo ?? '' : '')),
    row('ENDTRNS'),
  ];
}

/** The unnumbered, unnamed 15.00 bank fee of 1/15/2024, taken from `bank`. */
const fee = (bank: string, expense = 'Fix Bank Fees', date = '1/15/2024') =>
  txn('CHECK', date, [[bank, '-15.00'], [expense, '15.00']]);

/** The source reference versions up to 1.8.12 stored for an IIF transaction. */
const oldRef = (type: string, num: string, day: string, total: string, name: string, occurrence: number) =>
  `iif:${type}:${num || 'no-num'}:${day}:${total}${name ? `:${encodeURIComponent(name.toLowerCase())}` : ''}:${occurrence}`;

// ---------------------------------------------------------------------------
// Reading the books
// ---------------------------------------------------------------------------

async function accountId(ctx: ServiceContext, code: string): Promise<string> {
  const [a] = await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code)));
  if (!a) throw new Error(`No account ${code}`);
  return a.id;
}

/** Every posting on an account: "debit/credit" pairs, e.g. ['15.00/', '/15.00']. */
async function postingsOn(ctx: ServiceContext, code: string): Promise<string[]> {
  const id = await accountId(ctx, code);
  const lines = await db
    .select({ debit: journalEntryLines.debit, credit: journalEntryLines.credit })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalEntryLines.journalEntryId))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntryLines.accountId, id)));
  return lines.map((l) => `${Number(l.debit ?? 0) ? l.debit : ''}/${Number(l.credit ?? 0) ? l.credit : ''}`).sort();
}

async function iifEntries(ctx: ServiceContext) {
  return db
    .select({ id: journalEntries.id, ref: journalEntries.sourceRef, date: journalEntries.date, reference: journalEntries.reference })
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, 'iif:%')));
}

const day = (d: Date) => d.toISOString().slice(0, 10);

/** Post an entry the way an earlier version's import left it: under an old-style reference. */
async function postOldStyle(ctx: ServiceContext, ref: string, date: string, debitCode: string, creditCode: string, amount: string) {
  await postJournalEntry(ctx, {
    date: new Date(`${date}T00:00:00.000Z`),
    description: 'QB import (earlier version)',
    lines: [
      { accountId: await accountId(ctx, debitCode), debit: amount, credit: null },
      { accountId: await accountId(ctx, creditCode), debit: null, credit: amount },
    ],
    sourceRef: ref,
  });
}

// ---------------------------------------------------------------------------
// Item 4: the duplicate check
// ---------------------------------------------------------------------------

describe('item 4: an IIF transaction is told apart by the accounts it hits', () => {
  it('the same unnumbered bank fee in two accounts\' files: both post', async () => {
    const ctx = await newCo('Fix4 Two Files Co');
    const first = await importIIF(ctx, file(CHART, TRNS_HEAD, fee('Fix Checking')));
    expect(first.transactions).toBe(1);

    // The savings account's file: same type, no number, no name, same day, same 15.00.
    const second = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Savings')));
    expect(second.issues.filter((i) => i.entity === 'transaction' && i.reason === 'duplicate')).toEqual([]);
    expect(second.transactions).toBe(1);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);
    expect(await postingsOn(ctx, '81020')).toEqual(['/15.00']);
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/', '15.00/']);

    // Round 2 (finding 3b): nothing but the accounts tells the two apart, so the second one's
    // note names both entries and says what to do if they are one transaction after all.
    expect(first.issues.filter((i) => /on other accounts/.test(i.message))).toEqual([]);
    const entries = await db
      .select({ entryNumber: journalEntries.entryNumber, ref: journalEntries.sourceRef })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, 'iif:%')));
    const numbers = entries.map((e) => e.entryNumber).sort((a, b) => a - b);
    const notes = second.issues.filter((i) => i.entity === 'transaction' && i.reason === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0].name).toBe('CHECK');
    expect(notes[0].message).toBe(
      `Another CHECK with the same date and amount (15 January 2024, 15.00) is already in the books on other accounts: journal entry #${numbers[0]}. ` +
        `This one was imported as well (journal entry #${numbers[1]}). If they are one transaction whose accounts were changed in QuickBooks after it was first imported, one of the two is extra. ` +
        `An imported entry cannot be voided or deleted: to take the extra one out, make a General Journal entry on the same date with its accounts and the debits and credits swapped.`,
    );

    // Either file again: nothing posts, and nothing more is said.
    for (const bank of ['Fix Checking', 'Fix Savings']) {
      const again = await importIIF(ctx, file(TRNS_HEAD, fee(bank)));
      expect(again.transactions).toBe(0);
      expect(again.issues.filter((i) => i.reason === 'note')).toEqual([]);
    }
    expect(await iifEntries(ctx)).toHaveLength(2);
  });

  it('two transactions with no number in one file that differ only by account: both post, with no note', async () => {
    // One file is one export: its transactions are certainly different ones.
    const ctx = await newCo('Fix4 One File Two Accounts Co');
    const r = await importIIF(ctx, file(CHART, TRNS_HEAD, fee('Fix Checking'), fee('Fix Savings')));
    expect(r.transactions).toBe(2);
    expect(r.issues.filter((i) => i.entity === 'transaction')).toEqual([]);
  });

  it('the note is only for the same name: "A_B" is not "AXB" (the name is compared as written, not as a pattern)', async () => {
    const ctx = await newCo('Fix4 Name Pattern Co');
    const named = (bank: string, name: string) => txn('CHECK', '1/15/2024', [[bank, '-15.00'], ['Fix Bank Fees', '15.00']], { name });
    await importIIF(ctx, file(CHART, TRNS_HEAD, named('Fix Checking', 'AXB'), named('Fix Checking', '50% Off')));
    const r = await importIIF(ctx, file(TRNS_HEAD, named('Fix Savings', 'A_B'), named('Fix Savings', '50_ Off')));
    expect(r.transactions).toBe(2);
    expect(r.issues.filter((i) => i.entity === 'transaction')).toEqual([]);
    // The same name on another account does get it.
    const same = await importIIF(ctx, file(TRNS_HEAD, named('Fix Savings', 'AXB')));
    expect(same.transactions).toBe(1);
    expect(same.issues.filter((i) => i.entity === 'transaction').map((i) => i.message)).toEqual([
      expect.stringMatching(/^Another CHECK for AXB with the same date and amount \(15 January 2024, 15\.00\) is already in the books on other accounts: journal entry #\d+\. /),
    ]);
  });

  it('a transaction with no number whose accounts the file writes another way is still the one in the books', async () => {
    const ctx = await newCo('Fix4 Unnumbered Other Spelling Co');
    await importIIF(ctx, file(CHART, TRNS_HEAD, fee('Fix Checking')));
    // Account numbers instead of names: the same accounts, the same rows.
    const again = await importIIF(ctx, file(TRNS_HEAD, fee('81010', '86010')));
    expect(again.transactions).toBe(0);
    expect(again.issues.filter((i) => i.entity === 'transaction').map((i) => i.reason)).toEqual(['duplicate']);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);
  });

  it('the same file twice: the second import posts nothing', async () => {
    const ctx = await newCo('Fix4 Same File Co');
    const iif = file(
      CHART,
      TRNS_HEAD,
      fee('Fix Checking'),
      fee('Fix Checking'), // a real second fee: same rows, told apart by its place in the file
      fee('Fix Savings'), // same day and amount, another account
      fee('Fix Checking', 'Fix Supplies'), // same bank, another expense account
      txn('CHECK', '1/16/2024', [['Fix Checking', '-40.00'], ['Fix Supplies', '25.00'], ['Fix Bank Fees', '15.00']], { num: '1001', name: 'Office Depot' }),
    );
    const first = await importIIF(ctx, iif);
    expect(first.transactions).toBe(5);
    const refs = (await iifEntries(ctx)).map((e) => e.ref!);
    expect(new Set(refs).size).toBe(5);

    const again = await importIIF(ctx, iif);
    expect(again.transactions).toBe(0);
    expect(again.issues.filter((i) => i.entity === 'transaction' && i.reason === 'duplicate')).toHaveLength(5);
    expect(await iifEntries(ctx)).toHaveLength(5);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00', '/15.00', '/15.00', '/40.00']);
    expect(await postingsOn(ctx, '81020')).toEqual(['/15.00']);
  });

  it('entries an earlier version posted (old-style references) are recognised: the file does not post a second time', async () => {
    const ctx = await newCo('Fix4 Old Refs Co');
    await importIIF(ctx, file(CHART)); // the accounts only
    // The books as 1.8.12 left them after importing the file below: one key for both fees
    // (":0" and ":1" by their place in the file), and the numbered check under its own.
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 0), '2024-01-15', '86010', '81010', '15.00');
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 1), '2024-01-15', '86010', '81020', '15.00');
    await postOldStyle(ctx, oldRef('CHECK', '1001', '2024-01-16', '40.00', 'Office Depot', 0), '2024-01-16', '86020', '81010', '40.00');

    const iif = file(
      TRNS_HEAD,
      fee('Fix Checking'),
      fee('Fix Savings'),
      txn('CHECK', '1/16/2024', [['Fix Checking', '-40.00'], ['Fix Supplies', '40.00']], { num: '1001', name: 'Office Depot' }),
    );
    const again = await importIIF(ctx, iif);
    expect(again.transactions).toBe(0);
    expect(again.issues.filter((i) => i.entity === 'transaction' && i.reason === 'duplicate')).toHaveLength(3);
    expect(await iifEntries(ctx)).toHaveLength(3);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00', '/40.00']);
    expect(await postingsOn(ctx, '81020')).toEqual(['/15.00']);
  });

  it('with only the first of two same-key transactions in the books under an old-style reference, only the second posts', async () => {
    const ctx = await newCo('Fix4 Old Ref Partial Co');
    await importIIF(ctx, file(CHART));
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 0), '2024-01-15', '86010', '81010', '15.00');

    const r = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Checking'), fee('Fix Savings')));
    expect(r.transactions).toBe(1);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);
    expect(await postingsOn(ctx, '81020')).toEqual(['/15.00']);
    // And from here on the file is known in full.
    const again = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Checking'), fee('Fix Savings')));
    expect(again.transactions).toBe(0);
    expect(await iifEntries(ctx)).toHaveLength(2);
  });

  it('the rule for books an earlier version imported: an old-style entry stands for any transaction with its old key', async () => {
    // The price of not doubling every earlier import: an old-style reference does not say which
    // accounts its transaction hit, so against such an entry the old, coarser match still applies.
    const ctx = await newCo('Fix4 Old Ref Limit Co');
    await importIIF(ctx, file(CHART));
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 0), '2024-01-15', '86010', '81010', '15.00');
    const r = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Savings')));
    expect(r.transactions).toBe(0);
    expect(r.issues.some((i) => i.entity === 'transaction' && i.reason === 'duplicate')).toBe(true);
  });

  it('an old-style payment an earlier version posted is not applied to the open invoices again', async () => {
    const ctx = await newCo('Fix4 Old Ref Documents Co');
    const iif = file(
      CHART,
      row('!CUST', 'NAME'),
      row('CUST', 'Acme'),
      TRNS_HEAD,
      txn('INVOICE', '1/10/2024', [['Fix Receivables', '100.00'], ['Fix Sales', '-100.00']], { num: '501', name: 'Acme' }),
      txn('PAYMENT', '1/20/2024', [['Fix Checking', '40.00'], ['Fix Receivables', '-40.00']], { name: 'Acme' }),
    );
    const asDocs = { openItems: { asDocuments: true, alreadyInGl: false } };
    const first = await importIIF(ctx, iif, asDocs);
    expect(first.transactions).toBe(1);
    const balance = async () =>
      (await db.select({ balanceDue: invoices.balanceDue }).from(invoices).where(eq(invoices.companyId, ctx.companyId))).map((i) => i.balanceDue);
    expect(await balance()).toEqual(['60.00']);
    // The books as 1.8.12 left them: the payment under its old-style reference.
    const [payment] = await iifEntries(ctx);
    await db
      .update(journalEntries)
      .set({ sourceRef: oldRef('PAYMENT', '', '2024-01-20', '40.00', 'Acme', 0) })
      .where(eq(journalEntries.id, payment.id));

    const again = await importIIF(ctx, iif, asDocs);
    expect(again.transactions).toBe(0);
    expect(await iifEntries(ctx)).toHaveLength(1);
    expect(await balance()).toEqual(['60.00']); // not reduced by the same 40.00 twice
  });

  // Two accounts both named "Fees": a row that says only "Fees" is refused (it will not guess).
  const TWO_FEES = [
    row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
    row('ACCNT', 'Fix Bank Costs', 'EXP', '86100'),
    row('ACCNT', 'Fix Bank Costs:Fees', 'EXP', '86110'),
    row('ACCNT', 'Fix Card Costs', 'EXP', '86200'),
    row('ACCNT', 'Fix Card Costs:Fees', 'EXP', '86210'),
  ];

  it('a refused transaction is fixed in the file and imported again: it posts once, and its neighbour is not doubled', async () => {
    const ctx = await newCo('Fix4 Fix File Co');
    // Two unnumbered, unnamed 15.00 checks on the same day. The first names an account that
    // matches two, so it is refused; the second posts.
    const first = await importIIF(ctx, file(CHART, TWO_FEES, TRNS_HEAD, fee('Fix Checking', 'Fees'), fee('Fix Checking')));
    expect(first.transactions).toBe(1);
    expect(first.issues.some((i) => i.entity === 'transaction' && /matches more than one account/.test(i.message))).toBe(true);
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']);

    // The row is fixed (the full name) and the file imported again.
    const again = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Checking', 'Fix Bank Costs:Fees'), fee('Fix Checking')));
    expect(again.transactions).toBe(1);
    expect(await postingsOn(ctx, '86110')).toEqual(['15.00/']); // the fixed one, once
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']); // its neighbour, still once
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00', '/15.00']);
  });

  it('a refused transaction is fixed in the books and the same file imported again: it posts once, and its neighbour is not doubled', async () => {
    const ctx = await newCo('Fix4 Fix Books Co');
    const trns = file(TRNS_HEAD, fee('Fix Checking', 'Fees'), fee('Fix Checking'));
    const first = await importIIF(ctx, file(CHART, TWO_FEES, trns));
    expect(first.transactions).toBe(1);

    // One of the two "Fees" accounts is renamed, so "Fees" now means one account.
    await db.update(accounts).set({ name: 'Card Fees' }).where(eq(accounts.id, await accountId(ctx, '86210')));
    const again = await importIIF(ctx, trns);
    expect(again.transactions).toBe(1);
    expect(await postingsOn(ctx, '86110')).toEqual(['15.00/']);
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00', '/15.00']);

    // A third import finds both.
    const third = await importIIF(ctx, trns);
    expect(third.transactions).toBe(0);
    expect(await iifEntries(ctx)).toHaveLength(2);
  });

  // ---- Round 2, finding 3a: a numbered transaction keeps the reference 1.8.12 gave it ----

  describe('a numbered check exported again with its accounts written another way is the same check', () => {
    const OFFICE = [
      row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
      row('ACCNT', 'Fix Office', 'EXP', '86300'),
      row('ACCNT', 'Fix Office:Paper', 'EXP', '86310'),
    ];
    const check = (rows: Array<[string, string]>) => txn('CHECK', '1/16/2024', rows, { num: '1001', name: 'Office Depot' });
    const variants: Array<[string, Array<[string, string]>]> = [
      ['accounts written by number', [['81010', '-40.00'], ['86310', '40.00']]],
      ['accounts written as "number · name"', [['81010 · Fix Checking', '-40.00'], ['86310 · Paper', '40.00']]],
      ['the expense account written as Parent:Sub', [['Fix Checking', '-40.00'], ['Fix Office:Paper', '40.00']]],
      ['the expense row recoded to another account', [['Fix Checking', '-40.00'], ['Fix Supplies', '40.00']]],
      ['one split made into two', [['Fix Checking', '-40.00'], ['Paper', '25.00'], ['Fix Bank Fees', '15.00']]],
    ];

    for (const [what, rows] of variants) {
      it(`${what}: skipped as already imported`, async () => {
        const ctx = await newCo(`Fix4 Numbered ${what}`);
        const first = await importIIF(ctx, file(CHART, OFFICE, TRNS_HEAD, check([['Fix Checking', '-40.00'], ['Paper', '40.00']])));
        expect(first.transactions).toBe(1);
        // Stored exactly as 1.8.12 stored it.
        expect((await iifEntries(ctx)).map((e) => e.ref)).toEqual([oldRef('CHECK', '1001', '2024-01-16', '40.00', 'Office Depot', 0)]);

        const again = await importIIF(ctx, file(TRNS_HEAD, check(rows)));
        expect(again.transactions).toBe(0);
        expect(again.issues.filter((i) => i.entity === 'transaction').map((i) => i.reason)).toEqual(['duplicate']);
        expect(await iifEntries(ctx)).toHaveLength(1);
        expect(await postingsOn(ctx, '81010')).toEqual(['/40.00']);
        expect(await postingsOn(ctx, '86310')).toEqual(['40.00/']);
      });
    }
  });

  // ---- Round 2, finding 4: books 1.8.12 wrote, then the file is fixed or grows ----

  it('1.8.12 refused the first of two same-key checks and posted the second as ":0"; the first is fixed: it posts once and the second is not doubled', async () => {
    const ctx = await newCo('Fix4 Old Books Fixed File Co');
    await importIIF(ctx, file(CHART, TWO_FEES));
    // The books as 1.8.12 left them: it counted places among the transactions it accepted, so
    // the second check of the file (the fee to Fix Bank Fees) is the one under ":0".
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 0), '2024-01-15', '86010', '81010', '15.00');

    const fixed = file(TRNS_HEAD, fee('Fix Checking', 'Fix Bank Costs:Fees'), fee('Fix Checking'));
    const r = await importIIF(ctx, fixed);
    expect(r.transactions).toBe(1);
    expect(await postingsOn(ctx, '86110')).toEqual(['15.00/']); // the fixed one, once
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']); // the one 1.8.12 posted, still once
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00', '/15.00']);

    const again = await importIIF(ctx, fixed);
    expect(again.transactions).toBe(0);
    expect(await iifEntries(ctx)).toHaveLength(2);
  });

  it('the same with numbered checks: the fixed one takes the next free place', async () => {
    const ctx = await newCo('Fix4 Old Books Fixed Numbered Co');
    await importIIF(ctx, file(CHART, TWO_FEES));
    const twin = (expense: string) => txn('CHECK', '1/15/2024', [['Fix Checking', '-15.00'], [expense, '15.00']], { num: '77', name: 'Fix Bank' });
    await postOldStyle(ctx, oldRef('CHECK', '77', '2024-01-15', '15.00', 'Fix Bank', 0), '2024-01-15', '86010', '81010', '15.00');

    const fixed = file(TRNS_HEAD, twin('Fix Bank Costs:Fees'), twin('Fix Bank Fees'));
    const r = await importIIF(ctx, fixed);
    expect(r.transactions).toBe(1);
    expect(await postingsOn(ctx, '86110')).toEqual(['15.00/']);
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']);
    expect((await iifEntries(ctx)).map((e) => e.ref).sort()).toEqual([
      oldRef('CHECK', '77', '2024-01-15', '15.00', 'Fix Bank', 0),
      oldRef('CHECK', '77', '2024-01-15', '15.00', 'Fix Bank', 1),
    ]);

    const again = await importIIF(ctx, fixed);
    expect(again.transactions).toBe(0);
    expect(await iifEntries(ctx)).toHaveLength(2);
  });

  // ---- Round 3, finding 1: a numbered check posted behind a refused twin, then a file without the twin ----

  it('a numbered check posted behind a refused twin is still found when a later file holds it alone', async () => {
    const ctx = await newCo('Fix4 Twin Gone Co');
    const twin = (expense: string) => txn('CHECK', '1/15/2024', [['Fix Checking', '-15.00'], [expense, '15.00']], { num: '77', name: 'Fix Bank' });
    // "Fees" is two accounts, so the first check is refused; the second posts.
    const first = await importIIF(ctx, file(CHART, TWO_FEES, TRNS_HEAD, twin('Fees'), twin('Fix Bank Fees')));
    expect(first.transactions).toBe(1);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);

    // A later file holds only the second check: it is the one in the books.
    const alone = file(TRNS_HEAD, twin('Fix Bank Fees'));
    const again = await importIIF(ctx, alone);
    expect(again.transactions).toBe(0);
    expect(again.issues.filter((i) => i.entity === 'transaction').map((i) => i.reason)).toEqual(['duplicate']);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);
    expect(await iifEntries(ctx)).toHaveLength(1);

    // And the first file with the twin fixed still posts the twin, once.
    const fixed = await importIIF(ctx, file(TRNS_HEAD, twin('Fix Bank Costs:Fees'), twin('Fix Bank Fees')));
    expect(fixed.transactions).toBe(1);
    expect(await postingsOn(ctx, '86110')).toEqual(['15.00/']);
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']);
    expect(new Set((await iifEntries(ctx)).map((e) => e.ref)).size).toBe(2);
    expect((await importIIF(ctx, alone)).transactions).toBe(0);
  });

  it('an entry 1.8.12 left at a later place (its twin failed to post) is found by a file that holds the transaction alone', async () => {
    const ctx = await newCo('Fix4 Old Books Gap Co');
    await importIIF(ctx, file(CHART));
    // Only ":1" is in the books for this key.
    await postOldStyle(ctx, oldRef('CHECK', '88', '2024-01-15', '15.00', 'Fix Bank', 1), '2024-01-15', '86010', '81010', '15.00');
    const r = await importIIF(ctx, file(TRNS_HEAD, txn('CHECK', '1/15/2024', [['Fix Checking', '-15.00'], ['Fix Bank Fees', '15.00']], { num: '88', name: 'Fix Bank' })));
    expect(r.transactions).toBe(0);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);
  });

  it('1.8.12 posted the checking fee; the file now has the savings fee before it: the savings fee posts and the checking fee does not', async () => {
    const ctx = await newCo('Fix4 Old Books Grown File Co');
    await importIIF(ctx, file(CHART));
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 0), '2024-01-15', '86010', '81010', '15.00');

    const grown = file(TRNS_HEAD, fee('Fix Savings'), fee('Fix Checking'));
    const r = await importIIF(ctx, grown);
    expect(r.transactions).toBe(1);
    expect(await postingsOn(ctx, '81020')).toEqual(['/15.00']);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);

    const again = await importIIF(ctx, grown);
    expect(again.transactions).toBe(0);
    expect(await iifEntries(ctx)).toHaveLength(2);
  });

  it('an entry 1.8.12 posted and the person re-coded since still stands for its transaction', async () => {
    const ctx = await newCo('Fix4 Old Books Recoded Co');
    await importIIF(ctx, file(CHART));
    // Posted as the checking fee, then moved from Fix Bank Fees to Fix Supplies in Ironbooks.
    await postOldStyle(ctx, oldRef('CHECK', '', '2024-01-15', '15.00', '', 0), '2024-01-15', '86020', '81010', '15.00');

    const same = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Checking')));
    expect(same.transactions).toBe(0);
    expect(same.issues.filter((i) => i.entity === 'transaction').map((i) => i.reason)).toEqual(['duplicate']);

    // With a second fee in the file, no rows match: the entry stands for the first, the second posts.
    const two = await importIIF(ctx, file(TRNS_HEAD, fee('Fix Checking'), fee('Fix Savings')));
    expect(two.transactions).toBe(1);
    expect(await postingsOn(ctx, '81010')).toEqual(['/15.00']);
    expect(await postingsOn(ctx, '81020')).toEqual(['/15.00']);
    expect(await postingsOn(ctx, '86010')).toEqual(['15.00/']);
    expect(await postingsOn(ctx, '86020')).toEqual(['15.00/']);
  });

  it('a payment brought in with open documents, refused by 1.8.12 beside its twin and then fixed: it posts once and its twin is not doubled', async () => {
    const ctx = await newCo('Fix4 Old Books Documents Fixed Co');
    const lists = file(CHART, TWO_FEES, row('!CUST', 'NAME'), row('CUST', 'Acme'));
    const invoice = txn('INVOICE', '1/10/2024', [['Fix Receivables', '100.00'], ['Fix Sales', '-100.00']], { num: '501', name: 'Acme' });
    // Two unnumbered 40.00 receipts from Acme on one day: one straight payment, one with the
    // bank's fee taken off. The second names "Fees", which is two accounts, so it is refused.
    const plain = txn('PAYMENT', '1/20/2024', [['Fix Checking', '40.00'], ['Fix Receivables', '-40.00']], { name: 'Acme' });
    const net = (feeAccount: string) =>
      txn('PAYMENT', '1/20/2024', [['Fix Checking', '38.00'], [feeAccount, '2.00'], ['Fix Receivables', '-40.00']], { name: 'Acme' });
    const asDocs = { openItems: { asDocuments: true, alreadyInGl: false } };
    const balance = async () =>
      (await db.select({ balanceDue: invoices.balanceDue }).from(invoices).where(eq(invoices.companyId, ctx.companyId))).map((i) => i.balanceDue);

    const first = await importIIF(ctx, file(lists, TRNS_HEAD, invoice, net('Fees'), plain), asDocs);
    expect(first.transactions).toBe(1);
    expect(await balance()).toEqual(['60.00']);
    // As 1.8.12 stored the one it posted: under the old key, place 0.
    const [posted] = await iifEntries(ctx);
    await db
      .update(journalEntries)
      .set({ sourceRef: oldRef('PAYMENT', '', '2024-01-20', '40.00', 'Acme', 0) })
      .where(eq(journalEntries.id, posted.id));

    const again = await importIIF(ctx, file(TRNS_HEAD, invoice, net('Fix Bank Costs:Fees'), plain), asDocs);
    // The entry in the books has its A/R row on the conversion account (documents were brought
    // in), and is still found by its rows: the fixed receipt posts, the other one does not.
    expect(again.transactions).toBe(1);
    expect(await postingsOn(ctx, '81010')).toEqual(['38.00/', '40.00/']); // each receipt once
    expect(await postingsOn(ctx, '86110')).toEqual(['2.00/']);
    // (What the open invoice shows after a second import is the open-items step's business,
    // openItemsImport.ts, and is not asserted here.)
  });
});

// ---------------------------------------------------------------------------
// Item 18: day-first dates
// ---------------------------------------------------------------------------

describe('item 18: a file is read month-first or day-first as a whole', () => {
  const datesByNum = async (ctx: ServiceContext) =>
    Object.fromEntries((await iifEntries(ctx)).map((e) => [e.reference, day(e.date)]));

  it('a file with 13/01/2024 reads every date day-first', async () => {
    const ctx = await newCo('Fix18 Day First Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        TRNS_HEAD,
        txn('CHECK', '13/01/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'D1' }),
        txn('CHECK', '05/02/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'D2' }), // 5 February
        txn('CHECK', '31/12/2023', [['Fix Checking', '-30.00'], ['Fix Supplies', '30.00']], { num: 'D3' }),
        txn('CHECK', '7/7/24', [['Fix Checking', '-40.00'], ['Fix Supplies', '40.00']], { num: 'D4' }),
      ),
    );
    expect(r.issues.filter((i) => i.entity === 'transaction' && i.reason === 'validation')).toEqual([]);
    expect(r.transactions).toBe(4);
    expect(await datesByNum(ctx)).toEqual({ D1: '2024-01-13', D2: '2024-02-05', D3: '2023-12-31', D4: '2024-07-07' });
    // Round 2 (finding 6): the report says how the dates were read and which date decided it.
    const notes = r.issues.filter((i) => i.name === 'Dates');
    expect(notes).toHaveLength(1);
    expect(notes[0].reason).toBe('note');
    expect(notes[0].message).toBe(
      'Dates were read as day/month/year, because the date of CHECK #D1 is 13/01/2024, which can only be day/month/year. ' +
        'If that one date is a mistake and the file is month/day/year, the other dates were read the wrong way round.',
    );
  });

  it('a US file with one mistyped hire date is read day-first, and the report names that date', async () => {
    const ctx = await newCo('Fix18 Hire Date Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        row('!EMP', 'NAME', 'HIREDATE'),
        row('EMP', 'Fix Dana Hall', '25/12/2018'),
        TRNS_HEAD,
        txn('CHECK', '3/4/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'H1' }),
      ),
    );
    expect(r.transactions).toBe(1);
    // The whole file is read one way: the check is now 3 April, and the person can see why.
    expect(await datesByNum(ctx)).toEqual({ H1: '2024-04-03' });
    const notes = r.issues.filter((i) => i.name === 'Dates');
    expect(notes).toHaveLength(1);
    expect(notes[0].message).toMatch(/^Dates were read as day\/month\/year, because the hire date of the employee "Fix Dana Hall" is 25\/12\/2018, /);
  });

  it('when a transaction date and a list date both decide, the note names the transaction', async () => {
    const ctx = await newCo('Fix18 Decider Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        row('!EMP', 'NAME', 'HIREDATE'),
        row('EMP', 'Fix Lee Park', '25/12/2018'),
        TRNS_HEAD,
        txn('CHECK', '14/02/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']]),
      ),
    );
    expect(r.issues.filter((i) => i.name === 'Dates').map((i) => i.message)).toEqual([
      expect.stringMatching(/because the date of a CHECK with no number is 14\/02\/2024, /),
    ]);
  });

  it('a list-only file whose dates fit both orders gets no note: nothing in it posts by a date', async () => {
    const ctx = await newCo('Fix18 List Only Co');
    const r = await importIIF(ctx, file(row('!EMP', 'NAME', 'HIREDATE'), row('EMP', 'Fix Sam Reed', '3/4/2018')));
    expect(r.employees).toBe(1);
    expect(r.issues.filter((i) => i.name === 'Dates')).toEqual([]);
  });

  it('a file Ironbooks exported is month/day/year: no note, and a date over the 12th in the wrong place does not turn it around', async () => {
    const ctx = await newCo('Fix18 Own Export Co');
    const own = [row('!HDR', 'PROD', 'IIFVER'), row('HDR', 'Ironbooks', '1')];
    const r = await importIIF(
      ctx,
      file(
        own,
        CHART,
        TRNS_HEAD,
        txn('CHECK', '2/3/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'O1' }),
        txn('CHECK', '4/5/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'O2' }),
      ),
    );
    expect(r.transactions).toBe(2);
    expect(await datesByNum(ctx)).toEqual({ O1: '2024-02-03', O2: '2024-04-05' });
    expect(r.issues.filter((i) => i.name === 'Dates')).toEqual([]);

    const edited = await importIIF(
      ctx,
      file(
        own,
        TRNS_HEAD,
        txn('CHECK', '6/7/2024', [['Fix Checking', '-30.00'], ['Fix Supplies', '30.00']], { num: 'O3' }),
        txn('CHECK', '20/01/2024', [['Fix Checking', '-40.00'], ['Fix Supplies', '40.00']], { num: 'O4' }),
      ),
    );
    expect(edited.transactions).toBe(1);
    expect((await datesByNum(ctx)).O3).toBe('2024-06-07');
    expect(edited.issues.filter((i) => i.name === 'Dates')).toEqual([]);
  });

  it('a day-first file brought in as documents: the invoices carry the same reading as the ledger', async () => {
    const ctx = await newCo('Fix18 Day First Documents Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        row('!CUST', 'NAME'),
        row('CUST', 'Acme'),
        TRNS_HEAD,
        txn('INVOICE', '03/02/2024', [['Fix Receivables', '100.00'], ['Fix Sales', '-100.00']], { num: '601', name: 'Acme' }), // 3 February
        txn('INVOICE', '14/02/2024', [['Fix Receivables', '50.00'], ['Fix Sales', '-50.00']], { num: '602', name: 'Acme' }),
        txn('CHECK', '04/03/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'D5' }), // 4 March
      ),
      { openItems: { asDocuments: true, alreadyInGl: false } },
    );
    expect(r.openItems?.invoices).toBe(2);
    const docs = await db.select({ date: invoices.date }).from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(docs.map((d) => day(d.date)).sort()).toEqual(['2024-02-03', '2024-02-14']);
    expect(await datesByNum(ctx)).toEqual({ D5: '2024-03-04' });
  });

  it('a US file reads exactly as before, with no note', async () => {
    const ctx = await newCo('Fix18 US Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        TRNS_HEAD,
        txn('CHECK', '1/15/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'U1' }),
        txn('CHECK', '2/3/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'U2' }), // February 3
        txn('CHECK', '12/31/23', [['Fix Checking', '-30.00'], ['Fix Supplies', '30.00']], { num: 'U3' }),
        txn('CHECK', '2024-03-04', [['Fix Checking', '-40.00'], ['Fix Supplies', '40.00']], { num: 'U4' }),
      ),
    );
    expect(r.transactions).toBe(4);
    expect(await datesByNum(ctx)).toEqual({ U1: '2024-01-15', U2: '2024-02-03', U3: '2023-12-31', U4: '2024-03-04' });
    expect(r.issues.filter((i) => i.name === 'Dates')).toEqual([]);
  });

  it('a file whose dates fit both orders is read month-first, and the import report says so', async () => {
    const ctx = await newCo('Fix18 Ambiguous Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        TRNS_HEAD,
        txn('CHECK', '2/3/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'A1' }),
        txn('CHECK', '4/5/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'A2' }),
      ),
    );
    expect(r.transactions).toBe(2);
    expect(await datesByNum(ctx)).toEqual({ A1: '2024-02-03', A2: '2024-04-05' });
    const notes = r.issues.filter((i) => i.name === 'Dates');
    expect(notes).toHaveLength(1);
    expect(notes[0].reason).toBe('note');
    expect(notes[0].message).toMatch(/^Dates were read as month\/day\/year/);
  });

  it('a file with no dates, or only dates that read one way, gets no note', async () => {
    const ctx = await newCo('Fix18 No Dates Co');
    const lists = await importIIF(ctx, file(CHART));
    expect(lists.issues.filter((i) => i.name === 'Dates')).toEqual([]);
    const same = await importIIF(
      ctx,
      file(
        TRNS_HEAD,
        txn('CHECK', '5/5/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'S1' }),
        txn('CHECK', '2024-06-07', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'S2' }),
      ),
    );
    expect(same.transactions).toBe(2);
    expect(same.issues.filter((i) => i.name === 'Dates')).toEqual([]);
  });

  it('dates that point both ways never flip a month-first file: it reads as before, with a note', async () => {
    const ctx = await newCo('Fix18 Mixed Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        TRNS_HEAD,
        txn('CHECK', '1/15/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'M1' }),
        txn('CHECK', '2/3/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'M2' }),
        txn('CHECK', '20/01/2024', [['Fix Checking', '-30.00'], ['Fix Supplies', '30.00']], { num: 'M3' }), // a mistyped date
      ),
    );
    expect(r.transactions).toBe(2);
    expect(await datesByNum(ctx)).toEqual({ M1: '2024-01-15', M2: '2024-02-03' });
    expect(r.issues.some((i) => i.entity === 'transaction' && /unparseable date "20\/01\/2024"/.test(i.message))).toBe(true);
    expect(r.issues.filter((i) => i.name === 'Dates')).toHaveLength(1);
  });

  it('a day-first file an earlier version imported: what it posted is not posted again, and what it refused now posts', async () => {
    const ctx = await newCo('Fix18 Old Day First Co');
    await importIIF(ctx, file(CHART));
    // 1.8.12 read 05/02/2024 as May 2 and posted it under that date; it refused 13/01/2024.
    await postOldStyle(ctx, oldRef('CHECK', 'D2', '2024-05-02', '20.00', '', 0), '2024-05-02', '86020', '81010', '20.00');

    const r = await importIIF(
      ctx,
      file(
        TRNS_HEAD,
        txn('CHECK', '13/01/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'D1' }),
        txn('CHECK', '05/02/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'D2' }),
      ),
    );
    expect(r.transactions).toBe(1);
    expect(await postingsOn(ctx, '81010')).toEqual(['/10.00', '/20.00']);
    const dup = r.issues.find((i) => i.entity === 'transaction' && i.reason === 'duplicate');
    expect(dup?.name).toBe('CHECK #D2');
    // The person is told the entry in the books carries the wrong date. Round 2 (finding 7): the
    // entry is named by type, number and the date it has now, not by its source reference.
    const [entry] = await db
      .select({ id: journalEntries.id, entryNumber: journalEntries.entryNumber })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, 'iif:CHECK:D2:%')));
    expect(dup?.message).toBe(
      `Already imported, but on another date. This file's dates are day/month/year, so "05/02/2024" is 5 February 2024. ` +
        `CHECK #D2 in the books (journal entry #${entry.entryNumber}) is dated 2 May 2024. It was not imported again. ` +
        `An imported entry cannot be edited or voided. To move it, make two General Journal entries: one dated 2 May 2024 with the same accounts as entry #${entry.entryNumber} and the debits and credits swapped, ` +
        `and one dated 5 February 2024 with the same accounts and amounts as entry #${entry.entryNumber}. If you have done that already, nothing more is needed.`,
    );
  });

  it('an entry under the month-first reference that is on the right date by now gets the ordinary "already imported"', async () => {
    // The message goes by the date the entry has now, not by the date in its reference. (A posted
    // entry's date cannot be changed in place, so the corrected books are set up directly here.)
    const ctx = await newCo('Fix18 Old Day First Corrected Co');
    await importIIF(ctx, file(CHART));
    await postOldStyle(ctx, oldRef('CHECK', 'D2', '2024-05-02', '20.00', '', 0), '2024-02-05', '86020', '81010', '20.00');
    const r = await importIIF(
      ctx,
      file(
        TRNS_HEAD,
        txn('CHECK', '13/01/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'D1' }),
        txn('CHECK', '05/02/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'D2' }),
      ),
    );
    expect(r.transactions).toBe(1);
    const dups = r.issues.filter((i) => i.entity === 'transaction' && i.reason === 'duplicate');
    expect(dups.map((i) => i.name)).toEqual(['CHECK #D2']);
    expect(dups[0].message).toBe(`Already imported (journal entry with source ${oldRef('CHECK', 'D2', '2024-05-02', '20.00', '', 0)} exists).`);
  });

  // ---- Round 2, finding 1b: the same check in a file that shows its date order and in one that does not ----

  describe('a check is one transaction whichever way its file was read', () => {
    // 5 February, written day-first. Alone in a file it reads as May 2 (nothing shows the order);
    // beside 13/01/2024 the file is day-first and it reads as 5 February.
    const d2 = txn('CHECK', '05/02/2024', [['Fix Checking', '-20.00'], ['Fix Supplies', '20.00']], { num: 'D2' });
    const loose = txn('CHECK', '06/02/2024', [['Fix Checking', '-15.00'], ['Fix Bank Fees', '15.00']]); // no number
    const d1 = txn('CHECK', '13/01/2024', [['Fix Checking', '-10.00'], ['Fix Supplies', '10.00']], { num: 'D1' });
    const fileA = file(TRNS_HEAD, d2, loose);
    const fileB = file(TRNS_HEAD, d1, d2, loose);

    it('the file that does not show the order first, then the day-first file: D2 is in the books once', async () => {
      const ctx = await newCo('Fix18 Order A then B Co');
      await importIIF(ctx, file(CHART));
      const a = await importIIF(ctx, fileA);
      expect(a.transactions).toBe(2);
      expect(a.issues.filter((i) => i.name === 'Dates')).toHaveLength(1); // read month-first, and said so

      const b = await importIIF(ctx, fileB);
      expect(b.transactions).toBe(1); // only D1 is new
      expect(await postingsOn(ctx, '81010')).toEqual(['/10.00', '/15.00', '/20.00']);
      const dups = b.issues.filter((i) => i.entity === 'transaction' && i.reason === 'duplicate');
      expect(dups.map((i) => i.name)).toEqual(['CHECK #D2', 'CHECK']);
      // Both are in the books under the month-first date: the person is told which to correct.
      for (const i of dups) expect(i.message).toMatch(/^Already imported, but on another date\./);
      expect(dups[0].message).toMatch(/so "05\/02\/2024" is 5 February 2024\. CHECK #D2 in the books \(journal entry #\d+\) is dated 2 May 2024\./);
      expect(dups[1].message).toMatch(/so "06\/02\/2024" is 6 February 2024\. CHECK in the books \(journal entry #\d+\) is dated 2 June 2024\./);
    });

    it('the day-first file first, then the file that does not show the order: D2 is in the books once', async () => {
      const ctx = await newCo('Fix18 Order B then A Co');
      await importIIF(ctx, file(CHART));
      const b = await importIIF(ctx, fileB);
      expect(b.transactions).toBe(3);

      const a = await importIIF(ctx, fileA);
      expect(a.transactions).toBe(0);
      expect(await postingsOn(ctx, '81010')).toEqual(['/10.00', '/15.00', '/20.00']);
      expect(a.issues.filter((i) => i.entity === 'transaction').map((i) => i.reason)).toEqual(['duplicate', 'duplicate']);
      // Dated as the day-first file read them.
      const dates = Object.fromEntries((await iifEntries(ctx)).map((e) => [e.reference ?? 'no number', day(e.date)]));
      expect(dates).toEqual({ D1: '2024-01-13', D2: '2024-02-05', 'no number': '2024-02-06' });
    });
  });
});

// ---------------------------------------------------------------------------
// Items 21 and 22: components of assemblies and groups
// ---------------------------------------------------------------------------

const ITEM_HEAD = row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT');
const part = (name: string) => row('INVITEM', name, 'PART', name, '10.00', '4.00', 'Fix Sales');

async function bomOf(ctx: ServiceContext, assembly: string): Promise<Record<string, number>> {
  const rows = await db.select({ id: items.id, name: items.name }).from(items).where(eq(items.companyId, ctx.companyId));
  const parent = rows.find((r) => r.name === assembly);
  if (!parent) throw new Error(`No item ${assembly}`);
  const comps = await db
    .select()
    .from(assemblyComponents)
    .where(and(eq(assemblyComponents.companyId, ctx.companyId), eq(assemblyComponents.assemblyItemId, parent.id)));
  return Object.fromEntries(comps.map((c) => [rows.find((r) => r.id === c.componentItemId)!.name, Number(c.quantity)]));
}

describe('item 21: component quantities are quantities, not money', () => {
  let ctx: ServiceContext;
  let r: Awaited<ReturnType<typeof importIIF>>;

  beforeAll(async () => {
    ctx = await newCo('Fix21 Quantities Co');
    r = await importIIF(
      ctx,
      file(
        CHART,
        ITEM_HEAD,
        part('Fix Sheet'),
        part('Fix Glue'),
        part('Fix Bolt'),
        row('INVITEM', 'Fix Panel', 'ASSEMBLY', 'Panel', '40.00', '', 'Fix Sales'),
        row('INVITEM', 'Fix Frame', 'ASSEMBLY', 'Frame', '50.00', '', 'Fix Sales'),
        row('INVITEM', 'Fix Shelf', 'ASSEMBLY', 'Shelf', '60.00', '', 'Fix Sales'),
        row('INVITEM', 'Fix Rack', 'ASSEMBLY', 'Rack', '70.00', '', 'Fix Sales'),
        row('!INVITEMCOMP', 'PARENT', 'COMPONENT', 'QNTY'),
        row('INVITEMCOMP', 'Fix Panel', 'Fix Sheet', '0.125'),
        row('INVITEMCOMP', 'Fix Frame', 'Fix Sheet', '1'),
        row('INVITEMCOMP', 'Fix Frame', 'Fix Glue', '0.004'),
        row('INVITEMCOMP', 'Fix Shelf', 'Fix Sheet', '2'),
        row('INVITEMCOMP', 'Fix Shelf', 'Fix Bolt', '1,5'),
        row('INVITEMCOMP', 'Fix Rack', 'Fix Bolt', '1,250'),
        row('INVITEMCOMP', 'Fix Rack', 'Fix Glue', ''),
      ),
    );
  });

  it('0.125 is kept as 0.125', async () => {
    expect(await bomOf(ctx, 'Fix Panel')).toEqual({ 'Fix Sheet': 0.125 });
  });

  it('0.004 is saved', async () => {
    expect(await bomOf(ctx, 'Fix Frame')).toEqual({ 'Fix Sheet': 1, 'Fix Glue': 0.004 });
  });

  it('"1,5" is an issue that names the component, and that bill of materials is not saved', async () => {
    // A decimal comma is not 1 (and not 15).
    expect(await bomOf(ctx, 'Fix Shelf')).toEqual({});
    const issue = r.issues.find((i) => i.entity === 'item' && i.name === 'Fix Shelf' && i.reason === 'validation');
    expect(issue?.message).toMatch(/1,5/);
    expect(issue?.message).toMatch(/Fix Bolt/);
  });

  it('a thousands comma still reads, and a blank quantity is still 1', async () => {
    expect(await bomOf(ctx, 'Fix Rack')).toEqual({ 'Fix Bolt': 1250, 'Fix Glue': 1 });
  });
});

describe('item 22: importing a file again leaves edited components alone', () => {
  it('import, edit the components, import the same file again: the edits are kept', async () => {
    const ctx = await newCo('Fix22 Reimport Co');
    const iif = file(
      CHART,
      ITEM_HEAD,
      part('Fix Widget'),
      part('Fix Gadget'),
      row('INVITEM', 'Fix Kit', 'GRP', 'Starter kit', '', '', ''),
      row('INVITEM', 'Fix Built', 'ASSEMBLY', 'Built unit', '50.00', '', 'Fix Sales'),
      row('!INVITEMCOMP', 'PARENT', 'COMPONENT', 'QNTY'),
      row('INVITEMCOMP', 'Fix Kit', 'Fix Widget', '2'),
      row('INVITEMCOMP', 'Fix Kit', 'Fix Gadget', '1'),
      row('INVITEMCOMP', 'Fix Built', 'Fix Widget', '3'),
    );
    await importIIF(ctx, iif);
    expect(await bomOf(ctx, 'Fix Kit')).toEqual({ 'Fix Widget': 2, 'Fix Gadget': 1 });
    expect(await bomOf(ctx, 'Fix Built')).toEqual({ 'Fix Widget': 3 });

    // The person changes both in Ironbooks.
    const rows = await db.select({ id: items.id, name: items.name }).from(items).where(eq(items.companyId, ctx.companyId));
    const id = (n: string) => rows.find((r) => r.name === n)!.id;
    await setBom(ctx, id('Fix Kit'), [{ componentItemId: id('Fix Widget'), quantity: '5' }]);
    await setBom(ctx, id('Fix Built'), [
      { componentItemId: id('Fix Widget'), quantity: '4' },
      { componentItemId: id('Fix Gadget'), quantity: '0.5' },
    ]);

    const again = await importIIF(ctx, iif);
    expect(await bomOf(ctx, 'Fix Kit')).toEqual({ 'Fix Widget': 5 });
    expect(await bomOf(ctx, 'Fix Built')).toEqual({ 'Fix Widget': 4, 'Fix Gadget': 0.5 });
    for (const name of ['Fix Kit', 'Fix Built']) {
      expect(again.issues.some((i) => i.entity === 'item' && i.name === name && i.reason === 'note' && /were not changed/.test(i.message))).toBe(true);
    }
  });

  // ---- Round 2, finding 2 ----

  it('the same file again with nothing changed: the components stay and nothing is said', async () => {
    const ctx = await newCo('Fix22 Same Again Co');
    const iif = file(
      CHART,
      ITEM_HEAD,
      part('Fix Widget'),
      row('INVITEM', 'Fix Built', 'ASSEMBLY', 'Built unit', '50.00', '', 'Fix Sales'),
      row('!INVITEMCOMP', 'PARENT', 'COMPONENT', 'QNTY'),
      row('INVITEMCOMP', 'Fix Built', 'Fix Widget', '0.125'),
    );
    await importIIF(ctx, iif);
    const again = await importIIF(ctx, iif);
    expect(await bomOf(ctx, 'Fix Built')).toEqual({ 'Fix Widget': 0.125 });
    // (Only the ordinary "already exists" line for the item itself.)
    expect(again.issues.filter((i) => i.entity === 'item' && i.name === 'Fix Built').map((i) => i.reason)).toEqual(['duplicate']);
  });

  it('a list refused for an unreadable quantity is saved once the file is corrected and imported again', async () => {
    const ctx = await newCo('Fix22 Repair Co');
    const withQty = (qty: string) =>
      file(
        CHART,
        ITEM_HEAD,
        part('Rev Board'),
        part('Rev Bolt'),
        row('INVITEM', 'Rev Shelf', 'ASSEMBLY', 'Shelf', '60.00', '', 'Fix Sales'),
        row('!INVITEMCOMP', 'PARENT', 'COMPONENT', 'QNTY'),
        row('INVITEMCOMP', 'Rev Shelf', 'Rev Board', '2'),
        row('INVITEMCOMP', 'Rev Shelf', 'Rev Bolt', qty),
      );
    const first = await importIIF(ctx, withQty('1,5'));
    expect(await bomOf(ctx, 'Rev Shelf')).toEqual({});
    expect(first.issues.some((i) => i.entity === 'item' && i.name === 'Rev Shelf' && /1,5/.test(i.message))).toBe(true);

    // The person corrects the cell to 1.5 and imports the file again. "Rev Shelf" is in the books
    // by now, with no components: it gets the file's.
    const again = await importIIF(ctx, withQty('1.5'));
    expect(await bomOf(ctx, 'Rev Shelf')).toEqual({ 'Rev Board': 2, 'Rev Bolt': 1.5 });
    expect(again.issues.filter((i) => i.entity === 'item' && i.name === 'Rev Shelf').map((i) => i.reason)).toEqual(['duplicate']);
  });
});

// ---------------------------------------------------------------------------
// Item 23: sales tax items and groups
// ---------------------------------------------------------------------------

describe('item 23: sales tax items (COMPTAX) and groups (STAX)', () => {
  it('COMPTAX items get a tax rate, a STAX group its own combined rate, and Sales Tax Payable raises no warning', async () => {
    const ctx = await newCo('Fix23 Sales Tax Co');
    const r = await importIIF(
      ctx,
      file(
        row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
        row('ACCNT', 'Fix Tax Payable', 'OCLIAB', '82550'),
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
        row('INVITEM', 'Fix City Tax', 'COMPTAX', 'City sales tax', '1.5%', 'Fix Tax Payable'),
        row('INVITEM', 'Fix County Tax', 'COMPTAX', 'County sales tax', '2%', 'Fix Tax Payable'),
        row('INVITEM', 'Fix Out of State', 'COMPTAX', 'Exempt', '0.0%', 'Fix Tax Payable'),
        row('INVITEM', 'Fix Metro Group', 'STAX', 'City and county', '3.5%', 'Fix Tax Payable'),
      ),
    );
    expect(r.items).toBe(4);
    const rates = await db.select({ name: taxRates.name, rate: taxRates.rate }).from(taxRates).where(eq(taxRates.companyId, ctx.companyId));
    const rateOf = (n: string) => rates.find((x) => x.name === n)?.rate;
    expect(rateOf('Fix City Tax')).toBe('0.015000');
    expect(rateOf('Fix County Tax')).toBe('0.020000');
    expect(rateOf('Fix Out of State')).toBe('0.000000');
    expect(rateOf('Fix Metro Group')).toBe('0.035000');
    expect(r.issues.filter((i) => i.entity === 'item')).toEqual([]);

    // A customer list imported next links its customers to the rate by the tax item's name.
    await importIIF(ctx, file(row('!CUST', 'NAME', 'TAXABLE', 'TAXITEM'), row('CUST', 'Fix Taxed Customer', 'Y', 'Fix City Tax')));
    const [cust] = await db
      .select({ taxRateId: customers.taxRateId })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Fix Taxed Customer')));
    const [city] = await db.select({ id: taxRates.id }).from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Fix City Tax')));
    expect(cust.taxRateId).toBe(city.id);
  });

  it('a sales tax item whose account is Sales Tax Payable gets no "not a revenue account" warning', async () => {
    const ctx = await newCo('Fix23 Liability Account Co');
    const r = await importIIF(
      ctx,
      file(
        row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
        row('ACCNT', 'Fix Tax Payable', 'OCLIAB', '82550'),
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
        // STAX got its rate before too: only the warning is at stake here.
        row('INVITEM', 'Fix State Tax', 'STAX', 'State sales tax', '8.25%', 'Fix Tax Payable'),
      ),
    );
    expect(r.items).toBe(1);
    // Its account is the liability account, as it should be: nothing to warn about.
    expect(r.issues.filter((i) => i.entity === 'item')).toEqual([]);
    const [rate] = await db.select({ rate: taxRates.rate }).from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Fix State Tax')));
    expect(rate.rate).toBe('0.082500');
  });

  it('a sales tax item or group with no percentage gets no rate, and the import report says so', async () => {
    const ctx = await newCo('Fix23 No Rate Co');
    const r = await importIIF(
      ctx,
      file(
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE'),
        row('INVITEM', 'Fix Bare Group', 'STAX', 'A group with no rate in the file', ''),
      ),
    );
    expect(r.items).toBe(1);
    expect(await db.select().from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Fix Bare Group')))).toHaveLength(0);
    expect(r.issues.some((i) => i.entity === 'item' && i.name === 'Fix Bare Group' && i.reason === 'note' && /no percentage/.test(i.message))).toBe(true);
  });

  // ---- Round 2, finding 5 ----

  const TAX_FILE = file(
    row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
    row('ACCNT', 'Fix Tax Payable', 'OCLIAB', '82550'),
    row('!CUST', 'NAME', 'TAXABLE', 'TAXITEM'),
    row('CUST', 'Rev Taxed Customer', 'Y', 'Rev City Tax'),
    row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
    row('INVITEM', 'Rev City Tax', 'COMPTAX', 'City sales tax', '1.5%', 'Fix Tax Payable'),
  );
  const cityRate = async (ctx: ServiceContext) =>
    db.select({ id: taxRates.id, rate: taxRates.rate }).from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Rev City Tax')));

  it('one file with a sales tax item and a customer that names it: the customer is linked to the rate', async () => {
    const ctx = await newCo('Fix23 One File Co');
    const r = await importIIF(ctx, TAX_FILE);
    expect(r.customers).toBe(1);
    expect(r.items).toBe(1);
    const [rate] = await cityRate(ctx);
    expect(rate.rate).toBe('0.015000');
    const [cust] = await db
      .select({ taxRateId: customers.taxRateId })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Rev Taxed Customer')));
    expect(cust.taxRateId).toBe(rate.id);
  });

  it('books that hold the sales tax item without its rate (as 1.8.12 left them) get the rate when the file is imported again', async () => {
    const ctx = await newCo('Fix23 Missing Rate Co');
    const items = file(
      row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
      row('ACCNT', 'Fix Tax Payable', 'OCLIAB', '82550'),
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
      row('INVITEM', 'Rev City Tax', 'COMPTAX', 'City sales tax', '1.5%', 'Fix Tax Payable'),
    );
    await importIIF(ctx, items);
    // 1.8.12 imported a COMPTAX item and made no rate for it.
    await db.delete(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Rev City Tax')));
    expect(await cityRate(ctx)).toHaveLength(0);

    const again = await importIIF(ctx, items);
    expect(again.items).toBe(0); // the item was there already
    expect((await cityRate(ctx)).map((x) => x.rate)).toEqual(['0.015000']);
    // And once more: still one rate.
    await importIIF(ctx, items);
    expect(await cityRate(ctx)).toHaveLength(1);
  });

  // ---- Round 3, finding 3 ----

  it('books that hold the customer and the tax item without the rate (as 1.8.12 left them): the file again links the customer', async () => {
    const ctx = await newCo('Fix23 Old Books Customer Co');
    await importIIF(ctx, TAX_FILE);
    // As 1.8.12 left them: no rate, so the customer has none.
    const where = and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Rev Taxed Customer'));
    await db.update(customers).set({ taxRateId: null }).where(where);
    await db.delete(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Rev City Tax')));

    const again = await importIIF(ctx, TAX_FILE);
    expect(again.customers).toBe(0);
    const [rate] = await cityRate(ctx);
    const [cust] = await db.select({ taxRateId: customers.taxRateId }).from(customers).where(where);
    expect(cust.taxRateId).toBe(rate.id);
    expect(again.issues.filter((i) => i.entity === 'customer' && i.name === 'Rev Taxed Customer').map((i) => [i.reason, i.message])).toEqual([
      ['duplicate', 'Customer "Rev Taxed Customer" already exists.'],
      ['note', 'It had no sales tax rate: it now has "Rev City Tax", the tax item this file gives it.'],
    ]);

    // Once more: nothing left to say.
    const third = await importIIF(ctx, TAX_FILE);
    expect(third.issues.filter((i) => i.entity === 'customer').map((i) => i.reason)).toEqual(['duplicate']);
  });

  it('a customer who already has a sales tax rate keeps it, whatever tax item the file names', async () => {
    const ctx = await newCo('Fix23 Chosen Rate Co');
    await importIIF(ctx, TAX_FILE);
    const other = await importIIF(
      ctx,
      file(row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE'), row('INVITEM', 'Rev County Tax', 'COMPTAX', 'County sales tax', '2%')),
    );
    expect(other.items).toBe(1);
    const [city] = await cityRate(ctx);
    const again = await importIIF(ctx, file(row('!CUST', 'NAME', 'TAXABLE', 'TAXITEM'), row('CUST', 'Rev Taxed Customer', 'Y', 'Rev County Tax')));
    const [cust] = await db
      .select({ taxRateId: customers.taxRateId })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Rev Taxed Customer')));
    expect(cust.taxRateId).toBe(city.id);
    expect(again.issues.filter((i) => i.entity === 'customer').map((i) => i.reason)).toEqual(['duplicate']);
  });

  it('an other-charge item pointing at an expense account still gets its warning', async () => {
    const ctx = await newCo('Fix23 Other Charge Co');
    const r = await importIIF(
      ctx,
      file(
        CHART,
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
        row('INVITEM', 'Fix Handling', 'OTHC', 'Handling', '5.00', 'Fix Supplies'),
      ),
    );
    expect(r.issues.some((i) => i.entity === 'item' && i.name === 'Fix Handling' && /is not a revenue account/.test(i.message))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Round 2, step 0: importIIF({ postOpeningStock })
// ---------------------------------------------------------------------------

describe('postOpeningStock: item stock without a journal entry when the balances come another way', () => {
  const STOCK_IIF = file(
    row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
    row('ACCNT', 'Fix Stock', 'OCASSET', '81300'), // no OBAMOUNT: nothing in the file carries its balance
    row('!INVITEM', 'NAME', 'INVITEMTYPE', 'COST', 'QNTY', 'VALUE', 'ASSETACCNT'),
    row('INVITEM', 'Fix Crate', 'INVENTORY', '', '100', '1000.00', 'Fix Stock'),
  );
  const crate = async (ctx: ServiceContext) =>
    (await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Fix Crate'))))[0];
  const stockEntries = async (ctx: ServiceContext, itemId: string) =>
    db.select({ id: journalEntries.id }).from(journalEntries).where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.sourceRef, `item:${itemId}`)));

  it('false: the item has its quantity and cost, no journal entry is posted, Inventory stays at 0', async () => {
    const ctx = await newCo('Step0 No Stock Posting Co');
    const r = await importIIF(ctx, STOCK_IIF, { postOpeningStock: false });
    const item = await crate(ctx);
    expect(item.quantityOnHand).toBe('100.0000');
    expect(item.averageCost).toBe('10.0000');
    expect(await stockEntries(ctx, item.id)).toHaveLength(0);
    expect(await postingsOn(ctx, '81300')).toEqual([]);
    expect(r.openingStock).toEqual({ items: 1, value: '1000.00', unposted: 1 });
    expect(r.issues.some((i) => i.entity === 'item' && i.name === 'Fix Crate' && i.reason === 'note' && /without a journal entry/.test(i.message))).toBe(true);
  });

  it('absent or true: as before, the stock is posted', async () => {
    for (const opts of [undefined, { postOpeningStock: true }]) {
      const ctx = await newCo(`Step0 Stock Posting Co ${opts ? 'true' : 'absent'}`);
      const r = await importIIF(ctx, STOCK_IIF, opts);
      const item = await crate(ctx);
      expect(item.quantityOnHand).toBe('100.0000');
      expect(await stockEntries(ctx, item.id)).toHaveLength(1);
      expect(await postingsOn(ctx, '81300')).toEqual(['1000.00/']);
      expect(r.openingStock).toEqual({ items: 1, value: '1000.00' });
      expect(r.issues.filter((i) => /without a journal entry/.test(i.message))).toEqual([]);
    }
  });

  it('the CSV item import still posts its stock', async () => {
    const ctx = await newCo('Step0 CSV Co');
    const csv = ['Name,Type,Cost,Qty,Value', 'Fix Csv Crate,Inventory Part,,100,1000.00'].join('\n');
    const r = await importItemsCSV(ctx, csv, { name: 'Name', type: 'Type', purchaseCost: 'Cost', quantityOnHand: 'Qty', totalValue: 'Value' });
    expect(r.openingStock).toEqual({ items: 1, value: '1000.00' });
    const [item] = await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Fix Csv Crate')));
    expect(await stockEntries(ctx, item.id)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Round 3, phase 6: small things the import passed over without a word
// ---------------------------------------------------------------------------

describe('phase 6: an OBAMOUNT, a class and an account name the import used to drop', () => {
  it('an OBAMOUNT that is not an amount is said, for a new account and for one already there', async () => {
    const ctx = await newCo('P6 Unreadable Balance Co');
    const f = file(
      row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM', 'OBAMOUNT'),
      row('ACCNT', 'Fix Vault', 'BANK', '81030', '12O0.00'), // a letter O
      row('ACCNT', 'Fix Till', 'BANK', '81040', '250.00'),
    );
    const said = (r: Awaited<ReturnType<typeof importIIF>>) =>
      r.issues.filter((i) => i.entity === 'account' && i.name === 'Fix Vault' && i.reason === 'note' && i.message.includes('"12O0.00"'));

    const first = await importIIF(ctx, f, { postOpeningBalances: true, openingBalanceDate: '2024-01-01' });
    expect(said(first)).toHaveLength(1);
    expect(said(first)[0].message).toBe(
      'QuickBooks lists "12O0.00" as this account\'s balance (OBAMOUNT). That is not an amount Ironbooks can read, so no balance was posted for this account.',
    );
    expect(await postingsOn(ctx, '81030')).toEqual([]);
    expect(await postingsOn(ctx, '81040')).toEqual(['250.00/']); // the readable one is posted as before
    // A readable balance gets no such note.
    expect(first.issues.filter((i) => i.name === 'Fix Till' && /not an amount/.test(i.message))).toEqual([]);

    const again = await importIIF(ctx, f, { postOpeningBalances: true, openingBalanceDate: '2024-01-01' });
    expect(said(again)).toHaveLength(1);
    expect(await postingsOn(ctx, '81030')).toEqual([]);
  });

  const CLASS_HEAD = [
    row('!TRNS', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'CLASS'),
    row('!SPL', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'CLASS'),
    row('!ENDTRNS'),
  ];
  const classed = (num: string, amount: string, cls: string) => [
    row('TRNS', 'CHECK', '1/15/2024', 'Fix Checking', '', `-${amount}`, num, '', ''),
    row('SPL', 'CHECK', '1/15/2024', 'Fix Supplies', '', amount, num, '', cls),
    row('ENDTRNS'),
  ];
  const classOfSupplies = async (ctx: ServiceContext) => {
    const id = await accountId(ctx, '86020');
    const lines = await db
      .select({ debit: journalEntryLines.debit, classId: journalEntryLines.classId })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntries.id, journalEntryLines.journalEntryId))
      .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntryLines.accountId, id)));
    return Object.fromEntries(lines.map((l) => [String(l.debit), l.classId]));
  };

  it('a transaction row naming a class the books lack: the class is added, the row keeps it, and it is said once', async () => {
    const ctx = await newCo('P6 Missing Class Co');
    const r = await importIIF(
      ctx,
      file(CHART, CLASS_HEAD, classed('C1', '40.00', 'Fix Region:Fix North'), classed('C2', '60.00', 'Fix Region:Fix North'), classed('C3', '5.00', '')),
    );
    expect(r.transactions).toBe(3);
    const list = await db.select().from(classes).where(eq(classes.companyId, ctx.companyId));
    const region = list.find((c) => c.name === 'Fix Region');
    const north = list.find((c) => c.name === 'Fix North');
    expect(region?.parentId ?? null).toBeNull();
    expect(north?.parentId).toBe(region?.id);
    expect(list).toHaveLength(2);
    expect(await classOfSupplies(ctx)).toEqual({ '40.00': north!.id, '60.00': north!.id, '5.00': null });
    expect(r.classes).toBe(2);
    expect(r.issues.filter((i) => i.entity === 'class')).toEqual([
      {
        entity: 'class',
        name: 'Fix Region:Fix North',
        reason: 'note',
        message: 'Not on your class list — added so the transaction rows that name it keep their class.',
      },
    ]);
  });

  it('a class the file lists, or the books already have, is used as before with no note', async () => {
    const ctx = await newCo('P6 Known Class Co');
    const r = await importIIF(
      ctx,
      file(CHART, row('!CLASS', 'NAME'), row('CLASS', 'Fix West'), CLASS_HEAD, classed('C1', '40.00', 'Fix West')),
    );
    const [west] = await db.select().from(classes).where(eq(classes.companyId, ctx.companyId));
    expect(await classOfSupplies(ctx)).toEqual({ '40.00': west.id });
    expect(r.issues.filter((i) => i.entity === 'class')).toEqual([]);
    // A later file names the class without listing it: the one in the books is used.
    const later = await importIIF(ctx, file(CLASS_HEAD, classed('C2', '60.00', 'fix west')));
    expect(await classOfSupplies(ctx)).toEqual({ '40.00': west.id, '60.00': west.id });
    expect(later.issues.filter((i) => i.entity === 'class')).toEqual([]);
    expect(await db.select().from(classes).where(eq(classes.companyId, ctx.companyId))).toHaveLength(1);
  });

  it('an account whose name has no Latin letters or digits is created, and its transactions post to it', async () => {
    const ctx = await newCo('P6 Cyrillic Account Co');
    const kassa = 'Касса'; // "Касса"
    const r = await importIIF(
      ctx,
      file(
        row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
        row('ACCNT', kassa, 'BANK', ''),
        row('ACCNT', 'Fix Fees P6', 'EXP', '86090'),
        TRNS_HEAD,
        txn('CHECK', '1/15/2024', [[kassa, '-15.00'], ['Fix Fees P6', '15.00']], { num: 'K1' }),
      ),
    );
    expect(r.issues.filter((i) => /Could not derive an account code/.test(i.message))).toEqual([]);
    const [acct] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, kassa)));
    expect(acct).toBeTruthy();
    expect(acct.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(acct.type).toBe('asset');
    expect(r.transactions).toBe(1);
    expect(await postingsOn(ctx, acct.code)).toEqual(['/15.00']);
    // The same file again: the account is found by its name, not made a second time.
    await importIIF(ctx, file(row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'), row('ACCNT', kassa, 'BANK', '')));
    expect(await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, kassa)))).toHaveLength(1);
  });
});

describe('phase 6: the note on stock imported without a journal entry is true in each case', () => {
  const STOCK_WITH_BALANCE = file(
    row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM', 'OBAMOUNT'),
    row('ACCNT', 'Fix Stock', 'OCASSET', '81300', '1000.00'),
    row('!INVITEM', 'NAME', 'INVITEMTYPE', 'COST', 'QNTY', 'VALUE', 'ASSETACCNT'),
    row('INVITEM', 'Fix Crate', 'INVENTORY', '', '100', '1000.00', 'Fix Stock'),
  );
  const noteOf = (r: Awaited<ReturnType<typeof importIIF>>) =>
    r.issues.filter((i) => i.entity === 'item' && i.name === 'Fix Crate' && /without a journal entry/.test(i.message)).map((i) => i.message);

  it('the file lists the inventory balance and it was not posted: the note does not say it is in the books', async () => {
    const ctx = await newCo('P6 Awaited Balance Co');
    const r = await importIIF(ctx, STOCK_WITH_BALANCE); // a list-only file: OBAMOUNT is not posted
    expect(await postingsOn(ctx, '81300')).toEqual([]);
    expect(noteOf(r)).toEqual([
      'Quantity on hand imported without a journal entry: this file lists a QuickBooks balance for the inventory asset account, ' +
        'and that balance was not posted here. It comes in with your General Ledger or Trial Balance import, ' +
        'so posting the stock as well would count it twice. Check that the item values add up to that balance.',
    ]);
  });

  it('the balance was posted from this file: the note says it is already in the books, as before', async () => {
    const ctx = await newCo('P6 Posted Balance Co');
    const r = await importIIF(ctx, STOCK_WITH_BALANCE, { postOpeningBalances: true, openingBalanceDate: '2024-01-01' });
    expect(await postingsOn(ctx, '81300')).toEqual(['1000.00/']);
    expect(noteOf(r)).toEqual([
      'Quantity on hand imported without a journal entry: the balance of the inventory asset account is already in the books ' +
        '(this file or your General Ledger import brings it in), so posting the stock again would count it twice. ' +
        'Check that the item values add up to that balance.',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Item 24: opening stock value
// ---------------------------------------------------------------------------

describe('item 24: opening stock is valued from the cost as written', () => {
  const itemByName = async (ctx: ServiceContext, name: string) =>
    (await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, name))))[0];

  it('IIF: QNTY 10000 at COST 0.125 with no VALUE is 1,250.00', async () => {
    const ctx = await newCo('Fix24 IIF Co');
    const r = await importIIF(
      ctx,
      file(
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'COST', 'QNTY', 'VALUE'),
        row('INVITEM', 'Fix Washer', 'PART', '0.125', '10000', ''),
        row('INVITEM', 'Fix Pump', 'PART', '20.00', '3', ''),
      ),
    );
    expect(r.openingStock).toEqual({ items: 2, value: '1310.00' });
    const washer = await itemByName(ctx, 'Fix Washer');
    expect(washer.quantityOnHand).toBe('10000.0000');
    expect(washer.averageCost).toBe('0.1250');
    const [entry] = await db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.sourceRef, `item:${washer.id}`)));
    const lines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, entry.id));
    expect(lines.map((l) => l.debit).filter((d) => Number(d ?? 0) > 0)).toEqual(['1250.00']);
    expect((await itemByName(ctx, 'Fix Pump')).averageCost).toBe('20.0000');
  });

  it('CSV: quantity 10000 at cost 0.125 with no total value is 1,250.00', async () => {
    const ctx = await newCo('Fix24 CSV Co');
    const csv = ['Name,Type,Cost,Qty,Value', 'Fix Csv Washer,Inventory Part,0.125,10000,', 'Fix Csv Gizmo,Inventory Part,1.50,4,'].join('\n');
    const r = await importItemsCSV(ctx, csv, { name: 'Name', type: 'Type', purchaseCost: 'Cost', quantityOnHand: 'Qty', totalValue: 'Value' });
    expect(r.openingStock).toEqual({ items: 2, value: '1256.00' });
    expect((await itemByName(ctx, 'Fix Csv Washer')).averageCost).toBe('0.1250');
  });
});
