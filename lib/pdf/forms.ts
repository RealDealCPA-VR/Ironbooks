/**
 * Server-side form builders: load a document + its template, return PDF bytes.
 *
 * Every print/email path (PDF routes, emailSalesForm in lib/services/salesForms.ts, batch
 * statements) goes through here so the
 * user's selected template (or the form's default template) is always honored. Other teams'
 * forms (sales receipts, credit memos, sales orders) plug in the same way: build a FormDocument,
 * `resolveFormTemplate(ctx, '<form>', templateId)`, then `renderFormPdf(doc, t.design, t.logo)`.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { effectiveHomeCurrency } from '@/lib/services/multiCurrency';
import { Money, toAmountString } from '@/lib/money';

/** The company's home currency code for printed amounts (USD when none is set). */
export async function homeCurrencyCode(ctx: ServiceContext): Promise<string> {
  try {
    return ((await effectiveHomeCurrency(ctx)) ?? 'USD').toUpperCase();
  } catch {
    return 'USD';
  }
}
const toStr = (d: ReturnType<typeof Money.zero>) => toAmountString(d.isNegative() ? Money.zero() : d);
import { accounts, customers, items, jobs, salesReps, vendors } from '@/lib/db/schema';
import type { ServiceContext } from '@/lib/services/_base';
import { getCompany, getPreferences } from '@/lib/services/company';
import { docRef } from '@/lib/services/docNumbers';
import { getInvoice } from '@/lib/services/invoices';
import { getEstimate } from '@/lib/services/estimates';
import { getPurchaseOrder } from '@/lib/services/purchaseOrders';
import type { CustomerStatement } from '@/lib/services/statements';
import { resolveFormTemplate } from '@/lib/services/formTemplates';
import { renderInvoicePdf } from './invoice';
import { stampIfVoid } from './voidStamp';
import { renderEstimatePdf } from './estimate';
import { renderPurchaseOrderPdf, type PurchaseOrderPdfData } from './purchaseOrder';
import { renderStatementPdf } from './statement';
import { customerMessageText } from '@/lib/services/salesFormLists';

export interface Letterhead {
  name: string;
  addressLines: string[];
  phone: string | null;
  email: string | null;
}

