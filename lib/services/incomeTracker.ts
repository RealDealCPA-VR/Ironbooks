/**
 * Income Tracker + Collections Center (wave2 sales, C9).
 *
 * Income Tracker (QB "Income Tracker"): one screen with four money bars —
 *   Unbilled  — open estimates (not yet fully invoiced), open sales orders (uninvoiced
 *               quantity), and billable time & costs not yet on an invoice (time priced with
 *               billing rate levels, costs from bills / checks — the invoice's Time/Costs list);
 *   Unpaid    — open invoices/statement charges not yet past due;
 *   Overdue   — open invoices/statement charges past their due date;
 *   Paid      — payments and sales receipts received in the last 30 days;
 * plus a row list with batch actions (email, queue for printing, convert to invoice).
 *
 * Collections Center (QB "Collections Center"): customers with overdue and almost-due balances,
 * each invoice with days late, contact details, and timestamped collection notes with a
 * follow-up date (`collection_notes`).
 *
 * Read-only except the notes and the batch actions (which go through the normal services, so
 * posting, permissions and the audit trail behave exactly as when done one at a time).
 */
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  auditLogs,
  collectionNotes,
  customers,
  estimateLines,
  estimates,
  invoiceLines,
  invoices,
  paymentsReceived,
  salesOrderLines,
  salesOrders,
  salesReceipts,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { type BillableSelection, createInvoiceWithBillables, unbilledBillables } from './billables';
import type { TimeRateSource } from './lists/billingRates';
import { customerTerms, termsLabel } from './lists/terms';
import { convertToInvoice as convertEstimate } from './estimates';
import { convertToInvoice as convertSalesOrder } from './salesOrders';
import { type SalesFormKind, sendQueuedEmails, setSendFlags } from './salesForms';
import { docRef } from './docNumbers';
import { withVersionCheck } from './concurrency';
import { arAgingDetail } from './reportsExtra';
import { companyToday } from './salesDates';

const DAY_MS = 86_400_000;

function startOfDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

export type TrackerBucket = 'unbilled' | 'unpaid' | 'overdue' | 'paid';

export interface TrackerRow {
  bucket: TrackerBucket;
  /** estimate | sales_order | time | cost | invoice | statement_charge | payment | sales_receipt */
  type: string;
  id: string;
  customerId: string | null;
  customerName: string;
  number: string | null;
  date: string;
  dueDate: string | null;
  /** Document amount. */
  amount: string;
  /** What is still open (unbilled / unpaid); for paid rows, the amount received. */
  openBalance: string;
  status: string;
  /** Days past due (overdue rows only). */
  daysOverdue: number | null;
  /** Unbilled time / cost rows: what it is ("Design · 2.00 h × 95.00 (Senior rate)"). */
  detail?: string | null;
  /** Time rows: where the hourly rate came from (B13) and the billing rate level's name. */
  rateSource?: TimeRateSource;
  rateLevelName?: string | null;
  /** Cost rows: the bill or check (expense) the cost is on. */
  source?: 'bill' | 'expense';
  docId?: string | null;
  /**
   * Estimate and sales order rows: the record's version (updatedAt) when the list was read. A batch
   * convert sends it back, so a record someone changed since is not turned into an invoice unseen.
   */
  version?: string;
}

/** A row picked for a batch action; `version` is the TrackerRow's, when the screen sends it. */
export interface TrackerActionItem {
  type: string;
  id: string;
  version?: string | null;
}

export interface IncomeTracker {
  asOf: string;
  totals: Record<TrackerBucket, { amount: string; count: number }>;
  rows: TrackerRow[];
}

/**
 * The Income Tracker AS OF a day (default today). Every bucket is rebuilt for that day, the way
 * QuickBooks' as-of reports are:
 *  - documents dated after the day are left out;
 *  - estimates / sales orders / billable time count as unbilled if they had not been invoiced by
 *    then (invoices dated later are added back);
 *  - open invoices use their balance as of the day — the same reconstruction as A/R Aging Detail
 *    (payments dated later and General Journal credits applied later had not reduced them yet) —
 *    and are overdue when past due on that day;
 *  - paid = payments and sales receipts in the 30 days up to the day (a check that bounced after
 *    the day still counts; it had been received).
 */
