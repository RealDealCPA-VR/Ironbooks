/**
 * Gap audit F49-06 (batch B303): a billing rate level could be assigned to a vendor (subcontractor)
 * or an other name, but time_entries had only employee_id, so no time could be recorded for them
 * and their level never priced anything. Since 0109 a time entry names an employee, a vendor or an
 * other name (at most one), and that person's level prices the hours on every billing path:
 * the Time Tracking list, the invoice's Time/Costs list and Create Invoice from Billable Time.
 * Payroll still pulls employee time only, and Time by Name shows vendor and other-name hours under
 * their names.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, items, otherNames, timeEntries, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createEmployee, unpaidTimeForPayroll } from './payroll';
import { createVendor } from './vendors';
import { createEntry, removeEntry } from './lists/simpleLists';
import { assignBillingRateLevel, createBillingRateLevel } from './lists/billingRates';
import {
  billTimeToInvoice,
  createTimeEntry,
  listTimeEntriesWithRates,
  markTimeEntriesPaidInPayroll,
  updateTimeEntry,
} from './timeTracking';
import { listUnbilled } from './billables';
import { getInvoice } from './invoices';
import { timeReport } from './reportsJobsTime';
import { createTimeEntrySchema, updateTimeEntrySchema } from '@/lib/validation/timeEntries';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B303-time-names');
let db: DB;
let userId: string;
let ctx: ServiceContext;
let acct: Record<string, string> = {};
let seq = 0;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function svcItem(name: string, price: string) {
  const [it] = await db
    .insert(items)
    .values({ companyId: ctx.companyId, name: `${name} ${seq}`, type: 'service' as never, salesPrice: price, incomeAccountId: acct['4000'] })
    .returning();
  return it.id;
}

/** A customer, a $60 service item, a vendor on "Sub" ($110/h) and an other name on a custom level ($75/h for the item). */
async function fixture() {
  const customerId = (await createCustomer(ctx, { displayName: `Client ${seq}` })).id;
  const itemId = await svcItem('Install', '60.00');
  const sub = await createBillingRateLevel(ctx, { name: `Sub ${seq}`, type: 'fixed_rate', fixedRate: '110' });
  const helper = await createBillingRateLevel(ctx, { name: `Helper ${seq}`, type: 'custom', items: [{ itemId, rate: '75' }] });
  const vendorId = (await createVendor(ctx, { displayName: `Sparks Electric ${seq}` } as never)).id;
  const otherNameId = ((await createEntry(ctx, 'other-names', { name: `Cousin Sam ${seq}` })) as { id: string }).id;
  await assignBillingRateLevel(ctx, { vendorId }, sub.id);
  await assignBillingRateLevel(ctx, { otherNameId }, helper.id);
  const employee = await createEmployee(ctx, { firstName: 'Ada', lastName: `L${seq}`, payType: 'hourly', payRate: '40' } as never);
  return { customerId, itemId, vendorId, otherNameId, employeeId: employee.id, subName: `Sub ${seq}`, helperName: `Helper ${seq}` };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b303-time@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  userId = u.id;
});

beforeEach(async () => {
  seq += 1;
  const company = await createCompany(db, { name: `Time Names ${seq}`, ownerId: userId });
  ctx = { db, companyId: company.id, userId };
  acct = {};
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes it. */
  }
});