/** Company name + address/phone/email from Company Information preferences. */
export async function companyLetterhead(ctx: ServiceContext): Promise<Letterhead> {
  const company = await getCompany(ctx);
  const s = (company?.settings ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof s[k] === 'string' ? (s[k] as string).trim() : '');
  const cityLine = [str('city'), [str('state'), str('zip')].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const addressLines = [str('addressLine1'), str('addressLine2'), cityLine].filter(Boolean);
  if (addressLines.length === 0 && str('address')) addressLines.push(str('address'));
  return {
    name: company?.name ?? 'Your Company',
    addressLines,
    phone: str('phone') || null,
    email: str('email') || null,
  };
}

/** Address jsonb ({ line1, line2, city, state, zip, … }) → printable lines. */
export function addressToLines(addr: Record<string, string> | null | undefined): string[] {
  if (!addr || typeof addr !== 'object') return [];
  const g = (...keys: string[]) => keys.map((k) => addr[k]).find((v) => typeof v === 'string' && v.trim())?.trim() ?? '';
  const line1 = g('line1', 'street', 'address1', 'addressLine1');
  const line2 = g('line2', 'address2', 'addressLine2');
  const city = g('city');
  const state = g('state', 'region');
  const zip = g('zip', 'postalCode', 'postal_code');
  const country = g('country');
  const cityLine = [city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return [line1, line2, cityLine, country].filter(Boolean);
}

function isoDate(value: Date | string | null | undefined): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

const TERMS_LABELS: Record<string, string> = {
  due_on_receipt: 'Due on receipt',
  net_15: 'Net 15',
  net_30: 'Net 30',
  net_60: 'Net 60',
};

function isZero(v: string | number | null | undefined): boolean {
  return Number(v ?? 0) === 0;
}

async function itemNames(ctx: ServiceContext, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (unique.length === 0) return new Map();
  const rows = await ctx.db
    .select({ id: items.id, name: items.name })
    .from(items)
    .where(and(eq(items.companyId, ctx.companyId), inArray(items.id, unique)));
  return new Map(rows.map((r) => [r.id, r.name]));
}

export async function buildInvoicePdf(
  ctx: ServiceContext,
  invoiceId: string,
  templateId?: string | null,
): Promise<{ bytes: Uint8Array; number: number | string; customerName: string; customerEmail: string | null }> {
  const invoice = await getInvoice(ctx, invoiceId);
  const [cust] = await ctx.db
    .select({
      displayName: customers.displayName,
      email: customers.email,
      billingAddress: customers.billingAddress,
      shippingAddress: customers.shippingAddress,
    })
    .from(customers)
    .where(and(eq(customers.id, invoice.customerId), eq(customers.companyId, ctx.companyId)));
  const [letterhead, template, prefs] = await Promise.all([
    companyLetterhead(ctx),
    resolveFormTemplate(ctx, 'invoice', templateId),
    getPreferences(ctx),
  ]);
  const names = await itemNames(ctx, invoice.lines.map((l) => l.itemId));
  // The template's Rep and Project fields print the invoice's sales rep and job by name (they
  // print only when the template switches them on; the standard layout leaves them off).
  const [rep] = invoice.salesRepId
    ? await ctx.db
        .select({ name: salesReps.name })
        .from(salesReps)
        .where(and(eq(salesReps.companyId, ctx.companyId), eq(salesReps.id, invoice.salesRepId)))
    : [];
  const [job] = invoice.jobId
    ? await ctx.db
        .select({ name: jobs.name })
        .from(jobs)
        .where(and(eq(jobs.companyId, ctx.companyId), eq(jobs.id, invoice.jobId)))
    : [];
  const lines = invoice.lines.filter((l) => !(prefs.dontPrintZeroAmountItems && isZero(l.amount)));
  const customerName = cust?.displayName ?? 'Customer';
  const rendered = await renderInvoicePdf(
    {
      company: letterhead,
      customerName,
      // Home-currency invoices store no currency: the company's own, never a blanket USD.
      currency: invoice.currency ?? (await homeCurrencyCode(ctx)),
      payments: toStr(Money.of(invoice.total).minus(Money.of(invoice.balanceDue)).minus(Money.of((invoice as { retainageAmount?: string }).retainageAmount ?? '0'))),
      retainage: (invoice as { retainageAmount?: string }).retainageAmount ?? null,
      customerMessage: await customerMessageText(ctx, invoice.customerMessageId),
      billToLines: addressToLines(cust?.billingAddress),
      shipToLines: addressToLines(cust?.shippingAddress),
      invoice: {
        number: docRef(invoice.refNumber, invoice.invoiceNumber),
        date: isoDate(invoice.date),
        dueDate: invoice.dueDate ? isoDate(invoice.dueDate) : null,
        subtotal: invoice.subtotal,
        discount: invoice.discount,
        tax: invoice.taxAmount,
        total: invoice.total,
        balanceDue: invoice.balanceDue,
        terms: invoice.terms ? (TERMS_LABELS[invoice.terms] ?? invoice.terms) : null,
        // The invoice's own shipping fields (wave2 sales) win over the Preferences defaults.
        shipVia: invoice.shipVia || prefs.defaultShipVia || null,
        fob: invoice.fob || prefs.defaultFob || null,
        memo: invoice.memo,
        rep: rep?.name ?? null,
        project: job?.name ?? null,
      },
      shipping: {
        shipDate: invoice.shipDate ? isoDate(invoice.shipDate) : null,
        shipVia: invoice.shipVia ?? null,
        fob: invoice.fob ?? null,
        trackingNumber: invoice.trackingNumber ?? null,
        poNumber: invoice.poNumber ?? null,
        shipTo: (invoice.shipTo as Record<string, string> | null) ?? null,
      },
      lines: lines.map((l) => ({
        // Unit of measure prints as a description suffix, e.g. "Consulting (hr)".
        description: l.unitOfMeasure ? `${l.description ?? ''} (${l.unitOfMeasure})`.trim() : (l.description ?? ''),
        quantity: l.quantity,
        rate: l.rate,
        amount: l.amount,
        item: l.itemId ? (names.get(l.itemId) ?? null) : null,
        unit: l.unitOfMeasure ?? null,
        // 0107: the day the line's service was done (the template's Serviced column).
        serviceDate: l.serviceDate ? isoDate(l.serviceDate) : null,
      })),
    },
    template,
  );
  // A voided invoice says so on every page, printed or emailed.
  const bytes = await stampIfVoid(rendered, invoice.status);
  return { bytes, number: docRef(invoice.refNumber, invoice.invoiceNumber), customerName, customerEmail: cust?.email ?? null };
}

/**
 * The names a sales form prints in the template's Rep and Project fields: its sales rep's and its
 * job's (null when it has none). Shared by the estimate PDF here and the emailed copy
 * (lib/services/salesForms.ts).
 */
export async function repAndProjectNames(
  ctx: ServiceContext,
  salesRepId: string | null | undefined,
  jobId: string | null | undefined,
): Promise<{ rep: string | null; project: string | null }> {
  const [rep] = salesRepId
    ? await ctx.db
        .select({ name: salesReps.name })
        .from(salesReps)
        .where(and(eq(salesReps.companyId, ctx.companyId), eq(salesReps.id, salesRepId)))
    : [];
  const [job] = jobId
    ? await ctx.db
        .select({ name: jobs.name })
        .from(jobs)
        .where(and(eq(jobs.companyId, ctx.companyId), eq(jobs.id, jobId)))
    : [];
  return { rep: rep?.name ?? null, project: job?.name ?? null };
}

export async function buildEstimatePdf(
  ctx: ServiceContext,
  estimateId: string,
  templateId?: string | null,
): Promise<{ bytes: Uint8Array; number: number | string }> {
  const estimate = await getEstimate(ctx, estimateId);
  const [cust] = await ctx.db
    .select({ displayName: customers.displayName, billingAddress: customers.billingAddress })
    .from(customers)
    .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, estimate.customerId)));
  const [letterhead, template, prefs] = await Promise.all([
    companyLetterhead(ctx),
    resolveFormTemplate(ctx, 'estimate', templateId),
    getPreferences(ctx),
  ]);
  const lines = estimate.lines.filter((l) => !(prefs.dontPrintZeroAmountItems && isZero(l.amount)));
  // 0104: the estimate's sales rep and job print in the template's Rep and Project fields.
  const { rep, project } = await repAndProjectNames(ctx, estimate.salesRepId, estimate.jobId);
  const rendered = await renderEstimatePdf(
    {
      company: letterhead,
      customerName: cust?.displayName ?? 'Customer',
      currency: (estimate as { currency?: string | null }).currency ?? (await homeCurrencyCode(ctx)),
      billToLines: addressToLines(cust?.billingAddress),
      customerMessage: await customerMessageText(ctx, estimate.customerMessageId),
      estimate: {
        number: docRef(estimate.refNumber, estimate.estimateNumber),
        date: isoDate(estimate.date),
        expirationDate: estimate.expirationDate ? isoDate(estimate.expirationDate) : null,
        subtotal: estimate.subtotal,
        taxAmount: estimate.taxAmount,
        total: estimate.total,
        memo: estimate.memo ?? null,
        rep,
        project,
      },
      // The estimate's ship-to (customer default on create) prints, as on the emailed copy
      // (salesForms.renderSalesForm) — the printed one left it off.
      shipTo: (estimate.shipTo as Record<string, string> | null) ?? null,
      lines: lines.map((l) => ({
        description: l.description ?? '',
        quantity: l.quantity,
        rate: l.rate,
        amount: l.amount,
      })),
    },
    template,
  );
  // A voided estimate says so on every page, as a voided invoice does.
  const bytes = await stampIfVoid(rendered, estimate.status);
  return { bytes, number: docRef(estimate.refNumber, estimate.estimateNumber) };
}