export async function incomeTracker(
  ctx: ServiceContext,
  opts?: { asOf?: Date; customerId?: string },
): Promise<IncomeTracker> {
  // Default: today in the company's time zone (the UTC day is tomorrow in a US evening).
  const asOf = opts?.asOf ?? (await companyToday(ctx));
  const today = startOfDay(asOf);
  /** Last instant of the as-of day: anything dated that day counts. */
  const cutoff = new Date(today.getTime() + DAY_MS - 1);
  const rows: TrackerRow[] = [];
  const custFilter = opts?.customerId;
  const nonVoidInvoice = ne(invoices.status, 'void');

  // --- Unbilled: estimates ---
  const estConds = [
    eq(estimates.companyId, ctx.companyId),
    // 'closed' estimates were invoiced (or closed) — only shown when that happened after the day.
    inArray(estimates.status, ['draft', 'accepted', 'partial', 'open', 'closed']),
    lte(estimates.date, cutoff),
  ];
  if (custFilter) estConds.push(eq(estimates.customerId, custFilter));
  const ests = await ctx.db
    .select({ id: estimates.id, customerId: estimates.customerId, num: estimates.estimateNumber, ref: estimates.refNumber, date: estimates.date, exp: estimates.expirationDate, total: estimates.total, invoiced: estimates.amountInvoiced, status: estimates.status, convertedInvoiceId: estimates.convertedInvoiceId, updatedAt: estimates.updatedAt })
    .from(estimates)
    .where(and(...estConds));
  // Amounts billed from each estimate by invoices dated AFTER the day (not yet billed on it), in
  // the same terms as estimates.amountInvoiced: the posted invoices' totals, sales tax included
  // (estimateBilling.refreshEstimateBilling). Summing their pre-tax line amounts instead left the
  // tax of a later bill counted as billed on the day.
  const estBilledLater = new Map<string, ReturnType<typeof Money.zero>>();
  const convertedLater = new Set<string>();
  if (ests.length > 0) {
    const laterBills = await ctx.db
      .selectDistinct({ estimateId: estimateLines.estimateId, invoiceId: invoices.id, total: invoices.total })
      .from(invoiceLines)
      .innerJoin(estimateLines, eq(estimateLines.id, invoiceLines.estimateLineId))
      .innerJoin(invoices, eq(invoices.id, invoiceLines.invoiceId))
      .where(
        and(
          eq(invoices.companyId, ctx.companyId),
          nonVoidInvoice,
          ne(invoices.status, 'draft'),
          gt(invoices.date, cutoff),
          inArray(estimateLines.estimateId, ests.map((e) => e.id)),
        ),
      );
    for (const r of laterBills) {
      estBilledLater.set(r.estimateId, (estBilledLater.get(r.estimateId) ?? Money.zero()).plus(Money.of(r.total)));
    }
    const convIds = ests.map((e) => e.convertedInvoiceId).filter((x): x is string => !!x);
    if (convIds.length > 0) {
      const later = new Set(
        (
          await ctx.db
            .select({ id: invoices.id })
            .from(invoices)
            .where(and(eq(invoices.companyId, ctx.companyId), inArray(invoices.id, convIds), gt(invoices.date, cutoff)))
        ).map((r) => r.id),
      );
      for (const e of ests) if (e.convertedInvoiceId && later.has(e.convertedInvoiceId)) convertedLater.add(e.id);
    }
  }
  for (const e of ests) {
    const later = estBilledLater.get(e.id) ?? Money.zero();
    let invoicedAsOf = Money.of(e.invoiced ?? '0').minus(later);
    if (invoicedAsOf.lessThan(0)) invoicedAsOf = Money.zero();
    // A whole-estimate conversion dated after the day: nothing of it was billed yet.
    if (convertedLater.has(e.id) && later.isZero()) invoicedAsOf = Money.zero();
    if (e.status === 'closed' && later.isZero() && !convertedLater.has(e.id)) continue; // closed by the day
    const open = Money.round2(Money.of(e.total).minus(invoicedAsOf));
    if (!open.greaterThan(0)) continue;
    const status = e.status === 'closed' ? (invoicedAsOf.greaterThan(0) ? 'partial' : 'open') : e.status;
    rows.push({
      bucket: 'unbilled', type: 'estimate', id: e.id, customerId: e.customerId, customerName: '',
      number: docRef(e.ref, e.num), date: iso(e.date)!, dueDate: iso(e.exp), amount: toAmountString(e.total),
      openBalance: toAmountString(open), status, daysOverdue: null, version: e.updatedAt.toISOString(),
    });
  }

  // --- Unbilled: sales orders (uninvoiced quantity x rate, as of the day) ---
  const soConds = [
    eq(salesOrders.companyId, ctx.companyId),
    inArray(salesOrders.status, ['open', 'partial', 'closed']),
    lte(salesOrders.date, cutoff),
  ];
  if (custFilter) soConds.push(eq(salesOrders.customerId, custFilter));
  const sos = await ctx.db
    .select({ id: salesOrders.id, customerId: salesOrders.customerId, num: salesOrders.orderNumber, ref: salesOrders.refNumber, date: salesOrders.date, total: salesOrders.total, status: salesOrders.status, updatedAt: salesOrders.updatedAt })
    .from(salesOrders)
    .where(and(...soConds));
  if (sos.length > 0) {
    const lines = await ctx.db
      .select({ id: salesOrderLines.id, soId: salesOrderLines.salesOrderId, qty: salesOrderLines.quantity, inv: salesOrderLines.quantityInvoiced, rate: salesOrderLines.rate })
      .from(salesOrderLines)
      .where(inArray(salesOrderLines.salesOrderId, sos.map((s) => s.id)));
    // Quantities pulled onto invoices dated after the day were still unbilled on it. Each
    // conversion records its invoice and per-line quantities (salesOrders.convertToInvoice audit).
    const qtyLater = await salesOrderQtyInvoicedAfter(ctx, sos.map((s) => s.id), cutoff);
    const openBy = new Map<string, ReturnType<typeof Money.zero>>();
    const addedBack = new Set<string>();
    for (const l of lines) {
      const back = qtyLater.get(l.id) ?? Money.zero();
      if (back.greaterThan(0)) addedBack.add(l.soId);
      let invoicedAsOf = Money.of(l.inv ?? '0').minus(back);
      if (invoicedAsOf.lessThan(0)) invoicedAsOf = Money.zero();
      const remaining = Money.of(l.qty).minus(invoicedAsOf);
      if (!remaining.greaterThan(0)) continue;
      openBy.set(l.soId, (openBy.get(l.soId) ?? Money.zero()).plus(Money.round2(Money.mul(remaining, l.rate))));
    }
    for (const s of sos) {
      if (s.status === 'closed' && !addedBack.has(s.id)) continue; // fully invoiced by the day
      const open = openBy.get(s.id) ?? Money.zero();
      if (!open.greaterThan(0)) continue;
      rows.push({
        bucket: 'unbilled', type: 'sales_order', id: s.id, customerId: s.customerId, customerName: '',
        number: docRef(s.ref, s.num), date: iso(s.date)!, dueDate: null, amount: toAmountString(s.total),
        openBalance: toAmountString(Money.round2(open)), status: s.status === 'closed' ? 'partial' : s.status, daysOverdue: null,
        version: s.updatedAt.toISOString(),
      });
    }
  }

  // --- Unbilled: billable time & costs not yet invoiced on the day (C9) ---
  // The invoice form's Time/Costs list as of the day (billables.unbilledBillables): time valued the
  // way billing will price it (typed rate > billing rate level > item price, B13), costs from
  // bills / checks at their home-currency cost (before any markup).
  const billables = await unbilledBillables(ctx, { customerId: custFilter, asOf: today });
  for (const t of billables.time) {
    const hours = Money.of(t.hours).toFixed(2);
    const rateNote =
      t.rateSource === 'billing_rate_level' && t.rateLevelName
        ? ` (${t.rateLevelName} rate)`
        : t.rateSource === 'none'
          ? ' (no rate yet)'
          : '';
    rows.push({
      bucket: 'unbilled', type: 'time', id: t.id, customerId: t.customerId ?? null, customerName: '',
      number: null, date: iso(t.date)!, dueDate: null, amount: t.amount,
      openBalance: t.amount, status: `${hours} h`, daysOverdue: null,
      detail: `${t.description ? `${t.description} · ` : ''}${hours} h × ${t.rate}${rateNote}`,
      rateSource: t.rateSource,
      rateLevelName: t.rateLevelName,
    });
  }
  for (const c of billables.costs) {
    const what = c.description ?? (c.source === 'bill' ? 'Billable cost from a bill' : 'Billable expense from a check');
    rows.push({
      bucket: 'unbilled', type: 'cost', id: c.id, customerId: c.customerId ?? null, customerName: '',
      // A bill's number; a check / expense shows its payee in the detail instead.
      number: c.source === 'bill' ? c.ref : null, date: iso(c.date)!, dueDate: null,
      amount: toAmountString(c.amount), openBalance: toAmountString(c.amount),
      status: c.source === 'bill' ? 'bill' : 'check', daysOverdue: null,
      detail: c.source === 'expense' && c.ref ? `${c.ref} · ${what}` : what,
      source: c.source,
      docId: c.docId ?? null,
    });
  }

  // --- Unpaid / Overdue: invoices open on the day (balance as of the day, as A/R Aging Detail) ---
  const agingRows = (await arAgingDetail(ctx, cutoff)).rows.filter(
    (r) => r.docType === 'invoice' && (!custFilter || r.entityId === custFilter),
  );
  if (agingRows.length > 0) {
    const info = new Map(
      (
        await ctx.db
          .select({ id: invoices.id, num: invoices.invoiceNumber, ref: invoices.refNumber, date: invoices.date, due: invoices.dueDate, total: invoices.total, retainage: invoices.retainageAmount, sc: invoices.isStatementCharge })
          .from(invoices)
          .where(and(eq(invoices.companyId, ctx.companyId), inArray(invoices.id, agingRows.map((r) => r.docId))))
      ).map((i) => [i.id, i]),
    );
    for (const a of agingRows) {
      const i = info.get(a.docId);
      if (!i) continue;
      const due = i.due ?? i.date;
      const daysOverdue = Math.floor((today.getTime() - startOfDay(due).getTime()) / DAY_MS);
      const overdue = daysOverdue > 0;
      const billed = Money.of(i.total).minus(Money.of(i.retainage ?? '0'));
      // openBalance is home currency; a foreign invoice compares its foreign open amount with its
      // (foreign) billed total.
      const openInDocCurrency = Money.of(a.foreignOpenBalance ?? a.openBalance);
      const status = overdue ? 'overdue' : openInDocCurrency.lessThan(billed) ? 'partial' : 'open';
      rows.push({
        bucket: overdue ? 'overdue' : 'unpaid', type: i.sc ? 'statement_charge' : 'invoice', id: i.id,
        customerId: a.entityId, customerName: '', number: docRef(i.ref, i.num), date: iso(i.date)!, dueDate: iso(due),
        amount: toAmountString(i.total), openBalance: toAmountString(a.openBalance), status,
        daysOverdue: overdue ? daysOverdue : null,
      });
    }
  }

  // --- Paid in the last 30 days ---
  // The 30 days up to and including asOf (nothing received after asOf counts).
  const since = new Date(today.getTime() - 30 * DAY_MS);
  const until = new Date(today.getTime() + DAY_MS);
  const payConds = [
    eq(paymentsReceived.companyId, ctx.companyId),
    isNull(paymentsReceived.voidedAt),
    // A check that bounced after the day had still been received on it.
    or(isNull(paymentsReceived.bouncedAt), gt(paymentsReceived.bouncedAt, cutoff))!,
    gte(paymentsReceived.date, since),
    lt(paymentsReceived.date, until),
  ];
  if (custFilter) payConds.push(eq(paymentsReceived.customerId, custFilter));
  for (const p of await ctx.db
    .select({ id: paymentsReceived.id, customerId: paymentsReceived.customerId, ref: paymentsReceived.reference, date: paymentsReceived.date, amount: paymentsReceived.amount, method: paymentsReceived.method, rate: paymentsReceived.exchangeRate })
    .from(paymentsReceived)
    .where(and(...payConds))) {
    if (!Money.of(p.amount).greaterThan(0)) continue;
    // Like invoice rows: amount in the payment's currency, openBalance (summed into the bar) in home.
    const home = p.rate && !Money.eq(Money.of(p.rate), 1) ? Money.round2(Money.of(p.amount).times(Money.of(p.rate))) : Money.of(p.amount);
    rows.push({
      bucket: 'paid', type: 'payment', id: p.id, customerId: p.customerId, customerName: '', number: p.ref,
      date: iso(p.date)!, dueDate: null, amount: toAmountString(p.amount), openBalance: toAmountString(home),
      status: p.method, daysOverdue: null,
    });
  }
  const srConds = [eq(salesReceipts.companyId, ctx.companyId), ne(salesReceipts.status, 'void'), gte(salesReceipts.date, since), lt(salesReceipts.date, until)];
  if (custFilter) srConds.push(eq(salesReceipts.customerId, custFilter));
  for (const r of await ctx.db
    .select({ id: salesReceipts.id, customerId: salesReceipts.customerId, num: salesReceipts.receiptNumber, ref: salesReceipts.refNumber, date: salesReceipts.date, total: salesReceipts.total, method: salesReceipts.method })
    .from(salesReceipts)
    .where(and(...srConds))) {
    rows.push({
      bucket: 'paid', type: 'sales_receipt', id: r.id, customerId: r.customerId, customerName: '', number: docRef(r.ref, r.num),
      date: iso(r.date)!, dueDate: null, amount: toAmountString(r.total), openBalance: toAmountString(r.total),
      status: r.method, daysOverdue: null,
    });
  }

  // Customer names.
  const ids = [...new Set(rows.map((r) => r.customerId).filter(Boolean) as string[])];
  if (ids.length > 0) {
    const custs = await ctx.db
      .select({ id: customers.id, name: customers.displayName })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), inArray(customers.id, ids)));
    const byId = new Map(custs.map((c) => [c.id, c.name]));
    for (const r of rows) r.customerName = r.customerId ? (byId.get(r.customerId) ?? 'Customer') : 'Walk-in customer';
  } else {
    for (const r of rows) r.customerName = 'Walk-in customer';
  }

  const totals = {} as IncomeTracker['totals'];
  for (const b of ['unbilled', 'unpaid', 'overdue', 'paid'] as const) {
    const inB = rows.filter((r) => r.bucket === b);
    totals[b] = {
      amount: toAmountString(inB.reduce((s, r) => s.plus(Money.of(r.openBalance)), Money.zero())),
      count: inB.length,
    };
  }
  rows.sort((a, b) => b.date.localeCompare(a.date));
  return { asOf: iso(today)!, totals, rows };
}

