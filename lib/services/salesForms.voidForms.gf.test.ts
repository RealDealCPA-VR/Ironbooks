/**
 * Gap audit F23-03 / F36-05 (the part of F7 left undone): a voided estimate, sales order or
 * purchase order printed exactly like a live one, and any voided form could still be emailed to
 * the customer or vendor. Now each prints with VOID across every page (lib/pdf/voidStamp.ts), and
 * emailing a voided form is refused with a plain message (it can still be printed).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';

const sent: Array<{ to: string }> = [];
vi.mock('@/lib/services/email', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/email')>();
  return {
    ...actual,
    isConfigured: () => true,
    sendMail: vi.fn(async (msg: { to: string }) => {
      sent.push(msg);
    }),
  };
});

import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, estimates, users } from '@/lib/db/schema';
import { readPdfReceipt } from '@/lib/receipts/pdfText';
import { VOID_STAMP_NOTE } from '@/lib/pdf/voidStamp';
import { buildEstimatePdf, buildPurchaseOrderPdf } from '@/lib/pdf/forms';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createEstimate, voidEstimate } from './estimates';
import { createSalesOrder, voidSalesOrder } from './salesOrders';
import { createPurchaseOrder, voidPurchaseOrder } from './purchaseOrders';
import { createInvoice, voidInvoice } from './invoices';
import { emailSalesForm, renderSalesForm, sendQueuedEmails, setSendFlags } from './salesForms';
import { emailPurchaseOrder } from './purchaseOrderEmail';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B008-voidforms');
let db: DB;
let ctx: ServiceContext;
let customerId: string;
let vendorId: string;
const day = new Date('2026-06-01T00:00:00Z');

const textOf = async (bytes: Uint8Array) => (await readPdfReceipt(bytes)).text;
const accountId = async (code: string) =>
  (await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code))))[0].id;
const newEstimate = async () =>
  (await createEstimate(ctx, { customerId, date: day, lines: [{ description: 'Deck repair', quantity: 1, rate: 250 }] } as never)).id;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b008-void@test.local', name: 'GF B008', passwordHash: 'x' }).returning();
  const co = await createCompany(db, { name: 'Void Forms Co', ownerId: user.id, seedCoa: true });
  ctx = { db, companyId: co.id, userId: user.id };
  customerId = (await createCustomer(ctx, { displayName: 'Void Customer', email: 'void@example.com' } as never)).id;
  vendorId = (await createVendor(ctx, { displayName: 'Void Vendor', email: 'vendor@example.com' } as never)).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

beforeEach(() => {
  sent.length = 0;
});

describe('a voided estimate, sales order or purchase order prints marked VOID', () => {
  it('estimate: the emailed copy and the printed copy say VOID once voided, not before', async () => {
    const id = await newEstimate();
    expect(await textOf((await renderSalesForm(ctx, 'estimate', id)).bytes)).not.toContain(VOID_STAMP_NOTE);
    expect(await textOf((await buildEstimatePdf(ctx, id)).bytes)).not.toContain(VOID_STAMP_NOTE);
    await voidEstimate(ctx, id);
    const emailed = await textOf((await renderSalesForm(ctx, 'estimate', id)).bytes);
    expect(emailed).toContain(VOID_STAMP_NOTE);
    expect(emailed).toContain('Deck repair');
    expect(await textOf((await buildEstimatePdf(ctx, id)).bytes)).toContain(VOID_STAMP_NOTE);
  });

  it('sales order', async () => {
    const id = (await createSalesOrder(ctx, { customerId, date: day, lines: [{ description: 'Pavers', quantity: 4, rate: 12 }] } as never)).id;
    expect(await textOf((await renderSalesForm(ctx, 'sales_order', id)).bytes)).not.toContain(VOID_STAMP_NOTE);
    await voidSalesOrder(ctx, id);
    const text = await textOf((await renderSalesForm(ctx, 'sales_order', id)).bytes);
    expect(text).toContain(VOID_STAMP_NOTE);
    expect(text).toContain('Pavers');
  });

  it('purchase order', async () => {
    const id = (
      await createPurchaseOrder(ctx, {
        vendorId,
        date: day,
        lines: [{ accountId: await accountId('5000'), description: 'Lumber', quantity: '3', rate: '40' }],
      } as never)
    ).id;
    expect(await textOf((await buildPurchaseOrderPdf(ctx, id)).bytes)).not.toContain(VOID_STAMP_NOTE);
    await voidPurchaseOrder(ctx, id);
    const text = await textOf((await buildPurchaseOrderPdf(ctx, id)).bytes);
    expect(text).toContain(VOID_STAMP_NOTE);
    expect(text).toContain('Lumber');
    // Emailing it to the vendor is refused; nothing goes out.
    await expect(emailPurchaseOrder(ctx, id)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/purchase order is void/) });
    expect(sent).toHaveLength(0);
  });
});

describe('a voided form is not emailed', () => {
  it('estimate: refused with a plain message, nothing sent; a live one still goes out', async () => {
    const live = await newEstimate();
    await emailSalesForm(ctx, 'estimate', live);
    expect(sent).toHaveLength(1);
    const id = await newEstimate();
    await voidEstimate(ctx, id);
    await expect(emailSalesForm(ctx, 'estimate', id)).rejects.toMatchObject({
      code: 'VALIDATION',
      message: 'This estimate is void, so it is not emailed. Print it if you need a copy: it prints marked VOID.',
    });
    expect(sent).toHaveLength(1);
  });

  it('invoice: refused too (it used to go out stamped VOID)', async () => {
    const inv = await createInvoice(ctx, {
      customerId,
      date: day,
      lines: [{ accountId: await accountId('4000'), quantity: 1, rate: '90.00', taxable: false }],
    } as never);
    await voidInvoice(ctx, inv.id);
    await expect(emailSalesForm(ctx, 'invoice', inv.id)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/invoice is void/) });
    expect(sent).toHaveLength(0);
  });

  it('a voided form picked for a batch send is one failure; it stays as it was', async () => {
    const id = await newEstimate();
    await setSendFlags(ctx, 'estimate', id, { toBeEmailed: true });
    await voidEstimate(ctx, id);
    const r = await sendQueuedEmails(ctx, [{ kind: 'estimate', id }], { queued: false });
    expect(r.sent).toEqual([]);
    expect(r.failed).toEqual([{ kind: 'estimate', id, error: expect.stringMatching(/estimate is void/) }]);
    expect(sent).toHaveLength(0);
    const [row] = await db.select({ lastEmailedAt: estimates.lastEmailedAt }).from(estimates).where(eq(estimates.id, id));
    expect(row.lastEmailedAt).toBeNull();
  });
});
