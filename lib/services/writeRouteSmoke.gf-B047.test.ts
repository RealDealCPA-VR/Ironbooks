/**
 * Gap audit B047 (F59-09): four write routes were never executed by a test, only their services:
 * PATCH / DELETE /api/fiscal-periods/[id], DELETE /api/sessions/[id], POST
 * /api/accountant/batch-void/restore and POST /api/fulfillment. This runs each handler for real
 * (body parsing, the [id] param, status codes) against a throwaway company file.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { fiscalPeriods, items, userCompanies, userSessions, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { closePeriod } from './fiscalPeriods';
import { startSession } from './sessions';
import { createCustomer } from './customers';
import { createEstimate } from './estimates';
import { createSalesOrder, getSalesOrder } from './salesOrders';
import { batchVoidTransactions, listDeletedTransactions } from './accountant/batchVoid';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B047-routes');
let db: DB;
let owner: ServiceContext;
/** The context the mocked getServerContext hands each route; tests switch it to other roles. */
let ctx: ServiceContext;
let prevDataDir: string | undefined;
let customerId: string;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { PATCH as periodPATCH, DELETE as periodDELETE } from '@/app/api/fiscal-periods/[id]/route';
import { DELETE as sessionDELETE } from '@/app/api/sessions/[id]/route';
import { POST as restorePOST } from '@/app/api/accountant/batch-void/restore/route';
import { POST as fulfillmentPOST } from '@/app/api/fulfillment/route';

