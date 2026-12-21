/**
 * Gap audit F36-07 (PARITY.md P2 follow-up "A batch convert from the Income Tracker skips the
 * record-lock version check"): the Income Tracker lists each estimate / sales order with its
 * version, and Turn into invoices sends it back. A record someone changed after the list was read
 * is not converted (that row fails and says who changed it); the others still are.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { estimates, invoices, salesOrders, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createEstimate } from './estimates';
import { createSalesOrder } from './salesOrders';
import { incomeTracker, runTrackerAction } from './incomeTracker';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));
import { POST as actionsPOST } from '@/app/api/income-tracker/actions/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B005-tracker-version');
const D = (s: string) => new Date(`${s}T12:00:00Z`);

let db: DB;
let ctx: ServiceContext;
let cust: string;

function post(body: unknown) {
  const u = new URL('http://localhost/api/income-tracker/actions');
  return Object.assign(
    new Request(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    { nextUrl: u },
  ) as never;
}

async function newEstimate(rate: number) {
  return createEstimate(ctx, { customerId: cust, date: D('2026-04-01'), lines: [{ description: 'Quote', quantity: 1, rate }] });
}
async function newSalesOrder(rate: number) {
  return createSalesOrder(ctx, { customerId: cust, date: D('2026-04-01'), lines: [{ description: 'Order', quantity: 1, rate }] });
}

/** The row the Income Tracker lists for a record. */
async function rowOf(id: string) {
  const t = await incomeTracker(ctx, { asOf: D('2026-04-30') });
  const row = t.rows.find((r) => r.id === id);
  expect(row, `the tracker lists ${id}`).toBeTruthy();
  return row!;
}

/** Someone else edits the record after the list was read (the version trigger moves updated_at). */
async function changeEstimate(id: string) {
  await db.update(estimates).set({ memo: 'Changed by someone else' }).where(eq(estimates.id, id));
}
async function changeSalesOrder(id: string) {
  await db.update(salesOrders).set({ memo: 'Changed by someone else' }).where(eq(salesOrders.id, id));
}

const invoiceCount = async () => (await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.companyId, ctx.companyId))).length;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b005-tracker@test.local', name: 'Tracker', passwordHash: 'x' }).returning();
  const co = await createCompany(db, { name: 'Tracker Version Co', ownerId: user.id });
  ctx = { db, companyId: co.id, userId: user.id };
  routeCtx = ctx;
  cust = (await createCustomer(ctx, { displayName: 'Tracker Customer' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('Income Tracker convert checks the record version', () => {
  it('lists estimates and sales orders with their version', async () => {
    const est = await newEstimate(11);
    const so = await newSalesOrder(12);
    const [e] = await db.select({ v: estimates.updatedAt }).from(estimates).where(eq(estimates.id, est.id));
    const [s] = await db.select({ v: salesOrders.updatedAt }).from(salesOrders).where(eq(salesOrders.id, so.id));
    expect((await rowOf(est.id)).version).toBe(e.v.toISOString());
    expect((await rowOf(so.id)).version).toBe(s.v.toISOString());
  });

  it('a changed estimate or sales order is not converted; an unchanged one is', async () => {
    const stale = await newEstimate(21);
    const fresh = await newEstimate(22);
    const staleSo = await newSalesOrder(23);
    const listed = { stale: await rowOf(stale.id), fresh: await rowOf(fresh.id), staleSo: await rowOf(staleSo.id) };
    await changeEstimate(stale.id);
    await changeSalesOrder(staleSo.id);
    const before = await invoiceCount();

    const res = await runTrackerAction(ctx, 'convert', [
      { type: 'estimate', id: stale.id, version: listed.stale.version },
      { type: 'estimate', id: fresh.id, version: listed.fresh.version },
      { type: 'sales_order', id: staleSo.id, version: listed.staleSo.version },
    ]);
    expect(res.done.map((d) => d.id)).toEqual([fresh.id]);
    expect(res.done[0]).not.toHaveProperty('version');
    expect(res.failed.map((f) => f.id).sort()).toEqual([stale.id, staleSo.id].sort());
    for (const f of res.failed) expect(f.error).toMatch(/This record was changed by .* Reload to see the latest\./);
    expect(await invoiceCount()).toBe(before + 1);
    const [e] = await db.select({ status: estimates.status, conv: estimates.convertedInvoiceId }).from(estimates).where(eq(estimates.id, stale.id));
    expect(e.conv).toBeNull();
    expect(e.status).not.toBe('closed');
  });

  it('reloaded (the new version) the changed record converts; with no version it converts as before', async () => {
    const est = await newEstimate(31);
    const so = await newSalesOrder(32);
    await changeEstimate(est.id);
    const res = await runTrackerAction(ctx, 'convert', [
      { type: 'estimate', id: est.id, version: (await rowOf(est.id)).version },
      { type: 'sales_order', id: so.id },
    ]);
    expect(res.failed).toEqual([]);
    expect(res.done.map((d) => d.id).sort()).toEqual([est.id, so.id].sort());
  });

  it('the route passes each row’s version through', async () => {
    const est = await newEstimate(41);
    const listed = await rowOf(est.id);
    await changeEstimate(est.id);
    const res = await actionsPOST(post({ action: 'convert', items: [{ type: 'estimate', id: est.id, version: listed.version }] }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { done: unknown[]; failed: Array<{ id: string; error: string }> };
    expect(body.done).toEqual([]);
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0].error).toMatch(/This record was changed by/);
    // A version that is not text is ignored (as if none was sent): the row converts.
    const ok = await actionsPOST(post({ action: 'convert', items: [{ type: 'estimate', id: est.id, version: 12345 }] }));
    const okBody = (await ok.json()) as { done: Array<{ id: string }>; failed: unknown[] };
    expect(okBody.failed).toEqual([]);
    expect(okBody.done.map((d) => d.id)).toEqual([est.id]);
  });
});