describe('time recorded for a vendor or an other name (F49-06)', () => {
  it("is priced by their billing rate level on the Time Tracking list, the Time/Costs list and the invoice", async () => {
    const f = await fixture();
    const v = await createTimeEntry(ctx, { vendorId: f.vendorId, customerId: f.customerId, serviceItemId: f.itemId, date: d('2026-04-01'), hours: '2', billable: true });
    const o = await createTimeEntry(ctx, { otherNameId: f.otherNameId, customerId: f.customerId, serviceItemId: f.itemId, date: d('2026-04-02'), hours: '3', billable: true });
    expect(v).toMatchObject({ vendorId: f.vendorId, employeeId: null, otherNameId: null });
    expect(o).toMatchObject({ otherNameId: f.otherNameId, employeeId: null, vendorId: null });

    const listed = new Map((await listTimeEntriesWithRates(ctx)).map((e) => [e.id, e]));
    expect(listed.get(v.id)).toMatchObject({ billingRate: '110.00', billingAmount: '220.00', rateSource: 'billing_rate_level', rateLevelName: f.subName });
    expect(listed.get(o.id)).toMatchObject({ billingRate: '75.00', billingAmount: '225.00', rateSource: 'billing_rate_level', rateLevelName: f.helperName });

    const unbilled = new Map((await listUnbilled(ctx, f.customerId)).time.map((t) => [t.id, t]));
    expect(unbilled.get(v.id)).toMatchObject({ rate: '110.00', amount: '220.00', vendorId: f.vendorId, otherNameId: null, employeeId: null });
    expect(unbilled.get(o.id)).toMatchObject({ rate: '75.00', amount: '225.00', otherNameId: f.otherNameId });

    const invoice = await billTimeToInvoice(ctx, { customerId: f.customerId });
    const full = await getInvoice(ctx, invoice.id);
    expect(full.lines.map((l) => [l.quantity, l.rate, l.amount])).toEqual([
      ['2.0000', '110.0000', '220.00'],
      ['3.0000', '75.0000', '225.00'],
    ]);
    expect(full.total).toBe('445.00');
  });

  it('names one person per entry: two names are refused, and naming another replaces the current one', async () => {
    const f = await fixture();
    await expect(
      createTimeEntry(ctx, { employeeId: f.employeeId, vendorId: f.vendorId, date: d('2026-04-03'), hours: '1' }),
    ).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/one name/) });

    const e = await createTimeEntry(ctx, { employeeId: f.employeeId, customerId: f.customerId, date: d('2026-04-03'), hours: '1' });
    // Moved to the subcontractor: the employee is no longer on it.
    expect(await updateTimeEntry(ctx, e.id, { vendorId: f.vendorId })).toMatchObject({ employeeId: null, vendorId: f.vendorId, otherNameId: null });
    // Clearing a kind the entry does not have changes nothing.
    expect(await updateTimeEntry(ctx, e.id, { employeeId: null })).toMatchObject({ vendorId: f.vendorId });
    // Moved to an other name, then back to the employee.
    expect(await updateTimeEntry(ctx, e.id, { otherNameId: f.otherNameId })).toMatchObject({ vendorId: null, otherNameId: f.otherNameId });
    expect(await updateTimeEntry(ctx, e.id, { employeeId: f.employeeId, vendorId: null, otherNameId: null })).toMatchObject({
      employeeId: f.employeeId,
      vendorId: null,
      otherNameId: null,
    });
    await expect(updateTimeEntry(ctx, e.id, { vendorId: f.vendorId, otherNameId: f.otherNameId })).rejects.toMatchObject({ code: 'VALIDATION' });
    // Other changes keep the name.
    expect(await updateTimeEntry(ctx, e.id, { hours: '1.5' })).toMatchObject({ employeeId: f.employeeId, hours: '1.50' });
  });

  it("refuses another company's vendor or other name", async () => {
    const f = await fixture();
    const mine = ctx;
    seq += 1;
    const other = await createCompany(db, { name: `Other Co ${seq}`, ownerId: userId });
    ctx = { db, companyId: other.id, userId };
    await expect(createTimeEntry(ctx, { vendorId: f.vendorId, date: d('2026-04-04'), hours: '1' })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Vendor does not exist/),
    });
    await expect(createTimeEntry(ctx, { otherNameId: f.otherNameId, date: d('2026-04-04'), hours: '1' })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Other name does not exist/),
    });
    ctx = mine;
  });

  it("keeps paid time on its employee, and payroll never pulls a vendor's or other name's time", async () => {
    const f = await fixture();
    const paid = await createTimeEntry(ctx, { employeeId: f.employeeId, date: d('2026-04-06'), hours: '8' });
    await markTimeEntriesPaidInPayroll(ctx, [paid.id], 'c0000000-0000-4000-8000-0000000000aa');
    await expect(updateTimeEntry(ctx, paid.id, { vendorId: f.vendorId })).rejects.toMatchObject({ code: 'CONFLICT' });
    const [still] = await db.select().from(timeEntries).where(eq(timeEntries.id, paid.id));
    expect(still).toMatchObject({ employeeId: f.employeeId, vendorId: null });

    const open = await createTimeEntry(ctx, { employeeId: f.employeeId, date: d('2026-04-07'), hours: '4' });
    await createTimeEntry(ctx, { vendorId: f.vendorId, date: d('2026-04-07'), hours: '5' });
    await createTimeEntry(ctx, { otherNameId: f.otherNameId, date: d('2026-04-07'), hours: '6' });
    const unpaid = await unpaidTimeForPayroll(ctx, { employeeId: f.employeeId, periodStart: d('2026-04-01'), periodEnd: d('2026-04-30') });
    expect(unpaid.entries.map((e) => e.id)).toEqual([open.id]);
    expect(unpaid.totalHours).toBe('4.00');
  });

  it('shows their hours under their names in Time by Name', async () => {
    const f = await fixture();
    await createTimeEntry(ctx, { vendorId: f.vendorId, customerId: f.customerId, date: d('2026-04-08'), hours: '2' });
    await createTimeEntry(ctx, { otherNameId: f.otherNameId, date: d('2026-04-08'), hours: '1.25' });
    await createTimeEntry(ctx, { employeeId: f.employeeId, date: d('2026-04-08'), hours: '3' });
    const report = await timeReport(ctx, { from: '2026-04-01', to: '2026-04-30' } as never, 'name');
    const totals = Object.fromEntries(report.rows.filter((r) => r.kind === 'subtotal' && r.depth === 0).map((r) => [String(r.cells.label), r.cells.hours]));
    expect(totals).toEqual({
      [`Total Ada L${seq}`]: '3.00',
      [`Total Cousin Sam ${seq}`]: '1.25',
      [`Total Sparks Electric ${seq}`]: '2.00',
    });
  });

  it('an other name with time is made inactive instead of deleted', async () => {
    const f = await fixture();
    await createTimeEntry(ctx, { otherNameId: f.otherNameId, date: d('2026-04-09'), hours: '1' });
    expect(await removeEntry(ctx, 'other-names', f.otherNameId)).toEqual({ deleted: false, deactivated: true });
    const [row] = await db.select().from(otherNames).where(eq(otherNames.id, f.otherNameId));
    expect(row.isActive).toBe(false);
  });
});

describe('the /api/time-entries bodies', () => {
  it('take vendorId and otherNameId, and an update leaves out what was not sent', () => {
    const V = 'c0000000-0000-4000-8000-000000000002';
    const O = 'c0000000-0000-4000-8000-000000000004';
    expect(createTimeEntrySchema.parse({ vendorId: V, date: '2026-04-01', hours: '2' })).toMatchObject({ vendorId: V });
    expect(createTimeEntrySchema.parse({ otherNameId: O, date: '2026-04-01', hours: '2' })).toMatchObject({ otherNameId: O });
    const patch = updateTimeEntrySchema.parse({ vendorId: V });
    expect(patch).toEqual({ vendorId: V });
    expect('employeeId' in patch).toBe(false);
  });
});