/**
 * Sales-order line quantities pulled onto (non-void) invoices dated AFTER `cutoff`, per line.
 * salesOrders.convertToInvoice records each conversion's invoice and per-line quantities in the
 * audit trail (`invoiceId`, `invoicedQuantities`), which is the only dated link from an order
 * line to the invoice that billed it.
 */
async function salesOrderQtyInvoicedAfter(
  ctx: ServiceContext,
  orderIds: string[],
  cutoff: Date,
): Promise<Map<string, ReturnType<typeof Money.zero>>> {
  const out = new Map<string, ReturnType<typeof Money.zero>>();
  if (orderIds.length === 0) return out;
  const logs = await ctx.db
    .select({ newValues: auditLogs.newValues })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.companyId, ctx.companyId),
        eq(auditLogs.entityType, 'sales_order'),
        inArray(auditLogs.entityId, orderIds),
        sql`${auditLogs.newValues} ->> 'invoiceId' IS NOT NULL`,
      ),
    );
  const conv: Array<{ invoiceId: string; lines: Array<{ lineId: string; quantity: string }> }> = [];
  for (const l of logs) {
    const v = (l.newValues ?? {}) as { invoiceId?: unknown; invoicedQuantities?: unknown };
    if (typeof v.invoiceId !== 'string' || !Array.isArray(v.invoicedQuantities)) continue;
    const lines = (v.invoicedQuantities as Array<{ lineId?: unknown; quantity?: unknown }>)
      .filter((q) => typeof q.lineId === 'string' && q.quantity !== undefined)
      .map((q) => ({ lineId: q.lineId as string, quantity: String(q.quantity) }));
    conv.push({ invoiceId: v.invoiceId, lines });
  }
  if (conv.length === 0) return out;
  const later = new Set(
    (
      await ctx.db
        .select({ id: invoices.id })
        .from(invoices)
        .where(
          and(
            eq(invoices.companyId, ctx.companyId),
            inArray(invoices.id, [...new Set(conv.map((c) => c.invoiceId))]),
            gt(invoices.date, cutoff),
            ne(invoices.status, 'void'),
          ),
        )
    ).map((r) => r.id),
  );
  for (const c of conv) {
    if (!later.has(c.invoiceId)) continue;
    for (const q of c.lines) out.set(q.lineId, (out.get(q.lineId) ?? Money.zero()).plus(Money.of(q.quantity)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Income Tracker batch actions
// ---------------------------------------------------------------------------

export type TrackerAction = 'email' | 'queue_print' | 'queue_email' | 'convert';

export interface TrackerActionResult {
  done: Array<{ type: string; id: string; detail?: string }>;
  failed: Array<{ type: string; id: string; error: string }>;
}

const FORM_OF: Record<string, SalesFormKind | undefined> = {
  invoice: 'invoice',
  statement_charge: 'invoice',
  estimate: 'estimate',
  sales_order: 'sales_order',
  sales_receipt: 'sales_receipt',
};

/** Unbilled time / cost rows (billed through billables.createInvoiceWithBillables). */
const BILLABLE_TYPES = new Set(['time', 'cost']);

/**
 * "Turn into invoices" on unbilled time & cost rows: one invoice per customer, dated today on the
 * company's calendar, carrying the picked rows (time at its billing rate, costs at cost plus the
 * default markup) — the same invoice the invoice form's Time/Costs list makes. Due date follows the
 * customer's terms. A customer that cannot be invoiced (credit limit, closed period...) is reported
 * for its rows; the others still bill.
 */
async function invoiceBillables(
  ctx: ServiceContext,
  rows: Array<{ type: string; id: string }>,
  result: TrackerActionResult,
  opts?: { overrideCreditLimit?: boolean },
) {
  const live = await unbilledBillables(ctx);
  const timeBy = new Map(live.time.map((t) => [t.id, t]));
  const costBy = new Map(live.costs.map((c) => [c.id, c]));
  const byCustomer = new Map<string, { rows: Array<{ type: string; id: string }>; sel: Required<Pick<BillableSelection, 'billLineIds' | 'expenseLineIds' | 'timeEntryIds'>> }>();
  for (const r of rows) {
    const t = r.type === 'time' ? timeBy.get(r.id) : undefined;
    const c = r.type === 'cost' ? costBy.get(r.id) : undefined;
    const customerId = t?.customerId ?? c?.customerId;
    if (!customerId) {
      result.failed.push({ ...r, error: 'Already billed (or no longer billable).' });
      continue;
    }
    const g = byCustomer.get(customerId) ?? { rows: [], sel: { billLineIds: [], expenseLineIds: [], timeEntryIds: [] } };
    g.rows.push(r);
    if (t) g.sel.timeEntryIds.push(t.id);
    else if (c?.source === 'bill') g.sel.billLineIds.push(c.id);
    else if (c) g.sel.expenseLineIds.push(c.id);
    byCustomer.set(customerId, g);
  }
  const date = byCustomer.size ? await companyToday(ctx) : null;
  for (const [customerId, g] of byCustomer) {
    try {
      const terms = await customerTerms(ctx, customerId);
      const inv = await createInvoiceWithBillables(
        ctx,
        { customerId, date: date!, terms: terms ? termsLabel(terms) : null, lines: [], overrideCreditLimit: opts?.overrideCreditLimit },
        g.sel,
      );
      for (const r of g.rows) result.done.push({ ...r, detail: `Invoice #${docRef(inv.refNumber, inv.invoiceNumber)}` });
    } catch (err) {
      if (!(err instanceof ServiceError) || err.code === 'FORBIDDEN') throw err;
      for (const r of g.rows) result.failed.push({ ...r, error: err.message });
    }
  }
}

/**
 * Run a batch action on Income Tracker rows. Each row is handled on its own (one failure is
 * reported, the rest still run). 'convert' turns estimates / sales orders into invoices; a row
 * sent with its `version` is converted only if the record is still as the list showed it (the
 * same record-lock check as Turn into invoice on the form), else that row fails and says who
 * changed it.
 */
export async function runTrackerAction(
  ctx: ServiceContext,
  action: TrackerAction,
  items: TrackerActionItem[],
  opts?: { overrideCreditLimit?: boolean },
): Promise<TrackerActionResult> {
  if (items.length === 0) throw validation('Select at least one row.');
  const result: TrackerActionResult = { done: [], failed: [] };
  if (action === 'convert' && items.some((i) => BILLABLE_TYPES.has(i.type))) {
    // Unbilled time & costs: one invoice per customer with the picked rows (C9).
    const billables = items.filter((i) => BILLABLE_TYPES.has(i.type)).map(({ type, id }) => ({ type, id }));
    await invoiceBillables(ctx, billables, result, opts);
    items = items.filter((i) => !BILLABLE_TYPES.has(i.type));
    if (items.length === 0) return result;
  }
  if (action === 'email') {
    const forms = items.filter((i) => FORM_OF[i.type]).map((i) => ({ kind: FORM_OF[i.type]!, id: i.id }));
    for (const i of items) if (!FORM_OF[i.type]) result.failed.push({ type: i.type, id: i.id, error: 'This kind of row cannot be emailed.' });
    // Picked here, not from the Send Forms queue: no "waiting to be emailed" claim.
    const r = await sendQueuedEmails(ctx, forms, { queued: false });
    for (const s of r.sent) result.done.push({ type: s.kind, id: s.id, detail: `Emailed to ${s.to}` });
    for (const f of r.failed) result.failed.push({ type: f.kind, id: f.id, error: f.error });
    return result;
  }
  for (const { version, ...it } of items) {
    try {
      if (action === 'queue_print' || action === 'queue_email') {
        const kind = FORM_OF[it.type];
        if (!kind) throw validation('This kind of row has no printable form.');
        await setSendFlags(ctx, kind, it.id, action === 'queue_print' ? { toBePrinted: true } : { toBeEmailed: true });
        result.done.push({ ...it });
      } else if (action === 'convert') {
        // A stale list must not convert an estimate / sales order another user just changed.
        if (it.type === 'estimate') {
          const inv = await withVersionCheck(ctx, 'estimate', it.id, version, (c) =>
            convertEstimate(c, it.id, { overrideCreditLimit: opts?.overrideCreditLimit }),
          );
          result.done.push({ ...it, detail: `Invoice #${docRef(inv.refNumber, inv.invoiceNumber)}` });
        } else if (it.type === 'sales_order') {
          const inv = await withVersionCheck(ctx, 'sales_order', it.id, version, (c) =>
            convertSalesOrder(c, it.id, { overrideCreditLimit: opts?.overrideCreditLimit }),
          );
          result.done.push({ ...it, detail: `Invoice #${docRef(inv.refNumber, inv.invoiceNumber)}` });
        } else {
          throw validation('Only estimates, sales orders and unbilled time & costs can be turned into invoices.');
        }
      } else {
        throw validation(`Unknown action "${String(action)}".`);
      }
    } catch (err) {
      if (err instanceof ServiceError && err.code === 'FORBIDDEN') throw err;
      if (!(err instanceof ServiceError)) throw err;
      result.failed.push({ ...it, error: err.message });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Collections Center
// ---------------------------------------------------------------------------

export interface CollectionsInvoice {
  id: string;
  number: number;
  date: string;
  dueDate: string;
  balanceDue: string;
  /** > 0 overdue by N days; <= 0 due in |N| days. */
  daysPastDue: number;
  isStatementCharge: boolean;
}

export interface CollectionsCustomer {
  customerId: string;
  customerName: string;
  email: string | null;
  phone: string | null;
  totalDue: string;
  invoices: CollectionsInvoice[];
  lastNote: { note: string; createdAt: string; followUpDate: string | null } | null;
  /** C9: the latest recorded contact (call, email, letter...) — "last contacted". */
  lastContact: { at: string; method: string; note: string } | null;
  nextFollowUp: string | null;
}

export interface CollectionsCenter {
  asOf: string;
  almostDueDays: number;
  overdue: CollectionsCustomer[];
  almostDue: CollectionsCustomer[];
}

export async function collectionsCenter(
  ctx: ServiceContext,
  opts?: { asOf?: Date; almostDueDays?: number },
): Promise<CollectionsCenter> {
  const today = startOfDay(opts?.asOf ?? (await companyToday(ctx)));
  const almostDueDays = Math.max(1, Math.min(90, opts?.almostDueDays ?? 7));
  const inv = await ctx.db
    .select({
      id: invoices.id, customerId: invoices.customerId, num: invoices.invoiceNumber, ref: invoices.refNumber, date: invoices.date,
      due: invoices.dueDate, bal: invoices.balanceDue, sc: invoices.isStatementCharge,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, ctx.companyId),
        inArray(invoices.status, ['open', 'partial', 'overdue']),
        sql`CAST(${invoices.balanceDue} AS NUMERIC) > 0`,
      ),
    )
    .orderBy(asc(invoices.dueDate));

  const overdue = new Map<string, CollectionsInvoice[]>();
  const almost = new Map<string, CollectionsInvoice[]>();
  for (const i of inv) {
    const due = startOfDay(i.due ?? i.date);
    const days = Math.floor((today.getTime() - due.getTime()) / DAY_MS);
    const row: CollectionsInvoice = {
      id: i.id, number: i.num, date: iso(i.date)!, dueDate: iso(due)!, balanceDue: toAmountString(i.bal),
      daysPastDue: days, isStatementCharge: i.sc,
    };
    if (days > 0) overdue.set(i.customerId, [...(overdue.get(i.customerId) ?? []), row]);
    else if (-days <= almostDueDays) almost.set(i.customerId, [...(almost.get(i.customerId) ?? []), row]);
  }
  const ids = [...new Set([...overdue.keys(), ...almost.keys()])];
  const custs = ids.length
    ? await ctx.db
        .select({ id: customers.id, name: customers.displayName, email: customers.email, phone: customers.phone })
        .from(customers)
        .where(and(eq(customers.companyId, ctx.companyId), inArray(customers.id, ids)))
    : [];
  const custBy = new Map(custs.map((c) => [c.id, c]));
  const notes = ids.length
    ? await ctx.db
        .select()
        .from(collectionNotes)
        .where(and(eq(collectionNotes.companyId, ctx.companyId), inArray(collectionNotes.customerId, ids)))
        .orderBy(desc(collectionNotes.createdAt))
    : [];

  const build = (m: Map<string, CollectionsInvoice[]>): CollectionsCustomer[] =>
    [...m.entries()]
      .map(([cid, list]) => {
        const c = custBy.get(cid);
        const mine = notes.filter((n) => n.customerId === cid);
        const open = mine.filter((n) => !n.done && n.followUpDate).map((n) => n.followUpDate!.getTime());
        const contact = mine.find((n) => n.contactMethod);
        return {
          customerId: cid,
          customerName: c?.name ?? 'Customer',
          email: c?.email ?? null,
          phone: c?.phone ?? null,
          totalDue: toAmountString(list.reduce((s, i) => s.plus(Money.of(i.balanceDue)), Money.zero())),
          invoices: list,
          lastNote: mine[0]
            ? { note: mine[0].note, createdAt: mine[0].createdAt.toISOString(), followUpDate: iso(mine[0].followUpDate) }
            : null,
          lastContact: contact
            ? { at: contact.createdAt.toISOString(), method: contact.contactMethod!, note: contact.note }
            : null,
          nextFollowUp: open.length ? iso(new Date(Math.min(...open))) : null,
        };
      })
      .sort((a, b) => Number(b.totalDue) - Number(a.totalDue));

  return { asOf: iso(today)!, almostDueDays, overdue: build(overdue), almostDue: build(almost) };
}

export interface CollectionNoteInput {
  customerId: string;
  invoiceId?: string | null;
  note: string;
  followUpDate?: Date | null;
}

export async function listCollectionNotes(ctx: ServiceContext, customerId: string) {
  return ctx.db
    .select()
    .from(collectionNotes)
    .where(and(eq(collectionNotes.companyId, ctx.companyId), eq(collectionNotes.customerId, customerId)))
    .orderBy(desc(collectionNotes.createdAt));
}

export async function addCollectionNote(ctx: ServiceContext, input: CollectionNoteInput) {
  const text = input.note?.trim();
  if (!text) throw validation('Type a note first.');
  if (text.length > 4000) throw validation('Notes are limited to 4,000 characters.');
  const [cust] = await ctx.db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, input.customerId)));
  if (!cust) throw notFound('Customer');
  if (input.invoiceId) {
    const [i] = await ctx.db
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, ctx.companyId), eq(invoices.id, input.invoiceId), eq(invoices.customerId, input.customerId)));
    if (!i) throw notFound('Invoice');
  }
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(collectionNotes)
      .values({
        companyId: tx.companyId,
        customerId: input.customerId,
        invoiceId: input.invoiceId ?? null,
        note: text,
        followUpDate: input.followUpDate ?? null,
        createdBy: tx.userId,
      })
      .returning();
    await writeAudit(tx, { action: 'create', entityType: 'collection_note', entityId: row.id, newValues: row });
    return row;
  });
}

export async function setCollectionNoteDone(ctx: ServiceContext, id: string, done: boolean) {
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .update(collectionNotes)
      .set({ done })
      .where(and(eq(collectionNotes.companyId, tx.companyId), eq(collectionNotes.id, id)))
      .returning();
    if (!row) throw notFound('Collection note');
    await writeAudit(tx, { action: 'update', entityType: 'collection_note', entityId: id, newValues: { done } });
    return row;
  });
}
