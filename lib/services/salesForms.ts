/**
 * Sales forms: PDFs, email and the print/email queues (wave2 sales, C7/C8).
 *
 *  - `renderSalesFormPdf(kind, id)` renders any A/R form — invoice, estimate, sales receipt,
 *    credit memo/refund, sales order — or a customer statement, with shipping details (B6).
 *    Every form prints with its form template (B11): the explicit `templateId` when given, else
 *    the form's default template, else the built-in layout (resolveFormTemplate). A voided form
 *    prints with VOID across every page (lib/pdf/voidStamp.ts) and is not emailed.
 *  - `emailSalesForm` sends it as a PDF attachment through `sendMail` (lib/services/email.ts),
 *    which uses the company's mail server (Preferences > Send Forms) and enforces the company
 *    network policy (lib/net/guard.ts). The subject and message are the form's Send Forms
 *    template (Preferences > Send Forms > Company Preferences) with its merge fields filled. A
 *    successful send clears the form's "to be emailed" flag and stamps `lastEmailedAt`. In a
 *    sandbox or training file every send here is refused first, before the mail set-up is asked.
 *  - `setSendFlags` / `listSendQueue` / `markPrinted` / `sendQueuedEmails` implement QB's
 *    "To be printed" / "To be e-mailed" checkboxes and the batch Print Forms / Send Forms queues.
 *
 * Every mutation writes an audit row (and so reaches the transaction log).
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { ActivityKey } from '@/lib/permissions/activities';
import { requireActivity } from './access';
import {
  creditMemos,
  customers,
  estimates,
  invoices,
  salesOrders,
  salesReceipts,
} from '@/lib/db/schema';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { getInvoice } from './invoices';
import { getEstimate } from './estimates';
import { getSalesReceipt } from './salesReceipts';
import { getCreditMemo } from './creditMemos';
import { getSalesOrder } from './salesOrders';
import { customerStatement } from './statements';
import { getCompany, getPreferences } from './company';
import { Money, formatCurrency } from '@/lib/money';
import { docRef } from './docNumbers';
import { emailNotReadyError, isConfigured, sendMail } from './email';
import { assertNotSandbox } from './sandboxState';
import { recipientProblem, senderMergeFields } from './emailSettings';
import { currentEffectsMode, effectsAbout } from '@/lib/effects';
import { getHomeCurrencyCode } from './currencies';
import { companyTodayIso } from './preferences';
import { fillMergeFields, type EmailTemplateType } from '@/lib/preferences';
import { renderEstimatePdf } from '@/lib/pdf/estimate';
import { renderSalesReceiptPdf } from '@/lib/pdf/salesReceipt';
import { renderCreditMemoPdf } from '@/lib/pdf/creditMemo';
import { stampIfVoid } from '@/lib/pdf/voidStamp';
import { renderSalesOrderPdf } from '@/lib/pdf/salesOrder';
import type { SalesShippingInfo } from '@/lib/pdf/salesForm';
import { addressToLines, buildInvoicePdf, buildStatementPdf, companyLetterhead, repAndProjectNames } from '@/lib/pdf/forms';
import { resolveFormTemplate } from './formTemplates';
import { customerMessageText } from './salesFormLists';

export const SALES_FORM_KINDS = ['invoice', 'estimate', 'sales_receipt', 'credit_memo', 'sales_order'] as const;
export type SalesFormKind = (typeof SALES_FORM_KINDS)[number];

export const FORM_LABEL: Record<SalesFormKind, string> = {
  invoice: 'Invoice',
  estimate: 'Estimate',
  sales_receipt: 'Sales Receipt',
  credit_memo: 'Credit Memo',
  sales_order: 'Sales Order',
};

export function isSalesFormKind(v: unknown): v is SalesFormKind {
  return typeof v === 'string' && (SALES_FORM_KINDS as readonly string[]).includes(v);
}

function iso(d: Date | string | null | undefined): string {
  if (!d) return '';
  const x = d instanceof Date ? d : new Date(d);
  return Number.isNaN(x.getTime()) ? '' : x.toISOString().slice(0, 10);
}

function shippingOf(doc: {
  shipDate?: Date | null;
  shipVia?: string | null;
  fob?: string | null;
  trackingNumber?: string | null;
  shipTo?: Record<string, string> | null;
  poNumber?: string | null;
}): SalesShippingInfo | null {
  const info: SalesShippingInfo = {
    shipDate: doc.shipDate ? iso(doc.shipDate) : null,
    shipVia: doc.shipVia ?? null,
    fob: doc.fob ?? null,
    trackingNumber: doc.trackingNumber ?? null,
    shipTo: doc.shipTo ?? null,
    poNumber: doc.poNumber ?? null,
  };
  const any =
    info.shipDate || info.shipVia || info.fob || info.trackingNumber || info.poNumber ||
    (info.shipTo && Object.values(info.shipTo).some((v) => v && String(v).trim()));
  return any ? info : null;
}

async function customerInfo(ctx: ServiceContext, customerId: string | null) {
  if (!customerId) return { name: 'Walk-in customer', email: null as string | null, billToLines: [] as string[] };
  const [row] = await ctx.db
    .select({ displayName: customers.displayName, email: customers.email, billingAddress: customers.billingAddress })
    .from(customers)
    .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, customerId)));
  return { name: row?.displayName ?? 'Customer', email: row?.email ?? null, billToLines: addressToLines(row?.billingAddress) };
}

export interface RenderedForm {
  bytes: Uint8Array;
  filename: string;
  /** e.g. "Invoice #12" */
  title: string;
  customerId: string | null;
  customerName: string;
  customerEmail: string | null;
  /** Plain-text summary for the email body. */
  summary: string[];
  /** Which Send Forms email template (Preferences > Send Forms) this form is emailed with. */
  templateType: EmailTemplateType;
  /** The form's merge fields for that template ({{number}}, {{total}}, ...; amounts unformatted). */
  merge: Record<string, string>;
  /** The form's currency (null = the home currency), for the money merge fields. */
  currency?: string | null;
}

