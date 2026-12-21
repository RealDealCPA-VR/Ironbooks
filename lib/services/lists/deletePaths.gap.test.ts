/**
 * Gap audit F33-08 (batch B012): the delete paths of the Units of Measure and Billing Rate Level
 * lists, and the Terms preview, were reachable only through their API routes and no test called
 * them. These run the routes themselves (DELETE /api/uom-sets/:id, DELETE
 * /api/billing-rate-levels/:id, GET /api/terms/compute) against a throwaway company file:
 *  - an unused entry is deleted with its own rows (units, per-item rates) and an audit record;
 *  - an entry in use is made inactive instead, keeps its rows and its assignments, and a level
 *    made inactive no longer prices time;
 *  - another company's id is "not found" and leaves that company's entry alone.
 * (uomSetInUse / billingRateLevelInUse, which nothing but this test called, are gone: gap fix
 * B215. The delete paths and Clean Up decide "in use" themselves.)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { auditLogs, billingRateLevelItems, billingRateLevels, items, uomSetUnits, uomSets, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { createItem } from '../items';
import { createVendor } from '../vendors';
import { createEmployee } from '../payroll';
import { createEntry } from './simpleLists';
import { createUomSet, listUomSets } from './uom';
import {
  assignBillingRateLevel,
  createBillingRateLevel,
  listBillingRateLevels,
  resolveBillingRate,
} from './billingRates';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { DELETE as deleteUomRoute, GET as getUomRoute } from '@/app/api/uom-sets/[id]/route';
import { DELETE as deleteLevelRoute, GET as getLevelRoute } from '@/app/api/billing-rate-levels/[id]/route';
import { GET as termsComputeRoute } from '@/app/api/terms/compute/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B012-list-deletes');
let db: DB;
let home: ServiceContext;
let other: ServiceContext;

const idParams = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (url: string, method = 'GET') => new NextRequest(`http://localhost${url}`, { method });

async function auditFor(entityId: string) {
  return db.select().from(auditLogs).where(eq(auditLogs.entityId, entityId));
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b012-lists@test.local', name: 'Lister', passwordHash: 'x' }).returning();
  const a = await createCompany(db, { name: 'Deletes Co', ownerId: user.id });
  const b = await createCompany(db, { name: 'Other Co', ownerId: user.id });
  home = { db, companyId: a.id, userId: user.id };
  other = { db, companyId: b.id, userId: user.id };
  ctx = home;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* best effort */
  }
});

describe('DELETE /api/uom-sets/:id (deleteUomSet)', () => {
  it('deletes an unused set with its units and records it in the audit trail', async () => {
    ctx = home;
    const set = await createUomSet(home, {
      name: 'Count by the dozen',
      baseUnitName: 'Each',
      baseUnitAbbrev: 'ea',
      units: [{ name: 'Dozen', abbrev: 'dz', factor: '12' }],
    });

    const res = await deleteUomRoute(req(`/api/uom-sets/${set.id}`, 'DELETE'), idParams(set.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, deactivated: false });

    expect(await db.select().from(uomSets).where(eq(uomSets.id, set.id))).toHaveLength(0);
    expect(await db.select().from(uomSetUnits).where(eq(uomSetUnits.setId, set.id))).toHaveLength(0);
    const audit = await auditFor(set.id);
    const del = audit.find((r) => r.action === 'delete');
    expect(del?.entityType).toBe('uom_set');
    expect((del?.oldValues as { name: string }).name).toBe('Count by the dozen');

    const gone = await getUomRoute(req(`/api/uom-sets/${set.id}`), idParams(set.id));
    expect(gone.status).toBe(404);
  });

  it('makes a set that an item uses inactive instead, keeping its units and the item on it', async () => {
    ctx = home;
    const set = await createUomSet(home, {
      name: 'Count by the case',
      baseUnitName: 'Each',
      baseUnitAbbrev: 'ea',
      units: [{ name: 'Case', abbrev: 'cs', factor: '24' }],
      defaultSalesUnit: 'Case',
    });
    const item = await createItem(home, { name: 'Bottled water', type: 'inventory', uomSetId: set.id });

    const res = await deleteUomRoute(req(`/api/uom-sets/${set.id}`, 'DELETE'), idParams(set.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: false, deactivated: true });

    const [row] = await db.select().from(uomSets).where(eq(uomSets.id, set.id));
    expect(row.isActive).toBe(false);
    expect(row.defaultSalesUnit).toBe('Case');
    const units = await db.select().from(uomSetUnits).where(eq(uomSetUnits.setId, set.id));
    expect(units.map((u) => [u.name, u.factor])).toEqual([['Case', '24.000000']]);
    const [stillOn] = await db.select({ setId: items.uomSetId }).from(items).where(eq(items.id, item.id));
    expect(stillOn.setId).toBe(set.id);

    expect((await listUomSets(home)).map((s) => s.id)).not.toContain(set.id);
    expect((await listUomSets(home, { includeInactive: true })).map((s) => s.id)).toContain(set.id);
    const upd = (await auditFor(set.id)).find((r) => r.action === 'update');
    expect(upd?.newValues).toMatchObject({ isActive: false });
  });

  it("answers 404 for another company's set and leaves it alone", async () => {
    const theirs = await createUomSet(other, { name: 'Theirs', baseUnitName: 'Each', baseUnitAbbrev: 'ea', units: [] });
    ctx = home;
    const res = await deleteUomRoute(req(`/api/uom-sets/${theirs.id}`, 'DELETE'), idParams(theirs.id));
    expect(res.status).toBe(404);
    const [row] = await db.select().from(uomSets).where(eq(uomSets.id, theirs.id));
    expect(row.isActive).toBe(true);
  });
});

