/**
 * Undo for everything (ux/undo).
 *
 * After a save (create / update), void or delete of a transaction or list record the UI shows a
 * toast with an "Undo" button for 30 seconds. This service is the server side of it:
 *
 *   1. prepareUndo — called BEFORE an update / void / delete: snapshots the record as it is now
 *      (read through the record's own get service) into an `undo_actions` row (status 'pending').
 *   2. commitUndo  — called AFTER the save succeeded: confirms from the audit trail that THIS user
 *      really made that change (after the snapshot was taken), records the record's version right
 *      after the change and arms the token for UNDO_WINDOW_MS. Creates need no prepare step.
 *   3. performUndo — applies the inverse THROUGH THE EXISTING SERVICES, so every ledger guard,
 *      closing-date / fiscal-period rule, reconciliation guard and audit-trail entry applies:
 *        create -> void the transaction (none of these can be deleted) / make the list record
 *                  inactive (the app's "delete"); estimates are marked Rejected, POs voided,
 *                  expense reports (drafts, nothing posted) deleted
 *        update -> the update service is called again with the snapshot taken before the change
 *        delete -> list records are made active again (their data never left)
 *        void   -> a voided posting can't be un-voided safely (its entry is reversed and stock /
 *                  applications were unwound), so the document is re-entered as a NEW copy from
 *                  the pre-void snapshot, keeping its number where the numbering rules allow,
 *                  and the message says so. A voided purchase order (no posting) is simply
 *                  reopened. A deleted or voided expense report is entered again as a new
 *                  report and taken back to its status (reimbursed again, if it was).
 *      An undo is refused with a plain message when: the token belongs to another user or
 *      company, it was already used, the 30 seconds have passed, or the record changed since
 *      the action (record-locking version moved).
 *      No undo is armed at all (commitUndo refuses, so no toast) when the inverse could not
 *      put the books back exactly: a void that released sales-order / purchase-order
 *      quantities, billed time & costs, item-receipt billing or billed retainage (a copy would
 *      not be linked again); a Pay Bills save that also applied vendor credits; a Receive
 *      Payments save that also used earlier payments; a payment edit that took it out of its
 *      deposit; a create whose response carried no new record id; a list record deleted for
 *      good rather than made inactive (an account that was never used).
 *
 * The token claim, the stale check and the inverse run in ONE database transaction: a failed
 * inverse (closing date, reconciliation, ...) leaves the token usable, so the user can retry
 * with the closing-date password; two clicks can never undo twice.
 */
import { and, desc, eq, gte, inArray, isNotNull, lt, ne, sql } from 'drizzle-orm';
import { voidJournalEntry } from './posting';
import {
  accounts,
  auditLogs,
  billLines,
  billPayments,
  bills,
  creditMemos,
  customers,
  deposits,
  estimates,
  expenseLines,
  expenseReports,
  expenses,
  invoiceLines,
  invoices,
  itemReceiptBillLines,
  items,
  journalEntries,
  journalEntryLines,
  mileageLogs,
  paymentsReceived,
  purchaseOrders,
  salesReceipts,
  timeEntries,
  transfers,
  undoActions,
  users,
  vendorCredits,
  vendors,
} from '@/lib/db/schema';
import { retainageAccountIdOf } from './retainageAccount';
import { hasOpenItemOffset, openItemTagOf } from './openItemsOffset';
import { apiActivityFor, apiRuleFor } from '@/lib/permissions/routes';
import { assertRule } from '@/lib/permissions/enforce';
import { assertAccountantCopyAllowsPath } from './accountantCopy/routeGate';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { versionField, type VersionedEntity } from './concurrency';
import { createInvoice, getInvoice, updateInvoice, voidInvoice, type CreateInvoiceInput } from './invoices';
import { createBill, getBill, updateBill, voidBill, type CreateBillInput } from './bills';
import { createExpense, getExpense, updateExpense, voidExpense, type CreateExpenseInput } from './expenses';
import {
  CASHBACK_LINE_PREFIX,
  INVOICE_PAYMENT_LINE_PREFIX,
  RECEIPT_LINE_PREFIX,
  createDeposit,
  getDeposit,
  updateDeposit,
  voidDeposit,
  type CreateDepositInput,
} from './deposits';
import { getPayment, receivePayment, updatePayment, voidPayment, type ReceivePaymentInput } from './payments';
import {
  getBillPayment,
  payBills,
  updateBillPayment,
  voidBillPayment,
  type PayBillsInput,
} from './billPayments';
import { createManualEntry, getEntry, updateEntry, voidEntry, type UpdateEntryInput } from './journal';
import {
  createEstimate,
  getEstimate,
  updateEstimate,
  updateEstimateStatus,
  type CreateEstimateInput,
  type EstimateStatus,
} from './estimates';
import {
  createSalesReceipt,
  getSalesReceipt,
  updateSalesReceipt,
  voidSalesReceipt,
  type CreateSalesReceiptInput,
} from './salesReceipts';
import {
  createCreditMemo,
  getCreditMemo,
  updateCreditMemo,
  voidCreditMemo,
  type CreateCreditMemoInput,
} from './creditMemos';
import {
  createPurchaseOrder,
  getPurchaseOrder,
  updatePurchaseOrder,
  updateStatus as updatePurchaseOrderStatus,
  type UpdatePurchaseOrderInput,
} from './purchaseOrders';
import { createTransfer, getTransfer, updateTransfer, voidTransfer, type CreateTransferInput } from './transfers';
import {
  createVendorCredit,
  getVendorCredit,
  updateVendorCredit,
  voidVendorCredit,
  type CreateVendorCreditInput,
} from './vendorCredits';
import { deactivateCustomer, getCustomer, reactivateCustomer, updateCustomer, type UpdateCustomerInput } from './customers';
import { deactivateVendor, loadVendorUnmasked, reactivateVendor, updateVendor, type UpdateVendorInput } from './vendors';
import { deactivateItem, getItem, updateItem, type UpdateItemInput } from './items';
import {
  approveAndReimburse,
  createReport,
  deleteReport,
  getReport,
  rejectReport,
  submitReport,
  updateReport,
  type CreateReportInput,
} from './expenseReports';
import { setReorderPoint } from './inventory';
import { deactivateAccount, getAccount, updateAccount } from './accounts';
import { undoReclassifyBatchInTx } from './accountant/reclassify';
import { qbAccountTypeOf } from '@/lib/accountTypes';
import { formatCurrency, Money } from '@/lib/money';
import { discountPercentOf } from '@/lib/invoiceLineMath';

/** How long an undo stays available after the action (the toast shows the same countdown). */
export const UNDO_WINDOW_MS = 30_000;
/** Pending / used tokens older than this are pruned whenever a new one is made. */
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
/** A create is matched to its audit-trail row only if that row is this recent. */
const CREATE_MATCH_MS = 20_000;

export type UndoKind = 'create' | 'update' | 'void' | 'delete';
export const UNDO_KINDS: readonly UndoKind[] = ['create', 'update', 'void', 'delete'];

type Snap = Record<string, unknown>;

/** What an inverse did, in plain language. */
export interface UndoOutcome {
  message: string;
  /** Id of a record the undo created (a re-entered copy of a voided document). */
  newId?: string;
  /** True when a voided document was re-entered as a new copy instead of being restored. */
  copy?: boolean;
}

interface Adapter {
  entity: VersionedEntity;
  /** API resource segment: /api/<resource>/<id>. */
  resource: string;
  /** Plain-language noun, e.g. "invoice". */
  noun: string;
  /** List record (customers, vendors, items, accounts) rather than a transaction. */
  list: boolean;
  snapshot(ctx: ServiceContext, id: string): Promise<Snap>;
  /** Short name of the record for messages, e.g. 'invoice INV-1001'. */
  describe(snap: Snap): string;
  undoCreate(ctx: ServiceContext, id: string, snap: Snap): Promise<UndoOutcome>;
  restore(ctx: ServiceContext, id: string, before: Snap, now: Snap): Promise<UndoOutcome>;
  /** Inverse of a void (transactions) — re-enter a copy or reopen. */
  undoVoid?(ctx: ServiceContext, id: string, before: Snap): Promise<UndoOutcome>;
  /** Inverse of a delete (list records are made inactive; this makes them active again). */
  undoDelete?(ctx: ServiceContext, id: string, before: Snap): Promise<UndoOutcome>;
  /**
   * Links a void releases that a re-entered copy can't carry (sales-order / purchase-order
   * quantities, billed time & costs, item-receipt billing, billed retainage). Read BEFORE the
   * void (prepareUndo, while the links still exist); a void that released any of them is not
   * undoable — the copy would leave the order open / the costs unbilled (double billing).
   */
  voidLinks?(ctx: ServiceContext, id: string): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Snapshot helpers (snapshots are stored as JSON: dates are ISO strings, decimals strings)
// ---------------------------------------------------------------------------

function toJson(v: unknown): Snap {
  return JSON.parse(JSON.stringify(v ?? {}, (_k, x) => (typeof x === 'bigint' ? x.toString() : x))) as Snap;
}
const str = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const reqStr = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const date = (v: unknown): Date | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = new Date(v as string);
  return isNaN(d.getTime()) ? null : d;
};
const reqDate = (v: unknown): Date => date(v) ?? new Date(NaN);
const bool = (v: unknown): boolean => v === true;
const arr = (v: unknown): Snap[] => (Array.isArray(v) ? (v as Snap[]) : []);
const num = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
const isZero = (v: unknown) => {
  try {
    return Money.of((v as string) ?? 0).isZero();
  } catch {
    return true;
  }
};
const money = (v: unknown) => {
  try {
    return formatCurrency(Money.of((v as string) ?? 0));
  } catch {
    return String(v ?? '');
  }
};
function idOf(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  if (typeof r.id === 'string') return r.id;
  for (const v of Object.values(r)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Snap).id === 'string') return (v as Snap).id as string;
  }
  return undefined;
}

/** Inventory site / bin / serial / lot detail carried on stock lines. */
function invDetail(l: Snap) {
  return {
    ...(l.siteId ? { siteId: str(l.siteId) } : {}),
    ...(l.binId ? { binId: str(l.binId) } : {}),
    ...(Array.isArray(l.serialNumbers) && l.serialNumbers.length ? { serialNumbers: l.serialNumbers as string[] } : {}),
    ...(l.lotNumber ? { lotNumber: str(l.lotNumber) } : {}),
    ...(l.lotExpiration ? { lotExpiration: date(l.lotExpiration) } : {}),
  };
}