/** The company's home currency code (USD when none is set). */
async function homeCurrencyOf(ctx: ServiceContext): Promise<string> {
  try {
    const { effectiveHomeCurrency } = await import('./multiCurrency');
    return ((await effectiveHomeCurrency(ctx)) ?? 'USD').toUpperCase();
  } catch {
    return 'USD';
  }
}

/** A form's own currency code when it has one (null = the home currency). */
function currencyOf(doc: object): string | null {
  const c = (doc as { currency?: unknown }).currency;
  return typeof c === 'string' && c.trim() ? c.trim() : null;
}

/** A document number made safe for a download filename (alphanumeric numbers may contain / etc.). */
const fileSafe = (ref: string) => ref.replace(/[^A-Za-z0-9._-]+/g, '-');

/**
 * Render one sales form as a PDF (scoped to the company; NOT_FOUND otherwise), with its form
 * template (B11): `templateId` when given (must be this company's template for the same form —
 * NOT_FOUND / VALIDATION otherwise), else the form's default template, else the built-in layout.
 */
export async function renderSalesForm(
  ctx: ServiceContext,
  kind: SalesFormKind,
  id: string,
  templateId?: string | null,
): Promise<RenderedForm> {
  const [letterhead, resolved] = await Promise.all([
    companyLetterhead(ctx),
    resolveFormTemplate(ctx, kind, templateId),
  ]);
  // Invoices and estimates always print through the template renderer (the built-in layout is
  // its default design). Sales receipts, credit memos and sales orders keep their built-in
  // layout unless a template (explicit or default) exists.
  const template = { design: resolved.design, logo: resolved.logo };
  const customTemplate = resolved.templateId ? template : null;
  const lineOf = (l: { description: string | null; quantity: string; rate: string; amount: string }) => ({
    description: l.description ?? '',
    quantity: l.quantity,
    rate: l.rate,
    amount: l.amount,
  });

  switch (kind) {
    case 'invoice': {
      const inv = await getInvoice(ctx, id);
      const cust = await customerInfo(ctx, inv.customerId);
      // The same invoice PDF as Print / the invoice PDF route (lib/pdf/forms.ts): the invoice's
      // currency, terms, memo, item names and "don't print zero-amount items" — this path used to
      // build its own copy that printed a foreign-currency invoice in dollars.
      const { bytes } = await buildInvoicePdf(ctx, id, templateId);
      const title = `${inv.isStatementCharge ? 'Statement Charge' : 'Invoice'} #${docRef(inv.refNumber, inv.invoiceNumber)}`;
      return {
        bytes,
        filename: `invoice-${fileSafe(docRef(inv.refNumber, inv.invoiceNumber))}.pdf`,
        title,
        customerId: inv.customerId,
        customerName: cust.name,
        customerEmail: cust.email,
        summary: [`Total: ${inv.total}`, `Balance due: ${inv.balanceDue}`, ...(inv.dueDate ? [`Due: ${iso(inv.dueDate)}`] : [])],
        templateType: 'invoice',
        merge: {
          number: docRef(inv.refNumber, inv.invoiceNumber),
          date: iso(inv.date),
          total: inv.total,
          balance: inv.balanceDue,
          dueDate: iso(inv.dueDate),
        },
        currency: inv.currency ?? null,
      };
    }
    case 'estimate': {
      const est = await getEstimate(ctx, id);
      const cust = await customerInfo(ctx, est.customerId);
      const rendered = await renderEstimatePdf({
        company: letterhead,
        currency: currencyOf(est) ?? (await homeCurrencyOf(ctx)),
        customerMessage: await customerMessageText(ctx, est.customerMessageId),
        billToLines: cust.billToLines,
        customerName: cust.name,
        estimate: {
          number: docRef(est.refNumber, est.estimateNumber),
          date: iso(est.date),
          expirationDate: est.expirationDate ? iso(est.expirationDate) : null,
          subtotal: est.subtotal,
          taxAmount: est.taxAmount,
          total: est.total,
          memo: est.memo ?? null,
          // 0104: the template's Rep and Project fields, as the printed estimate (lib/pdf/forms.ts).
          ...(await repAndProjectNames(ctx, est.salesRepId, est.jobId)),
        },
        shipTo: est.shipTo ?? null,
        lines: est.lines.map(lineOf),
      }, template);
      const bytes = await stampIfVoid(rendered, est.status); // a voided estimate says VOID
      return {
        bytes,
        filename: `estimate-${fileSafe(docRef(est.refNumber, est.estimateNumber))}.pdf`,
        title: `Estimate #${docRef(est.refNumber, est.estimateNumber)}`,
        customerId: est.customerId,
        customerName: cust.name,
        customerEmail: cust.email,
        summary: [`Total: ${est.total}`, ...(est.expirationDate ? [`Valid until: ${iso(est.expirationDate)}`] : [])],
        templateType: 'estimate',
        merge: { number: docRef(est.refNumber, est.estimateNumber), date: iso(est.date), total: est.total },
        currency: currencyOf(est),
      };
    }
    case 'sales_receipt': {
      const r = await getSalesReceipt(ctx, id);
      const cust = await customerInfo(ctx, r.customerId);
      const rendered = await renderSalesReceiptPdf({
        company: letterhead,
        currency: currencyOf(r) ?? (await homeCurrencyOf(ctx)),
        customerMessage: await customerMessageText(ctx, r.customerMessageId),
        billToLines: cust.billToLines,
        customerName: cust.name,
        receipt: {
          number: docRef(r.refNumber, r.receiptNumber),
          date: iso(r.date),
          method: r.method,
          reference: r.reference,
          subtotal: r.subtotal,
          tax: r.taxAmount,
          total: r.total,
          memo: r.memo,
        },
        lines: r.lines.map(lineOf),
        shipping: shippingOf(r),
      }, customTemplate);
      const bytes = await stampIfVoid(rendered, r.status); // a voided receipt says VOID
      return {
        bytes,
        filename: `sales-receipt-${fileSafe(docRef(r.refNumber, r.receiptNumber))}.pdf`,
        title: `Sales Receipt #${docRef(r.refNumber, r.receiptNumber)}`,
        customerId: r.customerId,
        customerName: cust.name,
        customerEmail: cust.email,
        summary: [`Total paid: ${r.total}`],
        templateType: 'sales_receipt',
        merge: { number: docRef(r.refNumber, r.receiptNumber), date: iso(r.date), total: r.total },
        currency: currencyOf(r),
      };
    }
    case 'credit_memo': {
      const m = await getCreditMemo(ctx, id);
      const cust = await customerInfo(ctx, m.customerId);
      const rendered = await renderCreditMemoPdf({
        company: letterhead,
        currency: currencyOf(m) ?? (await homeCurrencyOf(ctx)),
        customerMessage: await customerMessageText(ctx, m.customerMessageId),
        billToLines: cust.billToLines,
        customerName: cust.name,
        memo: {
          number: docRef(m.refNumber, m.memoNumber),
          date: iso(m.date),
          subtotal: m.subtotal,
          tax: m.taxAmount,
          total: m.total,
          remaining: m.unapplied,
          refunded: m.refundedAmount,
          memo: m.memo,
          // 0105: the customer's P.O. number (the template's P.O. Number field).
          poNumber: m.poNumber ?? null,
        },
        lines: m.lines.map(lineOf),
      }, customTemplate);
      const bytes = await stampIfVoid(rendered, m.status); // a voided credit memo says VOID
      return {
        bytes,
        filename: `credit-memo-${fileSafe(docRef(m.refNumber, m.memoNumber))}.pdf`,
        title: `Credit Memo #${docRef(m.refNumber, m.memoNumber)}`,
        customerId: m.customerId,
        customerName: cust.name,
        customerEmail: cust.email,
        summary: [`Credit total: ${m.total}`, `Credit remaining: ${m.unapplied}`],
        templateType: 'credit_memo',
        merge: { number: docRef(m.refNumber, m.memoNumber), date: iso(m.date), total: m.total, balance: m.unapplied },
        currency: currencyOf(m),
      };
    }
    case 'sales_order': {
      const o = await getSalesOrder(ctx, id);
      const cust = await customerInfo(ctx, o.customerId);
      const rendered = await renderSalesOrderPdf({
        company: letterhead,
        currency: currencyOf(o) ?? (await homeCurrencyOf(ctx)),
        customerMessage: await customerMessageText(ctx, o.customerMessageId),
        billToLines: cust.billToLines,
        customerName: cust.name,
        order: { number: docRef(o.refNumber, o.orderNumber), date: iso(o.date), status: o.status, total: o.total, memo: o.memo },
        lines: o.lines.map((l) => {
          // Decimal, not float: 2.5 ordered - 1.2 invoiced printed "1.2999999999999998".
          const invoiced = Money.of(l.quantityInvoiced ?? 0);
          const backordered = Money.of(l.quantity).minus(invoiced);
          const note =
            invoiced.greaterThan(0) && backordered.greaterThan(0) ? ` (backordered: ${backordered.toDecimalPlaces(4).toString()})` : '';
          return { ...lineOf(l), description: `${l.description ?? ''}${note}` };
        }),
        shipping: shippingOf(o),
      }, customTemplate);
      const bytes = await stampIfVoid(rendered, o.status); // a voided sales order says VOID
      return {
        bytes,
        filename: `sales-order-${fileSafe(docRef(o.refNumber, o.orderNumber))}.pdf`,
        title: `Sales Order #${docRef(o.refNumber, o.orderNumber)}`,
        customerId: o.customerId,
        customerName: cust.name,
        customerEmail: cust.email,
        summary: [`Order total: ${o.total}`],
        templateType: 'sales_order',
        merge: { number: docRef(o.refNumber, o.orderNumber), date: iso(o.date), total: o.total },
        currency: currencyOf(o),
      };
    }
  }
}

