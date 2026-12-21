/**
 * Gap audit F43-06: the Open Items step (app/qb-import/OpenItemsImport.tsx, "Report file (Excel,
 * CSV or PDF)") had no test with a PDF. The Open Invoices and Unpaid Bills Detail reports printed
 * to PDF (test/fixtures/qbReportPdfs.ts) must read exactly as their CSV exports do (the same rows
 * as openItemsImport.test.ts), and import into the same documents.
 *
 * Also gap audit F16-04: MIGRATION.md's checklist said the open documents move the balances of
 * several QuickBooks A/R or A/P accounts onto Ironbooks' own; they stay where they are
 * (openItemsImport.ts heldElsewhereNote), which the last test pins in the guide.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, bills, creditMemos, customers, invoices, users, vendorCredits } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { postJournalEntry } from './posting';
import { trialBalance } from './reports';
import { importOpenItems, loadOpenItems, previewOpenItems } from './openItemsImport';
import { openInvoicesPdf, unpaidBillsPdf, type OpenGroupFx } from '@/test/fixtures/qbReportPdfs';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B034-open-items-pdf');
let db: DB;
let ctx: ServiceContext;

/** The Open Invoices report of openItemsImport.test.ts (OPEN_INVOICES_CSV), as groups. */
const CUSTOMERS: OpenGroupFx[] = [
  {
    name: 'Acme',
    docs: [
      { type: 'Invoice', date: '11/15/2025', num: '1001', terms: 'Net 30', due: '12/15/2025', aging: '16', open: '1000.00' },
      { type: 'Invoice', date: '12/01/2025', num: '1002', terms: 'Net 30', due: '12/31/2025', open: '700.00' },
      { type: 'Credit Memo', date: '12/10/2025', num: 'CM-1', open: '-200.00' },
    ],
  },
  {
    name: 'Beta LLC',
    jobs: [{ name: 'Job A', docs: [{ type: 'Invoice', date: '12/20/2025', num: '1003', terms: 'Net 15', due: '01/04/2026', open: '300.00' }] }],
  },
];

/** The Unpaid Bills Detail report of openItemsImport.test.ts (UNPAID_BILLS_CSV). */
const VENDORS: OpenGroupFx[] = [
  {
    name: 'Supply Co',
    docs: [
      { type: 'Bill', date: '12/05/2025', num: 'B-77', due: '01/04/2026', open: '900.00' },
      { type: 'Credit', date: '12/20/2025', open: '-100.00' },
    ],
  },
];

const AS_OF = 'As of December 31, 2025';
const pdfFile = (name: string, bytes: Uint8Array) => ({ name, data: Buffer.from(bytes).toString('base64') });
const rowsOf = (items: Awaited<ReturnType<typeof loadOpenItems>>['items']) =>
  items.map((i) => [i.kind, i.name, i.number, i.date, i.dueDate, i.terms, i.openBalance]);

async function accountId(code: string) {
  const [a] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code)));
  return a.id;
}

