/**
 * Gap audit F31-10: a role that may change customers but only look at Lists (the built-in Sales
 * role) got 403 on the custom field part of a customer save ("Customer updated, but custom fields
 * failed"): POST /api/custom-fields/values needed Lists: Modify. A value is part of the record, so
 * it now takes the record's own Modify right (Customer Center, Vendor Center, Items, Invoices),
 * checked per record in setEntityCustomFields; the route is open to any member.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, customers, vendors, items } from '@/lib/db/schema';
import { builtinRole, unionRoles } from '@/lib/permissions/model';
import { authorizeRequest } from '@/lib/permissions/enforce';
import type { ServiceContext } from './_base';
import { setCustomFieldDefinitions, setEntityCustomFields } from './customFields';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B030-cfvalues');
let db: DB;
let owner: ServiceContext;
let customerId: string;
let vendorId: string;
let itemId: string;

/** A context for the owner's user acting with one built-in role. */
const as = (role: string): ServiceContext => ({ ...owner, access: unionRoles([builtinRole(role)!]) });

describe('custom field values take the record’s own right (F31-10)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b030-cf@test.local', name: 'CF Owner', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'CF Rights Co', ownerId: user.id }).returning();
    owner = { db, companyId: company.id, userId: user.id };
    customerId = (await db.insert(customers).values({ companyId: company.id, displayName: 'Rights Customer' }).returning())[0].id;
    vendorId = (await db.insert(vendors).values({ companyId: company.id, displayName: 'Rights Vendor' }).returning())[0].id;
    itemId = (await db.insert(items).values({ companyId: company.id, name: 'Rights Item', type: 'service' }).returning())[0].id;
    await setCustomFieldDefinitions(owner, { customer: [{ name: 'Region' }], vendor: [{ name: 'Account #' }], item: [{ name: 'Bin' }] });
  }, 180_000);

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('the route lets a Sales role through (the record decides)', () => {
    const route = { path: '/api/custom-fields/values', method: 'POST' };
    expect(() => authorizeRequest(route, as('sales').access!)).not.toThrow();
    expect(() => authorizeRequest(route, as('banking').access!)).not.toThrow();
  });

  it('Sales (Customers: no delete, Lists: view) saves a customer’s custom fields', async () => {
    const saved = await setEntityCustomFields(as('sales'), 'customer', customerId, { Region: 'West' });
    expect(saved).toEqual({ Region: 'West' });
    const [row] = await db.select({ cf: customers.customFields }).from(customers).where(eq(customers.id, customerId));
    expect(row.cf).toEqual({ Region: 'West' });
  });

  it('a role that may only look at the record is refused, and nothing changes', async () => {
    // Sales has no vendor rights; Banking and Inventory may only view vendors.
    for (const role of ['sales', 'banking', 'inventory']) {
      await expect(setEntityCustomFields(as(role), 'vendor', vendorId, { 'Account #': 'X' }), role).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringMatching(/Vendor Center/),
      });
    }
    await expect(setEntityCustomFields(as('view_only'), 'customer', customerId, { Region: 'East' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const [v] = await db.select({ cf: vendors.customFields }).from(vendors).where(eq(vendors.id, vendorId));
    expect(v.cf ?? {}).toEqual({});
    const [c] = await db.select({ cf: customers.customFields }).from(customers).where(eq(customers.id, customerId));
    expect(c.cf).toEqual({ Region: 'West' });
  });

  it('each record takes its own activity: Inventory sets an item’s fields, Purchasing a vendor’s', async () => {
    expect(await setEntityCustomFields(as('inventory'), 'item', itemId, { Bin: 'A1' })).toEqual({ Bin: 'A1' });
    expect(await setEntityCustomFields(as('purchasing'), 'vendor', vendorId, { 'Account #': 'V-9' })).toEqual({ 'Account #': 'V-9' });
    await expect(setEntityCustomFields(as('sales'), 'item', itemId, { Bin: 'B2' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
