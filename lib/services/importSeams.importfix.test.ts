/**
 * Import fix plan: where two work packages meet.
 *
 * 1. Item 9 (open items) and Undo. Voiding a document that the QuickBooks open-items import
 *    created on top of a General Ledger import now voids its offset entry with it
 *    (openItemsOffset.ts). Undo brings a voided document back as a new copy, and the copy came
 *    back alone: Accounts Receivable held the amount twice, the conversion clearing account held
 *    it once, and the screen said "Undone". That void gets no Undo now; the document comes back
 *    by importing the file again. Documents imported without a General Ledger import (no offset
 *    entry), and documents typed by hand, keep their Undo.
 *
 * 2. Item 10 (open items) and the IIF import. On a chart whose Accounts Receivable account is
 *    numbered 1250, the open-items import counts that account as A/R; the IIF import still left
 *    every account numbered 1250 out, so a payment in the file was neither applied to the
 *    customer's invoices nor moved off the account. Both now ask the same question
 *    (retainageAccount.ts): is it Retainage Receivable, by number and name.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, bills, creditMemos, invoices, journalEntries, journalEntryLines, undoActions, users, vendorCredits } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { voidBill } from './bills';
import { createCompany } from './company';
import { voidCreditMemo } from './creditMemos';
import { createCustomer } from './customers';
import { createInvoice, voidInvoice } from './invoices';
import { postJournalEntry } from './posting';
import { importIIF } from './qbImport';
import { voidVendorCredit } from './vendorCredits';
import { QB_CONVERSION_CLEARING, arApReconciliation, importOpenItems, previewOpenItems } from './openItemsImport';
import { commitUndo, performUndo, prepareUndo } from './undo';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-seams');
let db: DB;
let userId: string;
let seq = 0;

const file = (csv: string, name = 'report.csv') => ({ name, data: Buffer.from(csv, 'utf-8').toString('base64') });
const csvOf = (lines: string[]) => lines.join('\r\n');

const OPEN_INVOICES_CSV = csvOf([
  '"Acme Test Co"',
  '"Open Invoices"',
  '"As of December 31, 2025"',
  ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance',
  'Acme,,,,,,,,',
  ',,Invoice,11/15/2025,1001,Net 30,12/15/2025,16,"1,000.00"',
  ',,Credit Memo,12/10/2025,CM-1,,,,-200.00',
  'Total Acme,,,,,,,,800.00',
  'TOTAL,,,,,,,,800.00',
]);
const UNPAID_BILLS_CSV = csvOf([
  '"Unpaid Bills Detail"',
  '"As of December 31, 2025"',
  ',Type,Date,Num,Due Date,Aging,Open Balance',
  'Supply Co,,,,,,',
  ',Bill,12/05/2025,B-77,01/04/2026,,900.00',
  ',Credit,12/20/2025,,,,-100.00',
  'Total Supply Co,,,,,,800.00',
  'TOTAL,,,,,,800.00',
]);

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
  // The conversion clearing account exists only once an import has needed it.
  if (!a) return '0.00';
  const [row] = await ctx.db
    .select({ net: sql<string>`(COALESCE(SUM(${journalEntryLines.debit}), 0) - COALESCE(SUM(${journalEntryLines.credit}), 0))::numeric(15,2)::text` })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntries.id, journalEntryLines.journalEntryId))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), eq(journalEntryLines.accountId, a.id)));
  return row.net;
}
/**
 * What a General Ledger import leaves behind: A/R 800 and A/P 800 with no documents. With
 * 'qbtb', the same balances as the Trial Balance of a conversion posts them.
 */
async function glOpening(ctx: ServiceContext, source: 'qbgl' | 'qbtb' = 'qbgl') {
  const id = async (code: string) => (await acct(ctx, code)).id;
  await postJournalEntry(ctx, {
    date: new Date('2025-12-31T00:00:00Z'),
    description: 'QuickBooks opening balances',
    sourceRef: `${source}:open:2025-12-31:seams-${++seq}`,
    lines: [
      { accountId: await id('1200'), debit: '800.00' },
      { accountId: await id('2000'), credit: '800.00' },
    ],
  });
}
const balances = async (ctx: ServiceContext) => {
  const rec = await arApReconciliation(ctx);
  return {
    ar: await ledger(ctx, '1200'),
    ap: await ledger(ctx, '2000'),
    clearing: await ledger(ctx, QB_CONVERSION_CLEARING.code),
    arAging: rec.ar.aging,
    apAging: rec.ap.aging,
  };
};
const rowCounts = async (ctx: ServiceContext) => {
  const n = async (table: typeof invoices | typeof creditMemos | typeof bills | typeof vendorCredits) =>
    (await ctx.db.select({ id: table.id }).from(table).where(eq(table.companyId, ctx.companyId))).length;
  return [await n(invoices), await n(creditMemos), await n(bills), await n(vendorCredits)];
};