/** Render a customer statement (balance-forward) PDF. */
export async function renderCustomerStatement(
  ctx: ServiceContext,
  customerId: string,
  range?: { from?: Date; to?: Date },
  templateId?: string | null,
): Promise<RenderedForm> {
  const stmt = await customerStatement(ctx, customerId, range);
  // B11: the default statement template (else the built-in layout), with the company letterhead.
  const bytes = await buildStatementPdf(ctx, stmt, templateId);
  return {
    bytes,
    filename: `statement-${stmt.customer.displayName.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase()}.pdf`,
    title: 'Statement',
    customerId,
    customerName: stmt.customer.displayName,
    customerEmail: stmt.customer.email,
    summary: [`Balance due: ${stmt.closingBalance}`],
    templateType: 'statement',
    // The statement date: the end of its period, else the company's today (never the UTC day).
    merge: { date: stmt.to ?? (await companyTodayIso(ctx)), balance: stmt.closingBalance },
    currency: null,
  };
}

const MONEY_FIELDS = ['total', 'balance'] as const;

/**
 * The subject and message for emailing a form: its Send Forms template (Preferences > Send Forms)
 * with the merge fields filled - amounts in the form's currency (else the home currency), the
 * customer, the company and the sender.
 */
export async function salesFormEmailText(ctx: ServiceContext, form: RenderedForm): Promise<{ subject: string; text: string }> {
  const [prefs, company, sender] = await Promise.all([getPreferences(ctx), getCompany(ctx), senderMergeFields(ctx)]);
  let code = typeof form.currency === 'string' && /^[A-Za-z]{3}$/.test(form.currency) ? form.currency.toUpperCase() : null;
  if (!code) {
    try {
      code = await getHomeCurrencyCode(ctx);
    } catch {
      code = null;
    }
  }
  if (!code) code = /^[A-Za-z]{3}$/.test(String(prefs.currency ?? '')) ? String(prefs.currency).toUpperCase() : 'USD';
  const merge: Record<string, string> = {
    ...form.merge,
    'customer.name': form.customerName,
    'company.name': company?.name ?? 'Your Company',
    ...sender,
  };
  for (const k of MONEY_FIELDS) {
    if (merge[k] === undefined || merge[k] === '') continue;
    try {
      merge[k] = formatCurrency(merge[k], code);
    } catch {
      merge[k] = formatCurrency(merge[k]);
    }
  }
  const template = prefs.sendForms[form.templateType];
  return { subject: fillMergeFields(template.subject, merge).trim() || form.title, text: fillMergeFields(template.body, merge) };
}

