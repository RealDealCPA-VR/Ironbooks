/**
 * Gap audit F37-05: a vendor made inactive could never be made active again (only by Undo, for
 * thirty seconds). PATCH /api/vendors/[id] now takes { isActive: true }; making a vendor inactive
 * stays the DELETE, which needs the right to delete.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { auditLogs, companies, users } from '@/lib/db/schema';
import { and, eq } from 'drizzle-orm';
import type { ServiceContext } from './_base';
import { createVendor, deactivateVendor, getVendor, listVendors } from './vendors';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { PATCH as vendorPATCH } from '@/app/api/vendors/[id]/route';
import { GET as vendorsGET } from '@/app/api/vendors/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B033-vendor-active');
let db: DB;
const patch = (id: string, body: unknown) =>
  vendorPATCH(
    new NextRequest(`http://localhost/api/vendors/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'vendor-active@test.local', name: 'Pat', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Vendor Active Co', ownerId: user.id }).returning();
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

describe('PATCH /api/vendors/[id] { isActive: true }', () => {
  it('makes an inactive vendor active again, and it is back on the list', async () => {
    const v = await createVendor(ctx, { displayName: 'Dormant Supply' });
    await deactivateVendor(ctx, v.id);
    expect((await listVendors(ctx)).some((x) => x.id === v.id)).toBe(false);

    // The Vendor Center's "Show inactive" list (GET ?includeInactive=true&withBalances=true) has it.
    const shown = await vendorsGET(new NextRequest('http://localhost/api/vendors?includeInactive=true&withBalances=true'));
    expect(shown.status).toBe(200);
    const shownRows = (await shown.json()) as Array<{ id: string; isActive: boolean }>;
    expect(shownRows.find((x) => x.id === v.id)?.isActive).toBe(false);

    const res = await patch(v.id, { isActive: true });
    expect(res.status).toBe(200);
    expect((await res.json()).isActive).toBe(true);
    expect((await getVendor(ctx, v.id)).isActive).toBe(true);
    expect((await listVendors(ctx)).some((x) => x.id === v.id)).toBe(true);

    // Recorded in the audit trail as an update of isActive.
    const audits = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, v.id), eq(auditLogs.action, 'update')));
    expect(audits.some((a) => (a.newValues as { isActive?: boolean } | null)?.isActive === true)).toBe(true);
  });

  it('can change other fields in the same request', async () => {
    const v = await createVendor(ctx, { displayName: 'Old Name Supply' });
    await deactivateVendor(ctx, v.id);
    const res = await patch(v.id, { isActive: true, displayName: 'New Name Supply' });
    expect(res.status).toBe(200);
    const after = await getVendor(ctx, v.id);
    expect(after).toMatchObject({ isActive: true, displayName: 'New Name Supply' });
  });

  it('does not make a vendor inactive (that is the DELETE)', async () => {
    const v = await createVendor(ctx, { displayName: 'Stay Active Supply' });
    const res = await patch(v.id, { isActive: false });
    expect(res.status).toBe(400);
    expect((await getVendor(ctx, v.id)).isActive).toBe(true);
  });
});