/** What the screen does around a void: snapshot, void, then try to arm the Undo. */
async function voidThenArm(ctx: ServiceContext, resource: string, id: string, action: () => Promise<unknown>) {
  const { token } = await prepareUndo(ctx, { resource, kind: 'void', id });
  await action();
  return { token, arm: () => commitUndo(ctx, { resource, kind: 'void', token }) };
}

const REFUSED = /^Can't undo this void: the (invoice|credit memo|bill|vendor credit) came from a QuickBooks import, and the void also took out the entry that keeps its amount from counting twice in Accounts Receivable or Accounts Payable\. A copy re-entered by Undo would count it twice\. To bring the \1 back, import the QuickBooks file it came from again\.$/;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'seams-importfix@test.local', name: 'Owner', passwordHash: 'x' }).returning();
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

describe('Undo of a void, for a document a QuickBooks import put on top of a General Ledger import', () => {
  it('invoice, credit memo, bill and vendor credit: the Undo is refused, nothing is re-entered, and the books stay as the void left them', async () => {
    const ctx = await newCompany('Undo offset');
    await glOpening(ctx);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect(await balances(ctx)).toEqual({ ar: '800.00', ap: '-800.00', clearing: '0.00', arAging: '800.00', apAging: '800.00' });

    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    const [cm] = await ctx.db.select().from(creditMemos).where(eq(creditMemos.companyId, ctx.companyId));
    const [bill] = await ctx.db.select().from(bills).where(eq(bills.companyId, ctx.companyId));
    const [vc] = await ctx.db.select().from(vendorCredits).where(eq(vendorCredits.companyId, ctx.companyId));
    const voids: Array<[string, string, () => Promise<unknown>]> = [
      ['invoices', inv.id, () => voidInvoice(ctx, inv.id)],
      ['credit-memos', cm.id, () => voidCreditMemo(ctx, cm.id)],
      ['bills', bill.id, () => voidBill(ctx, bill.id)],
      ['vendor-credits', vc.id, () => voidVendorCredit(ctx, vc.id)],
    ];
    for (const [resource, id, action] of voids) {
      const { token, arm } = await voidThenArm(ctx, resource, id, action);
      await expect(arm(), resource).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(REFUSED) });
      // Even a token armed some other way is refused, and nothing is re-entered.
      const afterVoid = { counts: await rowCounts(ctx), books: await balances(ctx) };
      await ctx.db.update(undoActions).set({ status: 'armed', expiresAt: new Date(Date.now() + 30_000) }).where(eq(undoActions.id, token));
      await expect(performUndo(ctx, token), resource).rejects.toThrow(REFUSED);
      expect({ counts: await rowCounts(ctx), books: await balances(ctx) }, resource).toEqual(afterVoid);
    }
    // Every document is void: the ledger holds the balances with no documents, as before the import.
    expect(await balances(ctx)).toEqual({ ar: '800.00', ap: '-800.00', clearing: '0.00', arAging: '0.00', apAging: '0.00' });

    // The way back the message names: the same files again.
    const ar = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    const ap = await importOpenItems(ctx, { file: file(UNPAID_BILLS_CSV), alreadyInGl: true });
    expect([ar.invoices, ar.credits, ap.bills, ap.credits]).toEqual([1, 1, 1, 1]);
    expect(await balances(ctx)).toEqual({ ar: '800.00', ap: '-800.00', clearing: '0.00', arAging: '800.00', apAging: '800.00' });
  });

  it('a company converted from a Trial Balance: the file imported again with the suggested setting brings the invoice back once, not twice', async () => {
    const ctx = await newCompany('Undo offset, Trial Balance');
    await glOpening(ctx, 'qbtb');
    // The screen's suggestion, and the service's own default when the caller does not say.
    expect((await previewOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) })).alreadyInGlSuggested).toBe(true);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) });
    const before = await balances(ctx);
    expect(before).toEqual({ ar: '800.00', ap: '-800.00', clearing: '0.00', arAging: '800.00', apAging: '0.00' });

    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    const { arm } = await voidThenArm(ctx, 'invoices', inv.id, () => voidInvoice(ctx, inv.id));
    await expect(arm()).rejects.toThrow(REFUSED);
    const again = await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV) });
    expect([again.invoices, again.credits, again.skipped]).toEqual([1, 0, 1]);
    expect(await balances(ctx)).toEqual(before);
  });

  it('documents imported without a General Ledger import have no offset entry: the Undo works as before', async () => {
    const ctx = await newCompany('Undo without offset');
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: false });
    const before = await balances(ctx);
    expect([before.ar, before.arAging]).toEqual(['800.00', '800.00']);

    const [inv] = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    const { arm } = await voidThenArm(ctx, 'invoices', inv.id, () => voidInvoice(ctx, inv.id));
    const armed = await arm();
    expect((await balances(ctx)).ar).toBe('-200.00');
    await performUndo(ctx, armed.token!);
    // The copy has the same amount, and nothing else moved.
    expect(await balances(ctx)).toEqual(before);
  });

  it('a document typed by hand in a company that has imported documents keeps its Undo', async () => {
    const ctx = await newCompany('Undo ordinary');
    await glOpening(ctx);
    await importOpenItems(ctx, { file: file(OPEN_INVOICES_CSV), alreadyInGl: true });
    const customer = await createCustomer(ctx, { displayName: 'Walk-in' });
    const own = await createInvoice(ctx, {
      customerId: customer.id,
      date: new Date('2026-01-15T00:00:00Z'),
      memo: 'Typed by hand',
      lines: [{ accountId: (await acct(ctx, '4000')).id, description: 'Work', quantity: 1, rate: '250.00', taxable: false }],
    });
    const before = await balances(ctx);
    const { arm } = await voidThenArm(ctx, 'invoices', own.id, () => voidInvoice(ctx, own.id));
    const armed = await arm();
    await performUndo(ctx, armed.token!);
    expect(await balances(ctx)).toEqual(before);
  });
});

