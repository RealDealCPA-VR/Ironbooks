/**
 * Gap audit 2026-12-20, batch B080: report QuickZoom links that opened something other than the
 * number clicked.
 *
 *  - F56-05 The A/R and A/P graphs drawn for a past date opened their reports as of today (and an
 *    A/R slice for a customer took in its jobs).
 *  - F56-07 Advanced Reporting over item sales had no QuickZoom at all.
 *  - F56-08 Open Purchase Orders, Open Sales Orders, Item Price List and Item Listing rows opened
 *    the whole list instead of the record.
 *  - F56-09 Bills & Applied Payments: the payment and credit rows could not be opened.
 *  - F56-10 The Purchases summaries dropped their other filters from the link.
 *
 * Each link is followed the way the screen does (the report it names, with its parameters) and the
 * report it opens must add up to the number it was clicked on.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import {
  accounts,
  billPayments,
  bills,
  companies,
  items,
  journalEntryLines,
  purchaseOrderLines,
  purchaseOrders,
  salesOrderLines,
  salesOrders,
  users,
  vendorCredits,
  vendors,
  vendorTypes,
} from '@/lib/db/schema';
import type { StdReport } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createItem } from './items';
import { createInvoice } from './invoices';
import { receivePayment } from './payments';
import { createBill } from './bills';
import { payBillsWithCredits } from './billPayments';
import { applyToBill, createVendorCredit } from './vendorCredits';
import { createManualEntry } from './journal';
import { runStandardReport } from './reportRegistry';
import { graphData, pivotReport } from './reportsAnalysis';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B080-report-links');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const S: Record<string, string> = {};
const D = (s: string) => new Date(`${s}T12:00:00.000Z`);
const YEAR = { from: '2026-01-01', to: '2026-12-31' };

/** Run the report a QuickZoom link names, with the link's parameters. */
async function follow(href: string): Promise<StdReport> {
  const u = new URL(href, 'http://app.local');
  const key = u.pathname.replace(/^\/reports\/(std\/)?/, '');
  return runStandardReport(ctx, key, Object.fromEntries(u.searchParams));
}
const grand = (r: StdReport, col: string) => r.rows.find((x) => x.kind === 'grand')?.cells[col];
const sumData = (r: StdReport, col: string) =>
  r.rows.filter((x) => x.kind === 'data').reduce((s, x) => s + Number(x.cells[col] ?? 0), 0).toFixed(2);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'owner@gf-b080.test', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B080 Links Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) A[a.code] = a.id;

  // Items, customers (Kitchen is Acme's job), vendors (Local Supply is a "Suppliers" vendor).
  S.widget = (await createItem(ctx, { name: 'Widget', type: 'non_inventory', salesPrice: '100.00', purchaseCost: 10, incomeAccountId: A['4000'], expenseAccountId: A['6300'] } as never)).id;
  S.gadget = (await createItem(ctx, { name: 'Gadget', type: 'non_inventory', salesPrice: '50.00', purchaseCost: 5, incomeAccountId: A['4000'], expenseAccountId: A['6300'] } as never)).id;
  S.old = (await createItem(ctx, { name: 'Old Part', type: 'non_inventory', incomeAccountId: A['4000'], expenseAccountId: A['6300'] } as never)).id;
  await db.update(items).set({ isActive: false }).where(eq(items.id, S.old));
  S.acme = (await createCustomer(ctx, { displayName: 'Acme' })).id;
  S.kitchen = (await createCustomer(ctx, { displayName: 'Kitchen', parentId: S.acme } as never)).id;
  S.local = (await createVendor(ctx, { displayName: 'Local Supply' } as never)).id;
  S.other = (await createVendor(ctx, { displayName: 'Other Supply' } as never)).id;
  const [type] = await db.insert(vendorTypes).values({ companyId: company.id, name: 'Suppliers' }).returning();
  S.suppliers = type.id;
  await db.update(vendors).set({ vendorTypeId: type.id }).where(eq(vendors.id, S.local));

  // Sales: Acme 2 Widgets (200) in January, paid in March; its job Kitchen 1 Gadget (50) in February.
  const inv1 = await createInvoice(ctx, { customerId: S.acme, date: D('2026-01-10'), lines: [{ itemId: S.widget, quantity: 2, rate: '100.00', taxable: false }] } as never);
  await createInvoice(ctx, { customerId: S.kitchen, date: D('2026-02-05'), lines: [{ itemId: S.gadget, quantity: 1, rate: '50.00', taxable: false }] } as never);
  await receivePayment(ctx, {
    customerId: S.acme,
    date: D('2026-03-15'),
    method: 'check',
    amount: '200.00',
    depositAccountId: A['1000'],
    applications: [{ invoiceId: inv1.id, amountApplied: '200.00' }],
  } as never);

  // Purchases: Local buys 3 Widgets (30) and 2 Gadgets (10), Other 1 Widget (10); Local returns a Widget.
  const billA = await createBill(ctx, {
    vendorId: S.local,
    billNumber: 'A-1',
    date: D('2026-01-05'),
    lines: [{ itemId: S.widget, quantity: 3, unitCost: 10 }, { itemId: S.gadget, quantity: 2, unitCost: 5 }],
  } as never);
  S.billA = billA.id;
  await createBill(ctx, { vendorId: S.other, billNumber: 'O-1', date: D('2026-01-06'), lines: [{ itemId: S.widget, quantity: 1, unitCost: 10 }] } as never);
  const credit = await createVendorCredit(ctx, { vendorId: S.local, date: D('2026-01-08'), refNumber: 'VC-7', lines: [{ itemId: S.widget, quantity: 1, unitCost: 10 }] } as never);
  S.credit = credit.id;
  await applyToBill(ctx, { vendorCreditId: credit.id, billId: billA.id, amount: '10.00' });
  // A General Journal vendor credit (Dr A/P naming Local) applied with 5.00 of cash in Pay Bills.
  const je = await createManualEntry(ctx, {
    date: D('2026-01-09'),
    description: 'JE vendor credit',
    lines: [
      { accountId: A['2000'], debit: '4.00', entityType: 'vendor', entityId: S.local },
      { accountId: A['6000'], credit: '4.00' },
    ],
  });
  S.je = je.id;
  const [jeLine] = await db.select().from(journalEntryLines).where(and(eq(journalEntryLines.journalEntryId, je.id), eq(journalEntryLines.accountId, A['2000'])));
  const paid = await payBillsWithCredits(ctx, {
    vendorId: S.local,
    date: D('2026-01-20'),
    method: 'check',
    paymentAccountId: A['1000'],
    applications: [{ billId: billA.id, amountApplied: '5.00' }],
    journalCredits: [{ journalLineId: jeLine.id, billId: billA.id, amount: '4.00' }],
  } as never);
  S.payment = paid.payment!.id;
  // A bill whose credited amount came from elsewhere (an import, say): no credit to open.
  const billC = await createBill(ctx, { vendorId: S.local, billNumber: 'C-1', date: D('2026-01-07'), lines: [{ accountId: A['6300'], amount: '20.00' }] } as never);
  S.billC = billC.id;
  await db.update(bills).set({ amountCredited: '3.00', balanceDue: '17.00' }).where(eq(bills.id, billC.id));

  // An open purchase order and an open sales order.
  const [po] = await db.insert(purchaseOrders).values({ companyId: company.id, vendorId: S.local, poNumber: 9, date: D('2026-03-11'), total: '40' }).returning();
  await db.insert(purchaseOrderLines).values({ purchaseOrderId: po.id, itemId: S.widget, quantity: '4', quantityBilled: '0', rate: '10', amount: '40' });
  S.po = po.id;
  const [so] = await db.insert(salesOrders).values({ companyId: company.id, customerId: S.acme, orderNumber: 7, date: D('2026-03-10'), total: '300' }).returning();
  await db.insert(salesOrderLines).values({ salesOrderId: so.id, itemId: S.widget, quantity: '3', quantityInvoiced: '0', rate: '100', amount: '300' });
  S.so = so.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('F56-05 A/R and A/P graphs keep their As-of date', () => {
  it('a customer slice opens that customer:job alone as of the graph date, and ties to it', async () => {
    const g = await graphData(ctx, 'ar', { asOf: '2026-02-28' } as never);
    const acme = g.breakdown!.find((b) => b.label === 'Acme')!;
    expect(acme.value).toBe(200);
    expect(acme.href).toContain('to=2026-02-28');
    expect(acme.href).toContain(`customerJobId=${S.acme}`);
    // The invoice was paid in March: as of February the balance is 200 (as of today it is 0), and
    // the job's 50 is its own slice.
    expect(sumData(await follow(acme.href!), 'amount')).toBe('200.00');
    const kitchen = g.breakdown!.find((b) => b.value === 50)!;
    expect(sumData(await follow(kitchen.href!), 'amount')).toBe('50.00');
  });

  it('a bar opens the aging detail as of the graph date', async () => {
    const g = await graphData(ctx, 'ar', { asOf: '2026-02-28' } as never);
    expect(g.hrefs![0]).toBe('/reports/ar-aging-detail?asOf=2026-02-28');
    const total = g.series[0].values.reduce((a, b) => a + b, 0);
    expect(Number(grand(await follow(g.hrefs![0]), 'open'))).toBe(total);
    const ap = await graphData(ctx, 'ap', { to: '2026-01-31' } as never);
    expect(ap.hrefs!.every((h) => h === '/reports/ap-aging-detail?asOf=2026-01-31')).toBe(true);
    const local = ap.breakdown!.find((b) => b.label === 'Local Supply')!;
    expect(local.href).toContain('to=2026-01-31');
  });
});