/**
 * Refuse a typed recipient that is not one email address (lib/services/emailSettings.ts
 * recipientProblem): it is a field for one recipient, so no comma or semicolon either, and none of
 * the characters the mailer reads as a name, a comment or a second address. An agent's must be a
 * plain address.
 */
function checkTypedRecipient(ctx: ServiceContext, to: string | null | undefined) {
  if (to == null || to === '') return;
  // Only spaces typed into a form's address: refused, as it always was, but saying what to do
  // (the address shown in quotes would be empty).
  if (!String(to).trim()) {
    throw validation("Type an email address, like name@example.com, or leave the address empty to send to the one on the customer's record.");
  }
  const problem = recipientProblem(ctx, String(to), 'one');
  if (problem) throw validation(problem);
}

async function deliver(ctx: ServiceContext, form: RenderedForm, to?: string | null) {
  // Only spaces typed: the customer's address, as before.
  if (to && to.trim()) checkTypedRecipient(ctx, to);
  const recipient = (to && to.trim()) || form.customerEmail;
  if (!recipient) {
    throw validation(
      `There is no email address for ${form.customerName}. Type one in, or add it to the customer record.`,
    );
  }
  // An agent's send to the address on file: that must be plain addresses too (the record may hold
  // a list, or text imported from another program). A person's send to it is as it always was.
  if (ctx.agent && !(to && to.trim())) {
    const problem = recipientProblem(ctx, recipient, 'list');
    if (problem) throw validation(`The email address on ${form.customerName}'s record cannot be used: ${problem}`);
  }
  const { subject, text } = await salesFormEmailText(ctx, form);
  await sendMail(
    {
      to: recipient,
      subject,
      text,
      attachments: [{ filename: form.filename, content: Buffer.from(form.bytes), contentType: 'application/pdf' }],
    },
    ctx,
  );
  return recipient;
}

