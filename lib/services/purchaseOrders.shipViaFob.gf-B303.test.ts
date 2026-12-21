/**
 * Gap audit F49-04 (batch B303): 0106 gave purchase orders Ship Via and F.O.B. columns, but nothing
 * recorded them. A purchase order now takes both (the screen, the API and the service), an edit
 * that leaves them out keeps them, the audit trail names them, and a purchase order deleted with
 * Batch Delete comes back with them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, desc, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, auditLogs, purchaseOrders, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createVendor } from './vendors';
import { createPurchaseOrder, getPurchaseOrder, updatePurchaseOrder } from './purchaseOrders';
import { batchVoidTransactions, listDeletedTransactions, restoreDeletedTransactions } from './accountant/batchVoid';
import { createPurchaseOrderSchema, updatePurchaseOrderSchema } from '@/lib/validation/purchaseOrders';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B303-po-ship');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let vendorId: string;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const line = () => [{ accountId: acct['6000'] ?? acct['5000'], description: 'Tile', quantity: 5, rate: '4' }];

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b303-po@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B303 PO Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  vendorId = (await createVendor(ctx, { displayName: 'Acme Supply' } as never)).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

async function lastAudit(entityId: string, action: string) {
  const [row] = await db
    .select({ oldValues: auditLogs.oldValues, newValues: auditLogs.newValues })
    .from(auditLogs)
    .where(and(eq(auditLogs.entityId, entityId), eq(auditLogs.action, action as never)))
    .orderBy(desc(auditLogs.createdAt));
  return row;
}

describe('purchase order Ship Via and F.O.B.', () => {
  it('are saved trimmed, kept by an edit that leaves them out, changed or cleared by one that sends them', async () => {
    const po = await createPurchaseOrder(ctx, { vendorId, date: d('2026-06-01'), shipVia: '  UPS Ground ', fob: 'Origin', lines: line() });
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin' });
    expect((await lastAudit(po.id, 'create'))?.newValues).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin' });

    // An edit that does not send them (an older client, the agent API without the fields) keeps them.
    await updatePurchaseOrder(ctx, po.id, { vendorId, date: d('2026-06-02'), lines: line() });
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin' });

    await updatePurchaseOrder(ctx, po.id, { vendorId, date: d('2026-06-02'), shipVia: 'FedEx', fob: null, lines: line() });
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: 'FedEx', fob: null });
    const audit = await lastAudit(po.id, 'update');
    expect(audit?.oldValues).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin' });
    expect(audit?.newValues).toMatchObject({ shipVia: 'FedEx', fob: null });

    // Blank is none.
    await updatePurchaseOrder(ctx, po.id, { vendorId, date: d('2026-06-02'), shipVia: '   ', lines: line() });
    expect((await getPurchaseOrder(ctx, po.id)).shipVia).toBeNull();
  });

  it('a purchase order without them stores none, and more than 100 characters is refused', async () => {
    const po = await createPurchaseOrder(ctx, { vendorId, date: d('2026-06-01'), lines: line() });
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: null, fob: null });
    await expect(
      createPurchaseOrder(ctx, { vendorId, date: d('2026-06-01'), shipVia: 'x'.repeat(101), lines: line() }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(updatePurchaseOrder(ctx, po.id, { vendorId, date: d('2026-06-01'), fob: 'y'.repeat(101), lines: line() })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: null, fob: null });
  });

  it('the API schemas take them (at most 100 characters)', () => {
    const body = { vendorId, date: '2026-06-01', lines: [{ accountId: acct['6000'] ?? acct['5000'], quantity: 1, rate: '1' }] };
    const ok = createPurchaseOrderSchema.safeParse({ ...body, shipVia: 'UPS Ground', fob: 'Destination' });
    expect(ok.success && ok.data).toMatchObject({ shipVia: 'UPS Ground', fob: 'Destination' });
    expect(updatePurchaseOrderSchema.safeParse({ ...body, shipVia: null, fob: null }).success).toBe(true);
    expect(createPurchaseOrderSchema.safeParse({ ...body, shipVia: 'x'.repeat(101) }).success).toBe(false);
  });

  it('a purchase order deleted with Batch Delete is restored with them', async () => {
    const po = await createPurchaseOrder(ctx, { vendorId, date: d('2026-06-03'), shipVia: 'Will call', fob: 'Shipping point', lines: line() });
    const del = await batchVoidTransactions(ctx, [`purchase_order:${po.id}`], { action: 'delete' });
    expect(del.results[0]).toMatchObject({ ok: true, action: 'delete' });
    const deleted = (await listDeletedTransactions(ctx)).filter((x) => x.type === 'purchase_order');
    expect(deleted).toHaveLength(1);
    const res = await restoreDeletedTransactions(ctx, [deleted[0].id]);
    expect(res.restored).toBe(1);
    const [back] = await db.select().from(purchaseOrders).where(eq(purchaseOrders.id, res.results[0].newId!));
    expect(back).toMatchObject({ shipVia: 'Will call', fob: 'Shipping point' });
  });
});