const MISSING = '00000000-0000-4000-8000-000000000000';
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (url: string, method: string, body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
const json = async (res: Response) => (await res.json()) as Record<string, any>;

/** A member of the company with a role, for the permission cases. */
async function member(role: 'admin' | 'accountant' | 'viewer', label: string): Promise<ServiceContext> {
  const [u] = await db.insert(users).values({ email: `${label}@gf-b047.test`, name: label, passwordHash: 'x' }).returning();
  await db.insert(userCompanies).values({ userId: u.id, companyId: owner.companyId, role });
  return { db, companyId: owner.companyId, userId: u.id, role };
}

describe('write routes run end to end (gap audit B047, F59-09)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    prevDataDir = process.env.BKA_DATA_DIR;
    process.env.BKA_DATA_DIR = TEST_DIR;
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'owner@gf-b047.test', name: 'Owner', passwordHash: 'x' }).returning();
    const company = await createCompany(db, { name: 'B047 Routes Co', ownerId: u.id });
    owner = { db, companyId: company.id, userId: u.id };
    ctx = owner;
    customerId = (await createCustomer(owner, { displayName: 'Route Customer' })).id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    if (prevDataDir === undefined) delete process.env.BKA_DATA_DIR;
    else process.env.BKA_DATA_DIR = prevDataDir;
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('PATCH and DELETE /api/fiscal-periods/[id]: reopen, refuse removing a closed one, remove an open one', async () => {
    ctx = owner;
    const period = await closePeriod(owner, { periodStart: d('2026-01-01'), periodEnd: d('2026-01-31') });

    // A closed period cannot be removed: 400 with the reason, and the row stays.
    let res: Response = await periodDELETE(req(`/api/fiscal-periods/${period.id}`, 'DELETE'), params(period.id));
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/Reopen it before removing it/);

    // A viewer may not reopen it.
    ctx = await member('viewer', 'period-viewer');
    res = await periodPATCH(req(`/api/fiscal-periods/${period.id}`, 'PATCH'), params(period.id));
    expect(res.status).toBe(403);
    ctx = owner;

    res = await periodPATCH(req(`/api/fiscal-periods/${period.id}`, 'PATCH'), params(period.id));
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ id: period.id, isClosed: false });

    res = await periodDELETE(req(`/api/fiscal-periods/${period.id}`, 'DELETE'), params(period.id));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ id: period.id, deleted: true });
    expect(await db.select().from(fiscalPeriods).where(eq(fiscalPeriods.id, period.id))).toHaveLength(0);

    // Gone, never there, or not an id at all: 404 (not a 500).
    for (const id of [period.id, MISSING, 'not-an-id']) {
      expect((await periodPATCH(req(`/api/fiscal-periods/${id}`, 'PATCH'), params(id))).status, `PATCH ${id}`).toBe(404);
      expect((await periodDELETE(req(`/api/fiscal-periods/${id}`, 'DELETE'), params(id))).status, `DELETE ${id}`).toBe(404);
    }
  });

  it('DELETE /api/sessions/[id]: own session, another member as admin, refused for a non-admin, unknown is 404', async () => {
    ctx = owner;
    const mine = await startSession(db, { userId: owner.userId!, companyId: owner.companyId });
    let res = await sessionDELETE(req(`/api/sessions/${mine.id}`, 'DELETE'), params(mine.id));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true });
    let [row] = await db.select().from(userSessions).where(eq(userSessions.id, mine.id));
    expect(row.endedAt).not.toBeNull();
    expect(row.endReason).toBe('logout');

    // Another member's session: a non-admin is refused, the owner signs it out.
    const clerk = await member('accountant', 'session-clerk');
    const theirs = await startSession(db, { userId: clerk.userId!, companyId: owner.companyId });
    ctx = await member('accountant', 'session-other');
    res = await sessionDELETE(req(`/api/sessions/${theirs.id}`, 'DELETE'), params(theirs.id));
    expect(res.status).toBe(403);
    ctx = owner;
    res = await sessionDELETE(req(`/api/sessions/${theirs.id}`, 'DELETE'), params(theirs.id));
    expect(res.status).toBe(200);
    [row] = await db.select().from(userSessions).where(eq(userSessions.id, theirs.id));
    expect(row.endReason).toBe('signed_out_by_admin');

    // A person who is not a member of this company: reported as not found.
    const [outsider] = await db.insert(users).values({ email: 'outsider@gf-b047.test', name: 'Outsider', passwordHash: 'x' }).returning();
    const foreign = await startSession(db, { userId: outsider.id });
    expect((await sessionDELETE(req(`/api/sessions/${foreign.id}`, 'DELETE'), params(foreign.id))).status).toBe(404);
    [row] = await db.select().from(userSessions).where(eq(userSessions.id, foreign.id));
    expect(row.endedAt).toBeNull();

    for (const id of [MISSING, 'not-an-id']) {
      expect((await sessionDELETE(req(`/api/sessions/${id}`, 'DELETE'), params(id))).status, id).toBe(404);
    }
  });

  it('POST /api/accountant/batch-void/restore: bad bodies are 400, a deleted estimate comes back once', async () => {
    ctx = owner;
    for (const body of [{}, { ids: [] }, { ids: ['not-an-id'] }, '{not json']) {
      const res = await restorePOST(req('/api/accountant/batch-void/restore', 'POST', body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const est = (await createEstimate(owner, {
      customerId,
      date: d('2026-03-01'),
      lines: [{ description: 'Quote', quantity: 2, rate: '50.00', taxable: false }],
    } as never)) as { id: string };
    const del = await batchVoidTransactions(owner, [`estimate:${est.id}`], { action: 'delete' });
    expect(del.results[0]).toMatchObject({ ok: true, action: 'delete' });
    const [snap] = await listDeletedTransactions(owner);
    expect(snap.type).toBe('estimate');

    let res = await restorePOST(req('/api/accountant/batch-void/restore', 'POST', { ids: [snap.id] }));
    expect(res.status).toBe(200);
    let body = await json(res);
    expect(body.restored).toBe(1);
    expect(body.results[0]).toMatchObject({ id: snap.id, ok: true, newId: expect.any(String) });
    expect(await listDeletedTransactions(owner)).toHaveLength(0);

    // Restoring it again, or an id that was never deleted, is reported per row (200, ok false).
    res = await restorePOST(req('/api/accountant/batch-void/restore', 'POST', { ids: [snap.id, MISSING] }));
    expect(res.status).toBe(200);
    body = await json(res);
    expect(body.restored).toBe(0);
    expect(body.results.map((r: { ok: boolean }) => r.ok)).toEqual([false, false]);
    expect(body.results[0].error).toMatch(/already restored/);
  });

  it('POST /api/fulfillment: bad bodies are 400, a sales order is invoiced through the route', async () => {
    ctx = owner;
    const [service] = await db
      .insert(items)
      .values({ companyId: owner.companyId, name: 'Install', type: 'service', salesPrice: '50.00' })
      .returning();
    const so = await createSalesOrder(owner, {
      customerId,
      date: d('2026-02-01'),
      lines: [{ itemId: service.id, quantity: 2, rate: '50.00', taxable: false }],
    } as never);

    for (const body of [
      {},
      { selections: [] },
      { selections: [{ salesOrderId: 'nope' }] },
      { date: '2026-13-01', selections: [{ salesOrderId: so.id }] },
      '{not json',
    ]) {
      const res = await fulfillmentPOST(req('/api/fulfillment', 'POST', body));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const res = await fulfillmentPOST(req('/api/fulfillment', 'POST', { date: '2026-02-10', selections: [{ salesOrderId: so.id }] }));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ invoiced: 1, failed: 0 });
    expect(body.results[0]).toMatchObject({ salesOrderId: so.id, ok: true, total: '100.00' });
    expect((await getSalesOrder(owner, so.id)).status).toBe('closed');
  });
});
