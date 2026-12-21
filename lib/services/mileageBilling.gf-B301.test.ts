/**
 * Billable mileage reaches the invoice (gap audit B301: F48-05 / F49-05, migration 0102).
 *
 * QB Enter Vehicle Mileage: a billable trip names the customer and the item it is billed as, and
 * Add Time/Costs > Mileage bills it as miles x the item's sales price to the item's income
 * account. The invoice that billed it is kept on the trip; voiding the invoice, or an edit that
 * removes the line, puts the trip back; a billed trip can't be deleted or have its billing fields
 * changed. Unbilled Costs by Job lists unbilled trips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, customers, items, mileageLogs, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createInvoiceWithBillables, listUnbilled } from './billables';
import { getInvoice, updateInvoice, voidInvoice } from './invoices';
import { deleteMileage, listMileage, logMiles, updateMileage } from './mileage';
import { unbilledCostsByJob } from './reportsJobsTime';
import { billableSelectionSchema, createInvoiceBodySchema, hasBillableSelection } from '@/lib/validation/invoices';
import { logMilesSchema } from '@/lib/validation/mileage';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B301-mileage-billing');

let db: DB;
let ctx: ServiceContext;
let customerId: string;
let otherCustomerId: string;
let incomeId: string;
let mileageItemId: string;
let inventoryItemId: string;
let unpricedItemId: string;

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const tripRow = async (id: string) => (await db.select().from(mileageLogs).where(eq(mileageLogs.id, id)))[0];

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b301-miles.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Miles Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  const revenue = await db.select().from(accounts).where(and(eq(accounts.companyId, company.id), eq(accounts.type, 'revenue')));
  incomeId = revenue[0].id;
  customerId = (await db.insert(customers).values({ companyId: company.id, displayName: 'Acme' }).returning())[0].id;
  otherCustomerId = (await db.insert(customers).values({ companyId: company.id, displayName: 'Beta' }).returning())[0].id;
  mileageItemId = (
    await db.insert(items).values({ companyId: company.id, name: 'Mileage', type: 'service', salesPrice: '0.85', incomeAccountId: incomeId, taxable: false }).returning()
  )[0].id;
  unpricedItemId = (
    await db.insert(items).values({ companyId: company.id, name: 'Travel', type: 'other_charge', incomeAccountId: incomeId, taxable: false }).returning()
  )[0].id;
  inventoryItemId = (await db.insert(items).values({ companyId: company.id, name: 'Widget', type: 'inventory', salesPrice: '10.00' }).returning())[0].id;
}, 120000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('a billable trip names the item it is billed as', () => {
  it('takes a service / other charge / non-inventory item, and refuses an inventory part', async () => {
    const t = await logMiles(ctx, { date: day('2026-03-02'), miles: '10', customerId, billable: true, itemId: mileageItemId, purpose: 'Site visit' });
    expect(t.itemId).toBe(mileageItemId);
    expect(t.itemName).toBe('Mileage');
    expect(t.billedInvoiceId).toBeNull();
    await expect(logMiles(ctx, { date: day('2026-03-02'), miles: '5', customerId, billable: true, itemId: inventoryItemId })).rejects.toThrow(
      /service, other charge or non-inventory/,
    );
    // The API takes the item too.
    expect(logMilesSchema.parse({ miles: '1', itemId: mileageItemId }).itemId).toBe(mileageItemId);
  });
});

describe('billing a trip on an invoice', () => {
  let tripId: string;
  let noItemTripId: string;
  let invoiceId: string;

  it('lists unbilled billable trips that name an item, at miles x the item price', async () => {
    tripId = (await logMiles(ctx, { date: day('2026-03-05'), miles: '42.5', customerId, billable: true, itemId: mileageItemId, purpose: 'Client visit' })).id;
    noItemTripId = (await logMiles(ctx, { date: day('2026-03-06'), miles: '7', customerId, billable: true })).id;
    const internal = (await logMiles(ctx, { date: day('2026-03-06'), miles: '9', customerId, itemId: mileageItemId })).id;
    const other = (await logMiles(ctx, { date: day('2026-03-06'), miles: '3', customerId: otherCustomerId, billable: true, itemId: mileageItemId })).id;

    const u = await listUnbilled(ctx, customerId);
    const trip = u.mileage.find((m) => m.id === tripId)!;
    expect(trip).toMatchObject({ miles: '42.50', itemId: mileageItemId, itemName: 'Mileage', rate: '0.85', amount: '36.13', description: 'Client visit' });
    const ids = u.mileage.map((m) => m.id);
    expect(ids).not.toContain(noItemTripId); // no item: not offered
    expect(ids).not.toContain(internal); // not billable
    expect(ids).not.toContain(other); // another customer's
  });

  it('Unbilled Costs by Job lists the trip before it is billed', async () => {
    const r = await unbilledCostsByJob(ctx, {} as never);
    const row = r.rows.find((x) => x.cells.type === 'Mileage' && String(x.cells.memo).includes('Client visit'));
    expect(row).toBeTruthy();
    expect(String(row!.cells.memo)).toContain('42.50 mi');
    expect(Number(row!.cells.amount)).toBeCloseTo(36.13, 2);
  });

  it('bills it as the item: miles x price, linked to the trip, and stamps the trip in the same transaction', async () => {
    const body = createInvoiceBodySchema.parse({ customerId, date: '2026-03-31', lines: [], billables: { mileageLogIds: [tripId] } });
    expect(hasBillableSelection(body.billables)).toBe(true);
    const inv = await createInvoiceWithBillables(ctx, { customerId, date: day('2026-03-31'), lines: [] }, { mileageLogIds: [tripId] });
    invoiceId = inv.id;
    const full = await getInvoice(ctx, inv.id);
    expect(full.lines).toHaveLength(1);
    const line = full.lines[0];
    expect(line.itemId).toBe(mileageItemId);
    expect(Number(line.quantity)).toBe(42.5);
    expect(Number(line.rate)).toBe(0.85);
    expect(line.amount).toBe('36.13');
    expect(line.description).toBe('Client visit');
    expect(line.billableSource).toEqual({ kind: 'mileage_log', id: tripId });
    expect(full.total).toBe('36.13');
    expect((await tripRow(tripId)).billedInvoiceId).toBe(inv.id);
    // Billed once: gone from the list, and a second invoice can't bill it again.
    expect((await listUnbilled(ctx, customerId)).mileage.map((m) => m.id)).not.toContain(tripId);
    await expect(createInvoiceWithBillables(ctx, { customerId, date: day('2026-03-31'), lines: [] }, { mileageLogIds: [tripId] })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    // A trip with no item can't be billed either.
    await expect(createInvoiceWithBillables(ctx, { customerId, date: day('2026-03-31'), lines: [] }, { mileageLogIds: [noItemTripId] })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    // The report no longer lists it; the trip list shows where it was billed.
    const r = await unbilledCostsByJob(ctx, {} as never);
    expect(r.rows.some((x) => x.cells.type === 'Mileage' && String(x.cells.memo).includes('Client visit'))).toBe(false);
    const [listed] = await listMileage(ctx, { id: tripId });
    expect(listed.billedInvoiceId).toBe(inv.id);
    expect(listed.billedInvoiceNumber).toBe(String(full.refNumber || full.invoiceNumber));
  });

  it('a billed trip cannot be deleted, nor its billing fields changed; its purpose still can', async () => {
    await expect(deleteMileage(ctx, tripId)).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(updateMileage(ctx, tripId, { miles: '50' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(updateMileage(ctx, tripId, { customerId: otherCustomerId })).rejects.toThrow(/customer/);
    await expect(updateMileage(ctx, tripId, { billable: false })).rejects.toMatchObject({ code: 'CONFLICT' });
    const t = await updateMileage(ctx, tripId, { purpose: 'Client visit (north site)', miles: '42.5' });
    expect(t.purpose).toBe('Client visit (north site)');
    expect((await tripRow(tripId)).miles).toBe('42.50');
  });

  it('an edit that removes the line puts the trip back; Undo of that edit bills it again', async () => {
    const before = await getInvoice(ctx, invoiceId);
    const keep = before.lines.map((l) => ({
      itemId: l.itemId,
      description: l.description,
      quantity: l.quantity,
      rate: l.rate,
      taxable: l.taxable,
      billableSource: l.billableSource ?? null,
    }));
    await updateInvoice(ctx, invoiceId, {
      customerId,
      date: day('2026-03-31'),
      lines: [{ itemId: mileageItemId, description: 'Something else', quantity: '1', rate: '5.00', taxable: false, billableSource: null }],
    } as never);
    expect((await tripRow(tripId)).billedInvoiceId).toBeNull();
    expect((await listUnbilled(ctx, customerId)).mileage.map((m) => m.id)).toContain(tripId);
    // The old lines with their link come back (what Undo sends): the trip is billed on it again.
    await updateInvoice(ctx, invoiceId, { customerId, date: day('2026-03-31'), lines: keep } as never);
    expect((await tripRow(tripId)).billedInvoiceId).toBe(invoiceId);
  });

  it('voiding the invoice puts the trip back on the list', async () => {
    await voidInvoice(ctx, invoiceId);
    expect((await tripRow(tripId)).billedInvoiceId).toBeNull();
    expect((await listUnbilled(ctx, customerId)).mileage.map((m) => m.id)).toContain(tripId);
    // Unbilled again, it can be deleted.
    await deleteMileage(ctx, noItemTripId);
    expect(await tripRow(noItemTripId)).toBeUndefined();
  });

  it('an item with no price bills the miles at 0 (as time with no rate), and the selection schema takes the ids', async () => {
    const t = await logMiles(ctx, { date: day('2026-04-01'), miles: '8', customerId, billable: true, itemId: unpricedItemId });
    const m = (await listUnbilled(ctx, customerId)).mileage.find((x) => x.id === t.id)!;
    expect(m.rate).toBe('0.00');
    expect(m.amount).toBe('0.00');
    expect(billableSelectionSchema.parse({ mileageLogIds: [t.id] }).mileageLogIds).toEqual([t.id]);
  });
});