describe('F56-07 Advanced Reporting over item sales has QuickZoom', () => {
  it('customer × item cells and rows open Sales by Customer Detail and tie to the number', async () => {
    const r = await pivotReport(ctx, { rows: 'customer', cols: 'item', measure: 'amount', source: 'sales', ...YEAR });
    const widgetCol = r.columns.find((c) => c.header === 'Widget')!.key;
    const acme = r.rows.find((x) => x.id === `pv:${S.acme}`)!;
    expect(acme.cells[widgetCol]).toBe('200.00');
    const cell = acme.hrefs?.[widgetCol];
    expect(cell).toMatch(/^\/reports\/std\/sales-by-customer-detail\?/);
    expect(grand(await follow(cell!), 'amount')).toBe('200.00');
    // The row (and its TOTAL) is Acme's own sales, not its job's too.
    expect(acme.cells.total).toBe('200.00');
    expect(grand(await follow(acme.href!), 'amount')).toBe('200.00');
    const kitchen = r.rows.find((x) => x.id === `pv:${S.kitchen}`)!;
    expect(grand(await follow(kitchen.href!), 'amount')).toBe('50.00');
  });

  it('month × item cells open Sales by Item Detail for that month', async () => {
    const r = await pivotReport(ctx, { rows: 'month', cols: 'item', measure: 'quantity', source: 'sales', ...YEAR });
    const gadgetCol = r.columns.find((c) => c.header === 'Gadget')!.key;
    const feb = r.rows.find((x) => x.id === 'pv:2026-02')!;
    const href = feb.hrefs?.[gadgetCol];
    expect(href).toMatch(/^\/reports\/std\/sales-by-item-detail\?/);
    expect(href).toContain('from=2026-02-01');
    expect(href).toContain('to=2026-02-28');
    expect(grand(await follow(href!), 'qty')).toBe('1.0000');
    const byItem = await pivotReport(ctx, { rows: 'item', measure: 'amount', source: 'sales', ...YEAR });
    const widget = byItem.rows.find((x) => x.id === `pv:${S.widget}`)!;
    expect(grand(await follow(widget.href!), 'amount')).toBe(widget.cells.total);
  });

  it('the links keep the table on accrual when the company reports on the cash basis', async () => {
    // Kitchen's 50.00 invoice is unpaid: on the cash basis its sales detail is empty. The table
    // reads accrual sales, so its links must say so rather than take the company's report basis.
    const [co] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
    await db.update(companies).set({ settings: { ...((co.settings as object) ?? {}), reportBasis: 'cash' } as never }).where(eq(companies.id, ctx.companyId));
    try {
      const r = await pivotReport(ctx, { rows: 'customer', cols: 'item', measure: 'amount', source: 'sales', ...YEAR });
      const kitchen = r.rows.find((x) => x.id === `pv:${S.kitchen}`)!;
      expect(kitchen.href).toContain('basis=accrual');
      expect(grand(await follow(kitchen.href!), 'amount')).toBe('50.00');
      const gadgetCol = r.columns.find((c) => c.header === 'Gadget')!.key;
      expect(grand(await follow(kitchen.hrefs![gadgetCol]), 'amount')).toBe('50.00');
    } finally {
      await db.update(companies).set({ settings: co.settings as never }).where(eq(companies.id, ctx.companyId));
    }
  });
});

