/**
 * Gap audit F48-02: a fixed asset could not be edited, made inactive or made active again.
 * updateAsset / deactivateAsset / reactivateAsset and PATCH / DELETE /api/fixed-assets/[id]: the
 * name and accounts can always change; cost, salvage value, useful life and in-service date only
 * while none of the asset's depreciation is posted (voiding it unlocks them); an inactive asset
 * leaves the list and takes no more depreciation.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { auditLogs, companies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { voidEntry } from './journal';
import {
  createAsset,
  deactivateAsset,
  getAsset,
  listAssets,
  postDepreciation,
  reactivateAsset,
  updateAsset,
} from './fixedAssets';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { DELETE as assetDELETE, PATCH as assetPATCH } from '@/app/api/fixed-assets/[id]/route';
import { GET as listGET } from '@/app/api/fixed-assets/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B004-fixed-assets-edit');
let db: DB;
const acct: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const patch = (id: string, body: unknown) =>
  assetPATCH(
    new NextRequest(`http://localhost/api/fixed-assets/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
const del = (id: string) =>
  assetDELETE(new NextRequest(`http://localhost/api/fixed-assets/${id}`, { method: 'DELETE' }), {
    params: Promise.resolve({ id }),
  });
const list = async (q = '') =>
  (await (await listGET(new NextRequest(`http://localhost/api/fixed-assets${q}`))).json()) as Array<{ id: string }>;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'fa-edit@test.local', name: 'Pat', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Asset Edit Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
  for (const [code, name, type, subtype] of [
    ['1000', 'Checking', 'asset', 'checking'],
    ['1500', 'Vehicles', 'asset', 'fixed_assets'],
    ['6810', 'Depreciation - Vehicles', 'expense', 'operating_expenses'],
  ] as const) {
    acct[code] = (await createAccount(ctx, { code, name, type, subtype })).id;
  }
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; next run wipes it. */
  }
});

describe('updateAsset', () => {
  it('corrects every figure while no depreciation is posted, and audits the change', async () => {
    const a = await createAsset(ctx, { name: 'Delivry van', cost: '12000.00', usefulLifeMonths: 60, placedInService: d('2026-01-01') });
    const updated = await updateAsset(ctx, a.id, {
      name: '  Delivery van ',
      cost: '13500.00',
      salvageValue: '1500.00',
      usefulLifeMonths: 48,
      placedInService: d('2026-02-01'),
      assetAccountId: acct['1500'],
    });
    expect(updated).toMatchObject({
      name: 'Delivery van',
      cost: '13500.00',
      salvageValue: '1500.00',
      usefulLifeMonths: 48,
      assetAccountId: acct['1500'],
    });
    expect(new Date(updated.placedInService).toISOString().slice(0, 10)).toBe('2026-02-01');
    // The next depreciation uses the corrected figures: (13500 - 1500) / 48 = 250.
    const dep = await postDepreciation(ctx, { assetId: a.id, date: d('2026-02-28') });
    expect(dep.periodAmount).toBe('250.00');

    const audits = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, a.id), eq(auditLogs.action, 'update')));
    const edit = audits.find((r) => (r.newValues as Record<string, unknown> | null)?.name === 'Delivery van');
    expect(edit?.oldValues).toMatchObject({ name: 'Delivry van', cost: '12000.00' });
  });

  it('refuses figures that do not fit together and accounts of the wrong kind', async () => {
    const a = await createAsset(ctx, { name: 'Lathe', cost: '5000.00', usefulLifeMonths: 60, placedInService: d('2026-01-01') });
    await expect(updateAsset(ctx, a.id, { salvageValue: '5000.00' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateAsset(ctx, a.id, { cost: '0' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateAsset(ctx, a.id, { name: '   ' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateAsset(ctx, a.id, { depreciationExpenseAccountId: acct['1000'] })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect((await getAsset(ctx, a.id)).cost).toBe('5000.00');
  });

  it('once depreciation is posted keeps the figures but still changes the name and accounts; voiding unlocks them', async () => {
    const a = await createAsset(ctx, { name: 'Truck', cost: '1200.00', usefulLifeMonths: 12, placedInService: d('2026-01-01') });
    const dep = await postDepreciation(ctx, { assetId: a.id, date: d('2026-01-31') });

    await expect(updateAsset(ctx, a.id, { cost: '2400.00' })).rejects.toThrow(/already been posted/);
    await expect(updateAsset(ctx, a.id, { placedInService: d('2026-03-01') })).rejects.toMatchObject({ code: 'VALIDATION' });
    // The same figures sent back (a form saved as it was) are not a change.
    await updateAsset(ctx, a.id, { cost: '1200.00', usefulLifeMonths: 12, placedInService: d('2026-01-01') });

    const renamed = await updateAsset(ctx, a.id, { name: 'Box truck', depreciationExpenseAccountId: acct['6810'] });
    expect(renamed).toMatchObject({ name: 'Box truck', cost: '1200.00', depreciationExpenseAccountId: acct['6810'] });

    await voidEntry(ctx, dep.journalEntry.id);
    const fixed = await updateAsset(ctx, a.id, { cost: '2400.00' });
    expect(fixed.cost).toBe('2400.00');
  });
});

describe('making an asset inactive and active again', () => {
  it('DELETE makes it inactive: off the list, no more depreciation; PATCH { isActive: true } brings it back', async () => {
    const a = await createAsset(ctx, { name: 'Old server', cost: '3600.00', usefulLifeMonths: 36, placedInService: d('2026-01-01') });

    const res = await del(a.id);
    expect(res.status).toBe(200);
    expect((await res.json()).isActive).toBe(false);
    expect((await listAssets(ctx)).some((x) => x.id === a.id)).toBe(false);
    expect((await list()).some((x) => x.id === a.id)).toBe(false);
    expect((await list('?includeInactive=true')).some((x) => x.id === a.id)).toBe(true);
    await expect(postDepreciation(ctx, { assetId: a.id, date: d('2026-01-31') })).rejects.toThrow(/inactive/);

    const back = await patch(a.id, { isActive: true, name: 'Old file server' });
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ isActive: true, name: 'Old file server' });
    expect((await list()).some((x) => x.id === a.id)).toBe(true);
    const dep = await postDepreciation(ctx, { assetId: a.id, date: d('2026-01-31') });
    expect(dep.periodAmount).toBe('100.00');
  });

  it('PATCH does not make an asset inactive (that is the DELETE) and reports a refused edit as 400', async () => {
    const a = await createAsset(ctx, { name: 'Forklift', cost: '9000.00', usefulLifeMonths: 60, placedInService: d('2026-01-01') });
    expect((await patch(a.id, { isActive: false })).status).toBe(400);
    expect((await getAsset(ctx, a.id)).isActive).toBe(true);
    const bad = await patch(a.id, { salvageValue: '9500.00' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/less than cost/);
  });

  it('the service calls are idempotent', async () => {
    const a = await createAsset(ctx, { name: 'Desk', cost: '800.00', usefulLifeMonths: 84, placedInService: d('2026-01-01') });
    await deactivateAsset(ctx, a.id);
    expect((await deactivateAsset(ctx, a.id)).isActive).toBe(false);
    await reactivateAsset(ctx, a.id);
    expect((await reactivateAsset(ctx, a.id)).isActive).toBe(true);
  });
});
