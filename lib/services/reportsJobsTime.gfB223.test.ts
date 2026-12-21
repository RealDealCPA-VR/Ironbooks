/**
 * Gap audit 2026-12-20, batch B223 (F56-08, the part B080 could not reach): a Time by Job / Name /
 * Item Detail row, a Mileage by Job / Vehicle Detail row and an Unbilled Costs by Job Time or
 * Mileage row opened the whole Time Tracking or Mileage list. Each now links to its own entry with
 * ?focus=<id> (the pages open it: test/dom/timeMileageFocus.gfB223.dom.tsx). Bill and Check rows
 * still open their posted entry, and summary rows still link nowhere.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, employees, users } from '@/lib/db/schema';
import type { StdReport } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createJob } from './jobs';
import { createVendor } from './vendors';
import { createItem } from './items';
import { createBill } from './bills';
import { createTimeEntry } from './timeTracking';
import { logMiles } from './mileage';
import { runStandardReport } from './reportRegistry';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B223-time-mileage-links');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const S: Record<string, string> = {};
const D = (s: string) => new Date(`${s}T00:00:00.000Z`);
const RANGE = { from: '2026-03-01', to: '2026-03-31' };

const dataRows = (r: StdReport) => r.rows.filter((x) => x.kind === 'data');
/** The data row whose id ends with the record's id (detail rows are `<group>:<id>`). */
const rowOf = (r: StdReport, id: string) => {
  const row = dataRows(r).find((x) => x.id.endsWith(`:${id}`));
  if (!row) throw new Error(`no row for ${id} in ${r.key}`);
  return row;
};

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'owner@gf-b223.test', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B223 Links Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) A[a.code] = a.id;

  S.acme = (await createCustomer(ctx, { displayName: 'Acme' })).id;
  S.remodel = (await createJob(ctx, { name: 'Remodel', customerId: S.acme })).id;
  S.vendor = (await createVendor(ctx, { displayName: 'Lumber Co' } as never)).id;
  [{ id: S.pat }] = await db.insert(employees).values({ companyId: ctx.companyId, firstName: 'Pat', lastName: 'Lee' }).returning();
  S.install = (await createItem(ctx, { name: 'Install', type: 'service', salesPrice: '60.00', incomeAccountId: A['4000'] } as never)).id;
  S.travel = (await createItem(ctx, { name: 'Travel', type: 'other_charge', salesPrice: '0.80', incomeAccountId: A['4000'] } as never)).id;

  // Billable, not yet invoiced time and a billable trip (both on Unbilled Costs by Job), a
  // non-billable trip, and a billable bill line for the same job.
  S.time = (await createTimeEntry(ctx, { employeeId: S.pat, customerId: S.acme, jobId: S.remodel, serviceItemId: S.install, date: D('2026-03-05'), hours: '2.5', rate: '60', billable: true } as never)).id;
  S.trip = (await logMiles(ctx, { date: D('2026-03-06'), miles: 30, customerId: S.acme, jobId: S.remodel, billable: true, itemId: S.travel, vehicle: 'Van' } as never)).id;
  S.trip2 = (await logMiles(ctx, { date: D('2026-03-07'), miles: 12, customerId: S.acme, vehicle: 'Van' })).id;
  await createBill(ctx, {
    vendorId: S.vendor,
    billNumber: 'L-1',
    date: D('2026-03-04'),
    lines: [{ accountId: A['6300'], amount: '40.00', customerId: S.acme, jobId: S.remodel }],
  } as never);
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('Time detail rows open the time entry (F56-08)', () => {
  it.each(['time-by-job', 'time-by-name', 'time-by-item'])('%s detail links its row to /time-tracking?focus=<entry id>', async (key) => {
    const r = await runStandardReport(ctx, key, { ...RANGE, view: 'detail' });
    expect(rowOf(r, S.time).href).toBe(`/time-tracking?focus=${S.time}`);
  });

  it('the summary rows still link nowhere (a row is a group, not one entry)', async () => {
    const r = await runStandardReport(ctx, 'time-by-job', RANGE);
    expect(dataRows(r).length).toBeGreaterThan(0);
    for (const row of dataRows(r)) expect(row.href ?? null).toBeNull();
  });
});

describe('Mileage detail rows open the trip (F56-08)', () => {
  it.each(['mileage-by-job', 'mileage-by-vehicle'])('%s detail links each trip to /mileage?focus=<trip id>', async (key) => {
    const r = await runStandardReport(ctx, key, { ...RANGE, view: 'detail' });
    expect(rowOf(r, S.trip).href).toBe(`/mileage?focus=${S.trip}`);
    expect(rowOf(r, S.trip2).href).toBe(`/mileage?focus=${S.trip2}`);
  });
});

describe('Unbilled Costs by Job: Time and Mileage rows open their entry (F56-08)', () => {
  it('links the time to its entry, the trip to its trip, and keeps the bill on its posted entry', async () => {
    const r = await runStandardReport(ctx, 'unbilled-costs-by-job', { to: '2026-03-31' });
    const byType = (t: string) => dataRows(r).filter((x) => x.cells.type === t);
    expect(byType('Time').map((x) => x.href)).toEqual([`/time-tracking?focus=${S.time}`]);
    expect(byType('Mileage').map((x) => x.href)).toEqual([`/mileage?focus=${S.trip}`]);
    const [bill] = byType('Bill');
    expect(bill.href ?? null).toBeNull();
    expect(bill.entryId).toBeTruthy();
  });
});