describe('F56-08 list report rows open the record', () => {
  it('open purchase and sales orders open that order', async () => {
    const po = await runStandardReport(ctx, 'open-purchase-orders', {});
    expect(po.rows.find((x) => x.kind === 'data')?.href).toBe(`/purchase-orders?focus=${S.po}`);
    const so = await runStandardReport(ctx, 'open-sales-orders-by-customer', {});
    expect(so.rows.find((x) => x.kind === 'data')?.href).toBe(`/sales-orders?focus=${S.so}`);
  });

  it('item lists open the item; an inactive one with Show inactive on', async () => {
    const prices = await runStandardReport(ctx, 'item-price-list', {});
    expect(prices.rows.find((x) => x.id === `ipl:${S.widget}`)?.href).toBe(`/items?focus=${S.widget}`);
    const listing = await runStandardReport(ctx, 'item-listing', {});
    expect(listing.rows.find((x) => x.id === `il:${S.gadget}`)?.href).toBe(`/items?focus=${S.gadget}`);
    expect(listing.rows.find((x) => x.id === `il:${S.old}`)?.href).toBe(`/items?focus=${S.old}&inactive=1`);
  });
});

describe('F56-09 Bills & Applied Payments rows open their transactions', () => {
  it('the payment and each credit open their own posted entry, and the rows still add up', async () => {
    const r = await runStandardReport(ctx, 'bills-applied-payments', { from: '2026-01-01', to: '2026-01-31', vendorId: S.local });
    const under = (billId: string) => r.rows.filter((x) => x.parentId === `bap:${billId}`);
    const [pay] = await db.select().from(billPayments).where(eq(billPayments.id, S.payment));
    const [vc] = await db.select().from(vendorCredits).where(eq(vendorCredits.id, S.credit));

    const a = under(S.billA).map((x) => `${x.cells.type}|${x.cells.date ?? ''}|${x.cells.num ?? ''}|${x.cells.amount}|${x.entryId ?? ''}`);
    expect(a).toEqual([
      `Bill Pmt|2026-01-20|${pay.reference ?? ''}|-5.00|${pay.postedEntryId}`,
      `Bill Credit|2026-01-08|VC-7|-10.00|${vc.postedEntryId}`,
      `General Journal|2026-01-09|${a[2].split('|')[2]}|-4.00|${S.je}`,
    ]);
    expect(pay.postedEntryId).toBeTruthy();
    expect(vc.postedEntryId).toBeTruthy();
    // A credited amount with no credit behind it stays one row with nothing to open.
    const c = under(S.billC);
    expect(c.map((x) => `${x.cells.type}|${x.cells.memo}|${x.cells.amount}|${x.entryId ?? ''}`)).toEqual(['Bill Credit|Credits applied|-3.00|']);
    // 40 - 5 - 10 - 4 for bill A, 20 - 3 for bill C.
    expect(grand(r, 'amount')).toBe('38.00');
    expect(sumData(r, 'amount')).toBe('38.00');
  });
});

