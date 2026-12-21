/**
 * Gap audit F49-04 (batch B303): migrations 0104 to 0107 gave estimates a sales rep and a job,
 * credit memos the customer's P.O. number, purchase orders Ship Via and F.O.B. and invoice lines a
 * service date, but the print paths never passed them, so a template with those fields switched on
 * printed nothing there (and the designer said so). Each now prints what the document records:
 * the printed and the emailed copy (lib/pdf/forms.ts and lib/services/salesForms.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { drawnText, sameRow } from '@/test/helpers/pdfDrawnText';
import { createCompany } from '@/lib/services/company';
import { createCustomer } from '@/lib/services/customers';
import { createVendor } from '@/lib/services/vendors';
import { createJob } from '@/lib/services/jobs';
import { createSalesRep } from '@/lib/services/salesReps';
import { createInvoice } from '@/lib/services/invoices';
import { createEstimate } from '@/lib/services/estimates';
import { createCreditMemo } from '@/lib/services/creditMemos';
import { createPurchaseOrder } from '@/lib/services/purchaseOrders';
import { createFormTemplate } from '@/lib/services/formTemplates';
import { renderSalesForm } from '@/lib/services/salesForms';
import { buildEstimatePdf, buildInvoicePdf, buildPurchaseOrderPdf } from './forms';
import { renderCreditMemoPdf } from './creditMemo';
import { defaultDesign, type FormType } from './design';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B303-print-fields');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** The value printed after a header field's label ("Rep: " → "Dana Seller"), or null. */
function headerValue(t: Awaited<ReturnType<typeof drawnText>>, label: string): string | null {
  const l = t.find((i) => i.text === `${label}: `);
  if (!l) return null;
  return sameRow(t, l).find((i) => i.x > l.x)?.text ?? null;
}

/** A template of `formType` that prints every header field and every column. */
async function everythingTemplate(formType: FormType) {
  const design = defaultDesign(formType);
  for (const k of Object.keys(design.fields)) design.fields[k].show = true;
  design.columns = design.columns.map((c) => ({ ...c, show: true }));
  return (await createFormTemplate(ctx, { formType, name: `All ${formType}`, design })).id;
}