const TABLE = {
  invoice: invoices,
  estimate: estimates,
  sales_receipt: salesReceipts,
  credit_memo: creditMemos,
  sales_order: salesOrders,
} as const;

/** The activity each sales form belongs to (its own print right is needed to email it). */
const SALES_FORM_ACTIVITY: Record<SalesFormKind, ActivityKey> = {
  invoice: 'customers.invoices',
  estimate: 'customers.estimates',
  sales_receipt: 'customers.sales_receipts',
  credit_memo: 'customers.credit_memos',
  sales_order: 'customers.sales_orders',
};

/**
 * A voided form is no longer owed or in force, so it is not sent to the customer as if it were:
 * refused before anything is claimed or rendered. It can still be printed (it prints marked VOID).
 * An id that is not a UUID is left to the render, which answers NOT_FOUND.
 */
async function refuseVoidForm(ctx: ServiceContext, kind: SalesFormKind, id: string): Promise<void> {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return;
  const t = TABLE[kind] as unknown as typeof invoices;
  const [row] = await ctx.db
    .select({ status: t.status })
    .from(t)
    .where(and(eq(t.companyId, ctx.companyId), eq(t.id, id)));
  if (row?.status === 'void') {
    throw validation(`This ${FORM_LABEL[kind].toLowerCase()} is void, so it is not emailed. Print it if you need a copy: it prints marked VOID.`);
  }
}

/**
 * Email one sales form to the customer (or `to`). Clears its "to be emailed" flag. The PDF prints
 * with `templateId` when given, else the form's default template (B11). A voided form is refused
 * (refuseVoidForm).
 */