describe('F56-10 Purchases summaries carry their filters into the detail', () => {
  it('a vendor row on a one-item summary opens that item from that vendor only', async () => {
    const r = await runStandardReport(ctx, 'purchases-by-vendor-summary', { ...YEAR, itemId: S.widget });
    const local = r.rows.find((x) => x.id === `pbs:vendor:${S.local}`)!;
    expect(local.cells.amount).toBe('20.00'); // 30 bought - 10 returned
    expect(grand(await follow(local.href!), 'amount')).toBe('20.00');
  });

  it('an item row on a one-vendor summary opens that vendor only', async () => {
    const r = await runStandardReport(ctx, 'purchases-by-item-summary', { ...YEAR, vendorId: S.local });
    const widget = r.rows.find((x) => x.id === `pbs:item:${S.widget}`)!;
    expect(widget.cells.amount).toBe('20.00');
    expect(grand(await follow(widget.href!), 'amount')).toBe('20.00');
  });

  it('an item row on a Vendor Type summary opens that type only, and the detail applies it', async () => {
    const r = await runStandardReport(ctx, 'purchases-by-item-summary', { ...YEAR, vendorTypeId: S.suppliers });
    const widget = r.rows.find((x) => x.id === `pbs:item:${S.widget}`)!;
    expect(widget.cells.amount).toBe('20.00'); // Other Supply's Widget is not a supplier's
    expect(widget.href).toContain(`vendorTypeId=${S.suppliers}`);
    expect(grand(await follow(widget.href!), 'amount')).toBe('20.00');
    // Unfiltered, the same item is 30.00 (Other Supply's 10.00 too).
    expect(grand(await runStandardReport(ctx, 'purchases-by-item-detail', { ...YEAR, itemId: S.widget }), 'amount')).toBe('30.00');
  });
});
