/**
 * Wave 1 regression tests for ledger-docs fixes:
 *  - B1-1: updateInvoice / updateSalesReceipt / updateCreditMemo preserve stored line accountId
 *          when omitted (no item change) and switch accounts when itemId changes.
 *  - J1b-1: updateInvoice round-trip guard prevents stored dollar discount + discountType='percent'
 *           from being re-interpreted as a percentage (or rejected when > 100).
 *  - C1-1: credit-card credits store negative line amounts so job costing and billables net cleanly,
 *          and edits + undo handle negative lines without double-negation.
 *  - F1-1: cash-basis reports do not recognize a credit memo / vendor credit refunded after `to`
 *          on the document's own date (no double-counting across periods).
 *  - F2-1: Open Item statement PDF paginates across multiple pages and prints every open invoice.
 *  - H1-1: portableFile snapshot computes ledger checksums & transaction log inside the same
 *          transaction as the table dump, surviving concurrent writes cleanly.
 *  - H1-2: company backup restore handles voided landed-cost allocations whose bill was edited.
 *  - A2a-2: condense safety refuses editing/voiding condensed expenses, invoices, sales receipts,
 *           and credit memos, and never skips closing-date checks when postedEntryId is null.
 *  - G3-3: withAccountantTaxRates keeps accountant tax rates on invoices, sales receipts, credit memos.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { PDFDocument } from 'pdf-lib';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  accounts,
  bills,
  companies,
  creditMemos,
  customers,
  expenseLines,
  expenses,
  invoices,
  items,
  jobs,
  journalEntryLines,
  landedCostAllocations,
  salesReceipts,
  taxRates,
  users,
  vendors,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createInvoice, getInvoice, updateInvoice, voidInvoice } from './invoices';
import { createSalesReceipt, getSalesReceipt, updateSalesReceipt, voidSalesReceipt } from './salesReceipts';
import { createCreditMemo, getCreditMemo, refundCreditMemo, updateCreditMemo, voidCreditMemo } from './creditMemos';
import { createExpense, getExpense, updateExpense, voidExpense } from './expenses';
import { createVendorCredit, refundVendorCredit } from './vendorCredits';
import { commitUndo, performUndo, prepareUndo } from './undo';
import { listUnbilled } from './billables';
import { jobProfitability } from './jobs';
import { jobProfitabilitySummary, unbilledCostsByJob } from './reportsJobsTime';
import { profitAndLossCashBasis } from './cashBasisReports';
import { renderOpenItemStatementPdf } from '@/app/api/export/statements/openItemPdf';
import type { OpenItemStatement } from './statements';
import { drawnText } from '@/test/helpers/pdfDrawnText';
import { createPortableCompanyFile, restorePortableCompanyFile } from './portableFile';
import { createBill, getBill, updateBill } from './bills';
import { createItemReceipt } from './itemReceipts';
import { allocateLandedCost, voidLandedCostAllocation } from './landedCost';
import { createCompanyBackup, restoreCompanyBackup } from './backup';
import { trialBalance } from './reports';
import { withAccountantTaxRates } from './accountantCopy/keptTaxRates';
import { setClosingDate } from './company';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-wave1-ledger-docs-'));
const SRC_DIR = path.join(ROOT, 'src');
const RESTORE_DIR = path.join(ROOT, 'bkp-restore');

let db: DB;
let ctx: ServiceContext;
let userId: string;
const acct: Record<string, string> = {};
let customerId: string;
let vendorId: string;
let jobId: string;
let itemAId: string;
let itemBId: string;
let invItemId: string;
let taxRateId: string;
let lineTaxRateId: string;

async function glCreditsFor(entryId: string): Promise<Array<{ accountId: string; debit: string | null; credit: string | null }>> {
  return db
    .select({
      accountId: journalEntryLines.accountId,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
    })
    .from(journalEntryLines)
    .where(eq(journalEntryLines.journalEntryId, entryId));
}

describe('Wave 1 ledger-docs fixes', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = await getDb(SRC_DIR);
    const [user] = await db
      .insert(users)
      .values({ email: 'wave1@test.local', name: 'Wave1 Owner', passwordHash: 'x' })
      .returning();
    userId = user.id;
    const [company] = await db
      .insert(companies)
      .values({ name: 'Wave1 Co', ownerId: user.id })
      .returning();
    ctx = { db, companyId: company.id, userId: user.id, role: 'owner' };

    const defs: Array<[string, string, string, string]> = [
      ['1000', 'Checking', 'asset', 'checking'],
      ['1050', 'Undeposited Funds', 'asset', 'undeposited_funds'],
      ['1200', 'Accounts Receivable', 'asset', 'accounts_receivable'],
      ['1250', 'Retainage Receivable', 'asset', 'other_current_asset'],
      ['1300', 'Inventory Asset', 'asset', 'inventory'],
      ['2000', 'Accounts Payable', 'liability', 'accounts_payable'],
      ['2100', 'Visa Card', 'liability', 'credit_card'],
      ['2200', 'Sales Tax Payable', 'liability', 'long_term_liability'],
      ['3000', "Owner's Equity", 'equity', 'owners_equity'],
      ['3900', 'QB Conversion Clearing', 'equity', 'owners_equity'],
      ['4000', 'Sales Income', 'revenue', 'sales'],
      ['4100', 'Consulting Income', 'revenue', 'sales'],
      ['4200', 'Design Income', 'revenue', 'sales'],
      ['5000', 'Cost of Goods Sold', 'expense', 'cost_of_goods_sold'],
      ['6100', 'Job Materials', 'expense', 'operating_expenses'],
      ['6200', 'Freight In', 'expense', 'operating_expenses'],
      ['6300', 'Bad Debt Expense', 'expense', 'operating_expenses'],
    ];
    for (const [code, name, type, subtype] of defs) {
      acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
    }

    const [cust] = await db
      .insert(customers)
      .values({ companyId: company.id, displayName: 'Smith Builders', taxable: true })
      .returning();
    customerId = cust.id;

    const [vend] = await db
      .insert(vendors)
      .values({ companyId: company.id, displayName: 'Hardware Depot' })
      .returning();
    vendorId = vend.id;

    const [job] = await db
      .insert(jobs)
      .values({ companyId: company.id, customerId, name: 'Kitchen Remodel' })
      .returning();
    jobId = job.id;

    const [itA] = await db
      .insert(items)
      .values({
        companyId: company.id,
        name: 'Consulting',
        type: 'service',
        salesPrice: '100.00',
        incomeAccountId: acct['4100'],
      })
      .returning();
    itemAId = itA.id;

    const [itB] = await db
      .insert(items)
      .values({
        companyId: company.id,
        name: 'Design',
        type: 'service',
        salesPrice: '150.00',
        incomeAccountId: acct['4200'],
      })
      .returning();
    itemBId = itB.id;

    const [invIt] = await db
      .insert(items)
      .values({
        companyId: company.id,
        name: 'Lumber Pack',
        type: 'inventory',
        salesPrice: '50.00',
        incomeAccountId: acct['4000'],
        assetAccountId: acct['1300'],
        quantityOnHand: '0',
        averageCost: '0',
      } as never)
      .returning();
    invItemId = invIt.id;

    const [tr] = await db
      .insert(taxRates)
      .values({ companyId: company.id, name: 'State Tax', rate: '0.100000' })
      .returning();
    taxRateId = tr.id;

    const [ltr] = await db
      .insert(taxRates)
      .values({ companyId: company.id, name: 'Local Tax', rate: '0.050000' })
      .returning();
    lineTaxRateId = ltr.id;
  }, 120_000);

  afterAll(async () => {
    await closeDb(SRC_DIR).catch(() => undefined);
    await closeDb(RESTORE_DIR).catch(() => undefined);
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // B1-1: preserve stored line accountId on updateInvoice / SalesReceipt / CreditMemo
  // -------------------------------------------------------------------------

  it('B1-1: updateInvoice preserves stored accountId when omitted (no item change) and updates when itemId changes', async () => {
    // First hold $500 retainage (10% of $5,000) so releasing $500 from 1250 Retainage Receivable is valid.
    await createInvoice(ctx, {
      customerId,
      date: new Date('2026-01-20'),
      retainagePercent: '10',
      lines: [{ itemId: itemAId, description: 'Contract milestone', quantity: 50, rate: 100, taxable: false }],
    });

    const inv = await createInvoice(ctx, {
      customerId,
      date: new Date('2026-02-01'),
      lines: [
        // Non-item line on conversion clearing (3900)
        { itemId: null, accountId: acct['3900'], description: 'Imported open balance', quantity: 1, rate: 1000, taxable: false },
        // Non-item line on Retainage Receivable (1250)
        { itemId: null, accountId: acct['1250'], description: 'Release retainage', quantity: 1, rate: 500, taxable: false },
        // Item line with Consulting (4100)
        { itemId: itemAId, description: 'Consulting', quantity: 2, rate: 100, taxable: false },
      ],
    });

    // Edit memo only, OMITTING accountId on all lines (simulating an API/agent edit).
    const edited = await updateInvoice(ctx, inv.id, {
      customerId,
      date: new Date('2026-02-01'),
      memo: 'Updated due date / memo',
      lines: [
        { itemId: null, description: 'Imported open balance', quantity: 1, rate: 1000, taxable: false },
        { itemId: null, description: 'Release retainage', quantity: 1, rate: 500, taxable: false },
        { itemId: itemAId, description: 'Consulting', quantity: 2, rate: 100, taxable: false },
      ],
    });

    const fetched = await getInvoice(ctx, inv.id);
    expect(fetched.lines.map((l) => l.accountId)).toEqual([acct['3900'], acct['1250'], acct['4100']]);

    // Verify GL credited 3900, 1250, 4100 — NOT 4000 Sales Income!
    const gl = await glCreditsFor(edited.postedEntryId!);
    expect(gl.find((l) => l.accountId === acct['3900'])?.credit).toBe('1000.00');
    expect(gl.find((l) => l.accountId === acct['1250'])?.credit).toBe('500.00');
    expect(gl.find((l) => l.accountId === acct['4100'])?.credit).toBe('200.00');
    expect(gl.find((l) => l.accountId === acct['4000'])).toBeUndefined();

    // Now switch line 2's item from Consulting (4100) to Design (4200) without sending accountId:
    // its account MUST switch to 4200, while lines 0 and 1 keep 3900 and 1250.
    const switched = await updateInvoice(ctx, inv.id, {
      customerId,
      date: new Date('2026-02-01'),
      lines: [
        { itemId: null, description: 'Imported open balance', quantity: 1, rate: 1000, taxable: false },
        { itemId: null, description: 'Release retainage', quantity: 1, rate: 500, taxable: false },
        { itemId: itemBId, description: 'Design', quantity: 2, rate: 150, taxable: false },
      ],
    });
    const fetched2 = await getInvoice(ctx, inv.id);
    expect(fetched2.lines.map((l) => l.accountId)).toEqual([acct['3900'], acct['1250'], acct['4200']]);
    const gl2 = await glCreditsFor(switched.postedEntryId!);
    expect(gl2.find((l) => l.accountId === acct['4200'])?.credit).toBe('300.00');
    expect(gl2.find((l) => l.accountId === acct['4100'])).toBeUndefined();
  });

  it('B1-1: updateSalesReceipt preserves stored line accountId when omitted and switches when itemId changes', async () => {
    const sr = await createSalesReceipt(ctx, {
      customerId,
      date: new Date('2026-02-02'),
      depositAccountId: acct['1000'],
      lines: [
        { itemId: null, accountId: acct['4100'], description: 'Custom fee', quantity: 1, rate: 250, taxable: false },
      ],
    });

    const edited = await updateSalesReceipt(ctx, sr.id, {
      customerId,
      date: new Date('2026-02-02'),
      depositAccountId: acct['1000'],
      memo: 'Fixed memo',
      lines: [
        { itemId: null, description: 'Custom fee', quantity: 1, rate: 250, taxable: false },
      ],
    });
    const fetched = await getSalesReceipt(ctx, sr.id);
    expect(fetched.lines[0].accountId).toBe(acct['4100']);
    const gl = await glCreditsFor(edited.postedEntryId!);
    expect(gl.find((l) => l.accountId === acct['4100'])?.credit).toBe('250.00');
    expect(gl.find((l) => l.accountId === acct['4000'])).toBeUndefined();

    // Changing itemId to Design (4200) moves the line to 4200.
    await updateSalesReceipt(ctx, sr.id, {
      customerId,
      date: new Date('2026-02-02'),
      depositAccountId: acct['1000'],
      lines: [
        { itemId: itemBId, description: 'Design', quantity: 1, rate: 150, taxable: false },
      ],
    });
    expect((await getSalesReceipt(ctx, sr.id)).lines[0].accountId).toBe(acct['4200']);
  });

  it('B1-1: updateCreditMemo preserves Bad Debt account on write-off memo when omitted and switches on item change', async () => {
    const cm = await createCreditMemo(ctx, {
      customerId,
      date: new Date('2026-02-03'),
      lines: [
        { itemId: null, accountId: acct['6300'], description: 'Bad debt write-off', quantity: 1, rate: 500, taxable: false },
      ],
    });

    const edited = await updateCreditMemo(ctx, cm.id, {
      customerId,
      date: new Date('2026-02-03'),
      memo: 'Corrected note',
      lines: [
        { itemId: null, description: 'Bad debt write-off', quantity: 1, rate: 500, taxable: false },
      ],
    });
    const fetched = await getCreditMemo(ctx, cm.id);
    expect(fetched.lines[0].accountId).toBe(acct['6300']);
    const gl = await glCreditsFor(edited.postedEntryId!);
    expect(gl.find((l) => l.accountId === acct['6300'])?.debit).toBe('500.00');
    expect(gl.find((l) => l.accountId === acct['4000'])).toBeUndefined();

    // Switching itemId to Design (4200) moves to 4200.
    await updateCreditMemo(ctx, cm.id, {
      customerId,
      date: new Date('2026-02-03'),
      lines: [
        { itemId: itemBId, description: 'Design return', quantity: 1, rate: 150, taxable: false },
      ],
    });
    expect((await getCreditMemo(ctx, cm.id)).lines[0].accountId).toBe(acct['4200']);
  });

  // -------------------------------------------------------------------------
  // J1b-1: percent-discount round-trip guard in updateInvoice
  // -------------------------------------------------------------------------

  it('J1b-1: updateInvoice treats echoed stored dollar discount + discountType="percent" as dollar discount (including > $100)', async () => {
    // 10% of $500 = $50.00 stored alongside discountType='percent'.
    const inv = await createInvoice(ctx, {
      customerId,
      date: new Date('2026-02-05'),
      discount: '10',
      discountType: 'percent',
      lines: [{ itemId: itemAId, description: 'Work', quantity: 5, rate: 100, taxable: false }],
    });
    expect(inv.discount).toBe('50.00');
    expect(inv.discountType).toBe('percent');
    expect(inv.total).toBe('450.00');

    // Echoing stored { discount: '50.00', discountType: 'percent' } must NOT become 50% ($250)!
    const roundTripped = await updateInvoice(ctx, inv.id, {
      customerId,
      date: new Date('2026-02-05'),
      discount: inv.discount,
      discountType: inv.discountType as 'percent' | 'amount' | null,
      memo: 'memo-only edit',
      lines: [{ itemId: itemAId, description: 'Work', quantity: 5, rate: 100, taxable: false }],
    });
    expect(roundTripped.discount).toBe('50.00');
    expect(roundTripped.total).toBe('450.00');

    // Explicitly passing a DIFFERENT percentage (20%) still computes 20% = $100.00.
    const changedPct = await updateInvoice(ctx, inv.id, {
      customerId,
      date: new Date('2026-02-05'),
      discount: '20',
      discountType: 'percent',
      lines: [{ itemId: itemAId, description: 'Work', quantity: 5, rate: 100, taxable: false }],
    });
    expect(changedPct.discount).toBe('100.00');
    expect(changedPct.total).toBe('400.00');

    // Stored dollar discount > $100 (10% of $2500 = $250.00) must NOT fail "> 100%" validation!
    const bigInv = await createInvoice(ctx, {
      customerId,
      date: new Date('2026-02-05'),
      discount: '10',
      discountType: 'percent',
      lines: [{ itemId: itemAId, description: 'Big project', quantity: 25, rate: 100, taxable: false }],
    });
    expect(bigInv.discount).toBe('250.00');
    expect(bigInv.total).toBe('2250.00');

    const bigEdited = await updateInvoice(ctx, bigInv.id, {
      customerId,
      date: new Date('2026-02-05'),
      discount: bigInv.discount,
      discountType: bigInv.discountType as 'percent' | 'amount' | null,
      memo: 'updated',
      lines: [{ itemId: itemAId, description: 'Big project', quantity: 25, rate: 100, taxable: false }],
    });
    expect(bigEdited.discount).toBe('250.00');
    expect(bigEdited.total).toBe('2250.00');
  });

  // -------------------------------------------------------------------------
  // C1-1: CC credit lines stored negative; job costing, billables, edit & undo
  // -------------------------------------------------------------------------

  it('C1-1: CC credit stores negative line amount, nets job costs & billables to $0, and edits/undoes cleanly', async () => {
    const charge = await createExpense(ctx, {
      vendorId,
      date: new Date('2026-02-10'),
      method: 'credit_card',
      paymentAccountId: acct['2100'],
      lines: [{ accountId: acct['6100'], description: 'Cabinets', amount: '200.00', customerId, jobId }],
    });
    expect(charge.total).toBe('200.00');

    const credit = await createExpense(ctx, {
      vendorId,
      date: new Date('2026-02-11'),
      method: 'credit_card',
      isRefund: true,
      paymentAccountId: acct['2100'],
      lines: [{ accountId: acct['6100'], description: 'Returned cabinets', amount: '200.00', customerId, jobId }],
    });
    expect(credit.total).toBe('-200.00');

    const storedCreditLines = await db
      .select()
      .from(expenseLines)
      .where(eq(expenseLines.expenseId, credit.id));
    expect(storedCreditLines).toHaveLength(1);
    expect(storedCreditLines[0].amount).toBe('-200.00');

    // Job cost across all job reports & billables nets to 0.00 (not 400.00!).
    const jobProf = await jobProfitability(ctx, jobId);
    expect(jobProf.cost).toBe('0.00');

    const jps = await jobProfitabilitySummary(ctx, { from: '2026-02-01', to: '2026-02-28' });
    const jobRow = jps.rows.find((r) => r.id === `jps:job:${jobId}`);
    expect(jobRow?.cells.cost).toBe('0.00');

    const unbilledReport = await unbilledCostsByJob(ctx, { to: '2026-02-28' });
    expect(unbilledReport.rows.find((r) => r.kind === 'grand')?.cells.amount).toBe('0.00');

    const unbilled = await listUnbilled(ctx, customerId);
    const expSum = unbilled.costs
      .filter((c) => c.source === 'expense')
      .reduce((s, c) => s + Number(c.amount), 0);
    expect(expSum).toBe(0);

    // Memo-only edit sending positive amount + isRefund: true (as expenses/page.tsx does) keeps
    // the SAME postedEntryId (plan === 'unchanged') and negative stored line amount.
    const memoEdited = await updateExpense(ctx, credit.id, {
      vendorId,
      date: new Date('2026-02-11'),
      method: 'credit_card',
      isRefund: true,
      paymentAccountId: acct['2100'],
      memo: 'Return receipt #99',
      lines: [{ accountId: acct['6100'], description: 'Returned cabinets', amount: '200.00', customerId, jobId }],
    });
    expect(memoEdited.postedEntryId).toBe(credit.postedEntryId);
    expect(memoEdited.total).toBe('-200.00');
    expect((await getExpense(ctx, credit.id)).lines[0].amount).toBe('-200.00');

    // Amount edit + Undo restores -200.00 cleanly without double-negating.
    const { token } = await prepareUndo(ctx, { resource: 'expenses', kind: 'update', id: credit.id });
    const amountEdited = await updateExpense(ctx, credit.id, {
      vendorId,
      date: new Date('2026-02-11'),
      method: 'credit_card',
      isRefund: true,
      paymentAccountId: acct['2100'],
      memo: 'Partial return',
      lines: [{ accountId: acct['6100'], description: 'Returned cabinets', amount: '150.00', customerId, jobId }],
    });
    expect(amountEdited.total).toBe('-150.00');
    expect((await getExpense(ctx, credit.id)).lines[0].amount).toBe('-150.00');

    await commitUndo(ctx, { resource: 'expenses', kind: 'update', token });
    await performUndo(ctx, token);
    const undone = await getExpense(ctx, credit.id);
    expect(undone.total).toBe('-200.00');
    expect(undone.lines[0].amount).toBe('-200.00');
  });

  // -------------------------------------------------------------------------
  // F1-1: Cash-basis credit memo / vendor credit refunded after `to`
  // -------------------------------------------------------------------------

  it('F1-1: cash-basis P&L does not recognize a credit memo or vendor credit refunded after `to` in the prior period', async () => {
    const cm = await createCreditMemo(ctx, {
      customerId,
      date: new Date('2025-12-10'),
      lines: [{ itemId: null, accountId: acct['4100'], description: 'Year-end refund', quantity: 1, rate: 1000, taxable: false }],
    });
    await refundCreditMemo(ctx, {
      creditMemoId: cm.id,
      bankAccountId: acct['1000'],
      amount: '1000.00',
      date: new Date('2026-01-15'),
    });

    const vc = await createVendorCredit(ctx, {
      vendorId,
      date: new Date('2025-12-12'),
      lines: [{ accountId: acct['6100'], description: 'Vendor rebate', amount: '400.00' }],
    });
    await refundVendorCredit(ctx, {
      vendorCreditId: vc.id,
      bankAccountId: acct['1000'],
      amount: '400.00',
      date: new Date('2026-01-20'),
    });

    // 2025 cash-basis P&L: neither credit was refunded in 2025, so BOTH must be $0.00 in 2025!
    const pl2025 = await profitAndLossCashBasis(ctx, {
      from: new Date('2025-01-01T00:00:00.000Z'),
      to: new Date('2025-12-31T23:59:59.999Z'),
    });
    expect(pl2025.totalIncome).toBe('0.00');
    expect(pl2025.totalExpenses).toBe('0.00');

    // Jan 2026 cash-basis P&L: recognized ONCE on their refund dates!
    const plJan2026 = await profitAndLossCashBasis(ctx, {
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-01-31T23:59:59.999Z'),
    });
    expect(plJan2026.totalIncome).toBe('-1000.00');
    expect(plJan2026.totalExpenses).toBe('-400.00');
  });

  // -------------------------------------------------------------------------
  // F2-1: Open Item Statement PDF multi-page pagination
  // -------------------------------------------------------------------------

  it('F2-1: renderOpenItemStatementPdf paginates across pages and prints every open invoice + final summary', async () => {
    const lines: OpenItemStatement['lines'] = Array.from({ length: 45 }, (_, i) => ({
      docId: `inv-${i + 1}`,
      invoiceId: `inv-${i + 1}`,
      type: 'invoice',
      invoiceNumber: 1001 + i,
      refNumber: String(1001 + i),
      label: `Invoice ${1001 + i}`,
      date: '2026-01-15',
      dueDate: '2026-02-14',
      total: '100.00',
      amountPaid: '0.00',
      balanceDue: '100.00',
      daysPastDue: 10,
      agingBucket: '1-30',
    }));
    const stmt: OpenItemStatement = {
      customer: { id: customerId, displayName: 'Many Invoices LLC', companyName: 'Many Invoices LLC', email: 'ap@many.test' },
      asOf: '2026-02-24',
      lines,
      totalDue: '4500.00',
      aging: {
        current: '0.00',
        days1_30: '4500.00',
        days31_60: '0.00',
        days61_90: '0.00',
        days90Plus: '0.00',
      },
    };

    const bytes = await renderOpenItemStatementPdf(stmt, 'Wave1 Co');
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBeGreaterThanOrEqual(2);

    const itemsDrawn = await drawnText(bytes);
    const texts = new Set(itemsDrawn.map((d) => d.text));
    // Every single invoice from #1001 through #1045 is drawn!
    for (let n = 1001; n <= 1045; n++) {
      expect(texts.has(`#${n}`), `invoice #${n} missing from PDF`).toBe(true);
    }
    // Table header repeated on continuation page(s).
    const headerPages = new Set(itemsDrawn.filter((d) => d.text === 'INVOICE #').map((d) => d.page));
    expect(headerPages.size).toBeGreaterThanOrEqual(2);

    // TOTAL DUE and aging boxes appear on the last page, cleanly above the footer (y >= 46).
    const lastPage = doc.getPageCount();
    const totalDue = itemsDrawn.find((d) => d.text === 'TOTAL DUE');
    expect(totalDue?.page).toBe(lastPage);
    const over90 = itemsDrawn.find((d) => d.text === 'OVER 90 DAYS');
    expect(over90?.page).toBe(lastPage);
    expect(over90!.y).toBeGreaterThan(50);

    // Page numbering on multi-page statements.
    expect(texts.has(`Page 1 of ${lastPage}`)).toBe(true);
    expect(texts.has(`Page ${lastPage} of ${lastPage}`)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // H1-2: Company backup restore after voided landed-cost allocation + bill edit
  // -------------------------------------------------------------------------

  it('H1-2: restoreCompanyBackup succeeds when a voided landed-cost allocation points at a replaced billLineId', async () => {
    const receipt = await createItemReceipt(ctx, {
      vendorId,
      date: new Date('2026-03-01'),
      reference: 'IR-LC-1',
      lines: [{ itemId: invItemId, quantity: 10, unitCost: 20 }],
    });
    const bill = await createBill(ctx, {
      vendorId,
      billNumber: 'FRT-H12',
      date: new Date('2026-03-02'),
      lines: [{ accountId: acct['6200'], description: 'Freight charge', amount: 30 }],
    });
    const billFull = await getBill(ctx, bill.id);
    const origLineId = billFull.lines[0].id;

    const alloc = await allocateLandedCost(ctx, {
      billId: bill.id,
      billLineId: origLineId,
      method: 'quantity',
      itemReceiptIds: [receipt.id],
    });
    await voidLandedCostAllocation(ctx, alloc.id);

    // Edit the bill as the app instructs: bill_lines are deleted and re-inserted with new UUIDs,
    // leaving landed_cost_allocations.bill_line_id pointing at the deleted origLineId.
    await updateBill(ctx, bill.id, {
      vendorId,
      billNumber: 'FRT-H12',
      date: new Date('2026-03-02'),
      lines: [{ accountId: acct['6200'], description: 'Freight charge revised', amount: 35 }],
    });

    const { buffer } = await createCompanyBackup(db, ctx.companyId, { dataDir: SRC_DIR });
    const restored = await restoreCompanyBackup(db, buffer, {
      ownerId: userId,
      name: 'Wave1 Restored H12',
      dataDir: SRC_DIR,
    });
    const restoredAllocs = await db
      .select()
      .from(landedCostAllocations)
      .where(eq(landedCostAllocations.companyId, restored.companyId));
    expect(restoredAllocs).toHaveLength(1);
    expect(restoredAllocs[0].status).toBe('void');
    expect(restoredAllocs[0].billLineId).toBe(origLineId);
  });

  // -------------------------------------------------------------------------
  // H1-1: Portable file snapshot consistency under concurrent posting
  // -------------------------------------------------------------------------

  it('H1-1: createPortableCompanyFile stays restorable even when a posting runs concurrently', async () => {
    const [portable] = await Promise.all([
      createPortableCompanyFile(ctx, { dataDir: SRC_DIR }),
      createInvoice(ctx, {
        customerId,
        date: new Date('2026-03-05'),
        lines: [{ itemId: itemAId, description: 'Concurrent sale', quantity: 1, rate: 123.45, taxable: false }],
      }),
    ]);

    const res = await restorePortableCompanyFile(portable.buffer, RESTORE_DIR);
    expect(res.verified.ledgersBalanced).toBe(true);
    expect(res.verified.tables).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // G3-3: Accountant's Copy kept tax rates on invoices, sales receipts, credit memos
  // -------------------------------------------------------------------------

  it('G3-3: withAccountantTaxRates preserves accountant tax rates when client tax rate changed', async () => {
    // Client's tax rate is 10% (and line tax rate is 5%), while accountant's file had 8% (and 4%).
    const inv = await withAccountantTaxRates(
      { taxRateValue: '0.080000', lineTaxRates: { [lineTaxRateId]: '0.040000' } },
      () =>
        createInvoice(ctx, {
          customerId,
          date: new Date('2026-03-10'),
          taxRateId,
          lines: [
            { itemId: itemAId, description: 'Header taxed', quantity: 1, rate: 100, taxable: true },
            { itemId: itemAId, description: 'Line taxed', quantity: 1, rate: 100, taxable: true, taxRateId: lineTaxRateId },
          ],
        }),
    );
    expect(inv.taxAmount).toBe('12.00'); // 8 + 4, NOT 10 + 5 = 15!
    expect(inv.taxRateValue).toBe('0.080000');

    const sr = await withAccountantTaxRates({ taxRateValue: '0.080000' }, () =>
      createSalesReceipt(ctx, {
        customerId,
        date: new Date('2026-03-10'),
        depositAccountId: acct['1000'],
        taxRateId,
        lines: [{ itemId: itemAId, description: 'Counter sale', quantity: 1, rate: 100, taxable: true }],
      }),
    );
    expect(sr.taxAmount).toBe('8.00');

    const cm = await withAccountantTaxRates({ taxRateValue: '0.080000' }, () =>
      createCreditMemo(ctx, {
        customerId,
        date: new Date('2026-03-10'),
        taxRateId,
        lines: [{ itemId: itemAId, description: 'Return', quantity: 1, rate: 100, taxable: true }],
      }),
    );
    expect(cm.taxAmount).toBe('8.00');
  });

  // -------------------------------------------------------------------------
  // A2a-2: Condense safety + closing-date lock when postedEntryId is null
  // -------------------------------------------------------------------------

  it('A2a-2: refuses void and edit on condensed expenses, invoices, sales receipts, and credit memos (drafts allowed) and enforces closing-date lock', async () => {
    const exp = await createExpense(ctx, {
      vendorId,
      date: new Date('2024-06-15'),
      method: 'check',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6100'], description: 'Old check', amount: '75.00' }],
    });
    const inv = await createInvoice(ctx, {
      customerId,
      date: new Date('2024-06-15'),
      lines: [{ itemId: itemAId, description: 'Old inv', quantity: 1, rate: 100, taxable: false }],
    });
    const draftInv = await createInvoice(ctx, {
      customerId,
      date: new Date('2024-06-15'),
      status: 'draft',
      lines: [{ itemId: itemAId, description: 'Old draft', quantity: 1, rate: 100, taxable: false }],
    });
    const sr = await createSalesReceipt(ctx, {
      customerId,
      date: new Date('2024-06-15'),
      depositAccountId: acct['1000'],
      lines: [{ itemId: itemAId, description: 'Old sr', quantity: 1, rate: 100, taxable: false }],
    });
    const cm = await createCreditMemo(ctx, {
      customerId,
      date: new Date('2024-06-15'),
      lines: [{ itemId: itemAId, description: 'Old cm', quantity: 1, rate: 50, taxable: false }],
    });

    // Simulate closing-date lock when postedEntryId is NULL (even before condense).
    await db.update(expenses).set({ postedEntryId: null }).where(eq(expenses.id, exp.id));
    await db.update(invoices).set({ postedEntryId: null }).where(eq(invoices.id, inv.id));
    await db.update(salesReceipts).set({ postedEntryId: null }).where(eq(salesReceipts.id, sr.id));
    await db.update(creditMemos).set({ postedEntryId: null }).where(eq(creditMemos.id, cm.id));

    await setClosingDate(ctx, { closingDate: '2024-12-31', password: 'secret-close-pw' });
    await expect(voidExpense(ctx, exp.id)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await expect(voidInvoice(ctx, inv.id)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await expect(voidSalesReceipt(ctx, sr.id)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await expect(voidCreditMemo(ctx, cm.id)).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });

    // Stamp condensedBeforeDate as Condense Data does: all 4 refuse edit and void with condensed=true.
    const [coRow] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
    await db
      .update(companies)
      .set({ settings: { ...(coRow?.settings as Record<string, unknown> | null), condensedBeforeDate: '2025-01-01' } as never })
      .where(eq(companies.id, ctx.companyId));

    await expect(voidExpense(ctx, exp.id)).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });
    await expect(
      updateExpense(ctx, exp.id, {
        vendorId,
        date: new Date('2026-03-15'),
        method: 'check',
        paymentAccountId: acct['1000'],
        lines: [{ accountId: acct['6100'], description: 'Moved check', amount: '75.00' }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });

    await expect(voidInvoice(ctx, inv.id)).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });
    await expect(
      updateInvoice(ctx, inv.id, {
        customerId,
        date: new Date('2026-03-15'),
        lines: [{ itemId: itemAId, description: 'Moved inv', quantity: 1, rate: 100, taxable: false }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });

    await expect(voidSalesReceipt(ctx, sr.id)).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });
    await expect(
      updateSalesReceipt(ctx, sr.id, {
        customerId,
        date: new Date('2026-03-15'),
        depositAccountId: acct['1000'],
        lines: [{ itemId: itemAId, description: 'Moved sr', quantity: 1, rate: 100, taxable: false }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });

    await expect(voidCreditMemo(ctx, cm.id)).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });
    await expect(
      updateCreditMemo(ctx, cm.id, {
        customerId,
        date: new Date('2026-03-15'),
        lines: [{ itemId: itemAId, description: 'Moved cm', quantity: 1, rate: 50, taxable: false }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', details: { condensed: true } });

    // A draft invoice was never posted and is still editable and voidable.
    const editedDraft = await updateInvoice(ctx, draftInv.id, {
      customerId,
      date: new Date('2024-06-15'),
      memo: 'draft still editable',
      lines: [{ itemId: itemAId, description: 'Old draft', quantity: 1, rate: 120, taxable: false }],
    });
    expect(editedDraft.total).toBe('120.00');
    const voidedDraft = await voidInvoice(ctx, draftInv.id);
    expect(voidedDraft.status).toBe('void');

    // Sanity: books remain balanced throughout all operations.
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });
});