/**
 * The data a purchase order prints with: vendor block, Ship To (a typed or drop-ship address with
 * its name; none = the company's own address), lines with the item, account and Customer:Job.
 */
export async function purchaseOrderPdfData(ctx: ServiceContext, poId: string): Promise<PurchaseOrderPdfData> {
  const po = await getPurchaseOrder(ctx, poId);
  const [vendor] = await ctx.db
    .select({ displayName: vendors.displayName, address: vendors.address })
    .from(vendors)
    .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.id, po.vendorId)));
  const accountIds = [...new Set(po.lines.map((l) => l.accountId).filter(Boolean))] as string[];
  const accountMap = new Map<string, string>();
  if (accountIds.length > 0) {
    const rows = await ctx.db
      .select({ id: accounts.id, code: accounts.code })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, accountIds)));
    for (const a of rows) accountMap.set(a.id, a.code);
  }
  // Item names for the Item column (and for item lines saved without a description).
  const itemIds = [...new Set(po.lines.map((l) => l.itemId).filter(Boolean))] as string[];
  const itemNames = new Map<string, string>();
  if (itemIds.length > 0) {
    for (const it of await ctx.db
      .select({ id: items.id, name: items.name })
      .from(items)
      .where(and(eq(items.companyId, ctx.companyId), inArray(items.id, itemIds)))) {
      itemNames.set(it.id, it.name);
    }
  }
  // Customer:Job column (QB P.O. "Customer").
  const customerIds = [...new Set(po.lines.map((l) => l.customerId).filter(Boolean))] as string[];
  const jobIds = [...new Set(po.lines.map((l) => l.jobId).filter(Boolean))] as string[];
  const customerNames = new Map<string, string>();
  const jobNames = new Map<string, string>();
  if (customerIds.length > 0) {
    for (const c of await ctx.db
      .select({ id: customers.id, name: customers.displayName })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), inArray(customers.id, customerIds)))) {
      customerNames.set(c.id, c.name);
    }
  }
  if (jobIds.length > 0) {
    for (const j of await ctx.db
      .select({ id: jobs.id, name: jobs.name })
      .from(jobs)
      .where(and(eq(jobs.companyId, ctx.companyId), inArray(jobs.id, jobIds)))) {
      jobNames.set(j.id, j.name);
    }
  }
  const letterhead = await companyLetterhead(ctx);
  const shipTo = (po.shipTo ?? null) as Record<string, string> | null;
  const shipToLines = shipTo ? addressToLines(shipTo) : [];
  return {
    company: letterhead,
    // A purchase order stores no currency of its own: it prints in the company's, never a
    // blanket USD.
    currency: await homeCurrencyCode(ctx),
    vendorName: vendor?.displayName ?? 'Vendor',
    vendorLines: addressToLines(vendor?.address),
    ...(shipTo ? { shipToName: shipTo.name?.trim() || null, shipToLines } : {}),
    po: {
      number: docRef(po.refNumber, po.poNumber),
      date: isoDate(po.date),
      expectedDate: po.expectedDate ? isoDate(po.expectedDate) : null,
      total: po.total,
      status: po.status,
      memo: po.memo ?? null,
      // 0106: the template's Ship Via and F.O.B. fields.
      shipVia: po.shipVia ?? null,
      fob: po.fob ?? null,
    },
    lines: po.lines.map((l) => ({
      description: l.description ?? '',
      accountCode: l.accountId ? (accountMap.get(l.accountId) ?? null) : null,
      quantity: l.quantity,
      rate: l.rate,
      amount: l.amount,
      item: l.itemId ? (itemNames.get(l.itemId) ?? null) : null,
      customer: l.customerId
        ? [customerNames.get(l.customerId), l.jobId ? jobNames.get(l.jobId) : null].filter(Boolean).join(':') || null
        : null,
    })),
  };
}

export async function buildPurchaseOrderPdf(
  ctx: ServiceContext,
  poId: string,
  templateId?: string | null,
): Promise<{ bytes: Uint8Array; number: number | string }> {
  const [data, template] = await Promise.all([purchaseOrderPdfData(ctx, poId), resolveFormTemplate(ctx, 'purchase_order', templateId)]);
  // A voided purchase order says so on every page (printed, saved or emailed).
  const bytes = await stampIfVoid(await renderPurchaseOrderPdf(data, template), data.po.status);
  return { bytes, number: data.po.number };
}

/** Statement PDF with the company letterhead and the selected (or default) statement template. */
export async function buildStatementPdf(
  ctx: ServiceContext,
  statement: CustomerStatement,
  templateId?: string | null,
): Promise<Uint8Array> {
  const [letterhead, template] = await Promise.all([
    companyLetterhead(ctx),
    resolveFormTemplate(ctx, 'statement', templateId),
  ]);
  // A statement is kept in the home currency (foreign invoices show at their home value).
  return renderStatementPdf(statement, letterhead.name, template, letterhead, await homeCurrencyCode(ctx));
}
