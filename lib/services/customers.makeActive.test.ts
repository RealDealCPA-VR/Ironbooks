/**
 * Gap audit G7: a customer made inactive could never be made active again (only by Undo, for
 * thirty seconds). PATCH /api/customers/[id] now takes { isActive: true }; making a customer
 * inactive stays the DELETE, which needs the right to delete.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { companies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCustomer, deactivateCustomer, getCustomer, listCustomers } from './customers';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { PATCH as customerPATCH } from '@/app/api/customers/[id]/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-customers-make-active');
let db: DB;
const patch = (id: string, body: unknown) =>
  customerPATCH(
    new NextRequest(`http://localhost/api/customers/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'make-active@test.local', name: 'Pat', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Make Active Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; next run wipes it. */
  }
});

describe('PATCH /api/customers/[id] { isActive: true }', () => {
  it('makes an inactive customer active again, and it is back on the list', async () => {
    const c = await createCustomer(ctx, { displayName: 'Dormant Co' });
    await deactivateCustomer(ctx, c.id);
    expect((await listCustomers(ctx)).some((x) => x.id === c.id)).toBe(false);

    const res = await patch(c.id, { isActive: true });
    expect(res.status).toBe(200);
    expect((await res.json()).isActive).toBe(true);
    expect((await getCustomer(ctx, c.id)).isActive).toBe(true);
    expect((await listCustomers(ctx)).some((x) => x.id === c.id)).toBe(true);
  });

  it('can change other fields in the same request', async () => {
    const c = await createCustomer(ctx, { displayName: 'Old Name Co' });
    await deactivateCustomer(ctx, c.id);
    const res = await patch(c.id, { isActive: true, displayName: 'New Name Co' });
    expect(res.status).toBe(200);
    const after = await getCustomer(ctx, c.id);
    expect(after).toMatchObject({ isActive: true, displayName: 'New Name Co' });
  });

  it('does not make a customer inactive (that is the DELETE)', async () => {
    const c = await createCustomer(ctx, { displayName: 'Stay Active Co' });
    const res = await patch(c.id, { isActive: false });
    expect(res.status).toBe(400);
    expect((await getCustomer(ctx, c.id)).isActive).toBe(true);
  });
});