describe('Open Items step: reports printed to PDF', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b034-open@test.local', name: 'GF B034', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'Open Items PDF Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    // What a General Ledger import leaves behind: A/R 1,800 and A/P 800 with no documents.
    await postJournalEntry(ctx, {
      date: new Date('2025-12-31T00:00:00Z'),
      description: 'QuickBooks opening balances',
      sourceRef: 'qbgl:open:2025-12-31:gf-b034',
      lines: [
        { accountId: await accountId('1200'), debit: '1800.00' },
        { accountId: await accountId('3000'), credit: '1000.00' },
        { accountId: await accountId('2000'), credit: '800.00' },
      ],
    });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('Open Invoices PDF: customers, a job under its customer, a credit memo, terms and due dates', async () => {
    const parsed = await loadOpenItems({ file: pdfFile('Open Invoices.pdf', await openInvoicesPdf('Acme Test Co', AS_OF, CUSTOMERS)) });
    expect(parsed.side).toBe('ar');
    expect(parsed.warnings).toEqual([]);
    // The same rows openItemsImport.test.ts reads from the CSV export.
    expect(rowsOf(parsed.items)).toEqual([
      ['invoice', 'Acme', '1001', '2025-11-15', '2025-12-15', 'Net 30', '1000.00'],
      ['invoice', 'Acme', '1002', '2025-12-01', '2025-12-31', 'Net 30', '700.00'],
      ['credit_memo', 'Acme', 'CM-1', '2025-12-10', null, null, '200.00'],
      ['invoice', 'Beta LLC:Job A', '1003', '2025-12-20', '2026-01-04', 'Net 15', '300.00'],
    ]);
  });

  it('Unpaid Bills PDF with negatives in parentheses; a report running onto more pages reads the same', async () => {
    const parsed = await loadOpenItems({ file: pdfFile('Unpaid Bills.pdf', await unpaidBillsPdf('Acme Test Co', AS_OF, VENDORS, { negatives: 'parens' })) });
    expect(parsed.side).toBe('ap');
    expect(rowsOf(parsed.items)).toEqual([
      ['bill', 'Supply Co', 'B-77', '2025-12-05', '2026-01-04', null, '900.00'],
      ['vendor_credit', 'Supply Co', null, '2025-12-20', null, null, '100.00'],
    ]);
    // Three rows a page: the title block and headings repeat, and "Page n of N" is no row.
    const onePage = await loadOpenItems({ file: pdfFile('oi.pdf', await openInvoicesPdf('Acme Test Co', AS_OF, CUSTOMERS)) });
    const paged = await loadOpenItems({ file: pdfFile('oi.pdf', await openInvoicesPdf('Acme Test Co', AS_OF, CUSTOMERS, { rowsPerPage: 3 })) });
    expect(rowsOf(paged.items)).toEqual(rowsOf(onePage.items));
  });

  it('a report customised with an Amount column beside Open Balance: the open balance is what is read', async () => {
    // Invoice 1001 was 1,250.00, of which 250.00 is paid. In the PDF both figures sat right of
    // the Amount heading, and both used to land in the Amount column, leaving Open Balance empty
    // (the row was then skipped as having no amount).
    const withPaid = CUSTOMERS.map((g) => (g.name === 'Acme' ? { ...g, docs: g.docs!.map((d) => (d.num === '1001' ? { ...d, amount: '1250.00' } : d)) } : g));
    const parsed = await loadOpenItems({ file: pdfFile('Open Invoices.pdf', await openInvoicesPdf('Acme Test Co', AS_OF, withPaid, { amountColumn: true })) });
    expect(rowsOf(parsed.items).map((r) => [r[2], r[6]])).toEqual([
      ['1001', '1000.00'],
      ['1002', '700.00'],
      ['CM-1', '200.00'],
      ['1003', '300.00'],
    ]);
  });

  it('preview and import from the PDFs: real documents, and A/R and A/P still equal what the General Ledger brought', async () => {
    const oi = pdfFile('Open Invoices.pdf', await openInvoicesPdf('Acme Test Co', AS_OF, CUSTOMERS));
    const p = await previewOpenItems(ctx, { file: oi });
    expect(p.side).toBe('ar');
    expect(p.totals).toMatchObject({ documents: '2000.00', credits: '200.00', net: '1800.00' });
    expect(p.alreadyInGlSuggested).toBe(true);

    const ar = await importOpenItems(ctx, { file: oi, alreadyInGl: true });
    expect([ar.invoices, ar.credits, ar.skipped]).toEqual([3, 1, 0]);
    expect(ar.reconciliation.ar).toMatchObject({ control: '1800.00', aging: '1800.00', inBalance: true });
    const inv = await db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId));
    expect(inv.map((i) => i.balanceDue).sort()).toEqual(['1000.00', '300.00', '700.00']);
    const custs = await db.select().from(customers).where(eq(customers.companyId, ctx.companyId));
    const beta = custs.find((c) => c.displayName === 'Beta LLC')!;
    expect(custs.find((c) => c.displayName === 'Beta LLC:Job A')?.parentId).toBe(beta.id);
    expect(await db.select().from(creditMemos).where(eq(creditMemos.companyId, ctx.companyId))).toHaveLength(1);

    // Bringing the same PDF in again adds nothing.
    const again = await importOpenItems(ctx, { file: oi, alreadyInGl: true });
    expect([again.invoices + again.credits, again.skipped]).toEqual([0, 4]);

    const ap = await importOpenItems(ctx, { file: pdfFile('Unpaid Bills.pdf', await unpaidBillsPdf('Acme Test Co', AS_OF, VENDORS, { negatives: 'parens' })), alreadyInGl: true });
    expect([ap.bills, ap.credits]).toEqual([1, 1]);
    expect(ap.reconciliation.ap).toMatchObject({ control: '800.00', aging: '800.00', inBalance: true });
    const [bill] = await db.select().from(bills).where(eq(bills.companyId, ctx.companyId));
    expect([bill.billNumber, bill.balanceDue]).toEqual(['B-77', '900.00']);
    expect(await db.select().from(vendorCredits).where(eq(vendorCredits.companyId, ctx.companyId))).toHaveLength(1);
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it("F16-04: the guide's checklist says the balances of several A/R or A/P accounts stay where they are", () => {
    const guide = fs.readFileSync(path.resolve(process.cwd(), 'MIGRATION.md'), 'utf8').replace(/\s+/g, ' ');
    // What it said before, and the import never did (heldElsewhereNote: "the balance brought over
    // from QuickBooks stays in ...").
    expect(guide).not.toMatch(/open documents move their balances onto those/);
    expect(guide).toMatch(/the balances brought over stay in those accounts, so the Trial Balance still matches line for line/);
  });
});
