/**
 * Gap audit F49-04 (batch B303): the fields migrations 0104 to 0107 added travel in the
 * Accountant's Copy changes file: an invoice line's service date, an estimate's sales rep and job,
 * a credit memo's P.O. number and a purchase order's Ship Via and F.O.B. Before, the file's shapes
 * did not name them, so the accountant's edit of an invoice wiped the client's service dates, and
 * a document the accountant added arrived without them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { createCustomer } from '../customers';
import { createVendor } from '../vendors';
import { createJob } from '../jobs';
import { createSalesRep } from '../salesReps';
import { createInvoice, getInvoice } from '../invoices';
import { createEstimate, getEstimate } from '../estimates';
import { createCreditMemo, getCreditMemo } from '../creditMemos';
import { createPurchaseOrder, getPurchaseOrder } from '../purchaseOrders';
import { DOC_SHAPES, createDoc, decodePayload, docPayload, updateDoc } from './docs';
import { matchesShape, type DocType } from './format';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B303-ac-fields');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const R: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
type P = Record<string, unknown>;

/** What the client's import does with the file: check the shape, then decode (same ids here). */
async function viaFile(type: DocType, id: string): Promise<P> {
  const p = await docPayload(ctx, type, id);
  expect(matchesShape(p, DOC_SHAPES[type]), `${type} payload matches its shape`).toBe(true);
  return decodePayload(p, DOC_SHAPES[type], { mapId: (x) => x, toDate: (iso) => new Date(iso), line: async () => '' });
}

const dayOf = (v: unknown) => (v ? new Date(v as Date).toISOString().slice(0, 10) : null);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b303-ac@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B303 AC Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  R.customer = (await createCustomer(ctx, { displayName: 'Acme' })).id;
  R.job = (await createJob(ctx, { customerId: R.customer, name: 'Kitchen' } as never)).id;
  R.rep = (await createSalesRep(ctx, { name: 'Dana Seller', commissionRate: '0.05' })).id;
  R.vendor = (await createVendor(ctx, { displayName: 'Supplier' } as never)).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

describe("Accountant's Copy carries the 0104-0107 fields", () => {
  it("an invoice line's service date survives the accountant's edit and arrives on a new invoice", async () => {
    const inv = await createInvoice(ctx, {
      customerId: R.customer,
      date: d('2026-06-15'),
      lines: [
        { description: 'Site visit', quantity: '1', rate: '100.00', serviceDate: d('2026-06-10') },
        { description: 'Report', quantity: '1', rate: '50.00' },
      ],
    } as never);
    const p = await viaFile('invoice', inv.id);
    expect((p.lines as P[]).map((l) => dayOf(l.serviceDate))).toEqual(['2026-06-10', null]);

    // The accountant re-prices the report; the client's import keeps the service date.
    (p.lines as P[])[1].rate = '60.00';
    await updateDoc(ctx, 'invoice', inv.id, p);
    const after = await getInvoice(ctx, inv.id);
    expect(after.total).toBe('160.00');
    expect(after.lines.map((l) => dayOf(l.serviceDate))).toEqual(['2026-06-10', null]);

    // ...and the accountant can set or change one.
    (p.lines as P[])[1].serviceDate = d('2026-06-12');
    await updateDoc(ctx, 'invoice', inv.id, p);
    expect((await getInvoice(ctx, inv.id)).lines.map((l) => dayOf(l.serviceDate))).toEqual(['2026-06-10', '2026-06-12']);

    const added = await createDoc(ctx, 'invoice', { ...p, refNumber: 'AC-INV-1' });
    expect((await getInvoice(ctx, added)).lines.map((l) => dayOf(l.serviceDate))).toEqual(['2026-06-10', '2026-06-12']);
  });

  it("an estimate's sales rep and job travel, and the accountant can clear them", async () => {
    const est = await createEstimate(ctx, {
      customerId: R.customer,
      date: d('2026-06-15'),
      lines: [{ description: 'Cabinets', quantity: 1, rate: 700 }],
      salesRepId: R.rep,
      jobId: R.job,
    } as never);
    const p = await viaFile('estimate', est.id);
    expect(p).toMatchObject({ salesRepId: R.rep, jobId: R.job });

    const added = await createDoc(ctx, 'estimate', { ...p, refNumber: 'AC-EST-1' });
    expect(await getEstimate(ctx, added)).toMatchObject({ salesRepId: R.rep, jobId: R.job });

    await updateDoc(ctx, 'estimate', est.id, { ...p, salesRepId: null, jobId: null });
    expect(await getEstimate(ctx, est.id)).toMatchObject({ salesRepId: null, jobId: null });
  });

  it("a credit memo's P.O. number travels", async () => {
    const line = [{ accountId: acct['4000'], description: 'Returned part', quantity: 1, rate: '40.00', taxable: false }];
    const memo = (await createCreditMemo(ctx, { customerId: R.customer, date: d('2026-06-20'), taxRateId: null, lines: line, poNumber: 'CUST-PO-9' } as never)) as {
      id: string;
    };
    const p = await viaFile('credit_memo', memo.id);
    expect(p.poNumber).toBe('CUST-PO-9');

    await updateDoc(ctx, 'credit_memo', memo.id, { ...p, poNumber: 'CUST-PO-10' });
    expect((await getCreditMemo(ctx, memo.id)).poNumber).toBe('CUST-PO-10');
    const added = await createDoc(ctx, 'credit_memo', { ...p, refNumber: 'AC-CM-1' });
    expect((await getCreditMemo(ctx, added)).poNumber).toBe('CUST-PO-9');
  });

  it("a purchase order's Ship Via and F.O.B. travel; a file without them keeps the client's", async () => {
    const po = await createPurchaseOrder(ctx, {
      vendorId: R.vendor,
      date: d('2026-06-15'),
      shipVia: 'UPS Ground',
      fob: 'Origin',
      lines: [{ accountId: acct['6000'] ?? acct['5000'], description: 'Tile', quantity: 5, rate: '4' }],
    });
    const p = await viaFile('purchase_order', po.id);
    expect(p).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin' });

    await updateDoc(ctx, 'purchase_order', po.id, { ...p, shipVia: 'FedEx', fob: 'Destination' });
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: 'FedEx', fob: 'Destination' });

    // A changes file made before these fields travelled leaves them alone.
    const older = { ...p };
    delete older.shipVia;
    delete older.fob;
    await updateDoc(ctx, 'purchase_order', po.id, older);
    expect(await getPurchaseOrder(ctx, po.id)).toMatchObject({ shipVia: 'FedEx', fob: 'Destination' });

    const added = await createDoc(ctx, 'purchase_order', { ...p, refNumber: 'AC-PO-1' });
    expect(await getPurchaseOrder(ctx, added)).toMatchObject({ shipVia: 'UPS Ground', fob: 'Origin' });
  });
});