const docNo = (snap: Snap, ...keys: string[]) => {
  for (const k of keys) if (snap[k] !== null && snap[k] !== undefined && snap[k] !== '') return String(snap[k]);
  return '';
};
const named = (noun: string, no: string) => (no ? `${noun} ${no}` : noun);

/** "Voided X can't be un-voided ..." — the honest message for a re-entered copy. */
function copyMessage(noun: string, before: Snap, created: Snap | null, numberKeys: string[]): string {
  const oldNo = docNo(before, ...numberKeys);
  const newNo = created ? docNo(created, ...numberKeys) : '';
  const same = oldNo && newNo && oldNo === newNo;
  return (
    `A voided ${noun} can't be un-voided, so Undo re-entered it as a new ${noun}` +
    (newNo ? ` (${same ? `same number, ${newNo}` : `number ${newNo}`})` : '') +
    ` with the same details. The voided ${noun}${oldNo ? ` ${oldNo}` : ''} stays in your records marked VOID.`
  );
}

/**
 * Undo of a New Customer / New Vendor saved with an Opening Balance (salesar): void the opening
 * invoice / credit memo (customer) or bill / vendor credit (vendor) the save posted, so A/R or A/P
 * goes back with the name. Returns how many were voided.
 */
async function voidOpeningBalanceDocs(ctx: ServiceContext, side: 'customer' | 'vendor', id: string): Promise<number> {
  const MEMO = 'Opening Balance';
  let n = 0;
  if (side === 'customer') {
    const invs = await ctx.db
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(eq(invoices.companyId, ctx.companyId), eq(invoices.customerId, id), eq(invoices.memo, MEMO), ne(invoices.status, 'void')));
    for (const r of invs) {
      await voidInvoice(ctx, r.id);
      n++;
    }
    const cms = await ctx.db
      .select({ id: creditMemos.id })
      .from(creditMemos)
      .where(and(eq(creditMemos.companyId, ctx.companyId), eq(creditMemos.customerId, id), eq(creditMemos.memo, MEMO), ne(creditMemos.status, 'void')));
    for (const r of cms) {
      await voidCreditMemo(ctx, r.id);
      n++;
    }
  } else {
    const bs = await ctx.db
      .select({ id: bills.id })
      .from(bills)
      .where(and(eq(bills.companyId, ctx.companyId), eq(bills.vendorId, id), eq(bills.memo, MEMO), ne(bills.status, 'void')));
    for (const r of bs) {
      await voidBill(ctx, r.id);
      n++;
    }
    const vcs = await ctx.db
      .select({ id: vendorCredits.id })
      .from(vendorCredits)
      .where(and(eq(vendorCredits.companyId, ctx.companyId), eq(vendorCredits.vendorId, id), eq(vendorCredits.memo, MEMO), ne(vendorCredits.status, 'void')));
    for (const r of vcs) {
      await voidVendorCredit(ctx, r.id);
      n++;
    }
  }
  return n;
}
const openingNote = (n: number) => (n ? ' Its opening balance was voided.' : '');

// ---------------------------------------------------------------------------
// Snapshot -> service input mappers
// ---------------------------------------------------------------------------

/**
 * An invoice row always stores its header discount in DOLLARS, also when it was entered as a
 * percent (discountType only remembers how). Handing the stored figure back as a percent would
 * take $20.00 off a $200.00 invoice as 20%. So: the percent that gives back exactly the stored
 * dollars when there is one, otherwise the dollars themselves.
 */
function invoiceDiscount(s: Snap): Pick<CreateInvoiceInput, 'discount' | 'discountType'> {
  if (str(s.discountType) === 'percent') {
    const percent = discountPercentOf(s.subtotal, s.discount);
    if (percent) return { discount: percent, discountType: 'percent' };
  }
  return { discount: num(s.discount), discountType: 'amount' };
}

function invoiceInput(s: Snap): CreateInvoiceInput {
  return {
    refNumber: str(s.refNumber),
    allowDuplicateNumber: true,
    customerId: reqStr(s.customerId),
    date: reqDate(s.date),
    dueDate: date(s.dueDate),
    terms: str(s.terms),
    lines: arr(s.lines).map((l) => ({
      itemId: str(l.itemId),
      accountId: str(l.accountId),
      description: str(l.description),
      quantity: reqStr(l.quantity ?? '1'),
      rate: num(l.rate),
      taxable: l.taxable !== false,
      // The line's Sales Tax Code (B9): without it the code is re-derived from the item, so a
      // stated "Tax" on a "Non" item would lose its tax.
      salesTaxCodeId: str(l.salesTaxCodeId),
      taxRateId: str(l.taxRateId),
      classId: str(l.classId),
      jobId: str(l.jobId),
      serviceDate: date(l.serviceDate),
      estimateLineId: str(l.estimateLineId),
      ...(l.estimateLineId && l.amount != null ? { amount: String(l.amount) } : {}),
      // The billable cost / time the line billed: undoing an edit that removed it bills it again.
      ...(l.billableSource !== undefined ? { billableSource: (l.billableSource as CreateInvoiceInput['lines'][number]['billableSource']) ?? null } : {}),
      ...invDetail(l),
    })),
    taxRateId: str(s.taxRateId),
    classId: str(s.classId),
    jobId: str(s.jobId),
    salesRepId: str(s.salesRepId),
    ...invoiceDiscount(s),
    retainagePercent: num(s.retainagePercent),
    memo: str(s.memo),
    currency: str(s.currency),
    exchangeRate: num(s.exchangeRate),
    ...(s.status === 'draft' ? { status: 'draft' as const } : {}),
    customFields: (s.customFields as Record<string, string> | null) ?? null,
    shipDate: date(s.shipDate),
    shipVia: str(s.shipVia),
    fob: str(s.fob),
    trackingNumber: str(s.trackingNumber),
    shipTo: (s.shipTo as Record<string, string> | null) ?? null,
    poNumber: str(s.poNumber),
    toBePrinted: bool(s.toBePrinted),
    toBeEmailed: bool(s.toBeEmailed),
    customerMessageId: str(s.customerMessageId),
    // The user already accepted these warnings when the invoice was first saved.
    overrideCreditLimit: true,
    allowOverBilling: true,
    isStatementCharge: bool(s.isStatementCharge),
  };
}

function billInput(s: Snap): CreateBillInput {
  return {
    vendorId: reqStr(s.vendorId),
    billNumber: str(s.billNumber),
    date: reqDate(s.date),
    dueDate: date(s.dueDate),
    terms: str(s.terms),
    memo: str(s.memo),
    classId: str(s.classId),
    currency: str(s.currency),
    exchangeRate: num(s.exchangeRate),
    checkDuplicateNumber: false,
    lines: arr(s.lines).map((l) => ({
      accountId: str(l.accountId),
      itemId: str(l.itemId),
      description: str(l.description),
      quantity: num(l.quantity),
      amount: num(l.amount),
      classId: str(l.classId),
      customerId: str(l.customerId),
      jobId: str(l.jobId),
      ...invDetail(l),
    })),
  };
}

function expenseInput(s: Snap): CreateExpenseInput {
  return {
    vendorId: str(s.vendorId),
    // B3: a payee from the Other Names list (payeeName alone would save it as free text).
    otherNameId: str(s.otherNameId),
    payeeName: str(s.payeeName),
    // A credit-card credit is stored with a negative total and positive lines (the form sends
    // isRefund: true); without the flag it would be re-posted as a charge.
    isRefund: (() => {
      try {
        return Money.of(String(s.total ?? 0)).isNegative();
      } catch {
        return false;
      }
    })(),
    date: reqDate(s.date),
    method: (str(s.method) ?? 'check') as CreateExpenseInput['method'],
    reference: str(s.reference),
    paymentAccountId: reqStr(s.paymentAccountId),
    memo: str(s.memo),
    toPrint: bool(s.toPrint),
    currency: str(s.currency),
    exchangeRate: num(s.exchangeRate),
    checkDuplicateNumber: false,
    lines: arr(s.lines).map((l) => ({
      accountId: str(l.accountId),
      itemId: str(l.itemId),
      quantity: num(l.quantity),
      unitCost: num(l.unitCost),
      description: str(l.description),
      amount: num(l.amount),
      classId: str(l.classId),
      customerId: str(l.customerId),
      jobId: str(l.jobId),
      ...invDetail(l),
    })),
  };
}

function depositInput(s: Snap): CreateDepositInput {
  const paymentIds: string[] = [];
  const salesReceiptIds: string[] = [];
  const invoicePaymentIds: string[] = [];
  const extraLines: NonNullable<CreateDepositInput['extraLines']> = [];
  let cashBack: CreateDepositInput['cashBack'] = null;
  for (const l of arr(s.lines)) {
    const desc = str(l.description) ?? '';
    if (l.paymentId) paymentIds.push(String(l.paymentId));
    else if (desc.startsWith(RECEIPT_LINE_PREFIX)) {
      salesReceiptIds.push(desc.slice(RECEIPT_LINE_PREFIX.length).trim());
    } else if (desc.startsWith(INVOICE_PAYMENT_LINE_PREFIX)) {
      invoicePaymentIds.push(desc.slice(INVOICE_PAYMENT_LINE_PREFIX.length).trim());
    } else if (desc.startsWith(CASHBACK_LINE_PREFIX)) {
      cashBack = { accountId: desc.slice(CASHBACK_LINE_PREFIX.length).trim(), amount: Money.of(String(l.amount)).negated().toFixed(2) };
    } else if (l.accountId) {
      extraLines.push({ accountId: String(l.accountId), amount: String(l.amount), description: str(l.description) });
    } else {
      // A line from an older version with no account: re-entering without it would change the
      // deposit total, so refuse (as removePaymentFromDeposit does) instead of dropping it.
      throw new ServiceError(
        'CONFLICT',
        'Can’t undo: this deposit has a line from an older version that can’t be re-entered automatically. Open the deposit to change it by hand.',
      );
    }
  }
  return {
    depositAccountId: reqStr(s.depositAccountId),
    date: reqDate(s.date),
    paymentIds,
    salesReceiptIds,
    invoicePaymentIds,
    extraLines,
    cashBack,
    memo: str(s.memo),
    exchangeRate: num(s.exchangeRate),
  };
}

