/**
 * Gap audit G6: a purchase order in the Accountant's Copy changes file did not carry its lines'
 * Customer:Job and Class or its Ship To. An edit replaces the order's lines, so importing the
 * accountant's edit of a purchase order wiped them on the client's order.
 *
 * Checked at the level the changes file works at: what goes into the file (docPayload, the shape
 * the file is checked against) and what the import does with it (decodePayload, updateDoc,
 * createDoc).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { createCustomer } from '../customers';
import { createClass } from '../dimensions';
import { createJob } from '../jobs';
import { createPurchaseOrder, getPurchaseOrder } from '../purchaseOrders';
import { createVendor } from '../vendors';
import { DOC_SHAPES, createDoc, decodePayload, docPayload, updateDoc } from './docs';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-accountant-copy-po-lines');
let db: DB;
let ctx: ServiceContext;
const R: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T12:00:00Z`);
type P = Record<string, unknown>;

/** The import's decoding with nothing to map: the same file, the same ids. */
const decode = (p: P) =>
  decodePayload(p, DOC_SHAPES.purchase_order, { mapId: (id) => id, toDate: (iso) => new Date(iso), line: async () => '' });

const dimsOf = async (id: string) =>
  (await getPurchaseOrder(ctx, id)).lines.map((l) => ({ description: l.description, customerId: l.customerId, jobId: l.jobId, classId: l.classId }));

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'ac-po@test.local', name: 'AC PO', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'AC PO Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) R[`a${a.code}`] = a.id;
  R.vendor = (await createVendor(ctx, { displayName: 'Supplier' })).id;
  R.customer = (await createCustomer(ctx, { displayName: 'Acme' })).id;
  R.job = (await createJob(ctx, { customerId: R.customer, name: 'Kitchen' } as never)).id;
  R.cls = (await createClass(ctx, { name: 'East' })).id;
  R.po = (
    await createPurchaseOrder(ctx, {
      vendorId: R.vendor,
      date: d('2026-02-02'),
      shipTo: { name: 'Acme site', line1: '9 Dock Rd', city: 'Springfield' },
      lines: [
        { accountId: R.a6000, description: 'Tile', quantity: 5, rate: '4', customerId: R.customer, jobId: R.job, classId: R.cls },
        { accountId: R.a6000, description: 'Grout', quantity: 1, rate: '9', classId: R.cls },
      ],
    })
  ).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

describe("Accountant's Copy: a purchase order keeps its Customer:Job, Class and Ship To", () => {
  it('the changes file carries them', async () => {
    const p = await docPayload(ctx, 'purchase_order', R.po);
    expect(p.shipTo).toMatchObject({ name: 'Acme site', line1: '9 Dock Rd' });
    expect((p.lines as P[])[0]).toMatchObject({ customerId: R.customer, jobId: R.job, classId: R.cls });
    expect((p.lines as P[])[1]).toMatchObject({ customerId: null, jobId: null, classId: R.cls });
    // ...and they survive the check of the file's shape (fields the shape does not name are dropped).
    const decoded = await decode(p);
    expect((decoded.lines as P[])[0]).toMatchObject({ customerId: R.customer, jobId: R.job, classId: R.cls });
    expect(decoded.shipTo).toMatchObject({ line1: '9 Dock Rd' });
  });

  it("importing the accountant's edit of a quantity leaves them on the client's order", async () => {
    const p = await decode(await docPayload(ctx, 'purchase_order', R.po));
    (p.lines as P[])[0].quantity = '6';
    await updateDoc(ctx, 'purchase_order', R.po, p);
    const po = await getPurchaseOrder(ctx, R.po);
    expect(po.total).toBe('33.00');
    expect(po.shipTo).toMatchObject({ name: 'Acme site', line1: '9 Dock Rd' });
    expect(await dimsOf(R.po)).toEqual([
      { description: 'Tile', customerId: R.customer, jobId: R.job, classId: R.cls },
      { description: 'Grout', customerId: null, jobId: null, classId: R.cls },
    ]);
  });

  it('the accountant can change a line’s class or clear its job', async () => {
    const other = (await createClass(ctx, { name: 'West' })).id;
    const p = await decode(await docPayload(ctx, 'purchase_order', R.po));
    Object.assign((p.lines as P[])[0], { customerId: null, jobId: null, classId: other });
    await updateDoc(ctx, 'purchase_order', R.po, p);
    expect((await dimsOf(R.po))[0]).toEqual({ description: 'Tile', customerId: null, jobId: null, classId: other });
  });

  it('a changes file made before these fields existed does not wipe a kept line', async () => {
    const p = await decode(await docPayload(ctx, 'purchase_order', R.po));
    const before = await dimsOf(R.po);
    delete p.shipTo;
    delete p.shipToCustomerId;
    for (const l of p.lines as P[]) {
      delete l.customerId;
      delete l.jobId;
      delete l.classId;
    }
    (p.lines as P[])[1].quantity = '2';
    await updateDoc(ctx, 'purchase_order', R.po, p);
    expect(await dimsOf(R.po)).toEqual(before);
    expect((await getPurchaseOrder(ctx, R.po)).shipTo).toMatchObject({ line1: '9 Dock Rd' });
  });

  it('a purchase order the accountant added arrives with them', async () => {
    const p = await decode(await docPayload(ctx, 'purchase_order', R.po));
    p.refNumber = 'PO-NEW-1';
    const id = await createDoc(ctx, 'purchase_order', p);
    expect((await dimsOf(id))[1]).toEqual({ description: 'Grout', customerId: null, jobId: null, classId: R.cls });
    expect((await getPurchaseOrder(ctx, id)).shipTo).toMatchObject({ line1: '9 Dock Rd' });
  });
});