describe('DELETE /api/billing-rate-levels/:id (deleteBillingRateLevel)', () => {
  it('deletes an unused level together with its own per-item rates', async () => {
    ctx = home;
    const svc = await createItem(home, { name: 'Drafting', type: 'service', salesPrice: '90' });
    // Its own rate rows are part of the level, not a use of it: it is deleted, not made inactive.
    const level = await createBillingRateLevel(home, { name: 'Unused custom', type: 'custom', items: [{ itemId: svc.id, rate: '120' }] });

    const res = await deleteLevelRoute(req(`/api/billing-rate-levels/${level.id}`, 'DELETE'), idParams(level.id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, deactivated: false });

    expect(await db.select().from(billingRateLevels).where(eq(billingRateLevels.id, level.id))).toHaveLength(0);
    expect(await db.select().from(billingRateLevelItems).where(eq(billingRateLevelItems.levelId, level.id))).toHaveLength(0);
    const del = (await auditFor(level.id)).find((r) => r.action === 'delete');
    expect(del?.entityType).toBe('billing_rate_level');
    expect((del?.oldValues as { items: Array<{ rate: string }> }).items.map((i) => i.rate)).toEqual(['120.0000']);

    const gone = await getLevelRoute(req(`/api/billing-rate-levels/${level.id}`), idParams(level.id));
    expect(gone.status).toBe(404);
  });

  it('makes a level assigned to a vendor, employee or other name inactive; it then stops pricing time', async () => {
    ctx = home;
    const svc = await createItem(home, { name: 'Site visit', type: 'service', salesPrice: '75' });
    const vendor = await createVendor(home, { displayName: 'Subcontractor Ltd' });
    const emp = await createEmployee(home, { firstName: 'Grace', lastName: 'Hopper', payType: 'hourly', payRate: '40' });
    const someone = await createEntry(home, 'other-names', { name: 'Occasional Helper' });

    for (const person of [{ vendorId: vendor.id }, { employeeId: emp.id }, { otherNameId: someone.id as string }]) {
      const level = await createBillingRateLevel(home, { name: `Flat 110 ${Object.keys(person)[0]}`, type: 'fixed_rate', fixedRate: '110' });
      await assignBillingRateLevel(home, person, level.id);
      expect(await resolveBillingRate(home, person, svc.id)).toMatchObject({ rate: '110.0000', source: 'billing_rate_level' });

      const res = await deleteLevelRoute(req(`/api/billing-rate-levels/${level.id}`, 'DELETE'), idParams(level.id));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: false, deactivated: true });

      const [row] = await db.select().from(billingRateLevels).where(eq(billingRateLevels.id, level.id));
      expect(row.isActive).toBe(false);
      expect(row.fixedRate).toBe('110.0000');
      // The person keeps the (inactive) level, and their time is priced from the item again.
      expect(await resolveBillingRate(home, person, svc.id)).toMatchObject({ rate: '75.0000', source: 'item_price' });
      expect((await listBillingRateLevels(home)).map((l) => l.id)).not.toContain(level.id);
      expect((await listBillingRateLevels(home, { includeInactive: true })).map((l) => l.id)).toContain(level.id);
      const upd = (await auditFor(level.id)).find((r) => r.action === 'update' && (r.newValues as { isActive?: boolean }).isActive === false);
      expect(upd).toBeTruthy();
    }
  });

  it("answers 404 for another company's level and leaves it alone", async () => {
    const theirs = await createBillingRateLevel(other, { name: 'Their flat rate', type: 'fixed_rate', fixedRate: '50' });
    ctx = home;
    const res = await deleteLevelRoute(req(`/api/billing-rate-levels/${theirs.id}`, 'DELETE'), idParams(theirs.id));
    expect(res.status).toBe(404);
    const [row] = await db
      .select()
      .from(billingRateLevels)
      .where(and(eq(billingRateLevels.id, theirs.id), eq(billingRateLevels.companyId, other.companyId)));
    expect(row.isActive).toBe(true);
  });
});

