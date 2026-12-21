/**
 * Import fix plan, package C (open items): items 5, 6, 7, 8, 9, 10 and the option item 13 needs.
 *
 *  5  a Customer / Vendor Balance Detail report (a running "Balance" column) is refused by name
 *     instead of having its running totals read as open amounts;
 *  6  a newer Open Invoices / Unpaid Bills export in which a document is partly paid does not
 *     bring the document in a second time: it is listed as changed;
 *  7  a customer, vendor or job whose name starts with "Total" is a group, not a subtotal row;
 *  8  the offset entry is posted to the account the document itself posts to, so the imported
 *     balance stays on the account the General Ledger import left it on;
 *  9  voiding an imported document voids its offset entry, and the item can be imported again;
 * 10  an Accounts Receivable account that is numbered 1250 is part of A/R;
 * 13  `allowOverGl`: the import goes on when the open items are more than the General Ledger's
 *     balance, and the difference stays in the clearing account.
 *
 * Round 2 (review findings, at the end of the file): item 6 for rows without a number and for
 * two documents sharing a number and date; what the "changed" line quotes; a memo copied with
 * its tag and the offset entry (item 9); the line telling the person where the balance sits
 * (item 8); a day-first IIF file and the identity of its documents (package E's item 18); a
 * report file that did not arrive whole (Phase 6).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, bills, creditMemos, invoices, journalEntries, journalEntryLines, users, vendorCredits, vendors } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { updateBill, voidBill } from './bills';
import { payBills } from './billPayments';
import { createCompany } from './company';
import { voidCreditMemo } from './creditMemos';
import { createCustomer } from './customers';
import { createInvoice, updateInvoice, voidInvoice } from './invoices';
import { receivePayment } from './payments';
import { postJournalEntry } from './posting';
import { trialBalance } from './reports';
import { importIIF, type IIFTransaction } from './qbImport';
import { voidVendorCredit } from './vendorCredits';
import { setAccountRole } from './accountRoles';
import {
  QB_CONVERSION_CLEARING,
  arApReconciliation,
  importOpenItems,
  importOpenItemsFromIif,
  matchItemsToDocs,
  parseOpenItemsGrid,
  previewOpenItems,
  type ImportedDoc,
  type OpenItem,
} from './openItemsImport';
import { QB_EXPORT_PATHS } from './conversion/identify';
import { readCsv } from './qbGlFiles';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-openitems');
let db: DB;
let userId: string;
let seq = 0;

const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64');
const file = (csv: string, name = 'report.csv') => ({ name, data: b64(csv) });
const csvOf = (lines: string[]) => lines.join('\r\n');

async function newCompany(name: string): Promise<ServiceContext> {
  const co = await createCompany(db, { name: `${name} ${++seq}`, ownerId: userId });
  return { db, companyId: co.id, userId };
}

async function acct(ctx: ServiceContext, code: string) {
  const [a] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code)));
  return a;
}

/** Posted debits minus credits of one account, straight from the ledger lines. */
async function ledger(ctx: ServiceContext, code: string): Promise<string> {
  const a = await acct(ctx, code);
  const [row] = await ctx.db
    .select({ net: sql<string>`(COALESCE(SUM(${journalEntryLines.debit}), 0) - COALESCE(SUM(${journalEntryLines.credit}), 0))::numeric(15,2)::text` })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalEntryLines.journalEntryId))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), eq(journalEntryLines.accountId, a.id)));
  return row.net;
}

/** What a General Ledger import leaves behind: a balance on a control account with no documents. */
async function glOpening(ctx: ServiceContext, lines: Array<{ code: string; debit?: string; credit?: string }>) {
  const resolved = [];
  for (const l of lines) resolved.push({ accountId: (await acct(ctx, l.code)).id, debit: l.debit, credit: l.credit });
  await postJournalEntry(ctx, {
    date: new Date('2025-12-31T00:00:00Z'),
    description: 'QuickBooks opening balances',
    sourceRef: `qbgl:open:2025-12-31:importfix-${++seq}`,
    lines: resolved,
  });
}

const openInvoices = (rows: string[]) =>
  csvOf(['"Acme Test Co"', '"Open Invoices"', '"As of December 31, 2025"', ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance', ...rows]);
const unpaidBills = (rows: string[]) =>
  csvOf(['"Unpaid Bills Detail"', '"As of December 31, 2025"', ',Type,Date,Num,Due Date,Aging,Open Balance', ...rows]);

const OPEN_INVOICES_CSV = openInvoices([
  'Acme,,,,,,,,',
  ',,Invoice,11/15/2025,1001,Net 30,12/15/2025,16,"1,000.00"',
  ',,Invoice,12/01/2025,1002,Net 30,12/31/2025,,700.00',
  ',,Credit Memo,12/10/2025,CM-1,,,,-200.00',
  'Total Acme,,,,,,,,"1,500.00"',
  'Beta LLC,,,,,,,,',
  ',,Invoice,12/20/2025,1003,Net 15,01/04/2026,,300.00',
  'Total Beta LLC,,,,,,,,300.00',
  'TOTAL,,,,,,,,"1,800.00"',
]);

const UNPAID_BILLS_CSV = unpaidBills([
  'Supply Co,,,,,,',
  ',Bill,12/05/2025,B-77,01/04/2026,,900.00',
  ',Credit,12/20/2025,,,,-100.00',
  'Total Supply Co,,,,,,800.00',
  'TOTAL,,,,,,800.00',
]);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'openitems-importfix@test.local', name: 'Owner', passwordHash: 'x' }).returning();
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
// Item 13: allowOverGl
// ---------------------------------------------------------------------------