export async function emailSalesForm(
  ctx: ServiceContext,
  kind: SalesFormKind,
  id: string,
  to?: string | null,
  templateId?: string | null,
  opts?: { queued?: boolean },
): Promise<{ ok: true; to: string }> {
  // A practice copy sends nothing: said first, before the mail set-up and before the form is
  // claimed from the queue or drawn up (sendMail would refuse it only after all that).
  assertNotSandbox('Email');
  // Not set up, or set up with a password typed on another computer: each says so (F55-05).
  if (!(await isConfigured(ctx))) throw await emailNotReadyError(ctx);
  // The form's own right (print), not only Send Forms: a batch-only user emailed any receipt.
  requireActivity(ctx, SALES_FORM_ACTIVITY[kind], 'print');
  // Checked before the form is claimed from the queue (deliver checks it again).
  checkTypedRecipient(ctx, to);
  await refuseVoidForm(ctx, kind, id);
  const t = TABLE[kind];
  // Emailing changes nothing in the books: a member who may only view and print forms (the
  // legacy 'viewer' role) may send one. The flag and audit are written without that role —
  // refused AFTER the email went out, the user saw an error, the flag stayed and a retry emailed
  // the customer again (attention.ts does the same for reminders).
  const writeCtx: ServiceContext = { ...ctx, role: ctx.role === 'viewer' ? undefined : ctx.role };
  // A queued send claims the form first: two overlapping batch sends emailed the overlap twice.
  if (opts?.queued) {
    const claimed = await writeCtx.db
      .update(t)
      .set({ toBeEmailed: false } as never)
      .where(and(eq(t.companyId, ctx.companyId), eq(t.id, id), eq((t as unknown as { toBeEmailed: typeof invoices.toBeEmailed }).toBeEmailed, true)))
      .returning({ id: t.id });
    if (claimed.length === 0) throw new ServiceError('CONFLICT', 'This form was already sent (it is no longer waiting to be emailed).', { alreadySent: true });
  }
  let recipient: string;
  // An agent's real run (the bridge's outbox): the email goes only after the commit, while the flag
  // and the "emailed" row below are written now. What the form held before is named on the email,
  // so the bridge can put it back when the send then fails (putBackAfterFailedEmail). A person's
  // send, with no outbox, is sent at once exactly as before.
  const before = currentEffectsMode() === 'defer' ? await sendStateOf(writeCtx, kind, id, opts?.queued === true) : null;
  try {
    const form = await renderSalesForm(ctx, kind, id, templateId);
    recipient = before
      ? await effectsAbout({ entityType: kind, entityId: id, onFailure: { putBack: SALES_FORM_EMAIL, ...before } }, () => deliver(ctx, form, to))
      : await deliver(ctx, form, to);
  } catch (err) {
    // Not sent: back in the queue.
    if (opts?.queued) await writeCtx.db.update(t).set({ toBeEmailed: true } as never).where(and(eq(t.companyId, ctx.companyId), eq(t.id, id)));
    throw err;
  }
  await inTransaction(writeCtx, async (tx) => {
    await tx.db
      .update(t)
      .set({ toBeEmailed: false, lastEmailedAt: new Date() } as never)
      .where(and(eq(t.companyId, tx.companyId), eq(t.id, id)));
    await writeAudit(tx, {
      action: 'update',
      entityType: kind,
      entityId: id,
      newValues: { action: 'emailed', to: recipient },
    });
  });
  return { ok: true, to: recipient };
}

/** What a failed agent's email of a sales form puts back (EffectAbout.onFailure.putBack). */
export const SALES_FORM_EMAIL = 'sales_form_email';

/** A form's send flags as they are before an agent's email of it (a queued send has claimed it already). */
async function sendStateOf(ctx: ServiceContext, kind: SalesFormKind, id: string, queued: boolean): Promise<{ toBeEmailed: boolean; lastEmailedAt: string | null }> {
  const t = TABLE[kind] as unknown as typeof invoices;
  const [row] = await ctx.db
    .select({ toBeEmailed: t.toBeEmailed, lastEmailedAt: t.lastEmailedAt })
    .from(t)
    .where(and(eq(t.companyId, ctx.companyId), eq(t.id, id)));
  const at = row?.lastEmailedAt instanceof Date && !Number.isNaN(row.lastEmailedAt.getTime()) ? row.lastEmailedAt.toISOString() : null;
  return { toBeEmailed: queued || row?.toBeEmailed === true, lastEmailedAt: at };
}

/**
 * After an agent's email of a sales form failed (its run committed, then the mail server refused
 * it): the form goes back in the "to be emailed" queue when it was waiting there, and its "last
 * emailed" time back to what it was. `before` is what emailSalesForm named on the email
 * (EffectAbout.onFailure). Returns what was put back, for the audit row; null when nothing was
 * (an unknown kind, or a form that is gone). Called by lib/agent/bridge.ts recordFailedEffects.
 */