function paymentInput(s: Snap): ReceivePaymentInput {
  const journal = arr(s.journalApplications);
  return {
    customerId: reqStr(s.customerId),
    date: reqDate(s.date),
    method: (str(s.method) ?? 'check') as ReceivePaymentInput['method'],
    paymentMethodId: str(s.paymentMethodId),
    reference: str(s.reference),
    amount: reqStr(s.amount),
    depositAccountId: str(s.depositAccountId),
    applications: arr(s.applications).map((a) => ({
      invoiceId: String(a.invoiceId),
      amountApplied: String(a.amountApplied),
      discountAmount: isZero(a.discountAmount) ? null : String(a.discountAmount),
    })),
    credits: arr(s.credits).map((c) => ({ creditMemoId: String(c.creditMemoId), invoiceId: String(c.invoiceId), amount: String(c.amount) })),
    discountAccountId: str(s.discountAccountId),
    memo: str(s.memo),
    currency: str(s.currency),
    exchangeRate: num(s.exchangeRate),
    journalItems: journal
      .filter((j) => j.kind === 'payment')
      .map((j) => ({ journalLineId: String(j.journalLineId), amount: String(j.amount) })),
    journalCredits: journal
      .filter((j) => j.kind === 'invoice_credit' && j.invoiceId)
      .map((j) => ({ journalLineId: String(j.journalLineId), invoiceId: String(j.invoiceId), amount: String(j.amount) })),
    journalOffsets: arr(s.journalOffsets).map((o) => ({
      journalLineId: String(o.journalLineId),
      chargeLineId: String(o.chargeLineId),
      amount: String(o.amount),
    })),
  };
}

function billPaymentInput(s: Snap): PayBillsInput {
  const journal = arr(s.journalApplications);
  const apps = arr(s.applications);
  const discount = isZero(s.discountTotal) ? null : String(s.discountTotal);
  if (discount) {
    // Each application's amountApplied is the full settlement (cash + discount), and the discount
    // is known only as one total (from the GL, in home currency). It can be given back exactly
    // only for a single home-currency bill; never guess a split.
    const rate = num(s.exchangeRate);
    const foreign = !!str(s.currency) && rate !== null && !Money.of(rate).equals(1);
    if (apps.length !== 1 || foreign) {
      throw new ServiceError(
        'CONFLICT',
        apps.length !== 1
          ? `Can't undo: this bill payment took an early-payment discount across ${apps.length} bills, and the discount can't be split back onto each bill exactly. Open the payment to change it by hand.`
          : `Can't undo: this bill payment took an early-payment discount in a foreign currency, which can't be re-entered exactly. Open the payment to change it by hand.`,
      );
    }
  }
  return {
    vendorId: reqStr(s.vendorId),
    date: reqDate(s.date),
    method: (str(s.method) ?? 'check') as PayBillsInput['method'],
    reference: str(s.reference),
    paymentAccountId: reqStr(s.paymentAccountId),
    discountAccountId: discount ? str(s.discountAccountId) : null,
    // A discounted payment has exactly one bill here (checked above): cash = settled − discount.
    applications: apps.map((a) => ({
      billId: String(a.billId),
      amountApplied: discount ? Money.of(String(a.amountApplied)).minus(discount).toFixed(2) : String(a.amountApplied),
      ...(discount ? { discountTaken: discount } : {}),
    })),
    toPrint: bool(s.toPrint),
    exchangeRate: num(s.exchangeRate),
    checkDuplicateNumber: false,
    journalItems: journal
      .filter((j) => j.kind === 'bill_payment')
      .map((j) => ({ journalLineId: String(j.journalLineId), amount: String(j.amount) })),
    journalCredits: journal
      .filter((j) => j.kind === 'bill_credit' && j.billId)
      .map((j) => ({ journalLineId: String(j.journalLineId), billId: String(j.billId), amount: String(j.amount) })),
    journalOffsets: arr(s.journalOffsets).map((o) => ({
      journalLineId: String(o.journalLineId),
      chargeLineId: String(o.chargeLineId),
      amount: String(o.amount),
    })),
  };
}

function entryInput(s: Snap): UpdateEntryInput {
  return {
    date: reqDate(s.date),
    description: reqStr(s.description),
    reference: str(s.reference),
    isAdjusting: bool(s.isAdjusting),
    lines: arr(s.lines).map((l) => ({
      accountId: String(l.accountId),
      debit: num(l.debit),
      credit: num(l.credit),
      memo: str(l.memo),
      classId: str(l.classId),
      ...(l.entityType && l.entityId
        ? { entityType: l.entityType as 'customer' | 'vendor' | 'employee' | 'other', entityId: String(l.entityId) }
        : {}),
      // p1 fx: a foreign bank / card line comes back with its own foreign amount, not a fresh
      // list-rate conversion of the home amount.
      ...(l.foreignAmount != null && String(l.foreignAmount).trim() !== '' ? { foreignAmount: String(l.foreignAmount) } : {}),
    })),
  };
}

function estimateInput(s: Snap): CreateEstimateInput {
  return {
    refNumber: str(s.refNumber),
    allowDuplicateNumber: true,
    customerId: reqStr(s.customerId),
    date: reqDate(s.date),
    expirationDate: date(s.expirationDate),
    taxRateId: str(s.taxRateId),
    memo: str(s.memo),
    shipTo: (s.shipTo as Record<string, string> | null) ?? null,
    toBePrinted: bool(s.toBePrinted),
    toBeEmailed: bool(s.toBeEmailed),
    customerMessageId: str(s.customerMessageId),
    salesRepId: str(s.salesRepId),
    jobId: str(s.jobId),
    lines: arr(s.lines).map((l) => ({
      // The line's id: pending invoices link to it (re-matched by position it lost the link).
      ...(str(l.id) ? { id: str(l.id)! } : {}),
      itemId: str(l.itemId),
      description: str(l.description),
      quantity: reqStr(l.quantity ?? '1'),
      rate: num(l.rate),
      taxable: l.taxable !== false,
      salesTaxCodeId: str(l.salesTaxCodeId),
      classId: str(l.classId),
    })),
  };
}

function salesReceiptInput(s: Snap): CreateSalesReceiptInput {
  return {
    refNumber: str(s.refNumber),
    allowDuplicateNumber: true,
    customerId: str(s.customerId),
    date: reqDate(s.date),
    taxRateId: str(s.taxRateId),
    depositAccountId: str(s.depositAccountId),
    method: (str(s.method) ?? 'cash') as CreateSalesReceiptInput['method'],
    paymentMethodId: str(s.paymentMethodId),
    customerMessageId: str(s.customerMessageId),
    reference: str(s.reference),
    memo: str(s.memo),
    classId: str(s.classId),
    shipDate: date(s.shipDate),
    shipVia: str(s.shipVia),
    fob: str(s.fob),
    trackingNumber: str(s.trackingNumber),
    shipTo: (s.shipTo as Record<string, string> | null) ?? null,
    poNumber: str(s.poNumber),
    toBePrinted: bool(s.toBePrinted),
    toBeEmailed: bool(s.toBeEmailed),
    lines: arr(s.lines).map((l) => ({
      itemId: str(l.itemId),
      accountId: str(l.accountId),
      description: str(l.description),
      quantity: reqStr(l.quantity ?? '1'),
      rate: num(l.rate),
      taxable: l.taxable !== false,
      salesTaxCodeId: str(l.salesTaxCodeId),
      taxRateId: str(l.taxRateId),
      ...invDetail(l),
    })),
  };
}

function creditMemoInput(s: Snap): CreateCreditMemoInput {
  return {
    refNumber: str(s.refNumber),
    allowDuplicateNumber: true,
    customerId: reqStr(s.customerId),
    date: reqDate(s.date),
    taxRateId: str(s.taxRateId),
    memo: str(s.memo),
    toBePrinted: bool(s.toBePrinted),
    toBeEmailed: bool(s.toBeEmailed),
    classId: str(s.classId),
    jobId: str(s.jobId),
    customerMessageId: str(s.customerMessageId),
    poNumber: str(s.poNumber),
    lines: arr(s.lines).map((l) => ({
      itemId: str(l.itemId),
      accountId: str(l.accountId),
      description: str(l.description),
      quantity: reqStr(l.quantity ?? '1'),
      rate: reqStr(l.rate ?? '0'),
      taxable: l.taxable !== false,
      salesTaxCodeId: str(l.salesTaxCodeId),
      classId: str(l.classId),
      jobId: str(l.jobId),
      restock: l.restock !== false,
      ...invDetail(l),
    })),
  };
}

/** `keepLineIds`: line ids still on the PO (so received / billed lines keep their link). */
function purchaseOrderInput(s: Snap, keepLineIds: Set<string> | null): UpdatePurchaseOrderInput {
  return {
    refNumber: str(s.refNumber),
    allowDuplicateNumber: true,
    vendorId: reqStr(s.vendorId),
    date: reqDate(s.date),
    expectedDate: date(s.expectedDate),
    memo: str(s.memo),
    // The service keeps a field the request leaves out, so each one the edit may have changed is
    // sent back as it was: else Undo left the new Ship To / Ship Via / F.O.B. in place.
    shipTo: (s.shipTo as UpdatePurchaseOrderInput['shipTo']) ?? null,
    shipToCustomerId: str(s.shipToCustomerId),
    shipVia: str(s.shipVia),
    fob: str(s.fob),
    lines: arr(s.lines).map((l) => ({
      ...(keepLineIds && l.id && keepLineIds.has(String(l.id)) ? { id: String(l.id) } : {}),
      itemId: str(l.itemId),
      accountId: str(l.accountId),
      description: str(l.description),
      quantity: reqStr(l.quantity ?? '1'),
      rate: reqStr(l.rate ?? '0'),
      // A line left without them is saved with none, so Undo would have cleared each line's
      // Customer:Job and Class.
      customerId: str(l.customerId),
      jobId: str(l.jobId),
      classId: str(l.classId),
    })),
  };
}

function transferInput(s: Snap): CreateTransferInput {
  return {
    date: reqDate(s.date),
    fromAccountId: reqStr(s.fromAccountId),
    toAccountId: reqStr(s.toAccountId),
    amount: reqStr(s.amount),
    memo: str(s.memo),
    exchangeRate: num(s.exchangeRate),
    toAmount: num(s.toAmount),
    homeAmount: num(s.homeAmount),
  };
}