describe('item 13: open items that add up to more than the General Ledger balance', () => {
  const OVER_AR = openInvoices([
    'Acme,,,,,,,,',
    ',,Invoice,11/15/2025,2001,Net 30,12/15/2025,16,"6,000.00"',
    ',,Invoice,12/01/2025,2002,Net 30,12/31/2025,,"4,400.00"',
    'Total Acme,,,,,,,,"10,400.00"',
    'TOTAL,,,,,,,,"10,400.00"',
  ]);

  it('without allowOverGl it is refused as before, and nothing is written', async () => {
    const ctx = await newCompany('Over GL refused');
    await glOpening(ctx, [{ code: '1200', debit: '10000.00' }, { code: '3000', credit: '10000.00' }]);
    await expect(importOpenItems(ctx, { file: file(OVER_AR), alreadyInGl: true })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/10000\.00 of Accounts Receivable without invoice or bill detail.*10400\.00/),
    });
    expect(await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).toHaveLength(0);
    expect((await arApReconciliation(ctx)).ar.control).toBe('10000.00');
  });

  it('with allowOverGl the import goes on: A/R equals the open invoices and clearing holds the 400.00', async () => {
    const ctx = await newCompany('Over GL allowed');
    await glOpening(ctx, [{ code: '1200', debit: '10000.00' }, { code: '3000', credit: '10000.00' }]);
    const r = await importOpenItems(ctx, { file: file(OVER_AR), alreadyInGl: true, allowOverGl: true });
    expect(r.invoices).toBe(2);
    expect(r.skipped).toBe(0);
    expect(r.overGl).toBe('400.00');
    expect(r.reconciliation.ar.control).toBe('10400.00');
    expect(r.reconciliation.ar.aging).toBe('10400.00');
    expect(r.reconciliation.ar.inBalance).toBe(true);
    expect(await ledger(ctx, '1200')).toBe('10400.00');
    // Invoices credited clearing 10,400.00; the offsets took only the 10,000.00 the ledger held back out.
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('-400.00');
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('credits in the file count: only the net excess stays in clearing', async () => {
    const ctx = await newCompany('Over GL with a credit');
    await glOpening(ctx, [{ code: '1200', debit: '10000.00' }, { code: '3000', credit: '10000.00' }]);
    const csv = openInvoices([
      'Acme,,,,,,,,',
      ',,Invoice,11/15/2025,2001,Net 30,12/15/2025,16,"6,000.00"',
      ',,Invoice,12/01/2025,2002,Net 30,12/31/2025,,"4,900.00"',
      ',,Credit Memo,12/10/2025,CM-9,,,,-500.00',
      'Total Acme,,,,,,,,"10,400.00"',
      'TOTAL,,,,,,,,"10,400.00"',
    ]);
    const r = await importOpenItems(ctx, { file: file(csv), alreadyInGl: true, allowOverGl: true });
    expect([r.invoices, r.credits]).toEqual([2, 1]);
    expect(r.overGl).toBe('400.00');
    expect(r.reconciliation.ar.control).toBe('10400.00');
    expect(r.reconciliation.ar.inBalance).toBe(true);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('-400.00');
  });

  it('A/P: unpaid bills over the ledger leave the difference in clearing', async () => {
    const ctx = await newCompany('Over GL payables');
    await glOpening(ctx, [{ code: '3000', debit: '800.00' }, { code: '2000', credit: '800.00' }]);
    const csv = unpaidBills(['Supply Co,,,,,,', ',Bill,12/05/2025,B-1,01/04/2026,,"1,000.00"', 'Total Supply Co,,,,,,"1,000.00"', 'TOTAL,,,,,,"1,000.00"']);
    const r = await importOpenItems(ctx, { file: file(csv), alreadyInGl: true, allowOverGl: true });
    expect(r.bills).toBe(1);
    expect(r.overGl).toBe('200.00');
    expect(r.reconciliation.ap.control).toBe('1000.00');
    expect(r.reconciliation.ap.inBalance).toBe(true);
    expect(await ledger(ctx, '2000')).toBe('-1000.00');
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('200.00');
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('allowOverGl changes nothing when the items fit: overGl is null and clearing is zero', async () => {
    const ctx = await newCompany('Over GL not needed');
    await glOpening(ctx, [{ code: '1200', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    const r = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true, allowOverGl: true });
    expect([r.invoices, r.credits]).toEqual([3, 1]);
    expect(r.overGl).toBeNull();
    expect(r.reconciliation.ar.control).toBe('1800.00');
    expect(r.reconciliation.ar.inBalance).toBe(true);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    // And without the option the result still says so.
    const ctx2 = await newCompany('Over GL option absent');
    await glOpening(ctx2, [{ code: '1200', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    expect((await importOpenItems(ctx2, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true })).overGl).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Item 5: Balance Detail reports
// ---------------------------------------------------------------------------

describe('item 5: a running "Balance" column is not the open amount', () => {
  const CUSTOMER_BALANCE_DETAIL = csvOf([
    '"Acme Test Co"',
    '"Customer Balance Detail"',
    '"All Transactions"',
    ',,Type,Date,Num,Account,Amount,Balance',
    'Acme,,,,,,,',
    ',,Invoice,11/15/2025,1001,Accounts Receivable,"1,000.00","1,000.00"',
    ',,Payment,11/20/2025,,Accounts Receivable,-400.00,600.00',
    ',,Invoice,12/01/2025,1002,Accounts Receivable,700.00,"1,300.00"',
    'Total Acme,,,,,,"1,300.00","1,300.00"',
    'TOTAL,,,,,,"1,300.00","1,300.00"',
  ]);
  const VENDOR_BALANCE_DETAIL = csvOf([
    '"Vendor Balance Detail"',
    '"All Transactions"',
    ',Type,Date,Num,Account,Amount,Balance',
    'Supply Co,,,,,,',
    ',Bill,12/05/2025,B-77,Accounts Payable,900.00,900.00',
    ',Bill Pmt -Check,12/20/2025,1040,Accounts Payable,-300.00,600.00',
    'Total Supply Co,,,,,600.00,600.00',
    'TOTAL,,,,,600.00,600.00',
  ]);
  const customerMessage = `This looks like a Customer Balance Detail report. Export Open Invoices instead: ${QB_EXPORT_PATHS['open-invoices']}.`;
  const vendorMessage = `This looks like a Vendor Balance Detail report. Export Unpaid Bills Detail instead: ${QB_EXPORT_PATHS['unpaid-bills']}.`;

  it('a Customer Balance Detail grid is refused with the report to export instead', () => {
    expect(() => parseOpenItemsGrid(readCsv(CUSTOMER_BALANCE_DETAIL))).toThrow(customerMessage);
  });

  it('a Vendor Balance Detail grid is refused the same way', () => {
    expect(() => parseOpenItemsGrid(readCsv(VENDOR_BALANCE_DETAIL))).toThrow(vendorMessage);
  });

  it('without a title the transaction types say which report it is', () => {
    const noTitle = CUSTOMER_BALANCE_DETAIL.split('\r\n').slice(3).join('\r\n');
    expect(() => parseOpenItemsGrid(readCsv(noTitle))).toThrow(customerMessage);
  });

  it('the preview and the import refuse it, and nothing is created', async () => {
    const ctx = await newCompany('Balance detail');
    await expect(previewOpenItems(ctx, { file: file(CUSTOMER_BALANCE_DETAIL) })).rejects.toMatchObject({ code: 'VALIDATION', message: customerMessage });
    await expect(importOpenItems(ctx, { file: file(VENDOR_BALANCE_DETAIL), alreadyInGl: false })).rejects.toMatchObject({ code: 'VALIDATION', message: vendorMessage });
    expect(await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).toHaveLength(0);
    expect(await ctx.db.select().from(bills).where(eq(bills.companyId, ctx.companyId))).toHaveLength(0);
  });

  it('an Open Invoices grid with "Open Balance" still reads, and so does one with only an Amount column', () => {
    const parsed = parseOpenItemsGrid(readCsv(OPEN_INVOICES_CSV));
    expect(parsed.items.map((i) => [i.kind, i.name, i.number, i.openBalance])).toEqual([
      ['invoice', 'Acme', '1001', '1000.00'],
      ['invoice', 'Acme', '1002', '700.00'],
      ['credit_memo', 'Acme', 'CM-1', '200.00'],
      ['invoice', 'Beta LLC', '1003', '300.00'],
    ]);
    const amountOnly = parseOpenItemsGrid(
      readCsv(csvOf(['"Open Invoices"', ',Type,Date,Num,Amount', 'Acme,,,,', ',Invoice,11/15/2025,1001,250.00', 'Total Acme,,,,250.00'])),
    );
    expect(amountOnly.items.map((i) => [i.name, i.openBalance])).toEqual([['Acme', '250.00']]);
    expect(amountOnly.warnings.join(' ')).toMatch(/no "Open Balance" column/);
  });
});

// ---------------------------------------------------------------------------
// Item 6: a newer export with a partly paid document
// ---------------------------------------------------------------------------

describe('item 6: a newer export does not bring a partly paid document in again', () => {
  const JAN = openInvoices([
    'Acme,,,,,,,,',
    ',,Invoice,01/05/2026,INV-7,Net 30,02/04/2026,,500.00',
    ',,Invoice,01/09/2026,INV-8,Net 30,02/08/2026,,300.00',
    'Total Acme,,,,,,,,800.00',
    'TOTAL,,,,,,,,800.00',
  ]);
  const FEB = openInvoices([
    'Acme,,,,,,,,',
    ',,Invoice,01/05/2026,INV-7,Net 30,02/04/2026,,300.00',
    ',,Invoice,01/09/2026,INV-8,Net 30,02/08/2026,,300.00',
    ',,Invoice,02/10/2026,INV-9,Net 30,03/12/2026,,150.00',
    'Total Acme,,,,,,,,750.00',
    'TOTAL,,,,,,,,750.00',
  ]);
  const CHANGED = 'INV-7: open amount changed from 500.00 to 300.00 since the earlier import; record the payment in Ironbooks';
  let ctx: ServiceContext;

  it('the same file twice creates nothing new', async () => {
    ctx = await newCompany('Newer export');
    const first = await importOpenItems(ctx, { file: file(JAN), alreadyInGl: false });
    expect(first.invoices).toBe(2);
    const again = await importOpenItems(ctx, { file: file(JAN), alreadyInGl: false });
    expect([again.invoices, again.skipped]).toEqual([0, 2]);
    expect(again.issues.every((i) => i.message === 'Already brought in by an earlier import.')).toBe(true);
    expect((await arApReconciliation(ctx)).ar.control).toBe('800.00');
  });

  it('the preview of the newer file lists the changed invoice and shows only the new one as new', async () => {
    const p = await previewOpenItems(ctx, { file: file(FEB) });
    expect(p.items.map((i) => [i.number, i.exists, i.changedFrom ?? null])).toEqual([
      ['INV-7', true, '500.00'],
      ['INV-8', true, null],
      ['INV-9', false, null],
    ]);
    expect(p.changed).toEqual([CHANGED]);
  });

  it('importing the newer file creates the new invoice only: INV-7 is not doubled', async () => {
    const r = await importOpenItems(ctx, { file: file(FEB), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([1, 2]);
    const all = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(all.filter((i) => i.memo?.includes('#INV-7 '))).toHaveLength(1);
    expect(all.filter((i) => i.memo?.includes('#INV-9 '))).toHaveLength(1);
    const note = r.issues.find((i) => i.name.includes('INV-7'))!;
    expect(note.message).toBe('Open amount changed from 500.00 to 300.00 since the earlier import; record the payment in Ironbooks.');
    // 500 + 300 + 150: the books still carry INV-7 at what was brought in.
    expect(r.reconciliation.ar.control).toBe('950.00');
    expect(r.reconciliation.ar.inBalance).toBe(true);
  });

  it('once the payment is recorded in Ironbooks the newer file has nothing left to say', async () => {
    const [inv7] = (await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).filter((i) => i.memo?.includes('#INV-7 '));
    await receivePayment(ctx, {
      customerId: inv7.customerId,
      date: new Date('2026-02-01T00:00:00Z'),
      method: 'check',
      amount: '200.00',
      applications: [{ invoiceId: inv7.id, amountApplied: '200.00' }],
    });
    const p = await previewOpenItems(ctx, { file: file(FEB) });
    expect(p.changed).toEqual([]);
    expect(p.items.map((i) => i.exists)).toEqual([true, true, true]);
    const r = await importOpenItems(ctx, { file: file(FEB), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([0, 3]);
  });

  it('a document brought in by an earlier version is recognised: same amount by its old tag, another amount by its number and date', async () => {
    const co = await newCompany('Earlier version');
    const customer = await createCustomer(co, { displayName: 'Legacy Co' });
    // What 1.8.12 wrote: the tag is a hash of side, kind, name, number, date AND the open amount.
    const oldTag = `qbopen:${createHash('sha256').update(['ar', 'invoice', 'legacy co', 'L-1', '2026-01-10', '500.00'].join('|')).digest('hex').slice(0, 16)}`;
    const desc = 'Open balance from QuickBooks: Invoice #L-1 dated 2026-01-10';
    await createInvoice(co, {
      refNumber: 'L-1',
      allowDuplicateNumber: true,
      customerId: customer.id,
      date: new Date('2026-01-10T00:00:00Z'),
      memo: `${desc} (terms Net 30) [${oldTag}]`,
      lines: [{ accountId: (await acct(co, '3000')).id, description: desc, quantity: 1, rate: '500.00', taxable: false }],
    });
    const row = (amount: string) =>
      openInvoices(['Legacy Co,,,,,,,,', `,,Invoice,01/10/2026,L-1,Net 30,02/09/2026,,${amount}`, `Total Legacy Co,,,,,,,,${amount}`]);

    const same = await importOpenItems(co, { file: file(row('500.00')), alreadyInGl: false });
    expect([same.invoices, same.skipped]).toEqual([0, 1]);
    expect(same.issues[0].message).toBe('Already brought in by an earlier import.');

    const newer = await importOpenItems(co, { file: file(row('300.00')), alreadyInGl: false });
    expect([newer.invoices, newer.skipped]).toEqual([0, 1]);
    expect(await co.db.select().from(invoices).where(eq(invoices.companyId, co.companyId))).toHaveLength(1);
    const p = await previewOpenItems(co, { file: file(row('300.00')) });
    expect(p.changed).toEqual(['L-1: open amount changed from 500.00 to 300.00 since the earlier import; record the payment in Ironbooks']);
  });

  it('two documents of one file with the same number and date are still both brought in, once', async () => {
    const co = await newCompany('Same number twice');
    // QuickBooks allows a number to be used twice; the amounts differ, so before this change the
    // two had different tags. They still must not be taken for one document.
    const csv = openInvoices([
      'Acme,,,,,,,,',
      ',,Invoice,01/05/2026,D-5,,,,100.00',
      ',,Invoice,01/05/2026,D-5,,,,240.00',
      'Total Acme,,,,,,,,340.00',
    ]);
    const first = await importOpenItems(co, { file: file(csv), alreadyInGl: false });
    expect([first.invoices, first.skipped]).toEqual([2, 0]);
    expect(first.reconciliation.ar.control).toBe('340.00');
    const again = await importOpenItems(co, { file: file(csv), alreadyInGl: false });
    expect([again.invoices, again.skipped]).toEqual([0, 2]);
    expect(again.issues.every((i) => i.message === 'Already brought in by an earlier import.')).toBe(true);
  });

  it('rows without a number keep their own count: two alike are both brought in, once', async () => {
    const co = await newCompany('No numbers');
    const csv = openInvoices([
      'Acme,,,,,,,,',
      ',,Statement Charge,01/05/2026,,,,,75.00',
      ',,Statement Charge,01/05/2026,,,,,75.00',
      ',,Statement Charge,01/05/2026,,,,,20.00',
      'Total Acme,,,,,,,,170.00',
    ]);
    const first = await importOpenItems(co, { file: file(csv), alreadyInGl: false });
    expect(first.invoices).toBe(3);
    const again = await importOpenItems(co, { file: file(csv), alreadyInGl: false });
    expect([again.invoices, again.skipped]).toEqual([0, 3]);
    const p = await previewOpenItems(co, { file: file(csv) });
    expect(p.items.map((i) => i.exists)).toEqual([true, true, true]);
    // A newer export in which one of the two is gone and the third is partly paid. (Round 2: this
    // used to expect the 5.00 row to be new; it is the 20.00 charge, partly paid, and creating
    // it would count that charge twice.)
    const later = openInvoices(['Acme,,,,,,,,', ',,Statement Charge,01/05/2026,,,,,75.00', ',,Statement Charge,01/05/2026,,,,,5.00', 'Total Acme,,,,,,,,80.00']);
    const newer = await previewOpenItems(co, { file: file(later) });
    expect(newer.items.map((i) => [i.exists, i.changedFrom ?? null])).toEqual([
      [true, null],
      [true, '20.00'],
    ]);
    expect(newer.changed).toEqual([
      'Statement Charge of Acme dated 2026-01-05: open amount changed from 20.00 to 5.00 since the earlier import; record the payment in Ironbooks',
    ]);
    const r = await importOpenItems(co, { file: file(later), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([0, 2]);
    expect(await co.db.select().from(invoices).where(eq(invoices.companyId, co.companyId))).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// Item 7: names that start with "Total"
// ---------------------------------------------------------------------------

describe('item 7: a customer, vendor or job named "Total …" is a group', () => {
  const TOTAL_WINE = unpaidBills([
    'Supply Co,,,,,,',
    ',Bill,12/05/2025,B-77,01/04/2026,,900.00',
    'Total Supply Co,,,,,,900.00',
    'Total Wine & More,,,,,,',
    ',Bill,12/06/2025,TW-1,01/05/2026,,250.00',
    ',Bill,12/09/2025,TW-2,01/08/2026,,125.00',
    'Total Total Wine & More,,,,,,375.00',
    'Zeta Parts,,,,,,',
    ',Bill,12/10/2025,Z-1,01/09/2026,,40.00',
    'Total Zeta Parts,,,,,,40.00',
    'TOTAL,,,,,,"1,315.00"',
  ]);

  it('the bills of vendor "Total Wine & More" are read under its name', () => {
    const parsed = parseOpenItemsGrid(readCsv(TOTAL_WINE));
    expect(parsed.items.map((i) => [i.name, i.number, i.openBalance])).toEqual([
      ['Supply Co', 'B-77', '900.00'],
      ['Total Wine & More', 'TW-1', '250.00'],
      ['Total Wine & More', 'TW-2', '125.00'],
      ['Zeta Parts', 'Z-1', '40.00'],
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it('and they import as bills of that vendor', async () => {
    const ctx = await newCompany('Total Wine');
    const r = await importOpenItems(ctx, { file: file(TOTAL_WINE), alreadyInGl: false });
    expect([r.bills, r.skipped]).toEqual([4, 0]);
    const [wine] = await ctx.db.select().from(vendors).where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.displayName, 'Total Wine & More')));
    const theirs = await ctx.db.select().from(bills).where(and(eq(bills.companyId, ctx.companyId), eq(bills.vendorId, wine.id)));
    expect(theirs.map((b) => b.billNumber).sort()).toEqual(['TW-1', 'TW-2']);
    expect(r.reconciliation.ap.control).toBe('1315.00');
  });

  it('a job named "Total Remodel" stays under its customer, and the next job too', () => {
    const csv = openInvoices([
      'Acme,,,,,,,,',
      ',Total Remodel,,,,,,,',
      ',,Invoice,12/20/2025,1003,Net 15,01/04/2026,,300.00',
      ',Total Total Remodel,,,,,,,300.00',
      ',Kitchen,,,,,,,',
      ',,Invoice,12/21/2025,1004,,,,200.00',
      ',Total Kitchen,,,,,,,200.00',
      'Total Acme,,,,,,,,500.00',
      'Beta LLC,,,,,,,,',
      ',,Invoice,12/22/2025,1005,,,,50.00',
      'Total Beta LLC,,,,,,,,50.00',
      'TOTAL,,,,,,,,550.00',
    ]);
    const parsed = parseOpenItemsGrid(readCsv(csv));
    expect(parsed.items.map((i) => [i.name, i.number])).toEqual([
      ['Acme:Total Remodel', '1003'],
      ['Acme:Kitchen', '1004'],
      ['Beta LLC', '1005'],
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it('a subtotal row still closes its group when its name is not spelled like the heading', () => {
    const csv = openInvoices([
      'Acme Corp,,,,,,,,',
      ',,Invoice,12/20/2025,1003,,,,300.00',
      'Total Acme Corp.,,,,,,,,300.00',
      'Beta LLC,,,,,,,,',
      ',,Invoice,12/22/2025,1005,,,,50.00',
      'Total Beta LLC,,,,,,,,50.00',
      'Total,,,,,,,,350.00',
    ]);
    expect(parseOpenItemsGrid(readCsv(csv)).items.map((i) => i.name)).toEqual(['Acme Corp', 'Beta LLC']);
  });
});

// ---------------------------------------------------------------------------
// Item 8: the offset follows the account the documents post to
// ---------------------------------------------------------------------------

describe('item 8: the imported balance stays on the account the General Ledger import left it on', () => {
  it('A/R kept on "11000 A/R - Trade" stays there; nothing moves to 1200', async () => {
    const ctx = await newCompany('AR Trade');
    await createAccount(ctx, { code: '11000', name: 'A/R - Trade', type: 'asset', subtype: 'accounts_receivable' });
    await glOpening(ctx, [{ code: '11000', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    const p = await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) });
    expect(p.controlAccount?.code).toBe('11000');

    const r = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect([r.invoices, r.credits]).toEqual([3, 1]);
    expect(await ledger(ctx, '11000')).toBe('1800.00');
    expect(await ledger(ctx, '1200')).toBe('0.00');
    expect(r.reconciliation.ar.control).toBe('1800.00');
    expect(r.reconciliation.ar.aging).toBe('1800.00');
    expect(r.reconciliation.ar.inBalance).toBe(true);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('A/P kept on "20000 A/P - Trade" stays there; nothing moves to 2000', async () => {
    const ctx = await newCompany('AP Trade');
    await createAccount(ctx, { code: '20000', name: 'A/P - Trade', type: 'liability', subtype: 'accounts_payable' });
    await glOpening(ctx, [{ code: '3000', debit: '800.00' }, { code: '20000', credit: '800.00' }]);
    const r = await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect([r.bills, r.credits]).toEqual([1, 1]);
    expect(await ledger(ctx, '20000')).toBe('-800.00');
    expect(await ledger(ctx, '2000')).toBe('0.00');
    expect(r.reconciliation.ap.control).toBe('800.00');
    expect(r.reconciliation.ap.inBalance).toBe(true);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
  });
});

// ---------------------------------------------------------------------------
// Item 9: voiding an imported document
// ---------------------------------------------------------------------------

describe('item 9: voiding an imported document voids its offset entry', () => {
  const offsetsOf = async (ctx: ServiceContext) =>
    (await ctx.db.select().from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).filter((e) => e.sourceRef?.startsWith('qbopen-offset:'));

  it('invoice: A/R and clearing go back to where they were, and the invoice can be imported again', async () => {
    const ctx = await newCompany('Void invoice');
    await glOpening(ctx, [{ code: '1200', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    const inv = (await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).find((i) => i.memo?.includes('#1001 '))!;
    const tag = /\[(qbopen:[0-9a-f]{16})\]/.exec(inv.memo!)![1];

    await voidInvoice(ctx, inv.id);
    const offsets = await offsetsOf(ctx);
    expect(offsets.find((e) => e.sourceRef === `qbopen-offset:${tag}`)?.status).toBe('void');
    expect(offsets.filter((e) => e.status === 'posted')).toHaveLength(3);
    // The ledger holds the 1,800.00 again; 1,000.00 of it has no document, as before the import.
    let rec = await arApReconciliation(ctx);
    expect([rec.ar.control, rec.ar.aging]).toEqual(['1800.00', '800.00']);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');

    const again = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect([again.invoices, again.credits, again.skipped]).toEqual([1, 0, 3]);
    rec = again.reconciliation;
    expect([rec.ar.control, rec.ar.aging, rec.ar.inBalance]).toEqual(['1800.00', '1800.00', true]);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('credit memo, bill and vendor credit: each takes its own offset with it', async () => {
    const ctx = await newCompany('Void the others');
    await glOpening(ctx, [{ code: '1200', debit: '1800.00' }, { code: '3000', credit: '1000.00' }, { code: '2000', credit: '800.00' }]);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect((await offsetsOf(ctx)).filter((e) => e.status === 'posted')).toHaveLength(6);

    const [cm] = await ctx.db.select().from(creditMemos).where(eq(creditMemos.companyId, ctx.companyId));
    await voidCreditMemo(ctx, cm.id);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    expect(await ledger(ctx, '1200')).toBe('1800.00');

    const [bill] = await ctx.db.select().from(bills).where(eq(bills.companyId, ctx.companyId));
    await voidBill(ctx, bill.id);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    expect(await ledger(ctx, '2000')).toBe('-800.00');

    const [vc] = await ctx.db.select().from(vendorCredits).where(eq(vendorCredits.companyId, ctx.companyId));
    await voidVendorCredit(ctx, vc.id);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    expect(await ledger(ctx, '2000')).toBe('-800.00');

    expect((await offsetsOf(ctx)).filter((e) => e.status === 'posted')).toHaveLength(3);
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('a document from an IIF file ([qbdoc:…] tag): its offset is voided with it', async () => {
    const ctx = await newCompany('Void IIF invoice');
    await glOpening(ctx, [{ code: '1200', debit: '400.00' }, { code: '3000', credit: '400.00' }]);
    const t = (...c: string[]) => c.join('\t');
    const iif = [
      t('!TRNS', 'TRNSID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'DUEDATE', 'PAID'),
      t('!SPL', 'SPLID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'INVITEM', 'QNTY', 'PRICE'),
      t('!ENDTRNS'),
      t('TRNS', '', 'INVOICE', '12/15/2025', 'Accounts Receivable', 'Zed Co', '400.00', '2001', 'Design work', '1/14/2026', 'N'),
      t('SPL', '', 'INVOICE', '12/15/2025', 'Sales Income', '', '-400.00', '2001', 'Design', 'Design', '-4', '100'),
      t('ENDTRNS'),
    ].join('\r\n');
    const counts = await importIIF(ctx, iif, { openItems: { asDocuments: true, alreadyInGl: true } });
    expect(counts.openItems).toMatchObject({ invoices: 1 });
    expect(await ledger(ctx, '1200')).toBe('400.00');
    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(inv.memo).toMatch(/\[qbdoc:[0-9a-f]{16}\]/);

    await voidInvoice(ctx, inv.id);
    expect((await offsetsOf(ctx)).map((e) => e.status)).toEqual(['void']);
    expect(await ledger(ctx, '1200')).toBe('400.00');
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
  });

  it('voiding a document the import did not create touches no offset entry', async () => {
    const ctx = await newCompany('Void an ordinary invoice');
    await glOpening(ctx, [{ code: '1200', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    const customer = await createCustomer(ctx, { displayName: 'Walk-in' });
    const own = await createInvoice(ctx, {
      customerId: customer.id,
      date: new Date('2026-01-15T00:00:00Z'),
      memo: 'Typed by hand',
      lines: [{ accountId: (await acct(ctx, '4000')).id, description: 'Work', quantity: 1, rate: '1000.00', taxable: false }],
    });
    await voidInvoice(ctx, own.id);
    expect((await offsetsOf(ctx)).filter((e) => e.status === 'posted')).toHaveLength(4);
    expect((await arApReconciliation(ctx)).ar.inBalance).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Item 10: an A/R account numbered 1250
// ---------------------------------------------------------------------------

describe('item 10: Accounts Receivable numbered 1250 is part of A/R', () => {
  it('a chart whose A/R account is 1250 reconciles and takes the open invoices', async () => {
    const ctx = await newCompany('AR is 1250');
    // A chart converted from QuickBooks: Retainage Receivable is gone and A/R carries 1250.
    await ctx.db.execute(sql`UPDATE accounts SET code = '12509' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    await ctx.db.execute(sql`UPDATE accounts SET code = '1250' WHERE company_id = ${ctx.companyId} AND code = '1200'`);
    expect((await acct(ctx, '1250')).subtype).toBe('accounts_receivable');
    await glOpening(ctx, [{ code: '1250', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);

    expect((await arApReconciliation(ctx)).ar.control).toBe('1800.00');
    const p = await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) });
    expect(p.controlAccount).toMatchObject({ code: '1250', balance: '1800.00' });

    const r = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect([r.invoices, r.credits]).toEqual([3, 1]);
    expect([r.reconciliation.ar.control, r.reconciliation.ar.aging, r.reconciliation.ar.inBalance]).toEqual(['1800.00', '1800.00', true]);
    expect(await ledger(ctx, '1250')).toBe('1800.00');
  });

  it('Retainage Receivable still kept as an A/R-type account (an older file) stays out of it', async () => {
    const ctx = await newCompany('Old retainage');
    await ctx.db.execute(sql`UPDATE accounts SET subtype = 'accounts_receivable' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    expect((await acct(ctx, '1250')).name).toMatch(/retainage/i);
    await glOpening(ctx, [{ code: '1200', debit: '500.00' }, { code: '1250', debit: '70.00' }, { code: '3000', credit: '570.00' }]);
    const rec = await arApReconciliation(ctx);
    expect(rec.ar.control).toBe('500.00');
    expect(rec.ar.accounts.map((a) => a.code)).toEqual(['1200']);
  });
});

// ---------------------------------------------------------------------------
// Round 2: review findings
// ---------------------------------------------------------------------------

describe('item 6, rows without a number: a partly paid bill is not brought in a second time', () => {
  const bills12 = (amounts: string[]) =>
    unpaidBills(['Supply Co,,,,,,', ...amounts.map((a) => `,Bill,12/05/2025,,01/04/2026,,${a}`), 'Total Supply Co,,,,,,0.00']);
  const billCount = async (ctx: ServiceContext) => (await ctx.db.select().from(bills).where(eq(bills.companyId, ctx.companyId))).length;

  it('one bill without a number, 900.00 then 400.00 in a newer export: listed as changed, A/P stays 900.00', async () => {
    const ctx = await newCompany('Bill without a number');
    const first = await importOpenItems(ctx, { file: file(bills12(['900.00'])), alreadyInGl: false });
    expect(first.bills).toBe(1);

    const p = await previewOpenItems(ctx, { file: file(bills12(['400.00'])) });
    expect(p.items.map((i) => [i.exists, i.changedFrom ?? null])).toEqual([[true, '900.00']]);
    expect(p.changed).toEqual([
      'Bill of Supply Co dated 2025-12-05: open amount changed from 900.00 to 400.00 since the earlier import; record the payment in Ironbooks',
    ]);
    const r = await importOpenItems(ctx, { file: file(bills12(['400.00'])), alreadyInGl: false });
    expect([r.bills, r.skipped]).toEqual([0, 1]);
    expect(await billCount(ctx)).toBe(1);
    expect(r.reconciliation.ap.control).toBe('900.00');
  });

  it('two bills of one vendor and day (900.00 and 300.00): the unchanged one is already in, the other is the changed one', async () => {
    const ctx = await newCompany('Two bills without a number');
    const first = await importOpenItems(ctx, { file: file(bills12(['900.00', '300.00'])), alreadyInGl: false });
    expect(first.bills).toBe(2);

    // Newer export: the 900.00 bill is down to 400.00, the 300.00 one is as it was.
    const p = await previewOpenItems(ctx, { file: file(bills12(['400.00', '300.00'])) });
    expect(p.items.map((i) => [i.openBalance, i.exists, i.changedFrom ?? null])).toEqual([
      ['400.00', true, '900.00'],
      ['300.00', true, null],
    ]);
    const r = await importOpenItems(ctx, { file: file(bills12(['400.00', '300.00'])), alreadyInGl: false });
    expect([r.bills, r.skipped]).toEqual([0, 2]);
    expect(await billCount(ctx)).toBe(2);

    // Another export with both as they were and a third bill: only the third is new.
    const third = bills12(['900.00', '300.00', '150.00']);
    expect((await previewOpenItems(ctx, { file: file(third) })).items.map((i) => i.exists)).toEqual([true, true, false]);
    const more = await importOpenItems(ctx, { file: file(third), alreadyInGl: false });
    expect([more.bills, more.skipped]).toEqual([1, 2]);
    expect(await billCount(ctx)).toBe(3);

    // The same file again: nothing.
    const again = await importOpenItems(ctx, { file: file(third), alreadyInGl: false });
    expect([again.bills, again.skipped]).toEqual([0, 3]);
    expect(again.issues.every((i) => i.message === 'Already brought in by an earlier import.')).toBe(true);
    expect(again.reconciliation.ap.control).toBe('1350.00');
  });

  it('balances typed in by hand are not a report: a second balance without a number for the same name and day is a second document, as before', async () => {
    const ctx = await newCompany('Typed without a number');
    const typed = (openBalance: string) => ({ side: 'ar' as const, alreadyInGl: false, items: [{ kind: 'invoice' as const, name: 'Acme', date: '2025-12-31', openBalance }] });
    expect((await importOpenItems(ctx, typed('500.00'))).invoices).toBe(1);
    expect((await importOpenItems(ctx, typed('500.00'))).invoices).toBe(0);
    const second = await importOpenItems(ctx, typed('200.00'));
    expect([second.invoices, second.skipped]).toEqual([1, 0]);
    expect((await arApReconciliation(ctx)).ar.control).toBe('700.00');
  });
});

describe('item 6: two documents with one number and date are told apart by amount, not by their place in the file', () => {
  const d5 = (amounts: string[]) => openInvoices(['Acme,,,,,,,,', ...amounts.map((a) => `,,Invoice,01/05/2026,D-5,,,,${a}`), 'Total Acme,,,,,,,,0.00']);
  const start = async (name: string) => {
    const ctx = await newCompany(name);
    const first = await importOpenItems(ctx, { file: file(d5(['100.00', '240.00'])), alreadyInGl: false });
    expect(first.invoices).toBe(2);
    return ctx;
  };

  it('a newer export with only the 240.00 one: it is already in, unchanged (not "changed from 100.00")', async () => {
    const ctx = await start('Same number, one left');
    const p = await previewOpenItems(ctx, { file: file(d5(['240.00'])) });
    expect(p.items.map((i) => [i.exists, i.changedFrom ?? null])).toEqual([[true, null]]);
    const r = await importOpenItems(ctx, { file: file(d5(['240.00'])), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([0, 1]);
    expect(r.issues.map((i) => i.message)).toEqual(['Already brought in by an earlier import.']);
  });

  it('the two in the other order are both already in', async () => {
    const ctx = await start('Same number, other order');
    const p = await previewOpenItems(ctx, { file: file(d5(['240.00', '100.00'])) });
    expect(p.items.map((i) => [i.exists, i.changedFrom ?? null])).toEqual([
      [true, null],
      [true, null],
    ]);
  });

  it('a third one with the same number is new and is created, whatever its place in the file', async () => {
    const ctx = await start('Same number, a third');
    const csv = d5(['60.00', '240.00', '100.00']);
    expect((await previewOpenItems(ctx, { file: file(csv) })).items.map((i) => i.exists)).toEqual([false, true, true]);
    const r = await importOpenItems(ctx, { file: file(csv), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([1, 2]);
    expect(r.reconciliation.ar.control).toBe('400.00');
    const again = await importOpenItems(ctx, { file: file(csv), alreadyInGl: false });
    expect([again.invoices, again.skipped]).toEqual([0, 3]);
  });

  it('100.00 and 60.00 in a newer export: the 100.00 one is already in; the 60.00 row stands where the 240.00 one stood, so it is that invoice at another amount', async () => {
    // A report cannot say whether the 240.00 invoice was paid down to 60.00 or paid off and a
    // third D-5 written the same day. The first is what a newer export usually means, and
    // creating a 60.00 invoice beside the 240.00 one would count it twice: the person is told.
    const ctx = await start('Same number, one moved');
    const p = await previewOpenItems(ctx, { file: file(d5(['100.00', '60.00'])) });
    expect(p.items.map((i) => [i.exists, i.changedFrom ?? null])).toEqual([
      [true, null],
      [true, '240.00'],
    ]);
    expect(p.changed).toEqual(['D-5: open amount changed from 240.00 to 60.00 since the earlier import; record the payment in Ironbooks']);
    const r = await importOpenItems(ctx, { file: file(d5(['100.00', '60.00'])), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([0, 2]);
  });
});

describe('item 6: the "changed" line quotes what Ironbooks has open now', () => {
  const inv7 = (amount: string) => openInvoices(['Acme,,,,,,,,', `,,Invoice,01/05/2026,INV-7,Net 30,02/04/2026,,${amount}`, `Total Acme,,,,,,,,${amount}`]);
  const pay = async (ctx: ServiceContext, amount: string) => {
    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    await receivePayment(ctx, { customerId: inv.customerId, date: new Date('2026-02-01T00:00:00Z'), method: 'check', amount, applications: [{ invoiceId: inv.id, amountApplied: amount }] });
  };

  it('paid in full in Ironbooks while QuickBooks still shows 300.00', async () => {
    const ctx = await newCompany('Changed, paid in full');
    await importOpenItems(ctx, { file: file(inv7('500.00')), alreadyInGl: false });
    await pay(ctx, '500.00');
    const p = await previewOpenItems(ctx, { file: file(inv7('300.00')) });
    expect(p.changed).toEqual([
      'INV-7: Ironbooks has 0.00 open on it (brought in at 500.00) and QuickBooks shows 300.00; check the payments recorded on it in Ironbooks',
    ]);
    const r = await importOpenItems(ctx, { file: file(inv7('300.00')), alreadyInGl: false });
    expect([r.invoices, r.skipped]).toEqual([0, 1]);
    expect(r.issues[0].message).toBe(
      'Ironbooks has 0.00 open on it (brought in at 500.00) and QuickBooks shows 300.00; check the payments recorded on it in Ironbooks.',
    );
  });

  it('partly paid in Ironbooks, paid further in QuickBooks', async () => {
    const ctx = await newCompany('Changed, partly paid');
    await importOpenItems(ctx, { file: file(inv7('500.00')), alreadyInGl: false });
    await pay(ctx, '100.00');
    const p = await previewOpenItems(ctx, { file: file(inv7('300.00')) });
    expect(p.changed).toEqual([
      'INV-7: Ironbooks has 400.00 open on it (brought in at 500.00) and QuickBooks shows 300.00; record the rest of the payment in Ironbooks',
    ]);
  });
});

describe('item 9: a memo copied with its tag does not take the imported document\'s offset with it', () => {
  const postedOffsets = async (ctx: ServiceContext) =>
    (await ctx.db.select().from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).filter(
      (e) => e.sourceRef?.startsWith('qbopen-offset:') && e.status === 'posted',
    );

  it('voiding an ordinary invoice that carries the memo of an imported one leaves the offset alone', async () => {
    const ctx = await newCompany('Copied memo');
    await glOpening(ctx, [{ code: '1200', debit: '1000.00' }, { code: '3000', credit: '1000.00' }]);
    const one = openInvoices(['Acme,,,,,,,,', ',,Invoice,11/15/2025,1001,Net 30,12/15/2025,,"1,000.00"', 'Total Acme,,,,,,,,"1,000.00"']);
    await importOpenItems(ctx, { file: file(one), alreadyInGl: true });
    const [imported] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(imported.memo).toMatch(/\[qbopen:[0-9a-f]{16}\]/);

    // What Memorize, Batch Enter or a paste does: a new invoice with the same memo, tag included.
    const copy = await createInvoice(ctx, {
      customerId: imported.customerId,
      date: new Date('2026-02-01T00:00:00Z'),
      memo: imported.memo,
      lines: [{ accountId: (await acct(ctx, '4000')).id, description: 'Work', quantity: 1, rate: '250.00', taxable: false }],
    });
    await voidInvoice(ctx, copy.id);

    expect(await postedOffsets(ctx)).toHaveLength(1);
    const rec = await arApReconciliation(ctx);
    expect([rec.ar.control, rec.ar.aging, rec.ar.inBalance]).toEqual(['1000.00', '1000.00', true]);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');

    // The imported invoice itself still takes its offset with it.
    await voidInvoice(ctx, imported.id);
    expect(await postedOffsets(ctx)).toHaveLength(0);
    expect(await ledger(ctx, '1200')).toBe('1000.00');
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
  });

  it('an offset for less than the document (allowOverGl) is still voided with it', async () => {
    const ctx = await newCompany('Void a capped offset');
    await glOpening(ctx, [{ code: '1200', debit: '600.00' }, { code: '3000', credit: '600.00' }]);
    const r = await importOpenItems(ctx, {
      side: 'ar',
      alreadyInGl: true,
      allowOverGl: true,
      items: [{ kind: 'invoice', name: 'Acme', date: '2025-12-15', number: 'C-1', openBalance: '1000.00' }],
    });
    expect(r.overGl).toBe('400.00');
    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    await voidInvoice(ctx, inv.id);
    expect(await postedOffsets(ctx)).toHaveLength(0);
    expect(await ledger(ctx, '1200')).toBe('600.00');
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
  });
});

describe('item 8: the person is told when the balance is not in the account documents post to', () => {
  it('A/P in "20000 A/P - Trade": the preview and the result point to System Accounts, and choosing the account there settles it', async () => {
    const ctx = await newCompany('AP note');
    const trade = await createAccount(ctx, { code: '20000', name: 'A/P - Trade', type: 'liability', subtype: 'accounts_payable' });
    await glOpening(ctx, [{ code: '3000', debit: '800.00' }, { code: '20000', credit: '800.00' }]);
    const own = `2000 ${(await acct(ctx, '2000')).name}`;
    const note =
      `Bills post to ${own}, and the balance brought over from QuickBooks stays in 20000 A/P - Trade. ` +
      'To keep your payables in one account, choose 20000 A/P - Trade for Accounts Payable under Setup > System Accounts before you enter or pay any bills.';
    expect((await previewOpenItems(ctx, { file: file(UNPAID_BILLS_CSV) })).heldElsewhere).toBe(note);

    const r = await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect(r.issues.filter((i) => i.name === 'Accounts Payable')).toEqual([{ entity: 'bill', name: 'Accounts Payable', reason: 'note', message: note }]);

    // What the note tells the person to do is accepted after the import, and then nothing is left to say.
    await setAccountRole(ctx, 'accounts_payable', trade.id);
    expect((await previewOpenItems(ctx, { file: file(UNPAID_BILLS_CSV) })).heldElsewhere).toBeNull();
    expect((await arApReconciliation(ctx)).ap.inBalance).toBe(true);
  });

  it('A/R in "11000 A/R - Trade": the preview and the result point to System Accounts, and choosing the account there settles it', async () => {
    // Gap F04-05: Accounts Receivable is a role under System Accounts, so A/R gets the advice A/P gets.
    const ctx = await newCompany('AR note');
    const trade = await createAccount(ctx, { code: '11000', name: 'A/R - Trade', type: 'asset', subtype: 'accounts_receivable' });
    await glOpening(ctx, [{ code: '11000', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    const own = `1200 ${(await acct(ctx, '1200')).name}`;
    const note =
      `Invoices post to ${own}, and the balance brought over from QuickBooks stays in 11000 A/R - Trade. ` +
      'To keep your receivables in one account, choose 11000 A/R - Trade for Accounts Receivable under Setup > System Accounts before you enter any invoices or receive any payments.';
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toBe(note);
    const r = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect(r.issues.filter((i) => i.reason === 'note').map((i) => [i.name, i.message])).toEqual([['Accounts Receivable', note]]);

    // What the note tells the person to do is accepted after the import, and then nothing is left
    // to say: a payment on an imported invoice comes off the account that holds its balance.
    await setAccountRole(ctx, 'accounts_receivable', trade.id);
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toBeNull();
    const inv = (await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).find((i) => i.balanceDue === '1000.00')!;
    await receivePayment(ctx, {
      customerId: inv.customerId,
      date: new Date('2026-01-12T00:00:00Z'),
      method: 'check',
      amount: '400.00',
      depositAccountId: (await acct(ctx, '1050')).id,
      applications: [{ invoiceId: inv.id, amountApplied: '400.00' }],
    });
    expect(await ledger(ctx, '11000')).toBe('1400.00');
    expect(await ledger(ctx, '1200')).toBe('0.00');
    expect((await arApReconciliation(ctx)).ar).toMatchObject({ control: '1400.00', aging: '1400.00', inBalance: true });
  });

  it('nothing is said when the balance is in the account documents post to, or without a General Ledger import', async () => {
    const usual = await newCompany('No note');
    await glOpening(usual, [{ code: '1200', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    expect((await previewOpenItems(usual, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toBeNull();
    const r = await importOpenItems(usual, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect(r.issues).toEqual([]);

    // A fresh start (not "already in my General Ledger"): the documents are the balance.
    const fresh = await newCompany('No note, fresh start');
    await createAccount(fresh, { code: '11000', name: 'A/R - Trade', type: 'asset', subtype: 'accounts_receivable' });
    await glOpening(fresh, [{ code: '11000', debit: '50.00' }, { code: '3000', credit: '50.00' }]);
    const f = await importOpenItems(fresh, { file: file(OPEN_INVOICES_CSV), alreadyInGl: false });
    expect(f.issues).toEqual([]);
  });
});

describe('item 18 (package E) and open documents: a day-first IIF file does not bring a document in twice', () => {
  const invoice = (date: string, num: string, amount: string, dateAsWritten?: string): IIFTransaction => ({
    type: 'INVOICE',
    date,
    dateAsWritten,
    num,
    name: 'Day First Co',
    lines: [
      { accnt: 'Accounts Receivable', amount, name: 'Day First Co' },
      { accnt: 'Sales', amount: `-${amount}` },
    ],
  });

  it('invoice 601 brought in when "05/02/2024" was read month-first is found again; 602 comes in dated 14 February', async () => {
    const ctx = await newCompany('Day-first IIF');
    // What 1.8.12 left behind: it read 05/02/2024 as May 2 and refused 14/02/2024 (month 14).
    const before = await importOpenItemsFromIif(ctx, [invoice('05/02/2024', '601', '400.00')], { alreadyInGl: false });
    expect(before.invoices).toBe(1);

    // The same file as it is read now: found to be day-first, dates rewritten, the original kept.
    const now = await importOpenItemsFromIif(
      ctx,
      [invoice('2024-02-05', '601', '400.00', '05/02/2024'), invoice('2024-02-14', '602', '150.00', '14/02/2024')],
      { alreadyInGl: false },
    );
    expect([now.invoices, now.skipped]).toEqual([1, 1]);
    // 601 keeps the date it was brought in with; the person is told, nothing is re-dated for them.
    const dateNote = 'It is dated 2024-05-02 in Ironbooks, but this file writes the day before the month and means 2024-02-05. Correct its date in Ironbooks.';
    expect(now.issues.filter((i) => i.reason === 'note').map((i) => [i.name, i.message])).toEqual([['INVOICE #601', dateNote]]);
    const all = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(all.map((i) => [i.memo?.includes('#601 ') ? '601' : '602', i.date.toISOString().slice(0, 10), i.total]).sort()).toEqual([
      ['601', '2024-05-02', '400.00'],
      ['602', '2024-02-14', '150.00'],
    ]);
    expect((await arApReconciliation(ctx)).ar.control).toBe('550.00');

    // And again: nothing.
    const again = await importOpenItemsFromIif(
      ctx,
      [invoice('2024-02-05', '601', '400.00', '05/02/2024'), invoice('2024-02-14', '602', '150.00', '14/02/2024')],
      { alreadyInGl: false },
    );
    expect([again.invoices, again.skipped]).toEqual([0, 2]);
    expect(again.issues.filter((i) => i.reason === 'note')).toHaveLength(1);

    // Once the person has corrected the date, there is nothing left to say, and 601 is still found.
    const inv601 = all.find((i) => i.memo?.includes('#601 '))!;
    const [obe] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, 'Opening Balance Equity')));
    await updateInvoice(ctx, inv601.id, {
      refNumber: '601',
      allowDuplicateNumber: true,
      customerId: inv601.customerId,
      date: new Date('2024-02-05T00:00:00Z'),
      memo: inv601.memo,
      lines: [{ accountId: obe.id, description: 'Open balance', quantity: 1, rate: '400.00', taxable: false }],
    });
    const corrected = await importOpenItemsFromIif(
      ctx,
      [invoice('2024-02-05', '601', '400.00', '05/02/2024'), invoice('2024-02-14', '602', '150.00', '14/02/2024')],
      { alreadyInGl: false },
    );
    expect([corrected.invoices, corrected.skipped]).toEqual([0, 2]);
    expect(corrected.issues.filter((i) => i.reason === 'note')).toEqual([]);
  });

  it('a day-first file brought in for the first time is dated day-first', async () => {
    const ctx = await newCompany('Day-first IIF, first time');
    const r = await importOpenItemsFromIif(ctx, [invoice('2024-02-05', '601', '400.00', '05/02/2024')], { alreadyInGl: false });
    expect(r.invoices).toBe(1);
    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(inv.date.toISOString().slice(0, 10)).toBe('2024-02-05');
  });
});

describe('Phase 6: a report file that did not arrive whole is refused', () => {
  it('text that is not base64 is refused in plain words instead of being read as some other file', async () => {
    const ctx = await newCompany('Damaged upload');
    const damaged = { name: 'open-invoices.csv', data: `${b64(OPEN_INVOICES_CSV).slice(0, 40)}<html>502 Bad Gateway</html>` };
    await expect(previewOpenItems(ctx, { file: damaged })).rejects.toMatchObject({ code: 'VALIDATION', message: 'The file did not arrive whole. Choose it again.' });
    await expect(importOpenItems(ctx, { file: damaged, alreadyInGl: false })).rejects.toMatchObject({ message: 'The file did not arrive whole. Choose it again.' });
  });

  it('a whole file still reads: with a data: prefix, with line breaks, without padding', async () => {
    const ctx = await newCompany('Whole upload');
    const data = b64(OPEN_INVOICES_CSV);
    for (const sent of [`data:text/csv;base64,${data}`, data.replace(/(.{76})/g, '$1\r\n'), data.replace(/=+$/, '')]) {
      expect((await previewOpenItems(ctx, { file: { name: 'open-invoices.csv', data: sent } })).items).toHaveLength(4);
    }
  });
});

// ---------------------------------------------------------------------------
// Round 3: second review
// ---------------------------------------------------------------------------

describe('item 9: the offset that goes with a voided document is the one written with it', () => {
  const INVOICE_1001 = openInvoices(['Acme,,,,,,,,', ',,Invoice,11/15/2025,1001,Net 30,12/15/2025,,"1,000.00"', 'Total Acme,,,,,,,,"1,000.00"']);
  const postedOffsets = async (ctx: ServiceContext) =>
    (await ctx.db.select().from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).filter(
      (e) => e.sourceRef?.startsWith('qbopen-offset:') && e.status === 'posted',
    );
  /** GL holds A/R 1,000.00; invoice 1001 for 1,000.00 dated 2025-11-15 is brought in against it. */
  const start = async (name: string) => {
    const ctx = await newCompany(name);
    await glOpening(ctx, [{ code: '1200', debit: '1000.00' }, { code: '3000', credit: '1000.00' }]);
    await importOpenItems(ctx, { file: file(INVOICE_1001), alreadyInGl: true });
    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    return { ctx, inv, clearing: (await acct(ctx, QB_CONVERSION_CLEARING.code)).id };
  };
  const backToTheStart = async (ctx: ServiceContext) => {
    expect(await postedOffsets(ctx)).toHaveLength(0);
    expect(await ledger(ctx, '1200')).toBe('1000.00');
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
    const again = await importOpenItems(ctx, { file: file(INVOICE_1001), alreadyInGl: true });
    expect([again.invoices, again.skipped]).toEqual([1, 0]);
    expect([again.reconciliation.ar.control, again.reconciliation.ar.aging, again.reconciliation.ar.inBalance]).toEqual(['1000.00', '1000.00', true]);
  };

  it('a document and its offset entry carry the same created_at, all four kinds, report and IIF; two documents never share one', async () => {
    const ctx = await newCompany('Written together');
    await glOpening(ctx, [{ code: '1200', debit: '2000.00' }, { code: '3000', credit: '900.00' }, { code: '2000', credit: '1100.00' }]);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    const txn = (type: string, num: string, amount: string): IIFTransaction => ({
      type,
      date: '12/20/2025',
      num,
      name: type.startsWith('BILL') ? 'Iif Vendor' : 'Iif Customer',
      lines: [{ accnt: 'Control', amount }, { accnt: 'Other', amount: amount.startsWith('-') ? amount.slice(1) : `-${amount}` }],
    });
    const iif = await importOpenItemsFromIif(
      ctx,
      [txn('INVOICE', '9001', '150.00'), txn('CREDIT MEMO', '9002', '-50.00'), txn('BILL', '9003', '-250.00'), txn('BILLCRED', '9004', '50.00')],
      { alreadyInGl: true },
    );
    expect([iif.invoices, iif.bills, iif.credits]).toEqual([1, 1, 2]);

    const stamps = async (table: 'invoices' | 'credit_memos' | 'bills' | 'vendor_credits') => {
      const res = await ctx.db.execute(sql`
        SELECT d.memo, d.created_at::text AS doc, e.created_at::text AS entry
          FROM ${sql.raw(table)} d
          LEFT JOIN journal_entries e
            ON e.company_id = d.company_id
           AND e.source_ref = 'qbopen-offset:' || substring(d.memo from '\\[(qb(?:open|doc):[0-9a-f]{16})\\]')
         WHERE d.company_id = ${ctx.companyId}::uuid`);
      return (res as unknown as { rows: Array<{ memo: string; doc: string; entry: string | null }> }).rows;
    };
    const seen = new Set<string>();
    const counts: Record<string, number> = {};
    for (const table of ['invoices', 'credit_memos', 'bills', 'vendor_credits'] as const) {
      const rows = await stamps(table);
      counts[table] = rows.length;
      for (const r of rows) {
        expect(r.entry, `${table}: ${r.memo}`).toBe(r.doc);
        expect(seen.has(r.doc), `${table}: a second document written at ${r.doc}`).toBe(false);
        seen.add(r.doc);
      }
      expect(rows.some((r) => r.memo.includes('[qbopen:')) && rows.some((r) => r.memo.includes('[qbdoc:'))).toBe(true);
    }
    expect(counts).toEqual({ invoices: 4, credit_memos: 2, bills: 2, vendor_credits: 2 });
  });

  it('amount lowered to 800.00, then void: the 1,000.00 offset goes with it and the invoice can be brought in again', async () => {
    const { ctx, inv, clearing } = await start('Edited amount, then void');
    await updateInvoice(ctx, inv.id, {
      refNumber: inv.refNumber,
      allowDuplicateNumber: true,
      customerId: inv.customerId,
      date: inv.date,
      memo: inv.memo,
      lines: [{ accountId: clearing, description: 'Open balance', quantity: 1, rate: '800.00', taxable: false }],
    });
    await voidInvoice(ctx, inv.id);
    await backToTheStart(ctx);
  });

  it('date moved to 2025-11-20, then void: the same', async () => {
    const { ctx, inv, clearing } = await start('Edited date, then void');
    await updateInvoice(ctx, inv.id, {
      refNumber: inv.refNumber,
      allowDuplicateNumber: true,
      customerId: inv.customerId,
      date: new Date('2025-11-20T00:00:00Z'),
      memo: inv.memo,
      lines: [{ accountId: clearing, description: 'Open balance', quantity: 1, rate: '1000.00', taxable: false }],
    });
    await voidInvoice(ctx, inv.id);
    await backToTheStart(ctx);
  });

  it('a bill edited and then voided takes its offset with it too', async () => {
    const ctx = await newCompany('Edited bill, then void');
    await glOpening(ctx, [{ code: '3000', debit: '800.00' }, { code: '2000', credit: '800.00' }]);
    await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    const [bill] = await ctx.db.select().from(bills).where(eq(bills.companyId, ctx.companyId));
    await updateBill(ctx, bill.id, {
      vendorId: bill.vendorId,
      billNumber: bill.billNumber,
      date: new Date('2025-12-09T00:00:00Z'),
      memo: bill.memo,
      lines: [{ accountId: (await acct(ctx, QB_CONVERSION_CLEARING.code)).id, description: 'Open balance', amount: '650.00' }],
    });
    await voidBill(ctx, bill.id);
    // Only the vendor credit of 100.00 and its offset are left: A/P as the General Ledger had it.
    expect(await postedOffsets(ctx)).toHaveLength(1);
    expect(await ledger(ctx, '2000')).toBe('-800.00');
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
  });

  it('a copy of the memo on an invoice of the same date for 1,500.00 leaves the 1,000.00 offset alone', async () => {
    const { ctx, inv } = await start('Copied memo, same date');
    const copy = await createInvoice(ctx, {
      customerId: inv.customerId,
      date: inv.date,
      memo: inv.memo,
      lines: [{ accountId: (await acct(ctx, '4000')).id, description: 'Work', quantity: 1, rate: '1500.00', taxable: false }],
    });
    await voidInvoice(ctx, copy.id);
    expect(await postedOffsets(ctx)).toHaveLength(1);
    const rec = await arApReconciliation(ctx);
    expect([rec.ar.control, rec.ar.aging, rec.ar.inBalance]).toEqual(['1000.00', '1000.00', true]);
    expect(await ledger(ctx, QB_CONVERSION_CLEARING.code)).toBe('0.00');
  });

  it('an exact copy (same memo, date and amount): whichever is voided first, the books tie; the offset goes with the last one', async () => {
    const { ctx, inv } = await start('Exact copy');
    const copy = await createInvoice(ctx, {
      customerId: inv.customerId,
      date: inv.date,
      memo: inv.memo,
      lines: [{ accountId: (await acct(ctx, '4000')).id, description: 'Work', quantity: 1, rate: '1000.00', taxable: false }],
    });
    await voidInvoice(ctx, inv.id);
    expect(await postedOffsets(ctx)).toHaveLength(1);
    let rec = await arApReconciliation(ctx);
    expect([rec.ar.control, rec.ar.aging, rec.ar.inBalance]).toEqual(['1000.00', '1000.00', true]);
    await voidInvoice(ctx, copy.id);
    expect(await postedOffsets(ctx)).toHaveLength(0);
    rec = await arApReconciliation(ctx);
    expect([rec.ar.control, rec.ar.aging]).toEqual(['1000.00', '0.00']);
  });
});

describe('item 8: the line about another account is given only when it is true and the advice would be taken', () => {
  it('A/P: the main balance in the account bills post to and 50.00 in a second account: nothing is said', async () => {
    const ctx = await newCompany('AP two accounts');
    await createAccount(ctx, { code: '20500', name: 'A/P - Subcontractors', type: 'liability', subtype: 'accounts_payable' });
    await glOpening(ctx, [{ code: '3000', debit: '850.00' }, { code: '2000', credit: '800.00' }, { code: '20500', credit: '50.00' }]);
    expect((await previewOpenItems(ctx, { file: file(UNPAID_BILLS_CSV) })).heldElsewhere).toBeNull();
    const r = await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect([r.bills, r.credits]).toEqual([1, 1]);
    expect(r.issues).toEqual([]);
  });

  it('A/R: the same shape, nothing is said', async () => {
    const ctx = await newCompany('AR two accounts');
    await createAccount(ctx, { code: '11500', name: 'A/R - Retail', type: 'asset', subtype: 'accounts_receivable' });
    await glOpening(ctx, [{ code: '1200', debit: '1800.00' }, { code: '11500', debit: '50.00' }, { code: '3000', credit: '1850.00' }]);
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toBeNull();
    const r = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect(r.issues).toEqual([]);
  });

  it('A/P in two other accounts: the fact is stated, without advice no setting can carry out', async () => {
    const ctx = await newCompany('AP in two others');
    await createAccount(ctx, { code: '20000', name: 'A/P - Trade', type: 'liability', subtype: 'accounts_payable' });
    await createAccount(ctx, { code: '20500', name: 'A/P - Subcontractors', type: 'liability', subtype: 'accounts_payable' });
    await glOpening(ctx, [{ code: '3000', debit: '800.00' }, { code: '20000', credit: '500.00' }, { code: '20500', credit: '300.00' }]);
    const own = `2000 ${(await acct(ctx, '2000')).name}`;
    expect((await previewOpenItems(ctx, { file: file(UNPAID_BILLS_CSV) })).heldElsewhere).toBe(
      `Bills post to ${own}, and the balance brought over from QuickBooks stays in 20000 A/P - Trade and 20500 A/P - Subcontractors.`,
    );
  });

  it('once a payment is recorded on an imported bill, System Accounts would refuse the change, and the line is no longer shown', async () => {
    const ctx = await newCompany('AP note, then a payment');
    const trade = await createAccount(ctx, { code: '20000', name: 'A/P - Trade', type: 'liability', subtype: 'accounts_payable' });
    await glOpening(ctx, [{ code: '3000', debit: '800.00' }, { code: '20000', credit: '800.00' }]);
    await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect((await previewOpenItems(ctx, { file: file(UNPAID_BILLS_CSV) })).heldElsewhere).toContain('under Setup > System Accounts before you enter or pay any bills.');
    const [bill] = await ctx.db.select().from(bills).where(eq(bills.companyId, ctx.companyId));
    await payBills(ctx, {
      vendorId: bill.vendorId,
      date: new Date('2026-01-12T00:00:00Z'),
      method: 'check',
      paymentAccountId: (await acct(ctx, '1000')).id,
      applications: [{ billId: bill.id, amountApplied: '300.00' }],
    });
    await expect(setAccountRole(ctx, 'accounts_payable', trade.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await previewOpenItems(ctx, { file: file(UNPAID_BILLS_CSV) })).heldElsewhere).toBeNull();
  });

  it('A/R in two other accounts: the two accounts together are the receivables, without advice no setting can carry out', async () => {
    const ctx = await newCompany('AR in two others');
    await createAccount(ctx, { code: '11000', name: 'A/R - Trade', type: 'asset', subtype: 'accounts_receivable' });
    await createAccount(ctx, { code: '11500', name: 'A/R - Retail', type: 'asset', subtype: 'accounts_receivable' });
    await glOpening(ctx, [{ code: '11000', debit: '1500.00' }, { code: '11500', debit: '300.00' }, { code: '3000', credit: '1800.00' }]);
    const own = `1200 ${(await acct(ctx, '1200')).name}`;
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toBe(
      `Invoices post to ${own}, and the balance brought over from QuickBooks stays in 11000 A/R - Trade and 11500 A/R - Retail. ` +
        `Together these accounts are your receivables: payments on these invoices show in ${own}.`,
    );
  });

  it('A/R: once a payment is received on an imported invoice, System Accounts would refuse the change, and the line is no longer shown', async () => {
    const ctx = await newCompany('AR note, then a payment');
    const trade = await createAccount(ctx, { code: '11000', name: 'A/R - Trade', type: 'asset', subtype: 'accounts_receivable' });
    await glOpening(ctx, [{ code: '11000', debit: '1800.00' }, { code: '3000', credit: '1800.00' }]);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toContain(
      'under Setup > System Accounts before you enter any invoices or receive any payments.',
    );
    const inv = (await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).find((i) => i.balanceDue === '1000.00')!;
    await receivePayment(ctx, {
      customerId: inv.customerId,
      date: new Date('2026-01-12T00:00:00Z'),
      method: 'check',
      amount: '400.00',
      depositAccountId: (await acct(ctx, '1050')).id,
      applications: [{ invoiceId: inv.id, amountApplied: '400.00' }],
    });
    await expect(setAccountRole(ctx, 'accounts_receivable', trade.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).heldElsewhere).toBeNull();
  });
});

describe('open documents from IIF: the same document under two readings of its date', () => {
  const t = (...c: string[]) => c.join('\t');
  /** An IIF file of invoices: [date as written, number ('' for none), amount]. */
  const iifOf = (rows: Array<[string, string, string]>) =>
    [
      t('!TRNS', 'TRNSID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'PAID'),
      t('!SPL', 'SPLID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO'),
      t('!ENDTRNS'),
      ...rows.flatMap(([date, num, amount]) => [
        t('TRNS', '', 'INVOICE', date, 'Accounts Receivable', 'Mirror Co', amount, num, 'Work', 'N'),
        t('SPL', '', 'INVOICE', date, 'Sales Income', '', `-${amount}`, num, 'Work'),
        t('ENDTRNS'),
      ]),
    ].join('\r\n');
  const run = async (ctx: ServiceContext, rows: Array<[string, string, string]>) =>
    importIIF(ctx, iifOf(rows), { openItems: { asDocuments: true, alreadyInGl: false } });
  const inBooks = async (ctx: ServiceContext) =>
    (await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId)))
      .map((i) => `${i.refNumber ?? '-'} ${i.date.toISOString().slice(0, 10)} ${i.total}`)
      .sort();
  const dateNotes = (counts: { issues: Array<{ message: string }> }) => counts.issues.filter((i) => i.message.includes('Correct its date'));

  it('brought in from a month-first export, then the same books exported day-first: nothing is created a second time', async () => {
    const ctx = await newCompany('Month-first, then day-first');
    const first = await run(ctx, [['05/02/2024', '601', '400.00'], ['05/14/2024', '602', '250.00']]);
    expect(first.openItems).toMatchObject({ invoices: 2 });
    expect(await inBooks(ctx)).toEqual(['601 2024-05-02 400.00', '602 2024-05-14 250.00']);

    // The identical file again, as before.
    expect((await run(ctx, [['05/02/2024', '601', '400.00'], ['05/14/2024', '602', '250.00']])).openItems).toMatchObject({ invoices: 0 });

    const second = await run(ctx, [['02/05/2024', '601', '400.00'], ['14/05/2024', '602', '250.00']]);
    expect(second.openItems).toMatchObject({ invoices: 0, skipped: 2 });
    expect(await inBooks(ctx)).toEqual(['601 2024-05-02 400.00', '602 2024-05-14 250.00']);
    // The dates in the books are the dates this file means: nothing to correct.
    expect(dateNotes(second)).toEqual([]);
  });

  it('brought in from a day-first export, then the same books exported month-first: the same', async () => {
    const ctx = await newCompany('Day-first, then month-first');
    const first = await run(ctx, [['05/02/2024', '601', '400.00'], ['14/02/2024', '602', '250.00']]);
    expect(first.openItems).toMatchObject({ invoices: 2 });
    expect(await inBooks(ctx)).toEqual(['601 2024-02-05 400.00', '602 2024-02-14 250.00']);
    expect((await run(ctx, [['05/02/2024', '601', '400.00'], ['14/02/2024', '602', '250.00']])).openItems).toMatchObject({ invoices: 0 });

    const second = await run(ctx, [['02/05/2024', '601', '400.00'], ['02/14/2024', '602', '250.00']]);
    expect(second.openItems).toMatchObject({ invoices: 0, skipped: 2 });
    expect(await inBooks(ctx)).toEqual(['601 2024-02-05 400.00', '602 2024-02-14 250.00']);
  });

  it('without a number, mirrored dates stay two documents', async () => {
    const ctx = await newCompany('Mirrored dates, no number');
    expect((await run(ctx, [['05/02/2024', '', '100.00']])).openItems).toMatchObject({ invoices: 1 });
    expect((await run(ctx, [['02/05/2024', '', '100.00']])).openItems).toMatchObject({ invoices: 1 });
    expect((await inBooks(ctx)).map((l) => l.slice(l.indexOf(' ') + 1)).sort()).toEqual(['2024-02-05 100.00', '2024-05-02 100.00']);
  });
});

describe('open documents from IIF: a payment for an invoice the books already hold', () => {
  const t = (...c: string[]) => c.join('\t');
  const HDR = [
    t('!TRNS', 'TRNSID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'PAID'),
    t('!SPL', 'SPLID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO'),
    t('!ENDTRNS'),
  ];
  const invoice501 = [
    t('TRNS', '', 'INVOICE', '12/01/2025', 'Accounts Receivable', 'Acme', '100.00', '501', '', 'N'),
    t('SPL', '', 'INVOICE', '12/01/2025', 'Sales Income', '', '-100.00', '501', ''),
    t('ENDTRNS'),
  ];
  const payment = (date: string, num: string) => [
    t('TRNS', '', 'PAYMENT', date, 'Undeposited Funds', 'Acme', '40.00', num, '', ''),
    t('SPL', '', 'PAYMENT', date, 'Accounts Receivable', 'Acme', '-40.00', num, ''),
    t('ENDTRNS'),
  ];
  const run = (ctx: ServiceContext, ...blocks: string[][]) =>
    importIIF(ctx, [...HDR, ...blocks.flat()].join('\r\n'), { openItems: { asDocuments: true, alreadyInGl: false } });
  const notesFor = (counts: { issues: Array<{ name: string; reason: string; message: string }> }) =>
    counts.issues.filter((i) => i.name === 'Acme' && i.reason === 'note').map((i) => i.message);

  it('a payment in the file with its invoice is "applied"; one that arrives later is said to have come in as an unapplied credit', async () => {
    const ctx = await newCompany('Later payment');
    const first = await run(ctx, invoice501, payment('12/10/2025', 'P1'));
    expect(first.openItems).toMatchObject({ invoices: 1, credits: 0 });
    expect(notesFor(first)).toEqual(['40.00 of payments or credits in this file was applied to the open invoices of Acme.']);
    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect([inv.total, inv.balanceDue]).toEqual(['60.00', '60.00']);

    const second = await run(ctx, invoice501, payment('12/10/2025', 'P1'), payment('12/20/2025', 'P2'));
    expect(second.openItems).toMatchObject({ invoices: 0, credits: 1 });
    expect(notesFor(second)).toEqual([
      '40.00 of payments or credits in this file is for invoices of Acme that are already in Ironbooks. ' +
        'It was brought in as an unapplied credit: apply it to those invoices in Ironbooks.',
    ]);
    // Which is what the books show: the invoice still 60.00 open, and a credit of 40.00 beside it.
    const [same] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(same.balanceDue).toBe('60.00');
    const credits = await ctx.db.select().from(creditMemos).where(eq(creditMemos.companyId, ctx.companyId));
    expect(credits.map((c) => [c.total, c.unapplied])).toEqual([['40.00', '40.00']]);
  });
});

describe('Phase 6 follow-ups', () => {
  it('URL-safe base64 ("-" and "_") is still read', async () => {
    const ctx = await newCompany('URL-safe upload');
    // ">>>" and "???" encode to "Pj4+" and "Pz8/": the two letters the URL-safe alphabet replaces.
    const csv = OPEN_INVOICES_CSV.replace('"Acme Test Co"', '"Acme >>> ??? Co"');
    const urlSafe = b64(csv).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(urlSafe).toMatch(/-/);
    expect(urlSafe).toMatch(/_/);
    expect((await previewOpenItems(ctx, { file: { name: 'open-invoices.csv', data: urlSafe } })).items).toHaveLength(4);
  });

  it('20,000 rows against 20,000 imported documents are matched without going through every document for every row', () => {
    const N = 20_000;
    const index = new Map<string, string>();
    const items: OpenItem[] = [];
    const docs: ImportedDoc[] = [];
    for (let i = 0; i < N; i++) {
      const name = `Customer ${i % 400}`;
      index.set(name.toLowerCase(), `name-${i % 400}`);
      items.push({ kind: 'invoice', name, date: '2025-12-31', number: `N-${i}`, qbType: 'Invoice', openBalance: i % 10 === 0 ? '7.00' : '10.00' });
      docs.push({
        id: `doc-${i}`,
        nameId: `name-${i % 400}`,
        total: '10.00',
        open: '10.00',
        // A tag the rows do not have (as from an earlier version): found by name and description.
        memo: `Open balance from QuickBooks: Invoice #N-${i} dated 2025-12-31 (terms Net 30) [qbopen:${i.toString(16).padStart(16, '0')}]`,
        tags: [`qbopen:${i.toString(16).padStart(16, '0')}`],
      });
    }
    const started = Date.now();
    const out = matchItemsToDocs('ar', items, index, true, new Map([['invoice', docs]]));
    const took = Date.now() - started;
    expect(out.filter((m) => m.state === 'duplicate')).toHaveLength(N - N / 10);
    expect(out.filter((m) => m.state === 'changed')).toHaveLength(N / 10);
    // Going through all documents for every row is 400 million comparisons (15 seconds measured
    // on a fast machine); with the index it is well under a second. The bound is wide so that a
    // slow, loaded test runner does not fail it.
    expect(took).toBeLessThan(12_000);
  });
});
