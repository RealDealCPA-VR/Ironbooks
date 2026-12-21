/**
 * Gap audit F49-04 (batch B225): Undo of a purchase order edit rebuilt the order without its Ship
 * Via, F.O.B., Ship To and drop-ship customer, and without each line's Customer:Job and Class. The
 * service keeps a header field a request leaves out, so the edited Ship Via / F.O.B. / Ship To
 * stayed after Undo; and it saves a line sent without them with none, so Undo cleared every line's
 * Customer:Job and Class. Undo now sends each of them back as it was before the edit.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, classes, customers, jobs, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createVendor } from './vendors';
import { createPurchaseOrder, getPurchaseOrder, updatePurchaseOrder } from './purchaseOrders';
import { commitUndo, performUndo, prepareUndo } from './undo';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B225-undo-po');
let db: DB;
let ctx: ServiceContext;
let expenseId: string;
let vendorId: string;
let customerA: string;
let customerB: string;
let jobA: string;
let classA: string;
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b225-undo@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B225 Undo PO Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  const rows = await db.select().from(accounts).where(eq(accounts.companyId, company.id));
  const expense = rows.find((a) => a.type === 'expense');
  if (!expense) throw new Error('the seeded chart has no expense account');
  expenseId = expense.id;
  vendorId = (await createVendor(ctx, { displayName: 'Acme Supply' } as never)).id;
  [customerA, customerB] = (
    await db
      .insert(customers)
      .values([
        { companyId: company.id, displayName: 'Harbor Homes', shippingAddress: { line1: '1 Dock St', city: 'Portland', state: 'OR', zip: '97201' } },
        { companyId: company.id, displayName: 'Ridge Builders', shippingAddress: { line1: '9 Hill Rd', city: 'Bend', state: 'OR', zip: '97701' } },
      ])
      .returning()
  ).map((c) => c.id);
  jobA = (await db.insert(jobs).values({ companyId: company.id, customerId: customerA, name: 'Kitchen' }).returning())[0].id;
  classA = (await db.insert(classes).values({ companyId: company.id, name: 'Remodel' }).returning())[0].id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

/** What the screen does around a save: snapshot, the edit, arm the Undo. */
async function editWithUndo(id: string, edit: () => Promise<unknown>): Promise<string> {
  const { token } = await prepareUndo(ctx, { resource: 'purchase-orders', kind: 'update', id });
  await edit();
  return (await commitUndo(ctx, { resource: 'purchase-orders', kind: 'update', token })).token;
}

describe('Undo of a purchase order edit', () => {
  it('puts Ship Via, F.O.B., Ship To and the drop-ship customer back', async () => {
    const po = await createPurchaseOrder(ctx, {
      vendorId,
      date: d('2026-06-01'),
      shipVia: 'UPS Ground',
      fob: 'Origin',
      shipToCustomerId: customerA,
      lines: [{ accountId: expenseId, description: 'Tile', quantity: 5, rate: '4' }],
    });
    const before = await getPurchaseOrder(ctx, po.id);
    expect(before).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin', shipToCustomerId: customerA });
    expect(before.shipTo).toMatchObject({ name: 'Harbor Homes', line1: '1 Dock St' });

    const token = await editWithUndo(po.id, () =>
      updatePurchaseOrder(ctx, po.id, {
        vendorId,
        date: d('2026-06-01'),
        shipVia: 'FedEx Freight',
        fob: 'Destination',
        shipToCustomerId: customerB,
        shipTo: null,
        lines: [{ id: before.lines[0].id, accountId: expenseId, description: 'Tile', quantity: 5, rate: '4' }],
      }),
    );
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: 'FedEx Freight', fob: 'Destination', shipToCustomerId: customerB });

    await performUndo(ctx, token);
    const after = await getPurchaseOrder(ctx, po.id);
    expect(after).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin', shipToCustomerId: customerA });
    expect(after.shipTo).toEqual(before.shipTo);
  });

  it('puts back fields the edit cleared, and clears fields the edit filled in', async () => {
    const po = await createPurchaseOrder(ctx, {
      vendorId,
      date: d('2026-06-02'),
      shipVia: 'Will call',
      lines: [{ accountId: expenseId, description: 'Grout', quantity: 2, rate: '10' }],
    });
    const before = await getPurchaseOrder(ctx, po.id);
    const token = await editWithUndo(po.id, () =>
      updatePurchaseOrder(ctx, po.id, {
        vendorId,
        date: d('2026-06-02'),
        shipVia: null,
        fob: 'Shipping point',
        shipTo: { name: 'Site trailer', line1: '5 Mill Ln' },
        lines: [{ id: before.lines[0].id, accountId: expenseId, description: 'Grout', quantity: 2, rate: '10' }],
      }),
    );
    await performUndo(ctx, token);
    const after = await getPurchaseOrder(ctx, po.id);
    expect(after).toMatchObject({ shipVia: 'Will call', fob: null, shipTo: null, shipToCustomerId: null });
  });

  it("keeps each line's Customer:Job and Class", async () => {
    const po = await createPurchaseOrder(ctx, {
      vendorId,
      date: d('2026-06-03'),
      lines: [
        { accountId: expenseId, description: 'Cabinets', quantity: 1, rate: '900', customerId: customerA, jobId: jobA, classId: classA },
        { accountId: expenseId, description: 'Hinges', quantity: 10, rate: '3', classId: classA },
      ],
    });
    const before = await getPurchaseOrder(ctx, po.id);
    const token = await editWithUndo(po.id, () =>
      updatePurchaseOrder(ctx, po.id, {
        vendorId,
        date: d('2026-06-03'),
        lines: before.lines.map((l) => ({
          id: l.id,
          accountId: l.accountId,
          description: l.description,
          quantity: l.quantity,
          rate: l.description === 'Hinges' ? '4' : l.rate,
          customerId: l.customerId,
          jobId: l.jobId,
          classId: l.classId,
        })),
      }),
    );
    expect((await getPurchaseOrder(ctx, po.id)).total).toBe('940.00');

    await performUndo(ctx, token);
    const after = await getPurchaseOrder(ctx, po.id);
    expect(after.total).toBe('930.00');
    expect(after.lines.map((l) => ({ description: l.description, customerId: l.customerId, jobId: l.jobId, classId: l.classId }))).toEqual([
      { description: 'Cabinets', customerId: customerA, jobId: jobA, classId: classA },
      { description: 'Hinges', customerId: null, jobId: null, classId: classA },
    ]);
  });
});
