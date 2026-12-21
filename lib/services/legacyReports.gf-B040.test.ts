/**
 * Gap audit 2026-12-20, batch B040 (F34-02): three report services are no longer called by any
 * screen (the screens use the report engine), but agent access still reads them through their API
 * routes, so they stay: GET /api/sales-orders/backorders (backorderReport), GET
 * /api/journal-entries/adjusting (getAdjustingEntries) and GET /api/pay-liabilities/sales-tax
 * (salesTaxLiabilityByAgency). An agent must get the same answer the report on screen shows, so each
 * one is checked here against its report-engine twin.
 *
 * backorderReport used to list a sales order's subtotal line as backordered forever (a subtotal is
 * never ordered goods), while Open Sales Orders by Item leaves it out.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, salesOrderLines, users } from '@/lib/db/schema';
import type { StdReport } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createItem } from './items';
import { createInvoice } from './invoices';
import { createManualEntry, getAdjustingEntries, voidEntry } from './journal';
import { paySalesTaxAgencies, salesTaxLiabilityByAgency } from './liabilityPayments';
import { runStandardReport } from './reportRegistry';
import { backorderReport, convertToInvoice, createSalesOrder } from './salesOrders';
import { createTaxAgency, createTaxRate } from './salesTax';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B040-legacy-reports');

let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let customerId: string;

const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const dataRows = (r: StdReport) => r.rows.filter((row) => row.kind === 'data');
const grand = (r: StdReport) => r.rows.find((row) => row.kind === 'grand')!;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'owner@b040.test', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B040 Reports', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  customerId = (await createCustomer(ctx, { displayName: 'Backorder Customer' })).id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('backorders (GET /api/sales-orders/backorders) match Open Sales Orders by Item', () => {
  it('a subtotal line left on a partly invoiced order is not a backorder', async () => {
    const subtotal = (await createItem(ctx, { name: 'Subtotal', type: 'subtotal' })).id;
    const order = await createSalesOrder(ctx, {
      customerId,
      date: d('2026-06-01'),
      lines: [
        { description: 'Widget A', quantity: 5, rate: '100.00' },
        { description: 'Widget B', quantity: 2, rate: '250.00' },
        { itemId: subtotal, description: 'Subtotal', quantity: 1, rate: '0' },
      ],
    });
    const lines = await db
      .select()
      .from(salesOrderLines)
      .where(eq(salesOrderLines.salesOrderId, order.id))
      .orderBy(salesOrderLines.lineOrder);
    // Ship 2 of the 5 Widget A only: the order is partly invoiced.
    await convertToInvoice(ctx, order.id, { lines: [{ lineId: lines[0].id, quantity: 2 }] });

    const agent = (await backorderReport(ctx)).filter((r) => r.salesOrderId === order.id);
    const screen = dataRows(await runStandardReport(ctx, 'open-sales-orders-by-item', {}));
    const byLine = new Map(screen.map((r) => [String(r.id).replace('oso:l:', ''), r.cells.backordered]));

    expect(agent.map((r) => r.description).sort()).toEqual(['Widget A', 'Widget B']);
    expect(agent.some((r) => r.lineId === lines[2].id)).toBe(false);
    // Every line the agent sees is on the report with the same quantity, and nothing more.
    expect(agent.map((r) => [r.lineId, r.quantityBackordered]).sort()).toEqual(
      [...byLine.entries()].filter(([id]) => lines.some((l) => l.id === id)).sort(),
    );
    expect(agent.find((r) => r.description === 'Widget A')!.quantityBackordered).toBe('3.0000');
  });
});

describe('adjusting entries (GET /api/journal-entries/adjusting) match the Adjusting Journal Entries report', () => {
  it('the same entries and totals for a month, posted only', async () => {
    const entry = (date: string, amount: string, isAdjusting: boolean) =>
      createManualEntry(ctx, {
        date: d(date),
        description: `Adjust ${amount}`,
        isAdjusting,
        lines: [
          { accountId: acct['6000'] ?? acct['6100'], debit: amount },
          { accountId: acct['1000'], credit: amount },
        ],
      });
    const first = await entry('2026-06-01', '10.00', true);
    const last = await entry('2026-06-30', '25.00', true);
    await entry('2026-06-15', '99.00', false); // not adjusting
    const voided = await entry('2026-06-20', '40.00', true);
    await voidEntry(ctx, voided.id);
    await entry('2026-07-01', '7.00', true); // next month

    // The route turns ?to=2026-06-30 into the end of that day.
    const agent = await getAdjustingEntries(ctx, { from: d('2026-06-01'), to: new Date(Date.UTC(2026, 5, 30, 23, 59, 59, 999)) });
    const screen = await runStandardReport(ctx, 'adjusting-journal-entries', { from: '2026-06-01', to: '2026-06-30' });

    const screenEntries = screen.rows.filter((r) => r.kind === 'section').map((r) => r.entryId);
    expect(agent.entries.map((e) => e.id)).toEqual(screenEntries);
    expect(agent.entries.map((e) => e.id)).toEqual([first.id, last.id]);
    expect(agent.totalDebit).toBe('35.00');
    expect(grand(screen).cells.debit).toBe(agent.totalDebit);
    expect(grand(screen).cells.credit).toBe(agent.totalCredit);
  });
});

describe('sales tax by agency (GET /api/pay-liabilities/sales-tax) matches the Sales Tax Liability report', () => {
  it('the same balance, collected and paid figures', async () => {
    const agency = (await createTaxAgency(ctx, { name: 'State Revenue' })).id;
    const rate = (await createTaxRate(ctx, { name: 'State 6%', rate: '0.06', agencyId: agency })).id;
    await createInvoice(ctx, {
      customerId,
      date: d('2026-08-05'),
      taxRateId: rate,
      lines: [{ description: 'Taxable work', quantity: 1, rate: '500.00' }],
    });
    await paySalesTaxAgencies(ctx, {
      date: d('2026-08-20'),
      paymentAccountId: acct['1000'],
      payments: [{ agencyId: agency, amount: '10.00' }],
    });
    const range = { from: d('2026-08-01'), to: d('2026-08-31') };
    const agent = await salesTaxLiabilityByAgency(ctx, { ...range, basis: 'accrual' });
    const screen = await runStandardReport(ctx, 'sales-tax-liability', { from: '2026-08-01', to: '2026-08-31', basis: 'accrual' });
    const row = agent.rows.find((r) => r.agencyId === agency)!;
    const screenRow = screen.rows.find((r) => r.id === `stl:${agency}`)!;

    expect(row.collected).toBe('30.00');
    expect(row.paid).toBe('10.00');
    expect(row.balance).toBe('20.00');
    expect(screenRow.cells.balance).toBe(row.balance);
    expect(screenRow.cells.paid).toBe(row.paid);
    expect(grand(screen).cells.balance).toBe(agent.totalBalance);
    expect(agent.tiesToGl).toBe(true);
  });
});