let customerId: string;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b303-print@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'B303 Print Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[a.code] = a.id;
  customerId = (await createCustomer(ctx, { displayName: 'Jane Customer' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

describe('printed forms carry the fields 0104 to 0107 record', () => {
  it("an invoice prints each line's service date in the Serviced column", async () => {
    // The standard columns plus Serviced (with every column on, a date does not fit on one line).
    const design = defaultDesign('invoice');
    design.columns = design.columns.map((c) => (c.key === 'serviceDate' ? { ...c, show: true } : c));
    const template = (await createFormTemplate(ctx, { formType: 'invoice', name: 'Serviced', design })).id;
    const inv = await createInvoice(ctx, {
      customerId,
      date: d('2026-06-15'),
      lines: [
        { description: 'Site visit', quantity: '1', rate: '100.00', serviceDate: d('2026-06-10') },
        { description: 'Report', quantity: '1', rate: '50.00' },
      ],
    } as never);
    const shown = await drawnText((await buildInvoicePdf(ctx, inv.id, template)).bytes);
    expect(shown.some((i) => i.text === '2026-06-10')).toBe(true);
    // The line without a service date leaves its cell empty (no other date than the invoice's).
    expect(shown.filter((i) => /^\d{4}-\d{2}-\d{2}$/.test(i.text)).map((i) => i.text).sort()).toEqual(['2026-06-10', '2026-06-15']);
  });

  it("an estimate prints its sales rep and job in Rep and Project, printed and emailed", async () => {
    const template = await everythingTemplate('estimate');
    const rep = await createSalesRep(ctx, { name: 'Dana Seller', commissionRate: '0.05' });
    const job = await createJob(ctx, { customerId, name: 'Kitchen remodel' } as never);
    const est = await createEstimate(ctx, {
      customerId,
      date: d('2026-06-15'),
      lines: [{ description: 'Cabinets', quantity: 1, rate: 700 }],
      salesRepId: rep.id,
      jobId: job.id,
    } as never);
    const printed = await drawnText((await buildEstimatePdf(ctx, est.id, template)).bytes);
    expect(headerValue(printed, 'Rep')).toBe('Dana Seller');
    expect(headerValue(printed, 'Project')).toBe('Kitchen remodel');
    const emailed = await drawnText((await renderSalesForm(ctx, 'estimate', est.id, template)).bytes);
    expect(headerValue(emailed, 'Rep')).toBe('Dana Seller');
    expect(headerValue(emailed, 'Project')).toBe('Kitchen remodel');

    // An estimate with neither prints neither, even with the fields switched on.
    const bare = await createEstimate(ctx, { customerId, date: d('2026-06-16'), lines: [{ description: 'Paint', quantity: 1, rate: 90 }] } as never);
    const none = await drawnText((await buildEstimatePdf(ctx, bare.id, template)).bytes);
    expect(headerValue(none, 'Rep')).toBeNull();
    expect(headerValue(none, 'Project')).toBeNull();
  });

  it("a credit memo prints the customer's P.O. number, with a template and in the built-in layout", async () => {
    const line = [{ accountId: acct['4000'], description: 'Returned part', quantity: 1, rate: '40.00', taxable: false }];
    const memo = (await createCreditMemo(ctx, { customerId, date: d('2026-06-20'), taxRateId: null, lines: line, poNumber: 'CUST-PO-9' } as never)) as { id: string };
    const template = await everythingTemplate('credit_memo');
    const withTemplate = await drawnText((await renderSalesForm(ctx, 'credit_memo', memo.id, template)).bytes);
    expect(headerValue(withTemplate, 'P.O. Number')).toBe('CUST-PO-9');

    const builtIn = await drawnText(
      await renderCreditMemoPdf({
        company: { name: 'B303 Print Co' },
        customerName: 'Jane Customer',
        memo: { number: 7, date: '2026-06-20', subtotal: '40', tax: '0', total: '40', remaining: '40', poNumber: 'CUST-PO-9' },
        lines: [{ description: 'Returned part', quantity: 1, rate: '40', amount: '40' }],
      }),
    );
    expect(builtIn.some((i) => i.text === 'P.O. NO.')).toBe(true);
    expect(builtIn.some((i) => i.text === 'CUST-PO-9')).toBe(true);
    const noPo = await drawnText(
      await renderCreditMemoPdf({
        company: { name: 'B303 Print Co' },
        customerName: 'Jane Customer',
        memo: { number: 8, date: '2026-06-20', subtotal: '40', tax: '0', total: '40', remaining: '40' },
        lines: [{ description: 'Returned part', quantity: 1, rate: '40', amount: '40' }],
      }),
    );
    expect(noPo.some((i) => i.text === 'P.O. NO.')).toBe(false);
  });

  it('a purchase order prints its Ship Via and F.O.B.', async () => {
    const vendorId = (await createVendor(ctx, { displayName: 'Acme Supply' } as never)).id;
    const po = await createPurchaseOrder(ctx, {
      vendorId,
      date: d('2026-06-15'),
      shipVia: 'UPS Ground',
      fob: 'Destination',
      lines: [{ accountId: acct['6000'] ?? acct['5000'], description: 'Tile', quantity: 5, rate: '4' }],
    } as never);
    const template = await everythingTemplate('purchase_order');
    const shown = await drawnText((await buildPurchaseOrderPdf(ctx, po.id, template)).bytes);
    expect(headerValue(shown, 'Ship Via')).toBe('UPS Ground');
    expect(headerValue(shown, 'F.O.B.')).toBe('Destination');
  });
});