describe('GET /api/terms/compute (previewTerms)', () => {
  type Preview = {
    terms: { name: string };
    description: string;
    dueDate: string;
    discount: { eligible: boolean; percent: string; discountDate: string | null; amount?: string };
  };

  it('gives the due date, the discount date and the discount for a Terms list entry', async () => {
    ctx = home;
    const inTime = await termsComputeRoute(req('/api/terms/compute?terms=2_10_net_30&date=2026-01-15&payDate=2026-01-25&amount=1000.00'));
    expect(inTime.status).toBe(200);
    const a = (await inTime.json()) as Preview;
    expect(a.terms.name).toBe('2% 10 Net 30');
    expect(a.description).toBe('2% 10, Net 30');
    expect(a.dueDate.slice(0, 10)).toBe('2026-02-14');
    expect(a.discount).toMatchObject({ eligible: true, amount: '20.00' });
    expect(a.discount.discountDate?.slice(0, 10)).toBe('2026-01-25');

    // By name, paid a day late: no discount. No payDate means paid on the document date.
    const late = (await (await termsComputeRoute(req('/api/terms/compute?terms=2%25%2010%20Net%2030&date=2026-01-15&payDate=2026-01-26&amount=1000.00'))).json()) as Preview;
    expect(late.discount).toMatchObject({ eligible: false, amount: '0.00' });
    const sameDay = (await (await termsComputeRoute(req('/api/terms/compute?terms=2_10_net_30&date=2026-01-15&amount=500'))).json()) as Preview;
    expect(sameDay.discount).toMatchObject({ eligible: true, amount: '10.00' });

    // Terms without a discount.
    const net30 = (await (await termsComputeRoute(req('/api/terms/compute?terms=Net%2030&date=2026-03-31'))).json()) as Preview;
    expect(net30.dueDate.slice(0, 10)).toBe('2026-04-30');
    expect(net30.discount).toMatchObject({ eligible: false, discountDate: null });
  });

  it('refuses a missing or unknown terms reference and an amount that is not a number', async () => {
    ctx = home;
    expect((await termsComputeRoute(req('/api/terms/compute?date=2026-01-15'))).status).toBe(400);
    expect((await termsComputeRoute(req('/api/terms/compute?terms=Net%2030&amount=ten'))).status).toBe(400);
    const unknown = await termsComputeRoute(req('/api/terms/compute?terms=Net%2077%20Special&date=2026-01-15'));
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: string }).error).toMatch(/Net 77 Special/);
    // Only blanks: there is no terms reference to look up.
    expect((await termsComputeRoute(req('/api/terms/compute?terms=%20%20'))).status).toBe(404);
  });
});