export async function putBackAfterFailedEmail(
  ctx: ServiceContext,
  kind: string,
  id: string,
  before: Record<string, unknown>,
): Promise<{ toBeEmailed: boolean; lastEmailedAt: string | null } | null> {
  if (!Object.hasOwn(TABLE, kind) || typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const t = TABLE[kind as SalesFormKind] as unknown as typeof invoices;
  const toBeEmailed = before.toBeEmailed === true;
  const at = typeof before.lastEmailedAt === 'string' ? new Date(before.lastEmailedAt) : null;
  const lastEmailedAt = at && !Number.isNaN(at.getTime()) ? at : null;
  // Never takes a form out of the queue: only puts it back when it was there before the send.
  const set: Record<string, unknown> = { lastEmailedAt, ...(toBeEmailed ? { toBeEmailed: true } : {}) };
  const rows = await ctx.db
    .update(t)
    .set(set as never)
    .where(and(eq(t.companyId, ctx.companyId), eq(t.id, id)))
    .returning({ id: t.id, toBeEmailed: t.toBeEmailed });
  if (!rows.length) return null;
  return { toBeEmailed: rows[0].toBeEmailed === true, lastEmailedAt: lastEmailedAt ? lastEmailedAt.toISOString() : null };
}

/** Email a customer statement (balance-forward, optional date range). */
export async function emailCustomerStatement(
  ctx: ServiceContext,
  customerId: string,
  opts?: { from?: Date; to?: Date; email?: string | null },
): Promise<{ ok: true; to: string }> {
  assertNotSandbox('Email'); // first, as for a form (emailSalesForm)
  if (!(await isConfigured(ctx))) throw await emailNotReadyError(ctx);
  // One address, as on a form's email: before the statement is drawn up.
  if (opts?.email && opts.email.trim()) checkTypedRecipient(ctx, opts.email);
  const form = await renderCustomerStatement(ctx, customerId, { from: opts?.from, to: opts?.to });
  // Named for the bridge, which records a send that fails after an agent's run committed.
  const recipient = await effectsAbout({ entityType: 'customer', entityId: customerId }, () => deliver(ctx, form, opts?.email));
  // Audited without the view-only role (see emailSalesForm): the statement already went out.
  await writeAudit({ ...ctx, role: ctx.role === 'viewer' ? undefined : ctx.role }, {
    action: 'update',
    entityType: 'customer',
    entityId: customerId,
    newValues: { action: 'statement_emailed', to: recipient },
  });
  return { ok: true, to: recipient };
}

/** Set the "to be printed" / "to be emailed" flags of a form. */
export async function setSendFlags(
  ctx: ServiceContext,
  kind: SalesFormKind,
  id: string,
  flags: { toBePrinted?: boolean; toBeEmailed?: boolean },
) {
  const t = TABLE[kind];
  const set: Record<string, boolean> = {};
  if (flags.toBePrinted !== undefined) set.toBePrinted = flags.toBePrinted;
  if (flags.toBeEmailed !== undefined) set.toBeEmailed = flags.toBeEmailed;
  if (Object.keys(set).length === 0) throw validation('Nothing to change.');
  return inTransaction(ctx, async (tx) => {
    const rows = await tx.db
      .update(t)
      .set(set as never)
      .where(and(eq(t.companyId, tx.companyId), eq(t.id, id)))
      .returning({ id: t.id });
    if (rows.length === 0) throw notFound(FORM_LABEL[kind]);
    await writeAudit(tx, { action: 'update', entityType: kind, entityId: id, newValues: set });
    return { id, ...set };
  });
}

export interface QueueItem {
  kind: SalesFormKind;
  id: string;
  number: string;
  date: string;
  customerId: string | null;
  customerName: string;
  customerEmail: string | null;
  total: string;
}

/** Forms waiting to be printed or emailed (QB Print Forms / Send Forms). */
export async function listSendQueue(ctx: ServiceContext, mode: 'print' | 'email'): Promise<QueueItem[]> {
  const out: QueueItem[] = [];
  const flagCol = (t: (typeof TABLE)[SalesFormKind]) => (mode === 'print' ? t.toBePrinted : t.toBeEmailed);

  const push = (
    kind: SalesFormKind,
    rows: Array<{ id: string; num: number; ref: string | null; date: Date; customerId: string | null; total: string; status?: string | null }>,
  ) => {
    for (const r of rows) {
      if (r.status === 'void') continue;
      out.push({
        kind,
        id: r.id,
        number: docRef(r.ref, r.num),
        date: iso(r.date),
        customerId: r.customerId,
        customerName: '',
        customerEmail: null,
        total: r.total,
      });
    }
  };
  push(
    'invoice',
    await ctx.db
      .select({ id: invoices.id, num: invoices.invoiceNumber, ref: invoices.refNumber, date: invoices.date, customerId: invoices.customerId, total: invoices.total, status: invoices.status })
      .from(invoices)
      .where(and(eq(invoices.companyId, ctx.companyId), eq(flagCol(invoices), true))),
  );
  push(
    'estimate',
    await ctx.db
      .select({ id: estimates.id, num: estimates.estimateNumber, ref: estimates.refNumber, date: estimates.date, customerId: estimates.customerId, total: estimates.total, status: estimates.status })
      .from(estimates)
      .where(and(eq(estimates.companyId, ctx.companyId), eq(flagCol(estimates), true))),
  );
  push(
    'sales_receipt',
    await ctx.db
      .select({ id: salesReceipts.id, num: salesReceipts.receiptNumber, ref: salesReceipts.refNumber, date: salesReceipts.date, customerId: salesReceipts.customerId, total: salesReceipts.total, status: salesReceipts.status })
      .from(salesReceipts)
      .where(and(eq(salesReceipts.companyId, ctx.companyId), eq(flagCol(salesReceipts), true))),
  );
  push(
    'credit_memo',
    await ctx.db
      .select({ id: creditMemos.id, num: creditMemos.memoNumber, ref: creditMemos.refNumber, date: creditMemos.date, customerId: creditMemos.customerId, total: creditMemos.total, status: creditMemos.status })
      .from(creditMemos)
      .where(and(eq(creditMemos.companyId, ctx.companyId), eq(flagCol(creditMemos), true))),
  );
  push(
    'sales_order',
    await ctx.db
      .select({ id: salesOrders.id, num: salesOrders.orderNumber, ref: salesOrders.refNumber, date: salesOrders.date, customerId: salesOrders.customerId, total: salesOrders.total, status: salesOrders.status })
      .from(salesOrders)
      .where(and(eq(salesOrders.companyId, ctx.companyId), eq(flagCol(salesOrders), true))),
  );

  const custIds = [...new Set(out.map((o) => o.customerId).filter(Boolean) as string[])];
  if (custIds.length > 0) {
    const custs = await ctx.db
      .select({ id: customers.id, name: customers.displayName, email: customers.email })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), inArray(customers.id, custIds)))
      .orderBy(asc(customers.displayName));
    const byId = new Map(custs.map((c) => [c.id, c]));
    for (const o of out) {
      const c = o.customerId ? byId.get(o.customerId) : undefined;
      o.customerName = c?.name ?? 'Walk-in customer';
      o.customerEmail = c?.email ?? null;
    }
  } else {
    for (const o of out) o.customerName = 'Walk-in customer';
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind));
}