describe('an IIF file with open documents, on a chart whose Accounts Receivable account is numbered 1250', () => {
  const t = (...c: string[]) => c.join('\t');
  const IIF = [
    t('!TRNS', 'TRNSID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO', 'PAID'),
    t('!SPL', 'SPLID', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM', 'MEMO'),
    t('!ENDTRNS'),
    t('TRNS', '', 'INVOICE', '12/01/2025', 'Accounts Receivable', 'Acme', '100.00', '501', '', 'N'),
    t('SPL', '', 'INVOICE', '12/01/2025', 'Sales Income', '', '-100.00', '501', ''),
    t('ENDTRNS'),
    t('TRNS', '', 'PAYMENT', '12/10/2025', 'Undeposited Funds', 'Acme', '40.00', 'P1', '', ''),
    t('SPL', '', 'PAYMENT', '12/10/2025', 'Accounts Receivable', 'Acme', '-40.00', 'P1', ''),
    t('ENDTRNS'),
  ].join('\r\n');
  /** What the import leaves: the invoice, the notes about the customer, and A/R against the aging. */
  const outcome = async (ctx: ServiceContext) => {
    const counts = await importIIF(ctx, IIF, { openItems: { asDocuments: true, alreadyInGl: false } });
    const docs = await ctx.db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    const rec = (await arApReconciliation(ctx)).ar;
    return {
      invoices: docs.map((i) => [i.total, i.balanceDue]),
      notes: counts.issues.filter((i) => i.name === 'Acme' && i.reason === 'note').map((i) => i.message),
      control: rec.control,
      aging: rec.aging,
      inBalance: rec.inBalance,
    };
  };

  it('the payment is applied and A/R agrees with the aging, exactly as on a chart where A/R is 1200', async () => {
    const usual = await outcome(await newCompany('AR is 1200'));
    expect(usual).toEqual({
      invoices: [['60.00', '60.00']],
      notes: ['40.00 of payments or credits in this file was applied to the open invoices of Acme.'],
      control: '60.00',
      aging: '60.00',
      inBalance: true,
    });

    const ctx = await newCompany('AR is 1250');
    // A chart converted from QuickBooks: Retainage Receivable is gone and A/R carries 1250.
    await ctx.db.execute(sql`UPDATE accounts SET code = '12509' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    await ctx.db.execute(sql`UPDATE accounts SET code = '1250' WHERE company_id = ${ctx.companyId} AND code = '1200'`);
    expect((await acct(ctx, '1250')).subtype).toBe('accounts_receivable');
    expect(await outcome(ctx)).toEqual(usual);
  });
});
