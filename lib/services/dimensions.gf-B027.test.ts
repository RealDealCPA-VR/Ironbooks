/**
 * Gap audit F48-04 / F49-10: a class or location can be renamed, a class moved under another
 * class (or to the top level), and an inactive one made active again. Before, the service had only
 * list / create / deactivate, so a misspelt name or a class made inactive by mistake could not be
 * corrected anywhere in the app.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accountantCopies, auditLogs, companies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import {
  createClass,
  createLocation,
  deactivateClass,
  deactivateLocation,
  listClasses,
  listLocations,
  updateClass,
  updateLocation,
} from './dimensions';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B027-dims');
let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let accountant: ServiceContext;
let client: ServiceContext;

async function company(name: string): Promise<ServiceContext> {
  const [user] = await db.insert(users).values({ email: `${name}@gf-b027.test`, name, passwordHash: 'x' }).returning();
  const [co] = await db.insert(companies).values({ name, ownerId: user.id }).returning();
  return { db, companyId: co.id, userId: user.id };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  ctx = await company('main');
  other = await company('other');
  accountant = await company('accountant');
  client = await company('client');
}, 120_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('classes: rename, move, make active again', () => {
  it('renames a class and records the old and new name', async () => {
    const c = await createClass(ctx, { name: 'Markting' });
    const renamed = await updateClass(ctx, c.id, { name: '  Marketing ' });
    expect(renamed.name).toBe('Marketing');
    expect((await listClasses(ctx)).map((r) => r.name)).toContain('Marketing');
    const [audit] = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityId, c.id), eq(auditLogs.action, 'update')));
    expect(audit.oldValues).toEqual({ name: 'Markting' });
    expect(audit.newValues).toEqual({ name: 'Marketing' });
  });

  it('makes an inactive class active again; the list shows inactive ones only when asked', async () => {
    const c = await createClass(ctx, { name: 'Retail' });
    await deactivateClass(ctx, c.id);
    expect((await listClasses(ctx)).some((r) => r.id === c.id)).toBe(false);
    expect((await listClasses(ctx, { includeInactive: true })).find((r) => r.id === c.id)?.isActive).toBe(false);

    const back = await updateClass(ctx, c.id, { isActive: true });
    expect(back.isActive).toBe(true);
    expect((await listClasses(ctx)).some((r) => r.id === c.id)).toBe(true);
  });

  it('refuses isActive false: making a class inactive stays the delete-checked deactivate', async () => {
    const c = await createClass(ctx, { name: 'Wholesale' });
    await expect(updateClass(ctx, c.id, { isActive: false })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await listClasses(ctx)).some((r) => r.id === c.id)).toBe(true);
  });

  it('moves a class under another and back to the top level', async () => {
    const east = await createClass(ctx, { name: 'East' });
    const store = await createClass(ctx, { name: 'Store 1' });
    expect((await updateClass(ctx, store.id, { parentId: east.id })).parentId).toBe(east.id);
    expect((await updateClass(ctx, store.id, { parentId: null })).parentId).toBeNull();
  });

  it('refuses a move that would put a class under itself or one of its own subclasses', async () => {
    const top = await createClass(ctx, { name: 'Region' });
    const mid = await createClass(ctx, { name: 'District', parentId: top.id });
    const leaf = await createClass(ctx, { name: 'Shop', parentId: mid.id });
    await expect(updateClass(ctx, top.id, { parentId: top.id })).rejects.toThrow(/its own parent/);
    await expect(updateClass(ctx, top.id, { parentId: leaf.id })).rejects.toThrow(/its own subclasses/);
    expect((await listClasses(ctx)).find((r) => r.id === top.id)?.parentId).toBeNull();
  });

  it('refuses an inactive parent or another company\'s class as the new parent', async () => {
    const gone = await createClass(ctx, { name: 'Closed division' });
    await deactivateClass(ctx, gone.id);
    const c = await createClass(ctx, { name: 'Online' });
    await expect(updateClass(ctx, c.id, { parentId: gone.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const foreign = await createClass(other, { name: 'Foreign' });
    await expect(updateClass(ctx, c.id, { parentId: foreign.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('keeps a class under its current parent when the parent is inactive and only the name changes', async () => {
    const parent = await createClass(ctx, { name: 'Legacy' });
    const child = await createClass(ctx, { name: 'Legacy shop', parentId: parent.id });
    await deactivateClass(ctx, parent.id);
    const renamed = await updateClass(ctx, child.id, { name: 'Legacy store', parentId: parent.id });
    expect(renamed).toMatchObject({ name: 'Legacy store', parentId: parent.id });
  });

  it('refuses a blank name and another company\'s class', async () => {
    const c = await createClass(ctx, { name: 'Services' });
    await expect(updateClass(ctx, c.id, { name: '   ' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateClass(other, c.id, { name: 'Taken over' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await listClasses(ctx)).find((r) => r.id === c.id)?.name).toBe('Services');
  });
});

describe('locations: rename, make active again', () => {
  it('renames a location and makes an inactive one active again', async () => {
    const loc = await createLocation(ctx, { name: 'Dowtown' });
    expect((await updateLocation(ctx, loc.id, { name: 'Downtown' })).name).toBe('Downtown');
    await deactivateLocation(ctx, loc.id);
    expect((await listLocations(ctx)).some((r) => r.id === loc.id)).toBe(false);
    expect((await listLocations(ctx, { includeInactive: true })).some((r) => r.id === loc.id)).toBe(true);
    expect((await updateLocation(ctx, loc.id, { isActive: true })).isActive).toBe(true);
    expect((await listLocations(ctx)).some((r) => r.id === loc.id)).toBe(true);
  });

  it('refuses isActive false, a blank name and another company\'s location', async () => {
    const loc = await createLocation(ctx, { name: 'Warehouse' });
    await expect(updateLocation(ctx, loc.id, { isActive: false })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateLocation(ctx, loc.id, { name: '' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updateLocation(other, loc.id, { name: 'Mine' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe("Accountant's Copy", () => {
  it('in the accountant\'s copy a class or location can be added but not changed (the changes file carries new classes only)', async () => {
    const c = await createClass(accountant, { name: 'Admin' });
    const loc = await createLocation(accountant, { name: 'Head office' });
    await db.insert(accountantCopies).values({ companyId: accountant.companyId, side: 'accountant', status: 'open', dividingDate: '2026-03-31', fileToken: 'gf-b027' });
    await expect(updateClass(accountant, c.id, { name: 'Administration' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(updateLocation(accountant, loc.id, { name: 'HQ' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await listClasses(accountant)).find((r) => r.id === c.id)?.name).toBe('Admin');
  });

  it('the client may still rename and make active again while a copy is out', async () => {
    const c = await createClass(client, { name: 'Field' });
    await deactivateClass(client, c.id);
    await db.insert(accountantCopies).values({ companyId: client.companyId, side: 'client', status: 'outstanding', dividingDate: '2026-03-31', fileToken: 'gf-b027-c' });
    const back = await updateClass(client, c.id, { name: 'Field work', isActive: true });
    expect(back).toMatchObject({ name: 'Field work', isActive: true });
  });
});