function vendorCreditInput(s: Snap): CreateVendorCreditInput {
  return {
    vendorId: reqStr(s.vendorId),
    date: reqDate(s.date),
    memo: str(s.memo),
    refNumber: str(s.refNumber),
    currency: str(s.currency),
    exchangeRate: num(s.exchangeRate),
    lines: arr(s.lines).map((l) => ({
      accountId: str(l.accountId),
      itemId: str(l.itemId),
      quantity: num(l.quantity),
      unitCost: num(l.unitCost),
      description: str(l.description),
      amount: num(l.amount),
      classId: str(l.classId),
      customerId: str(l.customerId),
      jobId: str(l.jobId),
      // Where the returned units went (site / bin / serials / lot), as the other stock forms.
      ...invDetail(l),
    })),
  };
}

function customerPatch(s: Snap): UpdateCustomerInput {
  return {
    displayName: reqStr(s.displayName),
    companyName: str(s.companyName),
    email: str(s.email),
    phone: str(s.phone),
    billingAddress: (s.billingAddress as UpdateCustomerInput['billingAddress']) ?? null,
    ...(Array.isArray(s.shipToAddresses)
      ? { shipToAddresses: s.shipToAddresses as UpdateCustomerInput['shipToAddresses'] }
      : { shippingAddress: (s.shippingAddress as UpdateCustomerInput['shippingAddress']) ?? null }),
    ...(s.termsId ? { termsId: String(s.termsId) } : { terms: str(s.terms) }),
    creditLimit: num(s.creditLimit),
    taxable: s.taxable !== false,
    taxRateId: str(s.taxRateId),
    parentId: str(s.parentId),
    notes: str(s.notes),
    salesTaxCodeId: str(s.salesTaxCodeId),
    resaleNumber: str(s.resaleNumber),
    taxExemptionReason: str(s.taxExemptionReason),
    // B12: the customer form sends the price level too (only re-checked when it changes).
    priceLevelId: str(s.priceLevelId),
    customerTypeId: str(s.customerTypeId),
  };
}

function vendorPatch(s: Snap): UpdateVendorInput {
  return {
    displayName: reqStr(s.displayName),
    companyName: str(s.companyName),
    email: str(s.email),
    phone: str(s.phone),
    address: (s.address as Record<string, string> | null) ?? null,
    ...(s.termsId ? { termsId: String(s.termsId) } : { terms: str(s.terms) }),
    is1099: bool(s.is1099),
    taxId: str(s.taxId),
    defaultExpenseAccountId: str(s.defaultExpenseAccountId),
    notes: str(s.notes),
    prefillAccountIds: Array.isArray(s.prefillAccountIds) ? (s.prefillAccountIds as string[]) : null,
    printOnCheckAs: str(s.printOnCheckAs),
    accountNumber: str(s.accountNumber),
    currency: str(s.currency),
    vendorTypeId: str(s.vendorTypeId),
  };
}

function itemPatch(s: Snap): UpdateItemInput {
  return {
    name: reqStr(s.name),
    sku: str(s.sku),
    type: s.type as UpdateItemInput['type'],
    description: str(s.description),
    salesPrice: num(s.salesPrice),
    purchaseCost: num(s.purchaseCost),
    incomeAccountId: str(s.incomeAccountId),
    expenseAccountId: str(s.expenseAccountId),
    assetAccountId: str(s.assetAccountId),
    taxable: s.taxable !== false,
    unitOfMeasure: str(s.unitOfMeasure),
    isActive: s.isActive !== false,
    barcode: str(s.barcode),
    trackingMode: (str(s.trackingMode) ?? 'none') as UpdateItemInput['trackingMode'],
    weight: num(s.weight),
    preferredVendorId: str(s.preferredVendorId),
    salesTaxCodeId: str(s.salesTaxCodeId),
    uomSetId: str(s.uomSetId),
  };
}

function expenseReportInput(s: Snap): CreateReportInput {
  return {
    employeeId: reqStr(s.employeeId),
    title: str(s.title),
    lines: arr(s.lines).map((l) => ({
      accountId: reqStr(l.accountId),
      date: date(l.date),
      description: str(l.description),
      amount: reqStr(l.amount),
    })),
  };
}

/** Key of the snapshot field holding a reimbursed report's payment (bank account and day). */
const REIMBURSEMENT_KEY = '__reimbursement';

/**
 * An expense report as getReport gives it, plus, once it was reimbursed, the bank account and the
 * day of its reimbursement entry (the report row keeps neither): re-entering a voided report pays
 * it back the same way.
 */