/** Mark queued forms as printed (clears "to be printed"). */
export async function markPrinted(ctx: ServiceContext, items: Array<{ kind: SalesFormKind; id: string }>) {
  let count = 0;
  for (const it of items) {
    if (!isSalesFormKind(it.kind)) throw validation(`Unknown form type "${String(it.kind)}".`);
    await setSendFlags(ctx, it.kind, it.id, { toBePrinted: false });
    count += 1;
  }
  return { count };
}

/** Send every queued email form; one failure never stops the rest. */
export async function sendQueuedEmails(
  ctx: ServiceContext,
  items: Array<{ kind: SalesFormKind; id: string; to?: string | null }>,
  /** false: forms picked elsewhere (Income Tracker's Email), not only those waiting in the queue. */
  opts: { queued?: boolean } = { queued: true },
) {
  assertNotSandbox('Email'); // first, as for one form (emailSalesForm)
  if (!(await isConfigured(ctx))) throw await emailNotReadyError(ctx);
  const sent: Array<{ kind: SalesFormKind; id: string; to: string }> = [];
  const failed: Array<{ kind: SalesFormKind; id: string; error: string }> = [];
  for (const it of items) {
    if (!isSalesFormKind(it.kind)) {
      failed.push({ kind: it.kind, id: it.id, error: 'Unknown form type.' });
      continue;
    }
    try {
      // Only forms still waiting to be emailed (claimed atomically — see emailSalesForm).
      const r = await emailSalesForm(ctx, it.kind, it.id, it.to, null, { queued: opts.queued !== false });
      sent.push({ kind: it.kind, id: it.id, to: r.to });
    } catch (err) {
      // A form-specific refusal (no right to that form) is that item's failure, not the batch's.
      if (err instanceof ServiceError && err.code === 'FORBIDDEN' && !(err.details as { activity?: string } | undefined)?.activity) throw err;
      failed.push({ kind: it.kind, id: it.id, error: err instanceof Error ? err.message : 'Could not send.' });
    }
  }
  return { sent, failed };
}
