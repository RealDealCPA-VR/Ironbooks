/**
 * Gap audit F48-07 (batch B204): a wrong mileage trip had to be deleted and logged again, because
 * app/api/mileage/[id]/route.ts answered only DELETE. PATCH now changes a trip through
 * updateMileage, driven here through the real route handler on a throwaway company file. It is
 * mapped for permissions (Time & Mileage, Mileage activity, Modify) and classified for agents.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, auditLogs, customers, items, mileageLogs, users } from '@/lib/db/schema';
import { apiActivityFor, apiRuleFor } from '@/lib/permissions/routes';
import { activityDef, supportedActions } from '@/lib/permissions/activities';
import { PLANNING_CLASSES } from '@/lib/agent/operations/classes/planning';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createInvoiceWithBillables } from './billables';
import { createJob } from './jobs';
import { listMileage, logMiles } from './mileage';

const h = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => h.ctx) }));

import { DELETE as tripDELETE, PATCH as tripPATCH } from '@/app/api/mileage/[id]/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B204-mileage-route');

let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let acme: string;
let beta: string;
let acmeJob: string;
let mileageItem: string;

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, body: unknown) =>
  tripPATCH(
    new NextRequest(`http://localhost/api/mileage/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    params(id),
  );

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b204-miles.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B204 Trips', ownerId: u.id });
  const company2 = await createCompany(db, { name: 'B204 Elsewhere', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  other = { db, companyId: company2.id, userId: u.id };
  h.ctx = ctx;
  const [income] = await db.select().from(accounts).where(and(eq(accounts.companyId, company.id), eq(accounts.type, 'revenue')));
  acme = (await db.insert(customers).values({ companyId: company.id, displayName: 'Acme' }).returning())[0].id;
  beta = (await db.insert(customers).values({ companyId: company.id, displayName: 'Beta' }).returning())[0].id;
  acmeJob = (await createJob(ctx, { name: 'Remodel', customerId: acme })).id;
  mileageItem = (
    await db
      .insert(items)
      .values({ companyId: company.id, name: 'Mileage', type: 'service', salesPrice: '0.85', incomeAccountId: income.id, taxable: false })
      .returning()
  )[0].id;
}, 120000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('PATCH /api/mileage/:id', () => {
  it('changes only the fields sent, clears a field sent as null, and writes an audit row', async () => {
    const trip = await logMiles(ctx, { date: day('2026-03-02'), miles: '12', customerId: acme, jobId: acmeJob, purpose: 'Site visit', ratePerMile: '0.5' });
    const res = await patch(trip.id, { miles: '42.5', purpose: 'Site visit and supplies', jobId: null });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ id: trip.id, miles: '42.50', purpose: 'Site visit and supplies', jobId: null, customerId: acme, ratePerMile: '0.5000' });
    expect(body.amount).toBe('21.25');
    const [stored] = await db.select().from(mileageLogs).where(eq(mileageLogs.id, trip.id));
    expect(stored.jobId).toBeNull();
    expect(stored.customerId).toBe(acme);
    const audits = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, trip.id), eq(auditLogs.action, 'update')));
    expect(audits).toHaveLength(1);
  });

  it('a null rate takes the IRS business rate for the (new) trip date', async () => {
    const trip = await logMiles(ctx, { date: day('2026-03-02'), miles: '10', ratePerMile: '0.5' });
    const res = await patch(trip.id, { date: '2026-08-03', ratePerMile: null });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ratePerMile).toBe('0.7600');
    expect(String(body.date).slice(0, 10)).toBe('2026-08-03');
  });

  it('answers 400 for a malformed body, before anything is changed', async () => {
    const trip = await logMiles(ctx, { date: day('2026-03-02'), miles: '10', purpose: 'Unchanged' });
    for (const bad of [{ miles: 'many' }, { jobId: 'not-an-id' }, { date: '2026-02-30' }, { billable: 'yes' }]) {
      expect((await patch(trip.id, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const [listed] = await listMileage(ctx, { id: trip.id });
    expect(listed).toMatchObject({ miles: '10.00', purpose: 'Unchanged' });
  });

  it("answers 400 for the service's checks: zero miles, another customer's job", async () => {
    const trip = await logMiles(ctx, { date: day('2026-03-02'), miles: '10', customerId: beta });
    expect((await patch(trip.id, { miles: 0 })).status).toBe(400);
    const res = await patch(trip.id, { jobId: acmeJob });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('VALIDATION');
  });

  it("answers 404 for a trip that does not exist or is another company's", async () => {
    expect((await patch('00000000-0000-4000-8000-000000000000', { miles: '1' })).status).toBe(404);
    const theirs = await logMiles(other, { date: day('2026-03-02'), miles: '5', purpose: 'Theirs' });
    expect((await patch(theirs.id, { miles: '1' })).status).toBe(404);
    const [kept] = await listMileage(other, { id: theirs.id });
    expect(kept.miles).toBe('5.00');
  });

  it('a billed trip refuses a change to what its invoice bills (409) but takes a new purpose and driver fields', async () => {
    const trip = await logMiles(ctx, { date: day('2026-03-05'), miles: '20', customerId: acme, billable: true, itemId: mileageItem, purpose: 'Client visit' });
    await createInvoiceWithBillables(ctx, { customerId: acme, date: day('2026-03-31'), lines: [] }, { mileageLogIds: [trip.id] });
    const refused = await patch(trip.id, { miles: '25' });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/billed on .*miles can't change/);
    // The same billing values sent back unchanged are not a change (the screen sends none of them).
    const ok = await patch(trip.id, { purpose: 'Client visit, corrected', miles: '20', customerId: acme });
    expect(ok.status).toBe(200);
    expect((await ok.json()).purpose).toBe('Client visit, corrected');
    // Delete is still refused for a billed trip.
    expect((await tripDELETE(new NextRequest(`http://localhost/api/mileage/${trip.id}`, { method: 'DELETE' }), params(trip.id))).status).toBe(409);
  });
});

describe('PATCH /api/mileage/:id is mapped and classified', () => {
  it('needs Time & Mileage Modify on the Mileage activity, which the role editor offers', () => {
    const p = '/api/mileage/11111111-1111-4111-8111-111111111111';
    expect(apiRuleFor(p, 'PATCH')).toEqual({ area: 'time', action: 'modify' });
    expect(apiActivityFor(p, 'PATCH')).toBe('time.mileage');
    expect(apiRuleFor(p, 'DELETE')).toEqual({ area: 'time', action: 'delete' });
    expect(supportedActions(activityDef('time.mileage')!)).toContain('modify');
  });

  it('is a change for agents', () => {
    expect(PLANNING_CLASSES['PATCH /api/mileage/[id]']).toMatchObject({ class: 'change' });
  });
});
