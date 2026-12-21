/**
 * Gap audit 2026-12-20, batch B025 (F48-07, F52-07): a mileage trip can be changed (it used to
 * have to be deleted and entered again), a trip can name its job and its driver (the Log Miles
 * form never sent them, so the Mileage by Job report never showed a real job), and the default
 * rate follows the IRS's mid-2026 increase and the newest rate for a trip past the table.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { auditLogs, companies, employees, users, vehicles } from '@/lib/db/schema';
import { updateMileageSchema } from '@/lib/validation/mileage';
import type { ServiceContext } from './_base';
import { createCustomer } from './customers';
import { createJob } from './jobs';
import { createEntry } from './lists/simpleLists';
import { runStandardReport } from './reportRegistry';
import { listMileage, logMiles, updateMileage } from './mileage';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B025-mileage');

let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let acme: string;
let beta: string;
let acmeJob: string;
let betaJob: string;
let driver: string;
let otherDriver: string;

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const codeOf = async (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? 'ERR');

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'owner@b025.test', name: 'Owner', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'B025 Trips', ownerId: user.id }).returning();
  const [company2] = await db.insert(companies).values({ name: 'B025 Elsewhere', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  other = { db, companyId: company2.id, userId: user.id };
  acme = (await createCustomer(ctx, { displayName: 'Acme' })).id;
  beta = (await createCustomer(ctx, { displayName: 'Beta' })).id;
  acmeJob = (await createJob(ctx, { name: 'Remodel', customerId: acme })).id;
  betaJob = (await createJob(ctx, { name: 'Roof', customerId: beta })).id;
  [{ id: driver }] = await db.insert(employees).values({ companyId: ctx.companyId, firstName: 'Pat', lastName: 'Lee' }).returning();
  [{ id: otherDriver }] = await db
    .insert(employees)
    .values({ companyId: other.companyId, firstName: 'Sam', lastName: 'Ray' })
    .returning();
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('IRS rate on new trips (F52-07)', () => {
  it('a trip from July 1, 2026 takes the 76-cent mid-year rate; one past the table takes the newest rate', async () => {
    expect((await logMiles(ctx, { date: d('2026-06-30'), miles: 10 })).ratePerMile).toBe('0.7250');
    expect((await logMiles(ctx, { date: d('2026-07-01'), miles: 10 })).ratePerMile).toBe('0.7600');
    const later = await logMiles(ctx, { date: d('2027-02-01'), miles: 10 });
    expect(later.ratePerMile).toBe('0.7600');
    expect(later.amount).toBe('7.60');
  });
});

describe('job and driver on a trip (F48-07)', () => {
  it('stores the job and the driver, and the Mileage by Job report groups the trip under its Customer:Job', async () => {
    const trip = await logMiles(ctx, { date: d('2026-03-02'), miles: 25, customerId: acme, jobId: acmeJob, employeeId: driver });
    expect(trip).toMatchObject({ customerId: acme, jobId: acmeJob, employeeId: driver, jobName: 'Remodel' });
    const report = await runStandardReport(ctx, 'mileage-by-job', { from: '2026-03-01', to: '2026-03-31' });
    const labels = report.rows.map((r) => String(r.cells.label ?? ''));
    expect(labels.some((l) => l.includes('Acme') && l.includes('Remodel'))).toBe(true);
  });

  it('a job picked with no customer brings its customer', async () => {
    const trip = await logMiles(ctx, { date: d('2026-03-03'), miles: 5, jobId: betaJob });
    expect(trip.customerId).toBe(beta);
    expect(trip.customerName).toBe('Beta');
  });

  it("refuses another customer's job and another company's driver", async () => {
    expect(await codeOf(logMiles(ctx, { date: d('2026-03-04'), miles: 5, customerId: acme, jobId: betaJob }))).toBe('VALIDATION');
    expect(await codeOf(logMiles(ctx, { date: d('2026-03-04'), miles: 5, employeeId: otherDriver }))).toBe('VALIDATION');
  });
});

describe('changing a trip (F48-07)', () => {
  it('changes only the fields given, keeps the rest, and writes the change to the audit trail', async () => {
    const trip = await logMiles(ctx, { date: d('2025-05-01'), miles: 40, customerId: acme, purpose: 'Site visit', billable: true });
    expect(trip.ratePerMile).toBe('0.7000');
    const changed = await updateMileage(ctx, trip.id, { miles: '42.5', purpose: 'Site visit and supplies', jobId: acmeJob, employeeId: driver });
    expect(changed).toMatchObject({
      id: trip.id,
      miles: '42.50',
      ratePerMile: '0.7000',
      amount: '29.75',
      purpose: 'Site visit and supplies',
      billable: true,
      customerId: acme,
      jobId: acmeJob,
      employeeId: driver,
    });
    expect(changed.date.toISOString().slice(0, 10)).toBe('2025-05-01');
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityId, trip.id), eq(auditLogs.action, 'update')));
    expect(audit.entityType).toBe('mileage_log');
    expect((audit.oldValues as Record<string, unknown>).miles).toBe('40.00');
    expect((audit.newValues as Record<string, unknown>).miles).toBe('42.50');
  });

  it('a rate left out stays; a blank rate (null) becomes the IRS rate on the new date', async () => {
    const trip = await logMiles(ctx, { date: d('2025-12-30'), miles: 10 });
    const moved = await updateMileage(ctx, trip.id, { date: d('2026-08-03') });
    expect(moved.ratePerMile).toBe('0.7000');
    const reset = await updateMileage(ctx, trip.id, { ratePerMile: null });
    expect(reset.ratePerMile).toBe('0.7600');
    const typed = await updateMileage(ctx, trip.id, { ratePerMile: '0.5' });
    expect(typed.ratePerMile).toBe('0.5000');
    expect(typed.amount).toBe('5.00');
  });

  it('clears a field set to null and refuses a change a new trip could not have', async () => {
    const trip = await logMiles(ctx, { date: d('2026-04-01'), miles: 12, customerId: acme, jobId: acmeJob, employeeId: driver });
    const cleared = await updateMileage(ctx, trip.id, { jobId: null, employeeId: null });
    expect(cleared).toMatchObject({ customerId: acme, jobId: null, employeeId: null });

    expect(await codeOf(updateMileage(ctx, trip.id, { miles: 0 }))).toBe('VALIDATION');
    expect(await codeOf(updateMileage(ctx, trip.id, { ratePerMile: '-1' }))).toBe('VALIDATION');
    expect(await codeOf(updateMileage(ctx, trip.id, { jobId: betaJob }))).toBe('VALIDATION');
    expect(await codeOf(updateMileage(ctx, trip.id, { employeeId: otherDriver }))).toBe('VALIDATION');
    // Nothing of the refused changes was written.
    const [after] = await listMileage(ctx, { id: trip.id });
    expect(after).toMatchObject({ miles: '12.00', jobId: null, employeeId: null });
  });

  it('checks the odometer against the miles as they will be', async () => {
    const van = await createEntry(ctx, 'vehicles', { name: 'B025 van' });
    const trip = await logMiles(ctx, { date: d('2026-04-02'), miles: 30, vehicleId: String(van.id), odometerStart: 100, odometerEnd: 130 });
    await expect(updateMileage(ctx, trip.id, { miles: 31 })).rejects.toThrow(/odometer/);
    const fixed = await updateMileage(ctx, trip.id, { miles: 31, odometerEnd: 131 });
    expect(fixed).toMatchObject({ miles: '31.00', odometerEnd: '131.0' });
  });

  it("keeps a trip's vehicle after the vehicle is made inactive, but will not move a trip to an inactive one", async () => {
    const car = await createEntry(ctx, 'vehicles', { name: 'B025 car' });
    const old = await createEntry(ctx, 'vehicles', { name: 'B025 old truck' });
    const trip = await logMiles(ctx, { date: d('2026-04-03'), miles: 8, vehicleId: String(car.id) });
    await db.update(vehicles).set({ isActive: false }).where(eq(vehicles.id, String(car.id)));
    await db.update(vehicles).set({ isActive: false }).where(eq(vehicles.id, String(old.id)));
    expect((await updateMileage(ctx, trip.id, { purpose: 'Bank run' })).vehicleId).toBe(String(car.id));
    expect(await codeOf(updateMileage(ctx, trip.id, { vehicleId: String(old.id) }))).toBe('VALIDATION');
  });

  it("is NOT_FOUND for an unknown trip and for another company's trip", async () => {
    expect(await codeOf(updateMileage(ctx, '00000000-0000-0000-0000-000000000000', { miles: 1 }))).toBe('NOT_FOUND');
    const theirs = await logMiles(other, { date: d('2026-04-04'), miles: 3 });
    expect(await codeOf(updateMileage(ctx, theirs.id, { miles: 1 }))).toBe('NOT_FOUND');
    expect((await listMileage(other, { id: theirs.id }))[0].miles).toBe('3.00');
  });

  it('the update body schema keeps absent fields absent and takes null to clear', () => {
    const parsed = updateMileageSchema.parse({ miles: '12.5', jobId: null, ratePerMile: null });
    expect(parsed).toEqual({ miles: '12.5', jobId: null, ratePerMile: null });
    expect('purpose' in parsed).toBe(false);
    expect(updateMileageSchema.safeParse({ jobId: 'not-a-uuid' }).success).toBe(false);
  });
});