async function expenseReportSnapshot(ctx: ServiceContext, id: string): Promise<Snap> {
  const report = await getReport(ctx, id);
  const snap = toJson(report);
  if (report.postedEntryId) {
    const [entry] = await ctx.db
      .select({ date: journalEntries.date })
      .from(journalEntries)
      .where(and(eq(journalEntries.id, report.postedEntryId), eq(journalEntries.companyId, ctx.companyId)));
    // The entry debits each expense account and credits the bank once (approveAndReimburse).
    const [bank] = await ctx.db
      .select({ accountId: journalEntryLines.accountId })
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, report.postedEntryId), sql`${journalEntryLines.credit} > 0`))
      .limit(1);
    if (entry && bank) snap[REIMBURSEMENT_KEY] = toJson({ bankAccountId: bank.accountId, date: entry.date });
  }
  return snap;
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** Transactions whose void is a ledger reversal: undo re-enters a copy. */
function ledgerDoc(params: {
  entity: VersionedEntity;
  resource: string;
  noun: string;
  numberKeys: string[];
  get: (ctx: ServiceContext, id: string) => Promise<unknown>;
  void: (ctx: ServiceContext, id: string) => Promise<unknown>;
  update: (ctx: ServiceContext, id: string, s: Snap) => Promise<unknown>;
  create: (ctx: ServiceContext, s: Snap) => Promise<unknown>;
  describe?: (s: Snap) => string;
  voidLinks?: (ctx: ServiceContext, id: string) => Promise<string[]>;
}): Adapter {
  const describe = params.describe ?? ((s: Snap) => named(params.noun, docNo(s, ...params.numberKeys)));
  return {
    entity: params.entity,
    resource: params.resource,
    noun: params.noun,
    list: false,
    snapshot: async (ctx, id) => toJson(await params.get(ctx, id)),
    describe,
    ...(params.voidLinks ? { voidLinks: params.voidLinks } : {}),
    async undoCreate(ctx, id, snap) {
      await params.void(ctx, id);
      return { message: `Undone: ${describe(snap)} was voided. (Saved transactions can't be deleted; the void keeps the record of it.)` };
    },
    async restore(ctx, id, before) {
      await params.update(ctx, id, before);
      return { message: `Undone: your changes to ${describe(before)} were reversed.` };
    },
    async undoVoid(ctx, _id, before) {
      const created = await params.create(ctx, before);
      const newId = idOf(created);
      let createdSnap: Snap | null = null;
      if (newId) {
        try {
          createdSnap = toJson(await params.get(ctx, newId));
        } catch {
          createdSnap = null;
        }
      }
      return { message: copyMessage(params.noun, before, createdSnap, params.numberKeys), newId, copy: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Links a void releases (read before the void; see Adapter.voidLinks)
// ---------------------------------------------------------------------------

/**
 * An invoice, credit memo, bill or vendor credit that a QuickBooks open-items import created on
 * top of a General Ledger import has an offset entry, which keeps its amount from counting twice
 * in Accounts Receivable or Accounts Payable (openItemsOffset.ts). Voiding the document voids
 * that entry with it. Undo's copy would come back without it: the amount would be in the control
 * account twice, with "Undone" on the screen. So that void gets no Undo.
 */
const IMPORT_OFFSET_LINK = 'the entry of the QuickBooks import that keeps its amount from counting twice';

/** Audit-trail claims a sales order / purchase order keeps for the documents made from it. */
async function hasOrderClaim(
  ctx: ServiceContext,
  entityType: 'sales_order' | 'purchase_order',
  docKey: 'invoiceId' | 'billId',
  qtyKey: 'invoicedQuantities' | 'billedQuantities',
  id: string,
): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.companyId, ctx.companyId),
        eq(auditLogs.entityType, entityType),
        // Keys are fixed literals from the union types above (never user input).
        sql`${auditLogs.newValues}->>${sql.raw(`'${docKey}'`)} = ${id}`,
        sql`${auditLogs.newValues}->${sql.raw(`'${qtyKey}'`)} IS NOT NULL`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Invoice: sales-order quantities, billed time & costs, billed retainage (voidInvoice releases them). */
async function invoiceVoidLinks(ctx: ServiceContext, id: string): Promise<string[]> {
  const links: string[] = [];
  if (await hasOrderClaim(ctx, 'sales_order', 'invoiceId', 'invoicedQuantities', id)) links.push('sales-order quantities');
  const [bill] = await ctx.db.select({ id: billLines.id }).from(billLines).where(eq(billLines.billedInvoiceId, id)).limit(1);
  const [check] = await ctx.db
    .select({ id: expenseLines.id })
    .from(expenseLines)
    .where(eq(expenseLines.billedInvoiceId, id))
    .limit(1);
  const [time] = await ctx.db
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(and(eq(timeEntries.companyId, ctx.companyId), eq(timeEntries.invoicedInvoiceId, id)))
    .limit(1);
  const [trip] = await ctx.db
    .select({ id: mileageLogs.id })
    .from(mileageLogs)
    .where(and(eq(mileageLogs.companyId, ctx.companyId), eq(mileageLogs.billedInvoiceId, id)))
    .limit(1);
  if (bill || check || time || trip) links.push('billable time and costs');
  // Billing retainage = a line on Retainage Receivable (retainage.ts); the void puts it back on
  // hold, and a copy would bill it again without the open-retainage check.
  // The retainage account, not merely account 1250 (on a converted chart 1250 can be A/R itself).
  const retainageId = await retainageAccountIdOf(ctx);
  const [retainage] = retainageId
    ? await ctx.db
        .select({ id: invoiceLines.id })
        .from(invoiceLines)
        .where(and(eq(invoiceLines.invoiceId, id), eq(invoiceLines.accountId, retainageId)))
        .limit(1)
    : [];
  if (retainage) links.push('billed retainage');
  if (await hasOpenItemOffset(ctx, 'invoice', id)) links.push(IMPORT_OFFSET_LINK);
  return links;
}

/** Bill: purchase-order quantities, item-receipt billing, lines already billed to a customer. */
async function billVoidLinks(ctx: ServiceContext, id: string): Promise<string[]> {
  const links: string[] = [];
  if (await hasOrderClaim(ctx, 'purchase_order', 'billId', 'billedQuantities', id)) links.push('purchase-order quantities');
  const [receipt] = await ctx.db
    .select({ id: itemReceiptBillLines.id })
    .from(itemReceiptBillLines)
    .where(and(eq(itemReceiptBillLines.companyId, ctx.companyId), eq(itemReceiptBillLines.billId, id)))
    .limit(1);
  if (receipt) links.push('received items (item receipts)');
  const [billed] = await ctx.db
    .select({ id: billLines.id })
    .from(billLines)
    .where(and(eq(billLines.billId, id), isNotNull(billLines.billedInvoiceId)))
    .limit(1);
  if (billed) links.push('billable costs already billed to a customer');
  if (await hasOpenItemOffset(ctx, 'bill', id)) links.push(IMPORT_OFFSET_LINK);
  return links;
}

/** Credit memo / vendor credit: the offset entry of a QuickBooks open-items import. */
const creditVoidLinks = (kind: 'credit_memo' | 'vendor_credit') => async (ctx: ServiceContext, id: string): Promise<string[]> =>
  (await hasOpenItemOffset(ctx, kind, id)) ? [IMPORT_OFFSET_LINK] : [];

/** Check / expense: lines already billed to a customer (a copy would offer them again). */
async function expenseVoidLinks(ctx: ServiceContext, id: string): Promise<string[]> {
  const [billed] = await ctx.db
    .select({ id: expenseLines.id })
    .from(expenseLines)
    .where(and(eq(expenseLines.expenseId, id), isNotNull(expenseLines.billedInvoiceId)))
    .limit(1);
  return billed ? ['billable costs already billed to a customer'] : [];
}

/** Snapshot key holding the links found by prepareUndo for a void. */
/**
 * Journal entry voided from the journal screen: Undo re-enters it as a NEW plain journal entry
 * (createManualEntry, sourceRef 'manual'). Only plain entries (and reversals, whose copy is the
 * same GL) can come back that way. An entry something else tracks by its source link would lose
 * that link: a year-end closing entry copy is counted by the Profit & Loss (which leaves closing
 * entries out), a depreciation copy is on no asset's schedule, a refund copy gives no credit back,
 * a sales-tax payment copy is not a payment to the agency, an opening-balance copy is not the
 * account's opening balance. Those voids get no Undo.
 */
async function journalVoidLinks(ctx: ServiceContext, id: string): Promise<string[]> {
  const [e] = await ctx.db
    .select({ sourceRef: journalEntries.sourceRef })
    .from(journalEntries)
    .where(and(eq(journalEntries.id, id), eq(journalEntries.companyId, ctx.companyId)));
  const ref = e?.sourceRef ?? null;
  if (!ref || ref === 'manual' || ref.startsWith('reversal:')) return [];
  if (ref.startsWith('fiscal-close:')) return ['a year-end close'];
  if (ref.startsWith('fixed_asset:')) return ["a fixed asset's depreciation schedule"];
  if (ref.startsWith('refund:')) return ['a refunded customer or vendor credit'];
  if (ref.startsWith('account:')) return ["an account's opening balance"];
  if (ref.startsWith('tax_agency:') || ref.startsWith('sales_tax_adj:')) return ['a sales tax agency'];
  return ['the transaction that posted it'];
}

const VOID_LINKS_KEY = '__voidLinks';

function voidLinksOf(snap: unknown): string[] {
  const v = snap && typeof snap === 'object' ? (snap as Snap)[VOID_LINKS_KEY] : undefined;
  return Array.isArray(v) ? v.map(String) : [];
}

function voidLinksError(a: Adapter, links: string[], snap: unknown): ServiceError {
  if (links.includes(IMPORT_OFFSET_LINK)) {
    // Re-entering it by hand would count the amount twice as well: the import is what brings both back.
    // Not always as it was, for a document from an IIF file ([qbdoc:…] tag): one that a payment in
    // the same file had reduced is refused by the re-import, or comes back at its full amount
    // (_vr_tmp/IMPORT-FIX-PLAN.md, "Known limit of the Undo advice"). The message says so.
    const memo = snap && typeof snap === 'object' ? (snap as Snap).memo : null;
    const fromIif = openItemTagOf(typeof memo === 'string' ? memo : null)?.startsWith('qbdoc:') ?? false;
    const iifLimit = fromIif
      ? ` If a payment in that IIF file had reduced the ${a.noun}, the import may refuse it or bring it back at its full amount, so compare it with QuickBooks afterwards.`
      : '';
    return new ServiceError(
      'CONFLICT',
      `Can't undo this void: the ${a.noun} came from a QuickBooks import, and the void also took out the entry that keeps its amount from counting twice in Accounts Receivable or Accounts Payable. A copy re-entered by Undo would count it twice. To bring the ${a.noun} back, import the QuickBooks file it came from again.${iifLimit}`,
      { voidLinks: links },
    );
  }
  const list = links.length > 1 ? `${links.slice(0, -1).join(', ')} and ${links[links.length - 1]}` : links[0];
  return new ServiceError(
    'CONFLICT',
    `Can't undo this void: the ${a.noun} had linked ${list}, which the void released. A copy re-entered by Undo would not be linked to them again, so re-enter the ${a.noun} instead.`,
    { voidLinks: links },
  );
}

const ADAPTERS: Record<string, Adapter> = {
  invoices: ledgerDoc({
    entity: 'invoice',
    resource: 'invoices',
    noun: 'invoice',
    numberKeys: ['refNumber', 'invoiceNumber'],
    get: getInvoice,
    void: voidInvoice,
    update: (ctx, id, s) => updateInvoice(ctx, id, invoiceInput(s)),
    create: (ctx, s) => createInvoice(ctx, invoiceInput(s)),
    voidLinks: invoiceVoidLinks,
  }),
  bills: ledgerDoc({
    entity: 'bill',
    resource: 'bills',
    noun: 'bill',
    numberKeys: ['billNumber'],
    get: getBill,
    void: voidBill,
    update: (ctx, id, s) => updateBill(ctx, id, billInput(s)),
    create: (ctx, s) => createBill(ctx, billInput(s)),
    describe: (s) => (s.billNumber ? `bill ${s.billNumber}` : `bill for ${money(s.total)}`),
    voidLinks: billVoidLinks,
  }),
  expenses: ledgerDoc({
    entity: 'expense',
    resource: 'expenses',
    noun: 'check / expense',
    numberKeys: ['reference'],
    get: getExpense,
    void: voidExpense,
    update: (ctx, id, s) => updateExpense(ctx, id, expenseInput(s)),
    create: (ctx, s) => createExpense(ctx, expenseInput(s)),
    voidLinks: expenseVoidLinks,
    describe: (s) =>
      s.method === 'check'
        ? `check${s.reference ? ` ${s.reference}` : ''} for ${money(s.total)}`
        : `expense${s.reference ? ` ${s.reference}` : ''} for ${money(s.total)}`,
  }),
  deposits: ledgerDoc({
    entity: 'deposit',
    resource: 'deposits',
    noun: 'deposit',
    numberKeys: [],
    get: getDeposit,
    void: voidDeposit,
    update: (ctx, id, s) => updateDeposit(ctx, id, depositInput(s)),
    create: (ctx, s) => createDeposit(ctx, depositInput(s)),
    describe: (s) => `deposit of ${money(s.total)}`,
  }),
  payments: ledgerDoc({
    entity: 'payment_received',
    resource: 'payments',
    noun: 'customer payment',
    numberKeys: ['reference'],
    get: getPayment,
    void: voidPayment,
    update: (ctx, id, s) => updatePayment(ctx, id, paymentInput(s)),
    create: (ctx, s) => receivePayment(ctx, paymentInput(s)),
    describe: (s) => `customer payment of ${money(s.amount)}${s.reference ? ` (ref ${s.reference})` : ''}`,
  }),
  'bill-payments': ledgerDoc({
    entity: 'bill_payment',
    resource: 'bill-payments',
    noun: 'bill payment',
    numberKeys: ['reference'],
    get: getBillPayment,
    void: voidBillPayment,
    update: (ctx, id, s) => updateBillPayment(ctx, id, billPaymentInput(s)),
    create: (ctx, s) => payBills(ctx, billPaymentInput(s)),
    describe: (s) => `bill payment of ${money(s.amount)}${s.reference ? ` (ref ${s.reference})` : ''}`,
  }),
  'journal-entries': ledgerDoc({
    entity: 'journal_entry',
    resource: 'journal-entries',
    noun: 'journal entry',
    numberKeys: ['entryNumber'],
    get: getEntry,
    void: voidEntry,
    update: (ctx, id, s) => updateEntry(ctx, id, entryInput(s)),
    create: (ctx, s) => createManualEntry(ctx, entryInput(s)),
    describe: (s) => `journal entry #${s.entryNumber}`,
    voidLinks: journalVoidLinks,
  }),
  'sales-receipts': ledgerDoc({
    entity: 'sales_receipt',
    resource: 'sales-receipts',
    noun: 'sales receipt',
    numberKeys: ['refNumber', 'receiptNumber'],
    get: getSalesReceipt,
    void: voidSalesReceipt,
    update: (ctx, id, s) => updateSalesReceipt(ctx, id, salesReceiptInput(s)),
    create: (ctx, s) => createSalesReceipt(ctx, salesReceiptInput(s)),
  }),
  'credit-memos': ledgerDoc({
    entity: 'credit_memo',
    resource: 'credit-memos',
    noun: 'credit memo',
    numberKeys: ['refNumber', 'memoNumber'],
    get: getCreditMemo,
    void: voidCreditMemo,
    update: (ctx, id, s) => updateCreditMemo(ctx, id, creditMemoInput(s)),
    create: (ctx, s) => createCreditMemo(ctx, creditMemoInput(s)),
    voidLinks: creditVoidLinks('credit_memo'),
  }),
  transfers: ledgerDoc({
    entity: 'transfer',
    resource: 'transfers',
    noun: 'transfer',
    numberKeys: [],
    get: getTransfer,
    void: voidTransfer,
    update: (ctx, id, s) => updateTransfer(ctx, id, transferInput(s)),
    create: (ctx, s) => createTransfer(ctx, transferInput(s)),
    describe: (s) => `transfer of ${money(s.amount)}`,
  }),
  'vendor-credits': ledgerDoc({
    entity: 'vendor_credit',
    resource: 'vendor-credits',
    noun: 'vendor credit',
    numberKeys: ['refNumber'],
    get: getVendorCredit,
    void: voidVendorCredit,
    update: (ctx, id, s) => updateVendorCredit(ctx, id, vendorCreditInput(s)),
    create: (ctx, s) => createVendorCredit(ctx, vendorCreditInput(s)),
    describe: (s) => (s.refNumber ? `vendor credit ${s.refNumber}` : `vendor credit of ${money(s.total)}`),
    voidLinks: creditVoidLinks('vendor_credit'),
  }),

  estimates: {
    entity: 'estimate',
    resource: 'estimates',
    noun: 'estimate',
    list: false,
    snapshot: async (ctx, id) => toJson(await getEstimate(ctx, id)),
    describe: (s) => named('estimate', docNo(s, 'refNumber', 'estimateNumber')),
    async undoCreate(ctx, id, snap) {
      // Undo of a new estimate marks it Rejected (out of every open-estimate list); the user can delete it.
      await updateEstimateStatus(ctx, id, 'rejected');
      return { message: `Undone: ${this.describe(snap)} was marked Rejected. Delete it from the Estimates list if it should go.` };
    },
    async restore(ctx, id, before, now) {
      const sameBody =
        JSON.stringify(estimateInput({ ...before, status: null })) === JSON.stringify(estimateInput({ ...now, status: null }));
      if (!sameBody) await updateEstimate(ctx, id, estimateInput(before));
      if (before.status !== now.status && before.status) {
        await updateEstimateStatus(ctx, id, before.status as EstimateStatus);
      }
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
  },

  'purchase-orders': {
    entity: 'purchase_order',
    resource: 'purchase-orders',
    noun: 'purchase order',
    list: false,
    snapshot: async (ctx, id) => toJson(await getPurchaseOrder(ctx, id)),
    describe: (s) => named('purchase order', docNo(s, 'refNumber', 'poNumber')),
    async undoCreate(ctx, id, snap) {
      await updatePurchaseOrderStatus(ctx, id, 'void');
      return { message: `Undone: ${this.describe(snap)} was voided. Delete it from the Purchase Orders list if it should go.` };
    },
    async restore(ctx, id, before, now) {
      const current = new Set(arr(now.lines).map((l) => String(l.id)));
      await updatePurchaseOrder(ctx, id, purchaseOrderInput(before, current));
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
    async undoVoid(ctx, id, before) {
      // A purchase order never posts, so its void is just a status: reopen it.
      await updatePurchaseOrderStatus(ctx, id, before.status === 'closed' ? 'closed' : 'open');
      return { message: `Undone: ${this.describe(before)} is open again.` };
    },
  },

  'expense-reports': {
    entity: 'expense_report',
    resource: 'expense-reports',
    noun: 'expense report',
    list: false,
    snapshot: expenseReportSnapshot,
    describe: (s) => (s.title ? `expense report “${s.title}”` : `expense report of ${money(s.total)}`),
    async undoCreate(ctx, id, snap) {
      // A new report is a draft with nothing posted, so undoing it deletes it.
      await deleteReport(ctx, id);
      return { message: `Undone: ${this.describe(snap)} was deleted.` };
    },
    async restore(ctx, id, before, now) {
      await updateReport(ctx, id, expenseReportInput(before));
      // Changing a rejected report sends it back to draft; send it back to rejected again.
      if (before.status === 'rejected' && now.status === 'draft') {
        await submitReport(ctx, id);
        await rejectReport(ctx, id);
      }
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
    async undoVoid(ctx, _id, before) {
      // DELETE removes a report that was never reimbursed and voids a reimbursed one. Neither
      // comes back as it was, so the report is entered again as a new one with the same lines and
      // taken to the status it had. A reimbursed one is reimbursed again from the same bank
      // account on the same day: a new entry, through the same closing-date and period rules.
      const status = String(before.status ?? 'draft');
      const reimbursement = (before[REIMBURSEMENT_KEY] ?? null) as Snap | null;
      if (status === 'reimbursed' && !reimbursement) {
        throw new ServiceError('CONFLICT', `Can't undo: the reimbursement of ${this.describe(before)} could not be read, so it can't be paid back the same way. Enter the report again by hand.`);
      }
      const created = await createReport(ctx, expenseReportInput(before));
      if (status === 'submitted' || status === 'rejected' || status === 'reimbursed') await submitReport(ctx, created.id);
      if (status === 'rejected') await rejectReport(ctx, created.id);
      if (status === 'reimbursed') {
        // Paying it back is the Reimburse action, which needs its own right.
        assertRoutePermission(ctx, `/api/expense-reports/${created.id}`, 'POST');
        await approveAndReimburse(ctx, created.id, { bankAccountId: str(reimbursement!.bankAccountId), date: date(reimbursement!.date) });
        return {
          message: `A voided expense report can't be un-voided, so Undo entered ${this.describe(before)} again as a new report and reimbursed it again (a new entry). The voided report stays in your records marked VOID.`,
          newId: created.id,
          copy: true,
        };
      }
      return {
        message: `A deleted expense report can't be brought back as it was, so Undo entered ${this.describe(before)} again as a new report with the same lines (status ${status}).`,
        newId: created.id,
        copy: true,
      };
    },
  },

  customers: {
    entity: 'customer',
    resource: 'customers',
    noun: 'customer',
    list: true,
    snapshot: async (ctx, id) => toJson(await getCustomer(ctx, id)),
    describe: (s) => `customer “${s.displayName}”`,
    async undoCreate(ctx, id, snap) {
      const voided = await voidOpeningBalanceDocs(ctx, 'customer', id);
      await deactivateCustomer(ctx, id);
      return { message: `Undone: ${this.describe(snap)} was removed from your active customers (made inactive).${openingNote(voided)}` };
    },
    async restore(ctx, id, before, now) {
      await updateCustomer(ctx, id, customerPatch(before));
      if (before.isActive !== now.isActive) {
        if (before.isActive === false) await deactivateCustomer(ctx, id);
        else await reactivateCustomer(ctx, id);
      }
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
    async undoDelete(ctx, id, before) {
      await reactivateCustomer(ctx, id);
      return { message: `Undone: ${this.describe(before)} is active again.` };
    },
  },

  vendors: {
    entity: 'vendor',
    resource: 'vendors',
    noun: 'vendor',
    list: true,
    snapshot: async (ctx, id) => toJson(await loadVendorUnmasked(ctx, id)),
    describe: (s) => `vendor “${s.displayName}”`,
    async undoCreate(ctx, id, snap) {
      const voided = await voidOpeningBalanceDocs(ctx, 'vendor', id);
      await deactivateVendor(ctx, id);
      return { message: `Undone: ${this.describe(snap)} was removed from your active vendors (made inactive).${openingNote(voided)}` };
    },
    async restore(ctx, id, before, now) {
      await updateVendor(ctx, id, vendorPatch(before));
      if (before.isActive !== now.isActive) {
        if (before.isActive === false) await deactivateVendor(ctx, id);
        else await reactivateVendor(ctx, id);
      }
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
    async undoDelete(ctx, id, before) {
      await reactivateVendor(ctx, id);
      return { message: `Undone: ${this.describe(before)} is active again.` };
    },
  },

  items: {
    entity: 'item',
    resource: 'items',
    noun: 'item',
    list: true,
    snapshot: async (ctx, id) => toJson(await getItem(ctx, id)),
    describe: (s) => `item “${s.name}”`,
    async undoCreate(ctx, id, snap) {
      // Saved with opening stock: making it inactive left the units and their Inventory Asset /
      // Opening Balance Equity entry posted while the message said it was removed.
      const [it] = await ctx.db.select({ qty: items.quantityOnHand }).from(items).where(and(eq(items.id, id), eq(items.companyId, ctx.companyId)));
      if (it && !Money.of(it.qty ?? '0').isZero()) {
        throw new ServiceError(
          'CONFLICT',
          `${cap(this.describe(snap))} has stock on hand. Adjust its quantity to zero (Adjust Quantity/Value on Hand), then make it inactive.`,
        );
      }
      await deactivateItem(ctx, id);
      return { message: `Undone: ${this.describe(snap)} was removed from your active items (made inactive).` };
    },
    async restore(ctx, id, before, now) {
      await updateItem(ctx, id, itemPatch(before));
      // The items PATCH route sets the reorder point through setReorderPoint, not updateItem.
      const was = str(before.reorderPoint);
      const is = str(now.reorderPoint);
      if ((was === null ? null : Money.of(was).toFixed(4)) !== (is === null ? null : Money.of(is).toFixed(4))) {
        await setReorderPoint(ctx, id, was);
      }
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
    async undoDelete(ctx, id, before) {
      await updateItem(ctx, id, { isActive: true });
      return { message: `Undone: ${this.describe(before)} is active again.` };
    },
  },

  accounts: {
    entity: 'account',
    resource: 'accounts',
    noun: 'account',
    list: true,
    snapshot: async (ctx, id) => toJson(await getAccount(ctx, id)),
    describe: (s) => `account “${s.name}”`,
    async undoCreate(ctx, id, snap) {
      // Saved with an opening balance: void that entry first, or making it inactive always failed
      // ("non-zero balance").
      const opening = await ctx.db
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.sourceRef, `account:${id}`), eq(journalEntries.status, 'posted')));
      for (const e of opening) await voidJournalEntry(ctx, e.id);
      await deactivateAccount(ctx, id);
      return { message: `Undone: ${this.describe(snap)} was removed from your active accounts (made inactive).` };
    },
    async restore(ctx, id, before, now) {
      // A subtype alone is read against the account's CURRENT type, so when the change moved
      // the account to another QB account type, pass the earlier QB type too. (Left out when the
      // type did not change, so legacy type/subtype pairs restore exactly as stored.)
      const subtype = str(before.subtype);
      const wasQb = qbAccountTypeOf({ type: reqStr(before.type), subtype });
      const isQb = qbAccountTypeOf({ type: reqStr(now.type), subtype: str(now.subtype) });
      await updateAccount(ctx, id, {
        name: reqStr(before.name),
        ...(wasQb !== isQb ? { qbType: wasQb } : {}),
        subtype,
        parentId: str(before.parentId),
        description: str(before.description),
        taxLine: str(before.taxLine),
        isActive: before.isActive !== false,
      });
      return { message: `Undone: your changes to ${this.describe(before)} were reversed.` };
    },
    async undoDelete(ctx, id, before) {
      await updateAccount(ctx, id, { isActive: true });
      return { message: `Undone: ${this.describe(before)} is active again.` };
    },
  },
};

/** API resources Undo supports (used by the client to decide which saves get an Undo toast). */
export const UNDOABLE_RESOURCES = Object.keys(ADAPTERS);

export function adapterFor(resource: string): Adapter {
  const a = ADAPTERS[resource];
  if (!a) throw validation(`Undo is not available for "${resource}".`);
  return a;
}

// ---------------------------------------------------------------------------
// Versions (record locking) — same columns lib/services/concurrency.ts compares
// ---------------------------------------------------------------------------

const VERSION_TABLES = {
  invoice: invoices,
  bill: bills,
  journal_entry: journalEntries,
  customer: customers,
  vendor: vendors,
  item: items,
  estimate: estimates,
  sales_receipt: salesReceipts,
  credit_memo: creditMemos,
  purchase_order: purchaseOrders,
  expense: expenses,
  deposit: deposits,
  transfer: transfers,
  payment_received: paymentsReceived,
  bill_payment: billPayments,
  vendor_credit: vendorCredits,
  account: accounts,
  expense_report: expenseReports,
} as const;

async function currentVersion(ctx: ServiceContext, entity: VersionedEntity, id: string): Promise<Date | null> {
  const t = (VERSION_TABLES as Record<string, unknown>)[entity] as typeof customers | undefined;
  if (!t) return null;
  const col = (t as unknown as Record<string, typeof customers.updatedAt>)[versionField(entity)];
  const [row] = await ctx.db
    .select({ v: col })
    .from(t)
    .where(and(eq(t.id, id), eq(t.companyId, ctx.companyId)));
  return row?.v ?? null;
}

// ---------------------------------------------------------------------------
// Permissions: the undo of an action needs the permission of the inverse action
// ---------------------------------------------------------------------------

function assertRoutePermission(ctx: ServiceContext, path: string, method: string): void {
  if (!ctx.access) return; // trusted internal context (tests, jobs)
  const rule = apiRuleFor(path, method);
  if (rule === null) throw new ServiceError('FORBIDDEN', 'You do not have permission to undo this.');
  // Exactly the route map's check, activity included: undoing a payment needs Receive Payments:
  // Delete, not Delete on any Customers activity (prefsperms review P1).
  assertRule(rule, ctx.access, `${method} ${path}`, apiActivityFor(path, method));
}

/** The API call the inverse of `kind` corresponds to (for the permission check). */
function inversePermission(a: Adapter, kind: UndoKind, id: string): [string, string] {
  const one = `/api/${a.resource}/${id}`;
  if (kind === 'create') {
    if (a.resource === 'purchase-orders') return [one, 'POST']; // void action
    if (a.resource === 'estimates') return [one, 'PATCH']; // status change
    return [one, 'DELETE'];
  }
  if (kind === 'update') return [one, a.resource === 'invoices' || a.resource === 'payments' || a.resource === 'sales-receipts' || a.resource === 'credit-memos' ? 'PUT' : 'PATCH'];
  if (kind === 'delete') return [one, 'PATCH'];
  // void: a copy is a create (purchase orders are reopened in place)
  return a.resource === 'purchase-orders' ? [one, 'POST'] : [`/api/${a.resource}`, 'POST'];
}

function requireUser(ctx: ServiceContext): string {
  if (!ctx.userId) throw new ServiceError('FORBIDDEN', 'Sign in to use Undo.');
  return ctx.userId;
}

function assertKind(a: Adapter, kind: string): asserts kind is UndoKind {
  if (!UNDO_KINDS.includes(kind as UndoKind)) throw validation(`Unknown undo kind "${kind}".`);
  if (kind === 'void' && !a.undoVoid) throw validation(`A ${a.noun} can't be voided.`);
  if (kind === 'delete' && !a.undoDelete) throw validation(`A ${a.noun} is voided, not deleted.`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function assertId(id: unknown, what = 'record'): asserts id is string {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw validation(`That ${what} id is not valid.`);
}

// ---------------------------------------------------------------------------
// prepare / commit
// ---------------------------------------------------------------------------

export interface PreparedUndo {
  token: string;
}

/**
 * Snapshot a record BEFORE an update / void / delete. Returns a pending token the client passes
 * to commitUndo once the save succeeded. Read-only for the books (the token row is the only write).
 */
export async function prepareUndo(
  ctx: ServiceContext,
  input: { resource: string; kind: string; id: string },
): Promise<PreparedUndo> {
  const userId = requireUser(ctx);
  const a = adapterFor(input.resource);
  assertKind(a, input.kind);
  if (input.kind === 'create') throw validation('A new record needs no snapshot; commit it after saving.');
  assertId(input.id);
  assertRoutePermission(ctx, `/api/${a.resource}/${input.id}`, 'GET');
  const snap = await a.snapshot(ctx, input.id);
  // A void releases these links, so they can only be seen now (commitUndo refuses to arm).
  if (input.kind === 'void' && a.voidLinks) {
    const links = await a.voidLinks(ctx, input.id);
    if (links.length) snap[VOID_LINKS_KEY] = links;
  }
  await pruneOld(ctx);
  const [row] = await ctx.db
    .insert(undoActions)
    .values({
      companyId: ctx.companyId,
      userId,
      entityType: a.entity,
      entityId: input.id,
      kind: input.kind,
      status: 'pending',
      label: a.describe(snap),
      snapshot: snap,
    })
    .returning({ id: undoActions.id });
  return { token: row.id };
}

async function pruneOld(ctx: ServiceContext): Promise<void> {
  await ctx.db
    .delete(undoActions)
    .where(and(eq(undoActions.companyId, ctx.companyId), lt(undoActions.createdAt, new Date(Date.now() - PRUNE_AFTER_MS))));
}

/** True when the newest audit-trail row for the record was written by someone else. */
async function lastChangedByOther(ctx: ServiceContext, entity: string, id: string, userId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ userId: auditLogs.userId })
    .from(auditLogs)
    .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, entity), eq(auditLogs.entityId, id)))
    .orderBy(desc(auditLogs.createdAt))
    .limit(1);
  return Boolean(row && row.userId !== userId);
}

/** Newest audit-trail row for the record written by this user at/after `since`. */
async function auditSince(
  ctx: ServiceContext,
  entity: string,
  id: string,
  userId: string,
  since: Date,
  actions?: string[],
) {
  const conds = [
    eq(auditLogs.companyId, ctx.companyId),
    eq(auditLogs.entityType, entity),
    eq(auditLogs.entityId, id),
    eq(auditLogs.userId, userId),
    gte(auditLogs.createdAt, since),
  ];
  if (actions?.length) conds.push(inArray(auditLogs.action, actions as never[]));
  const [row] = await ctx.db
    .select()
    .from(auditLogs)
    .where(and(...conds))
    .orderBy(desc(auditLogs.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Effects of the SAME save that the inverse can't take back, or null. A save runs in one
 * database transaction, so every audit row it wrote carries the same created_at (now() is the
 * transaction start time); compared in SQL, at full precision.
 *   - Pay Bills: vendor credits applied to bills (not linked to the payment, so voiding it
 *     leaves them applied).
 *   - Receive Payments: earlier unapplied payments applied to invoices (paymentCredits).
 *   - Payment edit: the payment was taken out of its bank deposit (removeFromDeposit).
 */
async function unreversibleEffects(
  ctx: ServiceContext,
  a: Adapter,
  entityId: string,
  auditId: string,
  userId: string,
): Promise<string | null> {
  if (a.resource !== 'payments' && a.resource !== 'bill-payments') return null;
  const rows = await ctx.db
    .select({ entityType: auditLogs.entityType, entityId: auditLogs.entityId, newValues: auditLogs.newValues })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.companyId, ctx.companyId),
        eq(auditLogs.userId, userId),
        sql`${auditLogs.createdAt} = (SELECT a2.created_at FROM audit_logs a2 WHERE a2.id = ${auditId}::uuid)`,
      ),
    );
  if (a.resource === 'bill-payments') {
    return rows.some((r) => r.entityType === 'vendor_credit')
      ? "Can't undo: this Pay Bills save also applied vendor credits to bills, and Undo can only void the payment. Unapply the credits from the bills and void the payment by hand instead."
      : null;
  }
  if (rows.some((r) => r.entityType === 'payment_received' && r.entityId !== entityId)) {
    return "Can't undo: this save also applied the customer's earlier payments to invoices, and Undo can only reverse this payment. Unapply them and change the payment by hand instead.";
  }
  const tookOutOfDeposit =
    rows.some((r) => r.entityType === 'deposit') ||
    rows.some(
      (r) =>
        r.entityType === 'payment_received' &&
        r.entityId === entityId &&
        (r.newValues as { deposit?: unknown } | null)?.deposit === 'removed',
    );
  return tookOutOfDeposit
    ? "Can't undo: this edit also took the payment out of its bank deposit, and Undo can't put it back into that deposit. Change the payment and the deposit by hand instead."
    : null;
}

export interface ArmedUndo {
  token: string;
  label: string;
  kind: UndoKind;
  /** ISO time after which the server refuses the undo. */
  expiresAt: string;
  /** Plain-language toast text, e.g. "Invoice INV-1001 saved." */
  message: string;
}

const VERB: Record<UndoKind, string> = { create: 'saved', update: 'changed', void: 'voided', delete: 'made inactive' };

/**
 * Arm an undo once the action succeeded. For update / void / delete pass the token from
 * prepareUndo; for a create pass the new record's id. A create without an id (a save that
 * recorded no new document, e.g. Pay Bills that only applied credits) or with an id this user
 * did not just create is refused — never guessed or swapped for another record. The audit trail
 * must show that THIS user changed the record after the snapshot — otherwise nothing is armed.
 * Also refused (no Undo offered) when the save had linked effects the inverse can't reverse:
 * a void that released order / billing links, credits or earlier payments applied in the same
 * Pay Bills / Receive Payments save, a payment edit that took it out of its deposit.
 */
export async function commitUndo(
  ctx: ServiceContext,
  input: { resource: string; kind: string; token?: string | null; id?: string | null },
): Promise<ArmedUndo> {
  const userId = requireUser(ctx);
  const a = adapterFor(input.resource);
  assertKind(a, input.kind);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + UNDO_WINDOW_MS);
  const notDone = () =>
    new ServiceError('CONFLICT', `There is nothing to undo: the ${a.noun} was not changed by you just now.`);

  if (input.kind === 'create') {
    // The id must be one this user just created. No id (the save recorded no new document) or
    // another record's id: never guess — offering to undo something else (an earlier save) is
    // worse than offering nothing.
    const id = typeof input.id === 'string' && UUID_RE.test(input.id) ? input.id : null;
    if (!id) throw notDone();
    const recent = new Date(Date.now() - CREATE_MATCH_MS);
    const created = await auditSince(ctx, a.entity, id, userId, recent, ['create']);
    if (!created) throw notDone();
    // Someone else already changed the new record: undoing would throw their work away.
    if (await lastChangedByOther(ctx, a.entity, id, userId)) throw notDone();
    const effects = await unreversibleEffects(ctx, a, id, created.id, userId);
    if (effects) throw new ServiceError('CONFLICT', effects);
    const snap = await a.snapshot(ctx, id);
    const version = await currentVersion(ctx, a.entity, id);
    await pruneOld(ctx);
    const label = a.describe(snap);
    const [row] = await ctx.db
      .insert(undoActions)
      .values({
        companyId: ctx.companyId,
        userId,
        entityType: a.entity,
        entityId: id,
        kind: 'create',
        status: 'armed',
        label,
        snapshot: snap,
        afterVersion: version,
        armedAt: now,
        expiresAt,
      })
      .returning({ id: undoActions.id });
    return { token: row.id, label, kind: 'create', expiresAt: expiresAt.toISOString(), message: `${cap(label)} ${VERB.create}.` };
  }

  assertId(input.token, 'undo');
  const [tok] = await ctx.db
    .select()
    .from(undoActions)
    .where(and(eq(undoActions.id, input.token), eq(undoActions.companyId, ctx.companyId)));
  if (!tok || tok.userId !== userId) throw notFound('Undo');
  if (tok.status !== 'pending' || tok.kind !== input.kind || tok.entityType !== a.entity) throw notDone();
  // Armed right after the save it was prepared for: a token kept for hours could arm a snapshot
  // older than someone else's change since (only the newest audit row is compared).
  if (Date.now() - new Date(tok.createdAt).getTime() > 10 * 60_000) throw notDone();
  // A void that released order / billing links can't be undone (see Adapter.voidLinks).
  const links = input.kind === 'void' ? voidLinksOf(tok.snapshot) : [];
  if (links.length) throw voidLinksError(a, links, tok.snapshot);
  let entityId = tok.entityId!;
  const audit = await auditSince(ctx, a.entity, entityId, userId, tok.createdAt);
  if (!audit || (await lastChangedByOther(ctx, a.entity, entityId, userId))) throw notDone();
  if (input.kind === 'update') {
    const effects = await unreversibleEffects(ctx, a, entityId, audit.id, userId);
    if (effects) throw new ServiceError('CONFLICT', effects);
  }
  // Editing a journal entry replaces it with a new entry (lib/services/journal.ts updateEntry).
  if (a.entity === 'journal_entry' && input.kind === 'update') {
    const replacedBy = (audit.newValues as { replacedBy?: unknown } | null)?.replacedBy;
    if (typeof replacedBy === 'string') entityId = replacedBy;
  }
  const version = await currentVersion(ctx, a.entity, entityId);
  // A list record's delete is undone by making it active again, which needs the row. A record
  // deleted for good (an account that was never used, deleteUnusedAccount) has none left: arming
  // would show "made inactive" with an Undo that can only fail.
  if (input.kind === 'delete' && !version) {
    throw new ServiceError('CONFLICT', `There is nothing to undo: the ${a.noun} was deleted for good, not made inactive.`);
  }
  const [armed] = await ctx.db
    .update(undoActions)
    .set({ status: 'armed', entityId, afterVersion: version, armedAt: now, expiresAt })
    .where(and(eq(undoActions.id, tok.id), eq(undoActions.status, 'pending')))
    .returning();
  if (!armed) throw notDone();
  const label = tok.label ?? a.noun;
  // DELETE of an expense report that was never reimbursed removes it (only a reimbursed one is
  // voided); Undo handles both as a 'void', but the toast says what the person did.
  const status = (tok.snapshot as Snap | null)?.status;
  const verb =
    a.resource === 'expense-reports' && input.kind === 'void' && status !== 'reimbursed' && status !== 'void'
      ? 'deleted'
      : VERB[input.kind];
  return {
    token: tok.id,
    label,
    kind: input.kind,
    expiresAt: expiresAt.toISOString(),
    message: `${cap(label)} ${verb}.`,
  };
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

// ---------------------------------------------------------------------------
// performUndo
// ---------------------------------------------------------------------------

export interface UndoResult extends UndoOutcome {
  token: string;
  entityType: string;
  entityId: string | null;
  kind: UndoKind;
}

async function userName(ctx: ServiceContext, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [u] = await ctx.db.select({ name: users.name, email: users.email }).from(users).where(eq(users.id, id));
  return u ? u.name || u.email : null;
}

/** Undo an armed action. See the module comment for every rule it enforces. */
export async function performUndo(ctx: ServiceContext, token: string): Promise<UndoResult> {
  const userId = requireUser(ctx);
  assertId(token, 'undo');
  const [tok] = await ctx.db
    .select()
    .from(undoActions)
    .where(and(eq(undoActions.id, token), eq(undoActions.companyId, ctx.companyId)));
  if (!tok) throw notFound('Undo');
  if (tok.userId !== userId) {
    throw new ServiceError('FORBIDDEN', 'Only the person who made this change can undo it.');
  }
  if (tok.status === 'undone') throw new ServiceError('CONFLICT', 'This change was already undone.');
  if (tok.status !== 'armed') throw new ServiceError('CONFLICT', 'This change can’t be undone.');
  if (!tok.expiresAt || tok.expiresAt.getTime() < Date.now()) {
    throw new ServiceError(
      'CONFLICT',
      'Too late to undo: Undo is available for 30 seconds after a change. Open the record to change it back by hand.',
    );
  }
  if (tok.entityType === 'reclassify_batch' && tok.entityId) {
    const batchId = tok.entityId;
    assertRoutePermission(ctx, '/api/accountant/reclassify/undo', 'POST');
    await assertAccountantCopyAllowsPath(ctx.db, ctx.companyId, '/api/accountant/reclassify/undo');
    const outcome = await inTransaction(ctx, async (tx) => {
      const [claimed] = await tx.db
        .update(undoActions)
        .set({ status: 'undone', undoneAt: new Date() })
        .where(and(eq(undoActions.id, tok.id), eq(undoActions.status, 'armed')))
        .returning();
      if (!claimed) throw new ServiceError('CONFLICT', 'This change was already undone.');
      const res = await undoReclassifyBatchInTx(tx, batchId);
      const out: UndoOutcome = { message: res.message };
      await tx.db.update(undoActions).set({ result: out as never }).where(eq(undoActions.id, tok.id));
      await writeAudit(tx, {
        action: 'update',
        entityType: 'undo',
        entityId: tok.id,
        oldValues: { kind: 'update', entityType: 'reclassify_batch', entityId: batchId, label: tok.label },
        newValues: { undone: true, ...out },
      });
      return out;
    });
    return { token: tok.id, entityType: 'reclassify_batch', entityId: batchId, kind: 'update', ...outcome };
  }
  const a = Object.values(ADAPTERS).find((x) => x.entity === tok.entityType);
  if (!a || !tok.entityId) throw new ServiceError('CONFLICT', 'This change can’t be undone.');
  const kind = tok.kind as UndoKind;
  const entityId = tok.entityId;
  const [path, method] = inversePermission(a, kind, entityId);
  assertRoutePermission(ctx, path, method);
  // Accountant's Copy (accountant side): only undo what the copy could have saved itself.
  await assertAccountantCopyAllowsPath(ctx.db, ctx.companyId, path);
  // A void that released order / billing links is never re-entered (commitUndo already refuses).
  const links = kind === 'void' ? voidLinksOf(tok.snapshot) : [];
  if (links.length) throw voidLinksError(a, links, tok.snapshot);

  const result = await inTransaction(ctx, async (tx) => {
    // Claim the token first: a second click (or a second tab) finds nothing to claim.
    const [claimed] = await tx.db
      .update(undoActions)
      .set({ status: 'undone', undoneAt: new Date() })
      .where(and(eq(undoActions.id, tok.id), eq(undoActions.status, 'armed')))
      .returning();
    if (!claimed) throw new ServiceError('CONFLICT', 'This change was already undone.');

    // Record locking: refuse when anyone (including this user) changed the record since.
    const version = await currentVersion(tx, a.entity, entityId);
    // A delete armed before commitUndo refused a record deleted for good has no version at all.
    if (!version && (tok.afterVersion || kind === 'delete')) throw new ServiceError('CONFLICT', `Can't undo: the ${a.noun} no longer exists.`);
    if (tok.afterVersion && version && version.getTime() !== tok.afterVersion.getTime()) {
      const [last] = await tx.db
        .select({ userId: auditLogs.userId, at: auditLogs.createdAt })
        .from(auditLogs)
        .where(and(eq(auditLogs.companyId, tx.companyId), eq(auditLogs.entityType, a.entity), eq(auditLogs.entityId, entityId)))
        .orderBy(desc(auditLogs.createdAt))
        .limit(1);
      const who = last?.userId === userId ? 'you' : ((await userName(tx, last?.userId ?? null)) ?? 'someone else');
      throw new ServiceError(
        'CONFLICT',
        `Can't undo: this ${a.noun} was changed again by ${who} after your change, so undoing could overwrite that. Open it to check and change it by hand.`,
        { staleUndo: true },
      );
    }

    const before = (tok.snapshot ?? {}) as Snap;
    let outcome: UndoOutcome;
    if (kind === 'create') outcome = await a.undoCreate(tx, entityId, before);
    else if (kind === 'update') outcome = await a.restore(tx, entityId, before, await a.snapshot(tx, entityId));
    else if (kind === 'void') outcome = await a.undoVoid!(tx, entityId, before);
    else outcome = await a.undoDelete!(tx, entityId, before);

    await tx.db.update(undoActions).set({ result: outcome as never }).where(eq(undoActions.id, tok.id));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'undo',
      entityId: tok.id,
      oldValues: { kind, entityType: a.entity, entityId, label: tok.label },
      newValues: { undone: true, ...outcome },
    });
    return outcome;
  });

  return { token: tok.id, entityType: a.entity, entityId, kind, ...result };
}
