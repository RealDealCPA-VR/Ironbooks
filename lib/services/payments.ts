/**
 * Payments Received (A/R) service.
 *
 * receivePayment (base currency):
 *   Dr  deposit account (bank or Undeposited Funds)   amount
 *   Cr  Accounts Receivable (1200)                    amount
 *
 * Foreign-currency payments: the payment carries its own currency + exchangeRate.
 * The deposit account is debited at the SETTLEMENT rate (amount * paymentRate), but
 * A/R is credited at the rate each invoice was BOOKED at (amountApplied * invoice
 * exchangeRate) so the A/R control account clears to exactly zero when an FX invoice
 * is fully paid. Any difference between the two is realized FX, posted to a
 * find-or-create "Exchange Gain/Loss" expense account (6900): credit = gain,
 * debit = loss.
 *
 * Then for each application, the invoice's amountPaid / balanceDue / status are updated
 * (in transaction currency, via invoices.markPaidAmount).
 * The returned paymentsReceived row's `postedEntryId` links back to the journal entry.
 */
import { appliedExceedsPaymentFixes, fixMoney, overAppliedFixes } from '@/lib/errorFixes';
import { isCustomerRefundSourceAccount } from '@/lib/accountTypes';
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import {
  accounts,
  bouncedChecks,
  creditApplications,
  creditMemos,
  currencies,
  customers,
  depositLines,
  deposits,
  invoices,
  journalEntries,
  journalEntryLines,
  journalItemApplications,
  paymentsReceived,
  paymentApplications,
} from '@/lib/db/schema';
import type Decimal from 'decimal.js';
import { Money, toAmountString } from '@/lib/money';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { systemAccountIdByCodeOrNull } from './accountRoles';
import { assertNotControlAccount, postJournalEntry, postPaymentCreditFxPlugs, voidJournalEntry, type PostingLine } from './posting';
import { armReconciledRepost, confirmReconciledRepost, getEntryReconciliationStatus } from './reconciledEdits';
import { paymentCreditEvents, unappliedAsOf } from './customerCredits'; // p1 fx
import { assertNotCondensed, isCondensedDocument } from './postedEdit';
import { assertPeriodOpen, recordClosingDateException } from './fiscalPeriods';
import { createInvoice, markPaidAmount } from './invoices';
import { applyToInvoice, unapplyCreditApplication } from './creditMemos';
import { docRef } from './docNumbers';
import { removePaymentFromDeposit } from './deposits';
import { assertForeignCurrencyAllowed, effectiveHomeCurrency } from './multiCurrency';
import { foreignCode } from './fxLines';
import { currencyRate, exchangeGainLossLine, toHome } from './exchangeRates';
import { computeDiscount, findTermsRef, type TermsLike, type TermsRow } from './lists/terms';
import { getOrCreateExchangeGainLossAccount } from './currencies';
import {
  type JournalCreditToInvoiceInput,
  type JournalItemPaymentInput,
  type JournalOffsetInput,
  applyJournalCreditsToInvoices,
  applyJournalOffsets,
  applyPaymentToJournalCharges,
  journalOffsetsOf,
  isForeignCurrency,
  listJournalApplications,
  listJournalOpenItems,
  recordJournalChargesPaid,
  reverseJournalApplicationsForPayment,
  validateJournalChargesForPayment,
} from './journalApplications';
import { clearPaymentFxReliefs, ensureLegacyFxRelief, homeAt, invoiceHomeOpenNow, recordPaymentFxRelief } from './fxSubledger'; // p1 fx
import { companyToday } from './salesDates';
import { resolvePaymentMethod } from './salesFormLists';

// ---- Types ------------------------------------------------------------------

export interface PaymentApplication {
  invoiceId: string;
  /** Cash applied to the invoice (may be 0 when only a discount/credit is taken). */
  amountApplied: string | number;
  /**
   * wave2 sales (C3): early-payment discount taken on this invoice. Reduces the invoice's
   * balance like cash does, and is posted Dr discount account / Cr A/R.
   */
  discountAmount?: string | number | null;
}

/** wave2 sales (C4): apply an open credit memo to an invoice as part of this payment. */
export interface PaymentCreditInput {
  creditMemoId: string;
  invoiceId: string;
  amount: string | number;
}

export interface ReceivePaymentInput {
  customerId: string;
  date: Date;
  /** Payment method type (cash|check|credit_card|ach|bank_transfer|other). */
  method: 'cash' | 'check' | 'credit_card' | 'ach' | 'bank_transfer' | 'other';
  /**
   * salesar (B7): the Payment Method list entry ("Visa", "E-Check"). Its type is stored as
   * `method`. Edit: omitted keeps the saved entry while the method type stays the same.
   */
  paymentMethodId?: string | null;
  reference?: string | null;
  /**
   * Total payment amount received from the customer. May be 0 when the "payment" only applies
   * credits and/or discounts (QB lets you apply credits with a zero payment).
   */
  amount: string | number;
  /**
   * GL account where the funds land. Defaults to Undeposited Funds (code 1050).
   * Pass a checking account ID to deposit directly to the bank.
   */
  depositAccountId?: string | null;
  /**
   * Which open invoices this payment covers. Sum may be ≤ amount; any remainder
   * is recorded as `unapplied` on the payment.
   */
  applications: PaymentApplication[];
  /** wave2 sales (C4): credit memos applied to invoices together with this payment. */
  credits?: PaymentCreditInput[] | null;
  /**
   * wave2 sales (C3): account early-payment discounts post to. Defaults to a find-or-create
   * "Sales Discounts" income account (4950) — a contra-income line, like QB's Discounts Given.
   */
  discountAccountId?: string | null;
  memo?: string | null;
  /**
   * ISO 4217 currency code of the payment (e.g. 'EUR'). Defaults to base currency.
   * Each applied invoice must be in the same currency as the payment.
   */
  currency?: string | null;
  /**
   * Exchange rate: base-currency units per 1 payment-currency unit, at settlement.
   * Defaults to 1 (base currency).
   */
  exchangeRate?: string | number | null;
  /**
   * wave2 sales (C4): earlier unapplied payments (customer credit left over from a previous
   * overpayment) applied to invoices or General Journal charges from inside Receive Payments, on a
   * new payment and on an edit (updatePayment applies them from their own payment).
   */
  paymentCredits?: PaymentCreditFromPaymentInput[] | null;
  /**
   * General Journal charges paid by this payment (QB I11): named A/R debits from journal entries,
   * listed in Receive Payments next to the invoices. Home-currency payments only.
   */
  journalItems?: JournalItemPaymentInput[] | null;
  /** General Journal A/R credits applied to invoices together with this payment (no GL). */
  journalCredits?: JournalCreditToInvoiceInput[] | null;
  /**
   * P1: General Journal A/R credits applied to General Journal A/R charges of the same customer
   * (no GL — both lines sit in A/R). QB lets any open credit be applied to any open charge.
   */
  journalOffsets?: JournalOffsetInput[] | null;
  /**
   * Edit only (C1): the payment is in a bank deposit and its amount (or customer, currency,
   * deposit account) changes — take it out of the deposit first, then save the edit. Without it
   * such an edit is refused; edits that keep the amount never need it.
   */
  removeFromDeposit?: boolean;
  /** Edits: the user confirmed QB's "this transaction has been reconciled" warning (reconciledEdits.ts). */
  allowReconciledEdit?: boolean;
}

export interface PaymentCreditFromPaymentInput {
  /** The earlier payment that still has an unapplied balance. */
  paymentId: string;
  /** The invoice it is applied to — or `journalLineId`, a General Journal charge (P1). */
  invoiceId?: string | null;
  journalLineId?: string | null;
  amount: string | number;
}

// ---- Helpers ----------------------------------------------------------------

/** Resolve the Undeposited Funds account id for the company (code 1050). */
async function getUndepositedFundsId(ctx: ServiceContext): Promise<string> {
  const id = await systemAccountIdByCodeOrNull(ctx, '1050');
  const row = id ? { id } : null;
  if (!row) throw new ServiceError('NOT_FOUND', 'Undeposited Funds account (1050) not found.');
  return row.id;
}

/** Resolve the A/R account id for the company (code 1200). */
async function getArAccountId(ctx: ServiceContext): Promise<string> {
  const id = await systemAccountIdByCodeOrNull(ctx, '1200');
  const row = id ? { id } : null;
  if (!row) throw new ServiceError('NOT_FOUND', 'Accounts Receivable account (1200) not found.');
  return row.id;
}

/** Home A/R a stored application relieved (legacy rows: each part converted at the invoice rate). */
function applicationHome(
  a: { amountApplied: string; discountAmount: string | null; amountHome: string | null },
  rate: Decimal,
): Decimal {
  if (a.amountHome !== null && a.amountHome !== undefined) return Money.of(a.amountHome);
  return Money.round2(Money.of(a.amountApplied).times(rate)).plus(
    Money.round2(Money.of(a.discountAmount ?? 0).times(rate)),
  );
}

/** Find an account by code, creating it when missing (new accounts start at a zero balance). */
async function getOrCreateAccount(
  ctx: ServiceContext,
  code: string,
  def: { name: string; type: string; subtype: string },
): Promise<string> {
  // A system number (1050 Undeposited Funds, 1200 A/R…) resolves by kind on a converted chart.
  const found = await systemAccountIdByCodeOrNull(ctx, code);
  if (found) return found;
  const [created] = await ctx.db
    .insert(accounts)
    .values({
      companyId: ctx.companyId,
      code,
      name: def.name,
      type: def.type as never,
      subtype: def.subtype as never,
    })
    .returning();
  return created.id;
}

/** Find or create the Exchange Gain/Loss expense account (code 6900) for realized FX. */
async function getOrCreateExchangeGainLossId(ctx: ServiceContext): Promise<string> {
  // review5 fx: one resolver for every module (QB's "Exchange Gain or Loss" account, never an
  // unrelated account that happens to be numbered 6900).
  return getOrCreateExchangeGainLossAccount(ctx);
}

/** Default early-payment discount account (contra income, QB "Discounts Given"). */
export async function getOrCreateSalesDiscountAccountId(ctx: ServiceContext): Promise<string> {
  return getOrCreateAccount(ctx, '4950', { name: 'Sales Discounts', type: 'revenue', subtype: 'sales' });
}

/** Company-owned account of an allowed type, or a plain-language error. */
async function assertAccount(
  ctx: ServiceContext,
  id: string,
  what: string,
  allowedTypes: string[],
): Promise<{ id: string; type: string; subtype: string | null; code: string | null; name: string }> {
  const [acct] = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, code: accounts.code, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.companyId, ctx.companyId)));
  if (!acct) throw notFound(what);
  if (!allowedTypes.includes(acct.type)) {
    throw validation(`${what} must be ${allowedTypes.map((t) => (t === 'revenue' ? 'an income' : `an ${t}`)).join(' or ')} account.`);
  }
  return acct;
}

// ---- Early-payment discount terms (C3) ----------------------------------------

/** Parsed early-payment terms, e.g. "2% 10 Net 30" → { percent: 2, discountDays: 10, netDays: 30 }. */
export interface DiscountTerms {
  percent: string;
  discountDays: number;
  netDays: number | null;
}

/**
 * Parse a terms code/name carrying an early-payment discount: '2_10_net_30', '2% 10 Net 30',
 * '2/10 n/30', '1% 15 net 45'. Returns null for terms without a discount ('net_30', …).
 *
 * Legacy fallback: suggestEarlyPaymentDiscounts resolves the terms on the Terms list first
 * (lib/services/lists/terms.ts) and only parses free text that is not on the list.
 */
export function parseDiscountTerms(terms: string | null | undefined): DiscountTerms | null {
  if (!terms) return null;
  const t = terms.toLowerCase().replace(/_/g, ' ').trim();
  const m =
    /^(\d+(?:\.\d+)?)\s*%?\s*(?:\/|\s)\s*(\d+)(?:\s*(?:,|\s)\s*(?:net|n)\s*\/?\s*(\d+))?/.exec(t);
  if (!m) return null;
  const percent = Number(m[1]);
  const days = Number(m[2]);
  if (!(percent > 0 && percent < 100) || !(days > 0)) return null;
  return { percent: m[1], discountDays: days, netDays: m[3] ? Number(m[3]) : null };
}

export interface DiscountSuggestion {
  invoiceId: string;
  /** The terms the discount comes from: the invoice's, else (invoice saved without terms) the customer's. */
  terms: string | null;
  /** 'list': a Terms list entry; 'text': older free text that is not on the list; null: no terms. */
  termsSource: 'list' | 'text' | null;
  /** Discount percent the terms offer ('0' when they offer none). */
  percent: string;
  /** Last day the discount can be taken (ISO), or null when the terms carry no discount. */
  discountDate: string | null;
  eligible: boolean;
  /** The invoice amount the percent applies to: its total, less any retainage held back. */
  invoiceAmount: string;
  /** Early-payment discounts other payments already took on this invoice. */
  alreadyTaken: string;
  /** What the invoice still owes (with the edited payment's own amounts handed back). */
  openBalance: string;
  /** Suggested discount (0 when not eligible). */
  suggested: string;
}

/**
 * C3: suggest the early-payment discount for paying the customer's open invoices (or `invoiceIds`)
 * on `paymentDate`, as QuickBooks does: the terms' discount percent of the invoice AMOUNT (not of
 * the balance left after part payments) when paid on or before the discount date, less discounts
 * already taken on the invoice, never more than it still owes.
 *
 * The terms are the invoice's own (an invoice saved without terms falls back to the customer's),
 * resolved on the Terms list (id, code or name — lib/services/lists/terms.ts; standard and
 * date-driven); free text that is not on the list (older invoices) is parsed as '2% 10 Net 30'.
 * `paymentId`: the payment being edited — its own cash, discount and credits are handed back to
 * the invoices it paid and its discount does not count as already taken.
 */
export async function suggestEarlyPaymentDiscounts(
  ctx: ServiceContext,
  input: { customerId: string; paymentDate: Date; invoiceIds?: string[]; paymentId?: string | null },
): Promise<DiscountSuggestion[]> {
  const [cust] = await ctx.db
    .select({ terms: customers.terms, termsId: customers.termsId })
    .from(customers)
    .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, input.customerId)));
  if (!cust) throw notFound('Customer');

  // The payment being edited: what it put on each invoice comes back (as the form shows it).
  const giveBack = new Map<string, Decimal>();
  const addBack = (invoiceId: string | null, amt: Decimal) => {
    if (invoiceId) giveBack.set(invoiceId, (giveBack.get(invoiceId) ?? Money.zero()).plus(amt));
  };
  const editingId = input.paymentId ?? null;
  if (editingId) {
    const [p] = await ctx.db
      .select({ id: paymentsReceived.id })
      .from(paymentsReceived)
      .where(and(eq(paymentsReceived.id, editingId), eq(paymentsReceived.companyId, ctx.companyId)));
    if (!p) throw notFound('Payment');
    for (const a of await ctx.db
      .select({ invoiceId: paymentApplications.invoiceId, applied: paymentApplications.amountApplied, discount: paymentApplications.discountAmount })
      .from(paymentApplications)
      .where(eq(paymentApplications.paymentId, editingId))) {
      addBack(a.invoiceId, Money.of(a.applied).plus(Money.of(a.discount ?? 0)));
    }
    for (const c of await ctx.db
      .select({ invoiceId: creditApplications.invoiceId, amount: creditApplications.amount })
      .from(creditApplications)
      .where(and(eq(creditApplications.companyId, ctx.companyId), eq(creditApplications.paymentId, editingId)))) {
      addBack(c.invoiceId, Money.of(c.amount));
    }
    for (const j of await ctx.db
      .select({ invoiceId: journalItemApplications.invoiceId, amount: journalItemApplications.amount })
      .from(journalItemApplications)
      .where(
        and(
          eq(journalItemApplications.companyId, ctx.companyId),
          eq(journalItemApplications.paymentId, editingId),
          eq(journalItemApplications.kind, 'invoice_credit'),
        ),
      )) {
      addBack(j.invoiceId, Money.of(j.amount));
    }
  }

  const openStatus = inArray(invoices.status, ['open', 'partial', 'overdue']);
  const conds = [
    eq(invoices.companyId, ctx.companyId),
    eq(invoices.customerId, input.customerId),
    giveBack.size > 0 ? or(openStatus, inArray(invoices.id, [...giveBack.keys()]))! : openStatus,
    ne(invoices.status, 'void'),
    ne(invoices.status, 'draft'),
  ];
  if (input.invoiceIds?.length) conds.push(inArray(invoices.id, input.invoiceIds));
  const rows = await ctx.db
    .select({
      id: invoices.id,
      date: invoices.date,
      terms: invoices.terms,
      total: invoices.total,
      retainage: invoices.retainageAmount,
      balanceDue: invoices.balanceDue,
    })
    .from(invoices)
    .where(and(...conds))
    .orderBy(invoices.date, invoices.invoiceNumber);
  if (rows.length === 0) return [];

  // Discounts other (live) payments already took on these invoices.
  const takenRows = await ctx.db
    .select({
      invoiceId: paymentApplications.invoiceId,
      taken: sql<string>`COALESCE(SUM(CAST(${paymentApplications.discountAmount} AS NUMERIC)), 0)`,
    })
    .from(paymentApplications)
    .innerJoin(paymentsReceived, eq(paymentsReceived.id, paymentApplications.paymentId))
    .where(
      and(
        eq(paymentsReceived.companyId, ctx.companyId),
        inArray(paymentApplications.invoiceId, rows.map((r) => r.id)),
        isNull(paymentsReceived.voidedAt),
        isNull(paymentsReceived.bouncedAt),
        ...(editingId ? [ne(paymentApplications.paymentId, editingId)] : []),
      ),
    )
    .groupBy(paymentApplications.invoiceId);
  const taken = new Map(takenRows.map((t) => [t.invoiceId, Money.round2(t.taken)]));

  // Terms list entries by reference, resolved once per distinct reference.
  const customerRef = cust.termsId ?? cust.terms ?? null;
  const termsCache = new Map<string, TermsRow | null>();
  for (const r of rows) {
    const ref = r.terms ?? customerRef;
    if (ref && !termsCache.has(ref)) termsCache.set(ref, await findTermsRef(ctx, ref));
  }

  const out: DiscountSuggestion[] = [];
  for (const r of rows) {
    const openBalance = Money.round2(Money.of(r.balanceDue).plus(giveBack.get(r.id) ?? Money.zero()));
    if (!openBalance.greaterThan(0)) continue;
    const invoiceAmount = Money.round2(Money.of(r.total).minus(Money.of(r.retainage ?? 0)));
    const alreadyTaken = taken.get(r.id) ?? Money.zero();
    const ref = r.terms ?? customerRef;
    const listRow = ref ? termsCache.get(ref) ?? null : null;
    let terms: TermsLike | null = listRow as TermsLike | null;
    let termsSource: DiscountSuggestion['termsSource'] = listRow ? 'list' : null;
    if (!terms) {
      const parsed = parseDiscountTerms(ref);
      if (parsed) {
        terms = { kind: 'standard', discountPercent: parsed.percent, discountDays: parsed.discountDays, netDays: parsed.netDays };
        termsSource = 'text';
      }
    }
    const base = {
      invoiceId: r.id,
      terms: listRow ? listRow.name : ref,
      termsSource,
      invoiceAmount: toAmountString(invoiceAmount),
      alreadyTaken: toAmountString(alreadyTaken),
      openBalance: toAmountString(openBalance),
    };
    if (!terms) {
      out.push({ ...base, percent: '0', discountDate: null, eligible: false, suggested: '0.00' });
      continue;
    }
    const d = computeDiscount(terms, r.date, input.paymentDate, toAmountString(invoiceAmount));
    let suggested = d.eligible ? Money.of(d.amount ?? 0).minus(alreadyTaken) : Money.zero();
    if (suggested.greaterThan(openBalance)) suggested = openBalance;
    if (suggested.lessThan(0)) suggested = Money.zero();
    out.push({
      ...base,
      percent: d.percent,
      discountDate: d.discountDate ? d.discountDate.toISOString().slice(0, 10) : null,
      eligible: d.eligible,
      suggested: toAmountString(suggested),
    });
  }
  return out;
}

// ---- Available credits (C4) ---------------------------------------------------

export interface AvailableCredit {
  /** 'journal_entry': a General Journal A/R credit; `id` is the journal LINE id. */
  kind: 'credit_memo' | 'payment' | 'journal_entry';
  id: string;
  /** Credit memo number, or the payment's reference. */
  ref: string;
  date: string;
  /** What is left, in the credit's own currency. */
  available: string;
  /**
   * salesar (C4): the credit's currency (null = home). Credit memos and General Journal credits are
   * home currency; an unapplied payment is in the currency it was received in.
   */
  currency: string | null;
}

/**
 * Open credits a customer can use in Receive Payments: credit memos, unapplied payments and
 * General Journal A/R credits (I11). Home-currency credits only unless `includeForeign` (C4:
 * Receive Payments also offers an unapplied payment in a foreign currency, for invoices in that
 * currency; the credit-limit check adds the rest up in home currency).
 */
export async function listAvailableCredits(
  ctx: ServiceContext,
  customerId: string,
  opts: { includeForeign?: boolean } = {},
): Promise<AvailableCredit[]> {
  const memos = await ctx.db
    .select({ id: creditMemos.id, memoNumber: creditMemos.memoNumber, refNumber: creditMemos.refNumber, date: creditMemos.date, unapplied: creditMemos.unapplied })
    .from(creditMemos)
    .where(
      and(
        eq(creditMemos.companyId, ctx.companyId),
        eq(creditMemos.customerId, customerId),
        ne(creditMemos.status, 'void'),
        sql`CAST(${creditMemos.unapplied} AS NUMERIC) > 0`,
      ),
    );
  const payRows = await ctx.db
    .select({
      id: paymentsReceived.id,
      reference: paymentsReceived.reference,
      date: paymentsReceived.date,
      unapplied: paymentsReceived.unapplied,
      currency: paymentsReceived.currency,
    })
    .from(paymentsReceived)
    .where(
      and(
        eq(paymentsReceived.companyId, ctx.companyId),
        eq(paymentsReceived.customerId, customerId),
        isNull(paymentsReceived.voidedAt),
        isNull(paymentsReceived.bouncedAt),
        sql`CAST(${paymentsReceived.unapplied} AS NUMERIC) > 0`,
      ),
    );
  // A payment's Currency holding the home code (any case) is a home payment.
  const pays: Array<(typeof payRows)[number]> = [];
  for (const p of payRows) {
    const currency = await normalizeCurrency(ctx, p.currency);
    if (currency && !opts.includeForeign) continue;
    pays.push({ ...p, currency });
  }
  const out: AvailableCredit[] = [
    ...memos.map((m) => ({
      kind: 'credit_memo' as const,
      id: m.id,
      ref: `Credit Memo #${docRef(m.refNumber, m.memoNumber)}`,
      date: m.date.toISOString().slice(0, 10),
      available: toAmountString(m.unapplied),
      currency: null,
    })),
    ...pays.map((p) => ({
      kind: 'payment' as const,
      id: p.id,
      ref: p.reference ? `Unapplied payment ${p.reference}` : 'Unapplied payment',
      date: p.date.toISOString().slice(0, 10),
      available: toAmountString(p.unapplied),
      currency: p.currency,
    })),
    ...(await listJournalOpenItems(ctx, 'ar', customerId)).credits.map((j) => ({
      kind: 'journal_entry' as const,
      id: j.journalLineId,
      ref: j.ref,
      date: j.date,
      available: j.open,
      currency: null,
    })),
  ];
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// ---- Public API -------------------------------------------------------------

/**
 * Record a payment received from a customer, post the GL entry, and apply the
 * payment to one or more open invoices.
 *
 * Posting:
 *   Dr  depositAccount    amount     (asset increases — cash/undeposited funds)
 *   Dr  discount account  discounts  (early-payment discounts taken, C3)
 *   Cr  A/R (1200)        amount + discounts
 *
 * Credit memos listed in `credits` are applied in the same transaction (no GL — the memo
 * credited A/R when it was saved). Every invoice's cash + discount + credits must fit its
 * balance due.
 *
 * The answer carries `creditsApplied`: one total of every credit this save used, as Pay Bills
 * answers it (billPayments.ts payBillsWithCredits). Applying a credit posts no new entry, so the
 * cash `amount` alone would judge a $1 payment that applies a $50,000 credit at $1 (the agent
 * policy's two-person rule and a standing permission's amount limit read this total).
 */
export async function receivePayment(ctx: ServiceContext, input: ReceivePaymentInput) {
  return inTransaction(ctx, async (tx) => {
    const paymentCredits = input.paymentCredits ?? [];
    // Added up once the save went through: every amount has been checked by then.
    if (paymentCredits.length === 0) return { ...(await postPayment(tx, input, null)), creditsApplied: creditsAppliedBy(input) };

    // C4: apply earlier unapplied payments first (no new GL — that money already credited A/R
    // when it was received). postPayment then re-reads invoice balances, so cash + discounts +
    // credits + earlier payments together can never exceed what an invoice owes.
    const lastPaymentId = await applyEarlierPayments(tx, input, null);

    if (hasNewMoney(input)) {
      return { ...(await postPayment(tx, { ...input, paymentCredits: null }, null)), creditsApplied: creditsAppliedBy(input) };
    }
    // Only earlier payments were used: no new payment is recorded (as in QuickBooks).
    const [payment] = await tx.db
      .select()
      .from(paymentsReceived)
      .where(eq(paymentsReceived.id, lastPaymentId!));
    return { payment, entry: null, creditsApplied: creditsAppliedBy(input) };
  });
}

/**
 * The credits one Receive Payments save applies, added up (decimal text): credit memos (`credits`),
 * earlier payments (`paymentCredits`), General Journal credits applied to invoices
 * (`journalCredits`) and to General Journal charges (`journalOffsets`). Each part is rounded to the
 * cent as the services that apply it round it; the save is refused when any of them does not fit.
 */
function creditsAppliedBy(input: ReceivePaymentInput): string {
  let total = Money.zero();
  const parts: Array<{ amount: string | number }> = [
    ...(input.credits ?? []),
    ...(input.paymentCredits ?? []),
    ...(input.journalCredits ?? []),
    ...(input.journalOffsets ?? []),
  ];
  for (const p of parts) total = total.plus(Money.round2(p.amount));
  return toAmountString(total);
}

/** True when the request does more than re-use earlier payments (so a payment is recorded). */
function hasNewMoney(input: ReceivePaymentInput): boolean {
  return (
    Money.round2(input.amount).greaterThan(0) ||
    input.applications.length > 0 ||
    (input.credits ?? []).length > 0 ||
    (input.journalItems ?? []).length > 0 ||
    (input.journalCredits ?? []).length > 0 ||
    (input.journalOffsets ?? []).length > 0
  );
}

/**
 * C4: apply earlier unapplied payments of the customer to invoices or General Journal charges
 * (inside the caller's transaction). `excludeId` is the payment being edited — it can't be its
 * own credit. Returns the id of the last earlier payment used.
 *
 * salesar C4: one earlier payment can be split across several invoices (its parts together never
 * more than it has left — applyPayment checks the sum inside this transaction). It must be in the
 * currency of the payment being received (a EUR credit on EUR invoices with a EUR payment; mixed
 * currencies are refused); the realized FX of a foreign credit is posted by the fx subledger rules
 * (postFxAdjustmentForApplication), dated with this payment, not today.
 */
async function applyEarlierPayments(
  tx: ServiceContext,
  input: ReceivePaymentInput,
  excludeId: string | null,
): Promise<string | null> {
  const customerId = input.customerId;
  const paymentCredits = input.paymentCredits ?? [];
  const receivingCurrency = await normalizeCurrency(tx, input.currency);
  // A request that only re-uses earlier payments and names no currency records no payment of its
  // own: each earlier payment is used in its own currency (applyPayment matches the invoices).
  const anyCurrency = !excludeId && !hasNewMoney(input) && !(input.currency ?? '').trim();
  type Use = {
    invoices: Array<{ invoiceId: string; amountApplied: string }>;
    journal: Array<{ journalLineId: string; amount: string }>;
  };
  const byPayment = new Map<string, Use>();
  for (const pc of paymentCredits) {
    const amt = Money.round2(pc.amount);
    if (!amt.greaterThan(0)) throw validation('Each earlier payment used must be greater than zero.');
    if (Boolean(pc.invoiceId) === Boolean(pc.journalLineId)) {
      throw validation('Pick the invoice or General Journal charge each earlier payment is applied to.');
    }
    if (excludeId && pc.paymentId === excludeId) {
      throw validation('A payment cannot be used as a credit on itself.');
    }
    const use = byPayment.get(pc.paymentId) ?? { invoices: [], journal: [] };
    if (pc.invoiceId) {
      const same = use.invoices.find((l) => l.invoiceId === pc.invoiceId);
      if (same) same.amountApplied = toAmountString(Money.of(same.amountApplied).plus(amt));
      else use.invoices.push({ invoiceId: pc.invoiceId, amountApplied: toAmountString(amt) });
    } else {
      use.journal.push({ journalLineId: pc.journalLineId!, amount: toAmountString(amt) });
    }
    byPayment.set(pc.paymentId, use);
  }
  let last: string | null = null;
  for (const [paymentId, use] of byPayment) {
    const [earlier] = await tx.db
      .select({
        customerId: paymentsReceived.customerId,
        bouncedAt: paymentsReceived.bouncedAt,
        voidedAt: paymentsReceived.voidedAt,
        currency: paymentsReceived.currency,
        date: paymentsReceived.date,
      })
      .from(paymentsReceived)
      .where(and(eq(paymentsReceived.id, paymentId), eq(paymentsReceived.companyId, tx.companyId)));
    if (!earlier) throw notFound('Earlier payment');
    if (earlier.customerId !== customerId) {
      throw validation('An earlier payment you tried to use belongs to a different customer.');
    }
    if (earlier.voidedAt) throw validation('An earlier payment you tried to use is void, so it has no credit left.');
    if (earlier.bouncedAt) throw validation('An earlier payment you tried to use bounced, so it has no credit left.');
    // salesar C4: one currency per payment — a credit is used in the currency it was received in.
    const earlierCurrency = await normalizeCurrency(tx, earlier.currency);
    if (!anyCurrency && earlierCurrency !== receivingCurrency) {
      throw validation(
        `The earlier payment you tried to use is in ${earlierCurrency ?? 'your home currency'}, but this payment is in ${receivingCurrency ?? 'your home currency'}. Use it on a ${earlierCurrency ?? 'home-currency'} payment, on invoices in ${earlierCurrency ?? 'your home currency'}.`,
      );
    }
    // The application happens with this payment (never before the credit existed): any realized
    // FX on a foreign credit is dated then.
    const applyDate = input.date && input.date.getTime() > earlier.date.getTime() ? input.date : earlier.date;
    if (use.invoices.length > 0) await applyPayment(tx, { paymentId, applications: use.invoices }, { date: applyDate });
    if (use.journal.length > 0) await applyPaymentToJournalCharges(tx, { paymentId, items: use.journal });
    last = paymentId;
  }
  return last;
}

/**
 * Normalise a currency code: upper case; the home currency (or blank) becomes null. review5 fx: the
 * home code as invoices resolve it (also without a base row), so a bank tagged with the home code
 * takes home payments and a payment typed in the home code is a home payment.
 */
async function normalizeCurrency(ctx: ServiceContext, code: string | null | undefined): Promise<string | null> {
  if (!(code ?? '').trim()) return null;
  return foreignCode(code, await effectiveHomeCurrency(ctx));
}

/**
 * Currency + settlement rate of a received payment. A home-currency payment always settles at 1.
 * A foreign one uses the rate typed on the payment, or the currency list's current rate (QB fills
 * the exchange rate in from the currency list). Rounded to the column's 8 decimals (review5 fx: the
 * same precision as the currency list and the invoices — it was 6, so a payment at the very rate its
 * invoice was booked at showed a realized gain / loss) so every later calculation (refunds,
 * apply-later) uses exactly the stored rate.
 */
export async function resolvePaymentCurrency(
  ctx: ServiceContext,
  input: { currency?: string | null; exchangeRate?: string | number | null },
): Promise<{ currency: string | null; rate: ReturnType<typeof Money.of> }> {
  const currency = await normalizeCurrency(ctx, input.currency);
  if (!currency) return { currency: null, rate: Money.of(1) };
  await assertForeignCurrencyAllowed(ctx, currency); // A2: Multiple Currencies off
  let rate: ReturnType<typeof Money.of>;
  if (input.exchangeRate !== undefined && input.exchangeRate !== null && String(input.exchangeRate).trim() !== '') {
    rate = Money.of(input.exchangeRate);
  } else {
    const [row] = await ctx.db
      .select({ rateToBase: currencies.rateToBase })
      .from(currencies)
      .where(and(eq(currencies.companyId, ctx.companyId), eq(currencies.code, currency)));
    if (!row) {
      throw validation(
        `${currency} is not in your currency list. Add it under Currencies (with an exchange rate) or type the exchange rate.`,
      );
    }
    rate = Money.of(row.rateToBase);
  }
  if (!rate.isFinite() || !rate.greaterThan(0)) throw validation('Exchange rate must be positive.');
  if (rate.greaterThan(1_000_000)) throw validation('The exchange rate is too large.');
  rate = Money.of(rate.toFixed(8));
  if (!rate.greaterThan(0)) throw validation('Exchange rate must be positive.');
  return { currency, rate };
}

/**
 * Validate + post a payment (create, or re-post an edited one onto `existingId`). Runs INSIDE
 * the caller's transaction so an edit's reversal and re-post commit or roll back together.
 */
async function postPayment(
  tx: ServiceContext,
  input: ReceivePaymentInput,
  existingId: string | null,
) {
  // --- Validate customer belongs to this company ---
  const [customer] = await tx.db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.id, input.customerId), eq(customers.companyId, tx.companyId)));
  if (!customer) throw notFound('Customer');

  // --- Validate amount ---
  const totalAmount = Money.round2(input.amount);
  if (totalAmount.lessThan(0)) throw validation('Payment amount cannot be negative.');
  const credits = input.credits ?? [];

  // --- Validate currency / exchange rate (defaults: home currency at 1.0; a foreign payment
  //     without a rate takes the currency list's rate) ---
  const { currency: paymentCurrency, rate: paymentRate } = await resolvePaymentCurrency(tx, input);

  // --- Validate and sum applications ---
  let sumApplied = Money.zero();
  let sumDiscount = Money.zero();
  for (const app of input.applications) {
    const applied = Money.round2(app.amountApplied ?? 0);
    const discount = Money.round2(app.discountAmount ?? 0);
    if (applied.lessThan(0)) throw validation('Applied amounts cannot be negative.');
    if (discount.lessThan(0)) throw validation('A discount cannot be negative.');
    if (!applied.greaterThan(0) && !discount.greaterThan(0)) {
      throw validation('Each applied amount must be greater than zero.');
    }
    sumApplied = sumApplied.plus(applied);
    sumDiscount = sumDiscount.plus(discount);
  }
  // I11: General Journal charges paid with this payment (cash, like an invoice application).
  const journalItems = input.journalItems ?? [];
  const journalCredits = input.journalCredits ?? [];
  const journalOffsets = input.journalOffsets ?? [];
  const sumJournal = await validateJournalChargesForPayment(tx, {
    customerId: input.customerId,
    items: journalItems,
    foreignPayment: await isForeignCurrency(tx, paymentCurrency),
  });
  if (sumApplied.plus(sumJournal).greaterThan(totalAmount)) {
    throw validation(
      `Sum of applications (${toAmountString(sumApplied.plus(sumJournal))}) exceeds payment amount (${toAmountString(totalAmount)}).`,
      undefined,
      // Fix: raise the amount received to what was applied, or trim the last invoice application.
      appliedExceedsPaymentFixes({
        paymentAmount: totalAmount.minus(sumJournal),
        applications: input.applications.map((a, i) => ({
          path: `applications.${i}.amountApplied`,
          amount: Money.round2(a.amountApplied ?? 0),
          label: 'the last invoice',
        })),
      }).map((f) =>
        f.id === 'payment-raise'
          ? {
              ...f,
              label: `Change the amount received to ${fixMoney(sumApplied.plus(sumJournal))}`,
              patch: [{ op: 'set' as const, path: 'amount', value: toAmountString(sumApplied.plus(sumJournal)) }],
            }
          : f,
      ),
    );
  }
  let sumCredits = Money.zero();
  for (const c of [...credits, ...journalCredits, ...journalOffsets]) {
    const amt = Money.round2(c.amount);
    if (!amt.greaterThan(0)) throw validation('Each credit applied must be greater than zero.');
    sumCredits = sumCredits.plus(amt);
  }
  if (!totalAmount.greaterThan(0) && !sumDiscount.greaterThan(0) && !sumCredits.greaterThan(0)) {
    throw validation('Payment amount must be greater than zero.');
  }

  // --- Verify all referenced invoices belong to this company and customer ---
  const invoiceIds = input.applications.map((a) => a.invoiceId);

  // Reject duplicate invoice ids: two applications against the same invoice would each
  // be validated against the SAME original balanceDue, bypassing the over-application
  // guard and desyncing the A/R control account from the open-invoice subledger.
  if (new Set(invoiceIds).size !== invoiceIds.length) {
    throw validation(
      'Duplicate invoiceId in applications — combine the amounts into a single application per invoice.',
    );
  }

  const allInvoiceIds = [
    ...new Set([...invoiceIds, ...credits.map((c) => c.invoiceId), ...journalCredits.map((c) => c.invoiceId)]),
  ];
  const invoiceRows =
    allInvoiceIds.length > 0
      ? await tx.db
          .select({
            id: invoices.id,
            invoiceNumber: invoices.invoiceNumber,
            customerId: invoices.customerId,
            balanceDue: invoices.balanceDue,
            amountPaid: invoices.amountPaid,
            status: invoices.status,
            refNumber: invoices.refNumber,
            currency: invoices.currency,
            exchangeRate: invoices.exchangeRate,
          })
          .from(invoices)
          .where(and(eq(invoices.companyId, tx.companyId), inArray(invoices.id, allInvoiceIds)))
      : [];
  for (const r of invoiceRows) r.currency = await normalizeCurrency(tx, r.currency);

  const invoiceById = new Map(invoiceRows.map((r) => [r.id, r]));
  const requestedByInvoice = new Map<string, ReturnType<typeof Money.zero>>();
  const addRequested = (id: string, amt: ReturnType<typeof Money.zero>) =>
    requestedByInvoice.set(id, (requestedByInvoice.get(id) ?? Money.zero()).plus(amt));
  const checkInvoice = (invoiceId: string) => {
    const inv = invoiceById.get(invoiceId);
    if (!inv) throw notFound(`Invoice ${invoiceId}`);
    // Named by the number people see on the invoice, not its internal id.
    if (inv.customerId !== input.customerId) {
      throw validation(`Invoice #${docRef(inv.refNumber, inv.invoiceNumber)} does not belong to the specified customer.`);
    }
    if (inv.status === 'void') {
      throw validation(`Invoice #${docRef(inv.refNumber, inv.invoiceNumber)} is voided and cannot receive payments.`);
    }
    if (inv.status === 'draft') {
      // A draft (pending) invoice has not been posted to A/R yet, so paying it would take
      // money off A/R that was never put there.
      throw validation(`Invoice #${docRef(inv.refNumber, inv.invoiceNumber)} is still a draft. Post it before receiving a payment against it.`);
    }
    return inv;
  };
  for (const app of input.applications) {
    const inv = checkInvoice(app.invoiceId);
    // The balanceDue comparison below is in TRANSACTION currency, so the invoice's
    // currency must match the payment's currency.
    if ((inv.currency ?? null) !== paymentCurrency) {
      throw validation(
        `Invoice #${docRef(inv.refNumber, inv.invoiceNumber)} is in ${inv.currency ?? 'your home currency'}, but this payment is in ${paymentCurrency ?? 'your home currency'}. Receive it in the invoice's currency.`,
      );
    }
    addRequested(app.invoiceId, Money.round2(app.amountApplied ?? 0).plus(Money.round2(app.discountAmount ?? 0)));
  }
  // salesar C4: one currency per payment. Credit memos and General Journal credits are recorded in
  // home currency, so they go with home-currency payments only (a foreign customer's credit is an
  // unapplied payment in its currency — paymentCredits).
  if (paymentCurrency && credits.length + journalCredits.length > 0) {
    throw validation(
      `Credit memos and General Journal credits are in your home currency, so they can't be used on this ${paymentCurrency} payment. Use them on a home-currency payment.`,
    );
  }
  for (const c of [...credits, ...journalCredits]) {
    const inv = checkInvoice(c.invoiceId);
    if (inv.currency) {
      throw validation(`Credits can only be applied to invoices in your home currency (invoice #${docRef(inv.refNumber, inv.invoiceNumber)}).`);
    }
    addRequested(c.invoiceId, Money.round2(c.amount));
  }
  // Reject over-application: cash + discount + credits on one invoice cannot exceed its balance
  // due, otherwise amountPaid is inflated above the invoice total and funds are lost.
  for (const [invoiceId, requested] of requestedByInvoice) {
    const inv = invoiceById.get(invoiceId)!;
    if (requested.greaterThan(Money.of(inv.balanceDue))) {
      // Fix: apply exactly what the invoice still owes (after its discount and credits).
      const appIdx = input.applications.findIndex((a) => a.invoiceId === invoiceId);
      const cash = appIdx >= 0 ? Money.round2(input.applications[appIdx].amountApplied ?? 0) : Money.zero();
      throw validation(
        `Cash, discount and credits on invoice #${docRef(inv.refNumber, inv.invoiceNumber)} (${toAmountString(requested)}) add up to more than its balance due (${toAmountString(inv.balanceDue)}).`,
        { invoiceId, balanceDue: toAmountString(inv.balanceDue), requested: toAmountString(requested) },
        appIdx >= 0
          ? overAppliedFixes({
              path: `applications.${appIdx}.amountApplied`,
              balanceDue: inv.balanceDue,
              otherApplied: requested.minus(cash),
              label: `invoice #${docRef(inv.refNumber, inv.invoiceNumber)}`,
            })
          : [],
      );
    }
  }

  // Credit memos: same customer, not void, enough unapplied credit.
  const memoIds = [...new Set(credits.map((c) => c.creditMemoId))];
  if (memoIds.length > 0) {
    const memoRows = await tx.db
      .select({ id: creditMemos.id, customerId: creditMemos.customerId, status: creditMemos.status, unapplied: creditMemos.unapplied, memoNumber: creditMemos.memoNumber, refNumber: creditMemos.refNumber })
      .from(creditMemos)
      .where(and(eq(creditMemos.companyId, tx.companyId), inArray(creditMemos.id, memoIds)));
    const memoById = new Map(memoRows.map((m) => [m.id, m]));
    for (const id of memoIds) {
      const found = memoById.get(id);
      if (!found) throw notFound(`Credit memo ${id}`);
      const m = { ...found, memoNumber: docRef(found.refNumber, found.memoNumber) };
      if (m.customerId !== input.customerId) {
        throw validation(`Credit Memo #${m.memoNumber} belongs to a different customer.`);
      }
      if (m.status === 'void') throw validation(`Credit Memo #${m.memoNumber} is voided.`);
      const want = credits
        .filter((c) => c.creditMemoId === id)
        .reduce((s, c) => s.plus(Money.round2(c.amount)), Money.zero());
      if (want.greaterThan(Money.of(m.unapplied))) {
        throw validation(
          `Credit Memo #${m.memoNumber} only has ${toAmountString(m.unapplied)} of credit left (tried to use ${toAmountString(want)}).`,
        );
      }
    }
  }

  // --- Resolve deposit account (default: Undeposited Funds) ---
  const depositAccountId = input.depositAccountId ?? (await getUndepositedFundsId(tx));
  const depAcct = await assertAccount(tx, depositAccountId, 'Deposit account', ['asset']);
  // A/R and A/P can never be the "Deposit to" account (QB invariant I11).
  assertNotControlAccount(depAcct, 'Deposit to');
  if (depAcct.subtype === 'accounts_receivable' || depAcct.subtype === 'inventory') {
    throw validation('Deposit account must be a bank account or Undeposited Funds.');
  }
  // review5 fx: QB lists only accounts in the payment's currency or the home currency under
  // "Deposit to". A payment banked in a third currency (or a home payment in a foreign bank)
  // would post a list-rate conversion of the home amount as that account's own-currency amount.
  {
    const [depCur] = await tx.db.select({ currency: accounts.currency }).from(accounts).where(eq(accounts.id, depositAccountId));
    const depCode = await normalizeCurrency(tx, depCur?.currency ?? null);
    if (depCode && depCode !== paymentCurrency) {
      throw validation(
        `"${depAcct.name}" is a ${depCode} account. Deposit this ${paymentCurrency ?? 'home-currency'} payment into ${paymentCurrency ? `a ${paymentCurrency} account or ` : ''}a home-currency account (or Undeposited Funds).`,
      );
    }
  }

  // --- Discount account (only when a discount is taken) ---
  let discountAccountId: string | null = null;
  if (sumDiscount.greaterThan(0)) {
    if (input.discountAccountId) {
      await assertAccount(tx, input.discountAccountId, 'Discount account', ['revenue', 'expense']);
      discountAccountId = input.discountAccountId;
    } else {
      discountAccountId = await getOrCreateSalesDiscountAccountId(tx);
    }
  }

  const arAccountId = await getArAccountId(tx);
  const amountStr = toAmountString(totalAmount);
  const unapplied = Money.sub(totalAmount, sumApplied).minus(sumJournal);

  // --- Base-currency GL amounts ---
  // Deposit account is debited at the settlement rate. A/R is credited at the rate each
  // invoice was BOOKED at (plus any unapplied remainder at the settlement rate), so the
  // A/R control account clears exactly what createInvoice debited. The difference is
  // realized FX gain/loss. Discounts are converted at the invoice's booked rate on both sides.
  const cashBase = Money.round2(Money.mul(totalAmount, paymentRate));
  // review5 fx: money received that is worth nothing in home currency would be saved with no
  // ledger entry at all (as the bill, check and deposit forms say, it is too small to convert).
  if (paymentCurrency && totalAmount.greaterThan(0) && !cashBase.greaterThan(0)) {
    throw validation('This payment is too small to convert to your home currency. Check the exchange rate.');
  }
  let arBase = Money.zero();
  let discountBase = Money.zero();
  // A foreign invoice is relieved at its booked rate, except by the application that pays it off,
  // which relieves whatever home A/R is still open on it (part-payment rounding goes to Exchange
  // Gain/Loss, as QuickBooks clears it on the final payment). p1 fx records each relief
  // (payment_fx_reliefs, fxSubledger.ts) so as-of reports read the A/R actually relieved.
  const fxInvoiceIds = input.applications
    .filter((a) => invoiceById.get(a.invoiceId)?.currency)
    .map((a) => a.invoiceId);
  const homeOpenNow = await invoiceHomeOpenNow(tx, fxInvoiceIds);
  const fxReliefs: Array<{ invoiceId: string; amount: ReturnType<typeof Money.zero>; home: ReturnType<typeof Money.zero> }> = [];
  // Home A/R each application relieves (stored on the application row as amountHome).
  const reliefHomeByInvoice = new Map<string, Decimal>();
  for (const app of input.applications) {
    const inv = invoiceById.get(app.invoiceId)!;
    const rate = Money.of(inv.exchangeRate ?? 1);
    const applied = Money.round2(app.amountApplied ?? 0);
    const disc = Money.round2(app.discountAmount ?? 0);
    const discHome = Money.round2(Money.mul(disc, rate));
    let relief = Money.round2(Money.mul(applied, rate)).plus(discHome);
    if (inv.currency) {
      const settled = applied.plus(disc);
      relief = settled.equals(Money.round2(inv.balanceDue))
        ? (homeOpenNow.get(app.invoiceId) ?? Money.round2(Money.mul(inv.balanceDue, rate)))
        : Money.round2(Money.mul(settled, rate));
      fxReliefs.push({ invoiceId: app.invoiceId, amount: applied.plus(disc), home: relief });
    }
    reliefHomeByInvoice.set(app.invoiceId, relief);
    arBase = arBase.plus(relief.minus(discHome));
    discountBase = discountBase.plus(discHome);
  }
  if (unapplied.greaterThan(0)) {
    arBase = arBase.plus(Money.round2(Money.mul(unapplied, paymentRate)));
  }
  // Journal charges are home currency (validated above: home-currency payments only).
  arBase = arBase.plus(sumJournal);
  const fxDiff = Money.round2(cashBase.minus(arBase)); // > 0 = gain, < 0 = loss
  const fxAccountId = fxDiff.isZero() ? null : await getOrCreateExchangeGainLossId(tx);

  // 1. Post the GL entry: Dr deposit / Dr discount / Cr A/R (+ FX gain/loss plug). A payment
  //    that only applies credits posts nothing (the credits already relieved A/R).
  const postingLines: Array<{
    accountId: string;
    debit?: string;
    credit?: string;
    memo?: string;
    controlLine?: boolean;
    foreignAmount?: string;
  }> = [];
  if (cashBase.greaterThan(0)) {
    // p1 fx: deposited straight into a bank in the payment's currency -> the register shows the
    // amount received in that currency (not a list-rate conversion of the home amount).
    const [depCurRow] = paymentCurrency
      ? await tx.db.select({ currency: accounts.currency }).from(accounts).where(eq(accounts.id, depositAccountId))
      : [];
    postingLines.push({
      accountId: depositAccountId,
      debit: toAmountString(cashBase),
      memo: 'Payment received',
      ...(paymentCurrency && depCurRow?.currency === paymentCurrency ? { foreignAmount: amountStr } : {}),
    });
  }
  if (discountAccountId && discountBase.greaterThan(0)) {
    postingLines.push({ accountId: discountAccountId, debit: toAmountString(discountBase), memo: 'Early-payment discount' });
  }
  const arCredit = arBase.plus(discountBase);
  if (arCredit.greaterThan(0)) {
    postingLines.push({ accountId: arAccountId, credit: toAmountString(arCredit), memo: 'A/R reduction', controlLine: true });
  }
  if (fxAccountId && fxDiff.greaterThan(0)) {
    postingLines.push({ accountId: fxAccountId, credit: toAmountString(fxDiff), memo: 'Realized exchange gain' });
  } else if (fxAccountId && fxDiff.lessThan(0)) {
    postingLines.push({ accountId: fxAccountId, debit: toAmountString(Money.abs(fxDiff)), memo: 'Realized exchange loss' });
  }

  // A payment that only applies credits posts no journal entry, so the closing-date check
  // inside postJournalEntry never runs. Check it here so it cannot be dated in a closed period.
  if (postingLines.length < 2) {
    await recordClosingDateException(tx, await assertPeriodOpen(tx, input.date), {
      entryId: existingId ?? input.customerId,
      operation: 'apply',
      transactionDate: input.date,
      sourceRef: `customer:${input.customerId}`,
    });
  }

  const entry =
    postingLines.length >= 2
      ? await postJournalEntry(tx, {
          date: input.date,
          description: `Payment received from customer`,
          reference: input.reference ?? null,
          sourceRef: `customer:${input.customerId}`,
          lines: postingLines,
        })
      : null;

  // 2. Insert (or, for an edit, rewrite) the paymentsReceived record. B7: the Payment Method list
  //    entry decides the method type stored with it (salesFormLists.resolvePaymentMethod).
  const prevMethod = existingId
    ? (
        await tx.db
          .select({ paymentMethodId: paymentsReceived.paymentMethodId, method: paymentsReceived.method })
          .from(paymentsReceived)
          .where(eq(paymentsReceived.id, existingId))
      )[0]
    : undefined;
  const pm = await resolvePaymentMethod(
    tx,
    { paymentMethodId: input.paymentMethodId, method: input.method },
    prevMethod ? { paymentMethodId: prevMethod.paymentMethodId ?? null, method: prevMethod.method } : undefined,
  );
  const header = {
    customerId: input.customerId,
    date: input.date,
    method: pm.method,
    paymentMethodId: pm.paymentMethodId,
    reference: input.reference ?? null,
    amount: amountStr,
    unapplied: toAmountString(unapplied),
    currency: paymentCurrency,
    exchangeRate: paymentRate.toFixed(8),
    depositAccountId,
    discountAccountId,
    memo: input.memo ?? null,
    postedEntryId: entry?.id ?? null,
  };
  const [payment] = existingId
    ? await tx.db.update(paymentsReceived).set(header).where(eq(paymentsReceived.id, existingId)).returning()
    : await tx.db.insert(paymentsReceived).values({ companyId: tx.companyId, ...header }).returning();

  // 3. Insert payment applications and update invoices
  for (const app of input.applications) {
    const applied = Money.round2(app.amountApplied ?? 0);
    const discount = Money.round2(app.discountAmount ?? 0);
    await tx.db.insert(paymentApplications).values({
      paymentId: payment.id,
      invoiceId: app.invoiceId,
      amountApplied: toAmountString(applied),
      discountAmount: toAmountString(discount),
      amountHome: toAmountString(reliefHomeByInvoice.get(app.invoiceId) ?? applied.plus(discount)),
    });
    // Update invoice via the canonical helper — it re-reads the row inside this
    // transaction (no stale snapshots) and computes balanceDue against the billed
    // base (total minus retainage), keeping the subledger in sync with the GL.
    await markPaidAmount(tx, app.invoiceId, toAmountString(applied.plus(discount)));
  }
  // p1 fx: home A/R relieved on each foreign invoice (fxSubledger.ts).
  for (const r of fxReliefs) {
    await recordPaymentFxRelief(tx, { paymentId: payment.id, invoiceId: r.invoiceId, date: input.date, amount: r.amount, homeAmount: r.home });
  }

  // 4. Credits applied with this payment (recorded against it so a void/edit undoes them).
  for (const c of credits) {
    await applyToInvoice(tx, {
      creditMemoId: c.creditMemoId,
      invoiceId: c.invoiceId,
      amount: c.amount,
      paymentId: payment.id,
      date: input.date,
    });
  }

  // 4b. I11: General Journal charges paid by this payment, and General Journal credits applied
  //     to invoices with it (linked to the payment so a void/edit undoes them).
  await recordJournalChargesPaid(tx, {
    paymentId: payment.id,
    customerId: input.customerId,
    date: input.date,
    items: journalItems,
  });
  await applyJournalCreditsToInvoices(tx, {
    customerId: input.customerId,
    date: input.date,
    paymentId: payment.id,
    credits: journalCredits,
  });
  // P1: General Journal credits applied to General Journal charges (after the cash above, so the
  // charge's open amount already reflects what this payment paid on it).
  await applyJournalOffsets(tx, {
    side: 'ar',
    entityId: input.customerId,
    date: input.date,
    paymentId: payment.id,
    offsets: journalOffsets,
  });

  // 5. Audit log
  await writeAudit(tx, {
    action: existingId ? 'update' : 'create',
    entityType: 'payment_received',
    entityId: payment.id,
    newValues: {
      customerId: input.customerId,
      amount: amountStr,
      method: pm.method,
      paymentMethodId: pm.paymentMethodId,
      applications: input.applications,
      journalItems,
      journalCredits,
      journalOffsets,
      credits,
      currency: paymentCurrency,
      exchangeRate: paymentRate.toFixed(8),
      discountTotal: toAmountString(sumDiscount),
      discountAccountId,
      postedEntryId: entry?.id ?? null,
    },
  });

  return { payment, entry };
}

export interface PaymentListOptions {
  customerId?: string;
  /** Payments dated on/after this day. */
  from?: Date;
  /** Payments dated on/before this day (the whole day counts). */
  to?: Date;
  /**
   * Free-text search: the reference / check number, memo or customer name (contains), or the
   * amount (exact, e.g. "1250" or "1,250.00").
   */
  search?: string;
  /** Max rows (1–500, default 50). */
  limit?: number;
  offset?: number;
}

/** A payment row on the Receive Payments list, with what can still be done to it. */
export type PaymentListRow = typeof paymentsReceived.$inferSelect & {
  customerName: string | null;
  /** Swept into a (non-void) bank deposit. */
  deposited: boolean;
  /** Part of the unapplied balance was refunded. */
  refunded: boolean;
  /**
   * Record Bounced Check is possible: a check whose money reached a bank account (directly or
   * through a deposit), home currency, not refunded. Mirrors recordBouncedCheck's own checks.
   */
  canBounce: boolean;
};

function paymentListConditions(ctx: ServiceContext, opts: PaymentListOptions): SQL[] {
  const conds: SQL[] = [eq(paymentsReceived.companyId, ctx.companyId)];
  if (opts.customerId) conds.push(eq(paymentsReceived.customerId, opts.customerId));
  if (opts.from) conds.push(gte(paymentsReceived.date, startOfUtcDay(opts.from)));
  if (opts.to) conds.push(lt(paymentsReceived.date, new Date(startOfUtcDay(opts.to).getTime() + 86_400_000)));
  const q = opts.search?.trim();
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const text = or(
      ilike(paymentsReceived.reference, like),
      ilike(paymentsReceived.memo, like),
      ilike(customers.displayName, like),
    )!;
    const asAmount = q.replace(/[$,\s]/g, '');
    conds.push(
      /^\d+(\.\d{1,2})?$/.test(asAmount)
        ? or(text, sql`CAST(${paymentsReceived.amount} AS NUMERIC) = ${asAmount}::numeric`)!
        : text,
    );
  }
  return conds;
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Receive Payments list: newest first (date, then entry time), one page at a time, with the total
 * number of matching payments so the page can offer paging. Filters: customer, date range and a
 * search over reference / check number, memo, customer name and amount.
 */
export async function searchPayments(
  ctx: ServiceContext,
  opts: PaymentListOptions = {},
): Promise<{ payments: PaymentListRow[]; total: number; limit: number; offset: number }> {
  const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 50)));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const where = and(...paymentListConditions(ctx, opts));
  const [{ n }] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(paymentsReceived)
    .leftJoin(customers, eq(customers.id, paymentsReceived.customerId))
    .where(where);
  const rows = await ctx.db
    .select({ p: paymentsReceived, customerName: customers.displayName })
    .from(paymentsReceived)
    .leftJoin(customers, eq(customers.id, paymentsReceived.customerId))
    .where(where)
    .orderBy(desc(paymentsReceived.date), desc(paymentsReceived.createdAt), desc(paymentsReceived.id))
    .limit(limit)
    .offset(offset);

  const ids = rows.map((r) => r.p.id);
  const depositedTo = new Map<string, string>();
  const refunded = new Set<string>();
  if (ids.length > 0) {
    for (const d of await ctx.db
      .select({ paymentId: depositLines.paymentId, bankAccountId: deposits.depositAccountId })
      .from(depositLines)
      .innerJoin(deposits, eq(deposits.id, depositLines.depositId))
      .where(and(inArray(depositLines.paymentId, ids), isNull(deposits.voidedAt)))) {
      if (d.paymentId) depositedTo.set(d.paymentId, d.bankAccountId);
    }
    for (const j of await ctx.db
      .select({ sourceRef: journalEntries.sourceRef })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, ctx.companyId),
          eq(journalEntries.status, 'posted'),
          inArray(journalEntries.sourceRef, ids.map((id) => `refund:${id}`)),
        ),
      )) {
      if (j.sourceRef) refunded.add(j.sourceRef.slice('refund:'.length));
    }
  }
  const ufId = await getUndepositedFundsId(ctx).catch(() => null);
  const payments = rows.map(({ p, customerName }) => {
    const deposited = depositedTo.has(p.id);
    const reachedBank = deposited || (!!p.depositAccountId && p.depositAccountId !== ufId);
    const home = !p.currency && Money.of(p.exchangeRate ?? 1).equals(1);
    return {
      ...p,
      customerName,
      deposited,
      refunded: refunded.has(p.id),
      canBounce:
        !p.voidedAt &&
        !p.bouncedAt &&
        p.method === 'check' &&
        Money.of(p.amount).greaterThan(0) &&
        home &&
        reachedBank &&
        !refunded.has(p.id),
    };
  });
  return { payments, total: n, limit, offset };
}

export interface AdjacentPayment {
  id: string;
  date: Date;
}

/**
 * The payments just before and just after one, for Previous / Next on the Receive Payment form:
 * date order, then the order they were entered in (the list's order, read the other way round),
 * over EVERY payment of the company, as QuickBooks walks them. The form used to walk only the
 * page of 50 the list had loaded (and only what its filters let through), so Previous stopped at
 * the bottom of the page. Voided and bounced payments are included, as the list shows them.
 */
export async function adjacentPayments(
  ctx: ServiceContext,
  paymentId: string,
): Promise<{ previous: AdjacentPayment | null; next: AdjacentPayment | null }> {
  const [current] = await ctx.db
    .select({ id: paymentsReceived.id })
    .from(paymentsReceived)
    .where(and(eq(paymentsReceived.id, paymentId), eq(paymentsReceived.companyId, ctx.companyId)));
  if (!current) throw notFound('Payment');
  // Compared as a row (date, entered at, id) with the current payment's own row, read in the
  // same statement, so two payments of one day keep their entry order and none is skipped.
  const key = sql`(${paymentsReceived.date}, ${paymentsReceived.createdAt}, ${paymentsReceived.id})`;
  const currentKey = sql`(SELECT p.date, p.created_at, p.id FROM payments_received p WHERE p.id = ${paymentId})`;
  const neighbour = async (before: boolean) => {
    const [row] = await ctx.db
      .select({ id: paymentsReceived.id, date: paymentsReceived.date })
      .from(paymentsReceived)
      .where(and(eq(paymentsReceived.companyId, ctx.companyId), before ? sql`${key} < ${currentKey}` : sql`${key} > ${currentKey}`))
      .orderBy(
        ...(before
          ? [desc(paymentsReceived.date), desc(paymentsReceived.createdAt), desc(paymentsReceived.id)]
          : [asc(paymentsReceived.date), asc(paymentsReceived.createdAt), asc(paymentsReceived.id)]),
      )
      .limit(1);
    return row ?? null;
  };
  return { previous: await neighbour(true), next: await neighbour(false) };
}

/** Fetch a single payment (and its applications) by id. Throws NOT_FOUND if missing. */
export async function getPayment(ctx: ServiceContext, id: string) {
  const [payment] = await ctx.db
    .select()
    .from(paymentsReceived)
    .where(and(eq(paymentsReceived.id, id), eq(paymentsReceived.companyId, ctx.companyId)));
  if (!payment) throw notFound('Payment');

  const applications = await ctx.db
    .select()
    .from(paymentApplications)
    .where(eq(paymentApplications.paymentId, id));

  // wave2 sales: credits applied with this payment + bounced-check record (if any).
  const credits = await ctx.db
    .select({
      id: creditApplications.id,
      creditMemoId: creditApplications.creditMemoId,
      invoiceId: creditApplications.invoiceId,
      amount: creditApplications.amount,
    })
    .from(creditApplications)
    .where(and(eq(creditApplications.companyId, ctx.companyId), eq(creditApplications.paymentId, id)));
  const [bounced] = await ctx.db
    .select()
    .from(bouncedChecks)
    .where(and(eq(bouncedChecks.companyId, ctx.companyId), eq(bouncedChecks.paymentId, id)));

  // I11: General Journal charges this payment paid, and General Journal credits applied with it.
  const journalApplications = await listJournalApplications(ctx, { paymentId: id });
  // P1: General Journal credits it applied to General Journal charges (credit line -> charge line).
  const journalOffsets = await journalOffsetsOf(ctx, { paymentId: id });

  // C1: the bank deposit it is in (an edit then has to keep the amount).
  const deposit = await paymentDepositOf(ctx, id);

  return {
    ...payment,
    applications,
    credits,
    journalApplications,
    journalOffsets,
    bounced: bounced ?? null,
    deposit,
    reconciled: await getEntryReconciliationStatus(ctx, payment.postedEntryId),
  };
}

// ---- Corrections: void / unapply / apply-later / refund -----------------------

/**
 * Post an FX adjustment when an application moves between "unapplied at the
 * payment's settlement rate" and "applied at the invoice's booked rate".
 *
 * At receivePayment time the unapplied remainder was credited to A/R at the
 * PAYMENT rate, but clearing an invoice requires crediting A/R at the rate the
 * invoice was BOOKED at. When the two differ, the base-currency A/R control
 * account needs a plug to keep control == subledger; the plug lands in the
 * Exchange Gain/Loss account (6900).
 *
 * `sign = 1` for applying (unapplied -> invoice), `sign = -1` for unapplying.
 */
async function postFxAdjustmentForApplication(
  tx: ServiceContext,
  params: {
    /** Invoice-currency amount moved from the payment's credit onto the invoice (apply) or back (unapply). */
    amount: Parameters<typeof Money.of>[0];
    invoiceId: string;
    invoiceCurrency: string | null | undefined;
    invoiceRate: string | number | null | undefined;
    /** The invoice's balance due BEFORE this apply / unapply (invoice currency). */
    invoiceBalanceBefore: Parameters<typeof Money.of>[0];
    /** Unapply only: home A/R put back on the invoice (default: amount x invoice rate). */
    unapplyHome?: Decimal;
    paymentId: string;
    paymentRate: string | number | null | undefined;
    /** The payment's unapplied amount BEFORE this apply / unapply (payment currency). */
    unappliedBefore: Parameters<typeof Money.of>[0];
    arAccountId: string;
    date: Date;
    sign: 1 | -1;
    description: string;
    sourceRef: string;
  },
) {
  const amt = Money.of(params.amount);
  let delta: ReturnType<typeof Money.zero>;
  /** Home A/R moved on the invoice: relieved (apply) or put back (unapply), as a positive amount. */
  let invoiceHome: Decimal;
  if (params.invoiceCurrency) {
    // p1 fx: the invoice is relieved by (home still on A/R for it) - home(balance after), and the
    // payment's credit by home(unapplied before) - home(unapplied after) at the payment's rate, so
    // both the invoice and the credit left keep exactly the home amount the aging shows for them.
    const invRate = Money.of(params.invoiceRate ?? 1);
    const payRate = Money.of(params.paymentRate ?? 1);
    await ensureLegacyFxRelief(tx, { paymentId: params.paymentId, invoiceId: params.invoiceId, invoiceRate: invRate });
    // + = A/R credited on the invoice. Apply: the booked rate, or (the payoff) all the home A/R
    // still open on it. Unapply: the home A/R the caller puts back (part of what it relieved).
    let invoiceRelief: Decimal;
    if (params.sign === -1) {
      invoiceRelief = Money.round2(params.unapplyHome ?? Money.mul(amt, invRate)).negated();
    } else if (amt.equals(Money.round2(params.invoiceBalanceBefore))) {
      invoiceRelief =
        (await invoiceHomeOpenNow(tx, [params.invoiceId])).get(params.invoiceId) ??
        Money.round2(Money.mul(params.invoiceBalanceBefore, invRate));
    } else {
      invoiceRelief = Money.round2(Money.mul(amt, invRate));
    }
    const uBefore = Money.of(params.unappliedBefore);
    const uAfter = uBefore.minus(amt.times(params.sign));
    const creditUsed = homeAt(uBefore, payRate).minus(homeAt(uAfter, payRate)); // + = A/R debited (credit used up)
    await recordPaymentFxRelief(tx, {
      paymentId: params.paymentId,
      invoiceId: params.invoiceId,
      date: params.date,
      amount: amt.times(params.sign),
      homeAmount: invoiceRelief,
    });
    delta = Money.round2(invoiceRelief.minus(creditUsed));
    invoiceHome = Money.round2(invoiceRelief.times(params.sign));
  } else {
    invoiceHome = Money.round2(Money.mul(amt, Money.of(params.invoiceRate ?? 1)));
    delta = Money.round2(
      Money.mul(amt, Money.of(params.invoiceRate ?? 1)).minus(Money.mul(amt, Money.of(params.paymentRate ?? 1))),
    ).times(params.sign);
  }
  if (delta.isZero()) return { entry: null, invoiceHome };

  const fxAccountId = await getOrCreateExchangeGainLossId(tx);
  // delta > 0: A/R needs an EXTRA credit (loss); delta < 0: A/R credit shrinks (gain).
  const lines =
    delta.greaterThan(0)
      ? [
          { accountId: fxAccountId, debit: toAmountString(delta), memo: 'Realized exchange loss' },
          { accountId: params.arAccountId, credit: toAmountString(delta), memo: 'A/R FX adjustment', controlLine: true },
        ]
      : [
          { accountId: params.arAccountId, debit: toAmountString(Money.abs(delta)), memo: 'A/R FX adjustment', controlLine: true },
          { accountId: fxAccountId, credit: toAmountString(Money.abs(delta)), memo: 'Realized exchange gain' },
        ];
  const entry = await postJournalEntry(tx, {
    date: params.date,
    description: params.description,
    sourceRef: params.sourceRef,
    lines,
  });
  return { entry, invoiceHome };
}

/**
 * Guards shared by void and edit: a payment swept into a deposit, refunded, or recorded as
 * bounced cannot be reversed here (the later transaction depends on it).
 */
async function assertPaymentReversible(
  ctx: ServiceContext,
  payment: { id: string; bouncedAt: Date | null },
  verb: 'voided' | 'edited',
  opts: { allowDeposited?: boolean } = {},
) {
  if (payment.bouncedAt) {
    throw new ServiceError(
      'CONFLICT',
      `This payment was recorded as a bounced check, so it cannot be ${verb}.`,
    );
  }
  // Guard: payment already swept into a deposit (a void deposit releases it again). An edit that
  // keeps the deposited amount is checked by assertDepositedEditAllowed instead (C1).
  const deposited = opts.allowDeposited ? null : await paymentDepositOf(ctx, payment.id);
  if (deposited) {
    throw new ServiceError(
      'CONFLICT',
      verb === 'voided'
        ? 'This payment has been included in a deposit and cannot be voided. Remove or void the deposit first.'
        : 'This payment has been included in a deposit and cannot be edited. Remove or void the deposit first.',
    );
  }
  const [refund] = await ctx.db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.sourceRef, `refund:${payment.id}`),
        eq(journalEntries.status, 'posted'),
      ),
    )
    .limit(1);
  if (refund) {
    throw new ServiceError(
      'CONFLICT',
      `Part of this payment was refunded to the customer, so it cannot be ${verb}. Void the refund first.`,
    );
  }
}

/** The (non-void) bank deposit a received payment was swept into, or null. */
export async function paymentDepositOf(
  ctx: ServiceContext,
  paymentId: string,
): Promise<{ id: string; date: Date; total: string } | null> {
  const [row] = await ctx.db
    .select({ id: deposits.id, date: deposits.date, total: deposits.total })
    .from(depositLines)
    .innerJoin(deposits, eq(deposits.id, depositLines.depositId))
    .where(
      and(
        eq(depositLines.paymentId, paymentId),
        eq(deposits.companyId, ctx.companyId),
        isNull(deposits.voidedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

const ymd = (d: Date) => new Date(d).toISOString().slice(0, 10);

/**
 * C1: what may change on a payment that is already in a bank deposit (QB lets you re-apply it,
 * change the date, method, reference and memo). The deposit took exactly this amount out of
 * Undeposited Funds, so the edit must put the same home amount back there: same amount, currency,
 * exchange rate and "Deposit to" account (Undeposited Funds), same customer, dated on or before
 * the deposit. Anything else is refused with a plain message (details.canRemoveFromDeposit tells
 * the form it can offer "take it out of the deposit and save").
 */
async function assertDepositedEditAllowed(
  ctx: ServiceContext,
  payment: typeof paymentsReceived.$inferSelect,
  deposit: { id: string; date: Date },
  input: ReceivePaymentInput,
) {
  const on = ymd(deposit.date);
  const refuse = (why: string) =>
    new ServiceError(
      'CONFLICT',
      `This payment is part of the bank deposit made on ${on}, so ${why} To change that, take the payment out of the deposit (Save with "Remove from deposit"), or edit the deposit first.`,
      { deposited: true, depositId: deposit.id, canRemoveFromDeposit: true },
    ).withFixes([
      // fixit: the C1 way out as a Fix button (same flag as the form's "Take it out" checkbox).
      {
        id: 'deposit-remove',
        kind: 'retry',
        label: 'Take it out of the deposit and save',
        patch: [{ op: 'set', path: 'removeFromDeposit', value: true }],
        hint: 'The deposit keeps its other items; the payment goes back to Undeposited Funds.',
      },
    ]);
  if (!Money.round2(input.amount).equals(Money.round2(payment.amount))) {
    throw refuse(`its amount must stay ${toAmountString(payment.amount)}.`);
  }
  if (input.customerId !== payment.customerId) {
    throw refuse('it must stay with the same customer.');
  }
  const { currency, rate } = await resolvePaymentCurrency(ctx, {
    currency: input.currency,
    exchangeRate: input.exchangeRate,
  });
  const oldCurrency = await normalizeCurrency(ctx, payment.currency);
  if (currency !== oldCurrency || !rate.equals(Money.of(payment.exchangeRate ?? 1))) {
    throw refuse('its currency and exchange rate cannot change.');
  }
  const depositTo = input.depositAccountId ?? (await getUndepositedFundsId(ctx));
  if (depositTo !== payment.depositAccountId) {
    throw refuse('it must stay in Undeposited Funds (the deposit moved it to the bank).');
  }
  if (ymd(input.date) > on) {
    throw new ServiceError(
      'CONFLICT',
      `This payment is part of the bank deposit made on ${on}, so its date cannot be later than the deposit date.`,
      { deposited: true, depositId: deposit.id },
    );
  }
}

/**
 * Undo everything a payment posted (inside the caller's transaction): its GL entry and any
 * FX adjustment entries made when it was applied/unapplied later, every invoice application
 * (cash + discount), and the credit memos applied with it.
 */
async function reversePaymentEffects(
  tx: ServiceContext,
  payment: { id: string; postedEntryId: string | null; date: Date; amount: string },
  action: 'edit' | 'void',
) {
  const applications = await tx.db
    .select()
    .from(paymentApplications)
    .where(eq(paymentApplications.paymentId, payment.id));

  // 1. Refuse condensed payments; otherwise reverse the GL entry (includes any FX gain/loss and discount lines).
  if (payment.postedEntryId) {
    await voidJournalEntry(tx, payment.postedEntryId);
  } else {
    const hadPosting =
      Money.gt(payment.amount, 0) ||
      applications.some((a) => Money.gt(a.discountAmount ?? 0, 0));
    if (hadPosting) {
      await assertNotCondensed(tx, payment.date, null, 'payment', action);
    } else if (await isCondensedDocument(tx, payment.date, null)) {
      // A $0 credits-only payment never posted its own GL entry, but refuse if it settled a
      // condensed invoice or used a condensed credit memo (undoing it would reopen condensed A/R).
      const invIds = applications.map((a) => a.invoiceId);
      const creditAppsPre = await tx.db
        .select({ invoiceId: creditApplications.invoiceId, creditMemoId: creditApplications.creditMemoId })
        .from(creditApplications)
        .where(and(eq(creditApplications.companyId, tx.companyId), eq(creditApplications.paymentId, payment.id)));
      for (const ca of creditAppsPre) invIds.push(ca.invoiceId);
      const uniqInv = [...new Set(invIds)];
      const uniqCm = [...new Set(creditAppsPre.map((c) => c.creditMemoId))];
      const condensedInv = uniqInv.length
        ? await tx.db
            .select({ id: invoices.id })
            .from(invoices)
            .where(and(eq(invoices.companyId, tx.companyId), inArray(invoices.id, uniqInv), isNull(invoices.postedEntryId)))
            .limit(1)
        : [];
      const condensedCm = uniqCm.length
        ? await tx.db
            .select({ id: creditMemos.id })
            .from(creditMemos)
            .where(and(eq(creditMemos.companyId, tx.companyId), inArray(creditMemos.id, uniqCm), isNull(creditMemos.postedEntryId)))
            .limit(1)
        : [];
      if (condensedInv.length > 0 || condensedCm.length > 0) {
        await assertNotCondensed(tx, payment.date, null, 'payment', action);
      }
    }
    // Credits-only payment: no entry to void, so check the closing date here (and record a
    // password override, which voidJournalEntry would otherwise have done).
    await recordClosingDateException(tx, await assertPeriodOpen(tx, payment.date, { movable: false }), {
      entryId: payment.id,
      operation: action,
      transactionDate: payment.date,
      sourceRef: `payment:${payment.id}`,
    });
  }
  // FX plugs posted by later apply/unapply of this payment.
  const fxEntries = await tx.db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, tx.companyId),
        eq(journalEntries.sourceRef, `payment:${payment.id}`),
        eq(journalEntries.status, 'posted'),
      ),
    );
  for (const e of fxEntries) await voidJournalEntry(tx, e.id);

  // 2. Roll back each invoice's amountPaid / balanceDue / status (cash + discount).
  for (const app of applications) {
    const back = Money.of(app.amountApplied).plus(Money.of(app.discountAmount ?? 0));
    if (back.greaterThan(0)) await markPaidAmount(tx, app.invoiceId, toAmountString(back.negated()));
  }

  // 3. Remove application rows (history is preserved in the audit log).
  await tx.db.delete(paymentApplications).where(eq(paymentApplications.paymentId, payment.id));
  await clearPaymentFxReliefs(tx, payment.id); // p1 fx: its A/R relief entries were voided above

  // 4. Undo credit memos applied with this payment.
  const creditApps = await tx.db
    .select({ id: creditApplications.id })
    .from(creditApplications)
    .where(and(eq(creditApplications.companyId, tx.companyId), eq(creditApplications.paymentId, payment.id)));
  for (const ca of creditApps) await unapplyCreditApplication(tx, ca.id);

  // 5. I11: General Journal charges it paid reopen; General Journal credits applied with it are
  //    taken back off their invoices.
  await reverseJournalApplicationsForPayment(tx, payment.id);

  return applications;
}

/**
 * Void a received payment.
 *
 * Reverses the GL entry (voidJournalEntry — guards closed periods and lines cleared
 * in a completed reconciliation), rolls every applied invoice back via markPaidAmount
 * with a negative delta (cash + discount), undoes credit memos applied with it, deletes
 * the application rows, and stamps voidedAt.
 *
 * Blocked while the payment is included in a deposit (void/undo the deposit first),
 * otherwise the deposit's GL entry would reference funds that no longer exist; also blocked
 * once part of it was refunded, or after it was recorded as a bounced check.
 */
export async function voidPayment(ctx: ServiceContext, id: string) {
  const [payment] = await ctx.db
    .select()
    .from(paymentsReceived)
    .where(and(eq(paymentsReceived.id, id), eq(paymentsReceived.companyId, ctx.companyId)));
  if (!payment) throw notFound('Payment');
  if (payment.voidedAt) return { ...payment, applications: [] }; // idempotent
  if (!payment.postedEntryId && Money.gt(payment.amount, 0)) {
    await assertNotCondensed(ctx, payment.date, null, 'payment', 'void');
  }

  await assertPaymentReversible(ctx, payment, 'voided');

  return inTransaction(ctx, async (tx) => {
    // Re-read inside the transaction: an edit saved in between posted a new entry (the snapshot
    // above names the old one), and a second void must not run the reversal again.
    const [current] = await tx.db
      .select()
      .from(paymentsReceived)
      .where(and(eq(paymentsReceived.id, id), eq(paymentsReceived.companyId, tx.companyId)));
    if (!current) throw notFound('Payment');
    if (current.voidedAt) return { ...current, applications: [] }; // idempotent
    if (!current.postedEntryId && Money.gt(current.amount, 0)) {
      await assertNotCondensed(tx, current.date, null, 'payment', 'void');
    }
    await assertPaymentReversible(tx, current, 'voided');
    const applications = await reversePaymentEffects(tx, current, 'void');

    // Stamp the payment void.
    const [updated] = await tx.db
      .update(paymentsReceived)
      .set({ voidedAt: new Date(), unapplied: '0.00' })
      .where(eq(paymentsReceived.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'void',
      entityType: 'payment_received',
      entityId: id,
      oldValues: {
        amount: payment.amount,
        unapplied: payment.unapplied,
        applications: applications.map((a) => ({
          invoiceId: a.invoiceId,
          amountApplied: a.amountApplied,
          discountAmount: a.discountAmount,
        })),
      },
      newValues: { voided: true },
    });

    return { ...updated, applications: [] };
  });
}

/**
 * Edit a received payment (wave2 sales, C1): amount, date, method, deposit account,
 * applications, discounts and credits can all change.
 *
 * Sanctioned void/repost pattern inside ONE transaction: the old version's GL entry is voided
 * (closing-date check on the old date), its applications/credits are rolled back, and the new
 * version is validated against the restored invoice balances and posted onto the SAME payment
 * record (closing-date check on the new date). If anything is invalid — e.g. an applied amount
 * larger than an invoice's balance — the whole edit rolls back with a plain-language error.
 * The audit trail / transaction log records old and new values.
 *
 * The answer carries `creditsApplied`, as receivePayment's does.
 */
export async function updatePayment(ctx: ServiceContext, id: string, input: ReceivePaymentInput) {
  let [payment] = await ctx.db
    .select()
    .from(paymentsReceived)
    .where(and(eq(paymentsReceived.id, id), eq(paymentsReceived.companyId, ctx.companyId)));
  if (!payment) throw notFound('Payment');
  if (payment.voidedAt) throw new ServiceError('CONFLICT', 'Cannot edit a voided payment.');
  if (!payment.postedEntryId && Money.gt(payment.amount, 0)) {
    await assertNotCondensed(ctx, payment.date, null, 'payment', 'edit');
  }
  // C1: a deposited payment can still be re-applied / re-dated (same amount); otherwise it has to
  // come out of the deposit first, which removeFromDeposit does inside the same transaction.
  const deposit = await paymentDepositOf(ctx, id);
  const takeOut = !!deposit && input.removeFromDeposit === true;
  // A deposited foreign payment keeps its stored rate unless one is typed (the list rate may have
  // moved since, which would change the home amount the deposit took out of Undeposited Funds).
  const typedInput = input;
  const rateTyped = !(input.exchangeRate === undefined || input.exchangeRate === null || String(input.exchangeRate).trim() === '');
  // Any foreign payment edited without a rate (same customer, so same currency) keeps its booked
  // rate, as invoices, deposits and vendor credits do — re-pricing at today's list rate silently
  // changed its realized gain / loss and bank value.
  // Only while it stays in the same currency: a EUR payment edited to GBP kept 1.10 (EUR's rate).
  const sameCurrency =
    !!payment.currency && (await normalizeCurrency(ctx, input.currency)) === (await normalizeCurrency(ctx, payment.currency));
  if (!rateTyped && ((deposit && !takeOut) || (sameCurrency && input.customerId === payment.customerId))) {
    input = { ...input, exchangeRate: payment.exchangeRate };
  }
  if (deposit && !takeOut) await assertDepositedEditAllowed(ctx, payment, deposit, input);
  await assertPaymentReversible(ctx, payment, 'edited', { allowDeposited: !!deposit });

  return inTransaction(ctx, async (tx) => {
    // Re-read inside the transaction: the version loaded above can be stale (a second save of the
    // same edit, another user) — reversing it would leave the newer version's entry posted and
    // post another one on top (A/R credited twice).
    const [current] = await tx.db
      .select()
      .from(paymentsReceived)
      .where(and(eq(paymentsReceived.id, id), eq(paymentsReceived.companyId, tx.companyId)));
    if (!current) throw notFound('Payment');
    if (current.voidedAt) throw new ServiceError('CONFLICT', 'Cannot edit a voided payment.');
    if (current.bouncedAt) {
      throw new ServiceError('CONFLICT', 'This payment was recorded as a bounced check, so it cannot be edited.');
    }
    if (!current.postedEntryId && Money.gt(current.amount, 0)) {
      await assertNotCondensed(tx, current.date, null, 'payment', 'edit');
    }
    payment = current;
    // The deposit / refund checks above ran outside the transaction: a deposit (or refund) saved
    // in between would let the edit change an amount the deposit already took out of Undeposited
    // Funds. Re-run them against the state this transaction sees.
    const depositNow = await paymentDepositOf(tx, id);
    const takeOutNow = !!depositNow && input.removeFromDeposit === true;
    input = depositNow && !takeOutNow && !rateTyped ? { ...typedInput, exchangeRate: current.exchangeRate } : typedInput;
    if (depositNow && !takeOutNow) await assertDepositedEditAllowed(tx, current, depositNow, input);
    await assertPaymentReversible(tx, current, 'edited', { allowDeposited: !!depositNow });
    if (depositNow && takeOutNow) await removePaymentFromDeposit(tx, depositNow.id, id);
    const oldCredits = await tx.db
      .select({ creditMemoId: creditApplications.creditMemoId, invoiceId: creditApplications.invoiceId, amount: creditApplications.amount })
      .from(creditApplications)
      .where(and(eq(creditApplications.companyId, tx.companyId), eq(creditApplications.paymentId, id)));
    // P1: an edit that does not mention General Journal credit -> charge applications keeps them.
    const keptOffsets = input.journalOffsets === undefined ? await journalOffsetsOf(tx, { paymentId: id }) : null;
    // Deposited straight to a bank and reconciled there: the re-post keeps it reconciled, and a
    // changed amount / account gives QB's warning once the new entry is posted (below).
    await armReconciledRepost(tx, { entryId: payment.postedEntryId, newDate: input.date, what: 'payment' });
    const oldApps = await reversePaymentEffects(tx, payment, 'edit');
    await writeAudit(tx, {
      action: 'update',
      entityType: 'payment_received',
      entityId: id,
      oldValues: {
        customerId: payment.customerId,
        date: payment.date,
        method: payment.method,
        reference: payment.reference,
        amount: payment.amount,
        unapplied: payment.unapplied,
        depositAccountId: payment.depositAccountId,
        postedEntryId: payment.postedEntryId,
        applications: oldApps.map((a) => ({ invoiceId: a.invoiceId, amountApplied: a.amountApplied, discountAmount: a.discountAmount })),
        credits: oldCredits,
        depositId: depositNow?.id ?? null,
      },
      newValues: { action: 'edit', ...(depositNow ? { deposit: takeOutNow ? 'removed' : 'kept' } : {}) },
    });
    // C4: earlier unapplied payments picked while editing are applied too (they used to be
    // dropped silently). They are applied from their own payment, exactly as on a new payment.
    if ((input.paymentCredits ?? []).length > 0) {
      await applyEarlierPayments(tx, input, id);
    }
    const saved = { ...input, journalOffsets: keptOffsets ?? input.journalOffsets };
    const posted = await postPayment(tx, { ...saved, paymentCredits: null }, id);
    await confirmReconciledRepost(tx, {
      oldEntryId: payment.postedEntryId,
      newEntryId: posted.entry?.id ?? null,
      what: 'payment',
      allowReconciledEdit: input.allowReconciledEdit,
    });
    // As receivePayment answers it: every credit the edited payment now uses. The edit rolled the
    // old applications back and applied these again, General Journal offsets it kept included, so
    // a $1 edit that applies a $50,000 credit is not judged at $1.
    return { ...posted, creditsApplied: creditsAppliedBy(saved) };
  });
}

// ---- Record Bounced Check (F2) -------------------------------------------------

export interface RecordBouncedCheckInput {
  paymentId: string;
  /** Date the bank returned the check (defaults to today). */
  date?: Date | null;
  /** Fee the BANK charged you (posted Dr bank-fee expense / Cr bank). */
  bankFee?: string | number | null;
  bankFeeAccountId?: string | null;
  /** Fee you charge the CUSTOMER (a new invoice, income to `customerFeeAccountId`). */
  customerFee?: string | number | null;
  customerFeeAccountId?: string | null;
  memo?: string | null;
}

/**
 * Record a bounced (NSF) customer check — QB "Record Bounced Check".
 *
 *  1. Takes the money back out of the bank it was deposited to and puts the amount back on the
 *     customer's A/R:  Dr A/R (amount + discounts) / Cr bank (amount) / Cr discount account
 *     (early-payment discounts are cancelled too — the customer did not pay on time after all).
 *  2. Reopens every invoice the payment paid (their balances come back; the application rows
 *     are snapshotted on the bounced-check record).
 *  3. Optional bank fee: Dr bank-fee expense (default 6100 Bank & Merchant Fees) / Cr bank.
 *  4. Optional customer fee: a new invoice to the customer (income default 4900 Other Income).
 *
 * The original payment entry stays posted (the deposit that included it is untouched) and the
 * payment is stamped `bouncedAt`. Credits applied with the payment stay applied (they are real).
 * Only payments whose money reached a bank account can bounce; one still sitting in Undeposited
 * Funds should simply be voided. Home-currency payments only.
 */
export async function recordBouncedCheck(ctx: ServiceContext, input: RecordBouncedCheckInput) {
  const bankFee = Money.round2(input.bankFee ?? 0);
  const customerFee = Money.round2(input.customerFee ?? 0);
  if (bankFee.lessThan(0) || customerFee.lessThan(0)) throw validation('Fees cannot be negative.');
  if (input.bankFeeAccountId) await assertAccount(ctx, input.bankFeeAccountId, 'Bank fee account', ['expense']);
  if (input.customerFeeAccountId) await assertAccount(ctx, input.customerFeeAccountId, 'Customer fee account', ['revenue']);
  // No date: today on the company's calendar (the UTC day of this instant is tomorrow in a US evening).
  const date = input.date ?? (await companyToday(ctx));

  return inTransaction(ctx, async (tx) => {
    // Every check runs on the payment as it is INSIDE the transaction: a void, edit, refund or
    // deposit change saved after the user opened the payment must not be bounced from the stale
    // copy (a void + bounce put the amount on A/R twice; an edited amount was reversed at the old one).
    const [payment] = await tx.db
      .select()
      .from(paymentsReceived)
      .where(and(eq(paymentsReceived.id, input.paymentId), eq(paymentsReceived.companyId, tx.companyId)));
    if (!payment) throw notFound('Payment');
    if (payment.voidedAt) throw new ServiceError('CONFLICT', 'This payment is voided — there is nothing to bounce.');
    if (payment.bouncedAt) throw new ServiceError('CONFLICT', 'This payment is already recorded as bounced.');
    if (payment.currency || !Money.eq(Money.of(payment.exchangeRate ?? 1), 1)) {
      throw validation('Bounced checks can only be recorded for payments in your home currency.');
    }
    const amount = Money.of(payment.amount);
    if (!amount.greaterThan(0)) throw validation('This payment received no money, so it cannot bounce.');

    const [refund] = await tx.db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, tx.companyId),
          eq(journalEntries.sourceRef, `refund:${payment.id}`),
          eq(journalEntries.status, 'posted'),
        ),
      )
      .limit(1);
    if (refund) {
      throw new ServiceError('CONFLICT', 'Part of this payment was refunded, so it cannot be recorded as bounced. Void the refund first.');
    }

    // Which bank did the money reach? Directly, or through a (non-void) deposit.
    const ufId = await getUndepositedFundsId(tx).catch(() => null);
    const [dep] = await tx.db
      .select({ bankAccountId: deposits.depositAccountId, depositDate: deposits.date })
      .from(depositLines)
      .innerJoin(deposits, eq(deposits.id, depositLines.depositId))
      .where(and(eq(depositLines.paymentId, payment.id), eq(deposits.companyId, tx.companyId), isNull(deposits.voidedAt)))
      .limit(1);
    let bankAccountId: string | null = dep?.bankAccountId ?? null;
    if (!bankAccountId && payment.depositAccountId && payment.depositAccountId !== ufId) {
      bankAccountId = payment.depositAccountId;
    }
    if (!bankAccountId) {
      throw new ServiceError(
        'CONFLICT',
        'This payment has not been deposited to a bank yet, so it cannot bounce. If the check is no good, void the payment instead.',
      );
    }

    const arAccountId = await getArAccountId(tx);
    // A check cannot come back before it was received (or before the deposit that carried it).
    const day = (d: Date) => d.toISOString().slice(0, 10);
    if (day(date) < day(payment.date)) {
      throw validation(`The bounce date can't be before the payment date (${day(payment.date)}).`);
    }
    if (dep?.depositDate && day(date) < day(dep.depositDate)) {
      throw validation(`The bounce date can't be before the check was deposited (${day(dep.depositDate)}).`);
    }

    const applications = await tx.db
      .select()
      .from(paymentApplications)
      .where(eq(paymentApplications.paymentId, payment.id));
    const discountTotal = applications.reduce((s, a) => s.plus(Money.of(a.discountAmount ?? 0)), Money.zero());
    const discountAccountId =
      discountTotal.greaterThan(0)
        ? (payment.discountAccountId ?? (await getOrCreateSalesDiscountAccountId(tx)))
        : null;

    // 1. Reverse the money: Dr A/R / Cr bank (+ cancel discounts).
    const lines: Array<{ accountId: string; debit?: string; credit?: string; memo?: string; controlLine?: boolean }> = [
      {
        accountId: arAccountId,
        debit: toAmountString(amount.plus(discountTotal)),
        memo: 'Bounced check — amount owed again',
        controlLine: true,
      },
      { accountId: bankAccountId!, credit: toAmountString(amount), memo: 'Bounced check returned by bank' },
    ];
    if (discountAccountId) {
      lines.push({ accountId: discountAccountId, credit: toAmountString(discountTotal), memo: 'Early-payment discount cancelled' });
    }
    const reversal = await postJournalEntry(tx, {
      date,
      description: `Bounced check${payment.reference ? ` #${payment.reference}` : ''}`,
      reference: payment.reference ?? null,
      sourceRef: `bounced:${payment.id}`,
      lines,
    });

    // 2. Reopen the invoices the payment paid.
    for (const app of applications) {
      const back = Money.of(app.amountApplied).plus(Money.of(app.discountAmount ?? 0));
      if (back.greaterThan(0)) await markPaidAmount(tx, app.invoiceId, toAmountString(back.negated()));
    }
    await tx.db.delete(paymentApplications).where(eq(paymentApplications.paymentId, payment.id));
    // I11: General Journal charges the payment paid are owed again too (the reversal above
    // re-charged the whole payment to A/R). Credits applied with it stay applied.
    const reopenedJournal = await tx.db
      .delete(journalItemApplications)
      .where(
        and(
          eq(journalItemApplications.companyId, tx.companyId),
          eq(journalItemApplications.paymentId, payment.id),
          eq(journalItemApplications.kind, 'payment'),
        ),
      )
      .returning();
    await tx.db
      .update(paymentsReceived)
      .set({ unapplied: '0.00', bouncedAt: date })
      .where(eq(paymentsReceived.id, payment.id));

    // 3. Bank fee.
    let bankFeeEntryId: string | null = null;
    let bankFeeAccountId: string | null = null;
    if (bankFee.greaterThan(0)) {
      bankFeeAccountId =
        input.bankFeeAccountId ??
        (await getOrCreateAccount(tx, '6100', { name: 'Bank & Merchant Fees', type: 'expense', subtype: 'operating_expenses' }));
      const feeEntry = await postJournalEntry(tx, {
        date,
        description: 'Bank fee — bounced customer check',
        sourceRef: `bounced:${payment.id}`,
        lines: [
          { accountId: bankFeeAccountId, debit: toAmountString(bankFee), memo: 'Returned check fee charged by bank' },
          { accountId: bankAccountId!, credit: toAmountString(bankFee), memo: 'Returned check fee charged by bank' },
        ],
      });
      bankFeeEntryId = feeEntry.id;
    }

    // 4. Customer fee invoice.
    let customerFeeInvoiceId: string | null = null;
    if (customerFee.greaterThan(0)) {
      const feeIncomeId =
        input.customerFeeAccountId ??
        (await getOrCreateAccount(tx, '4900', { name: 'Other Income', type: 'revenue', subtype: 'other_income' }));
      const feeInvoice = await createInvoice(tx, {
        customerId: payment.customerId,
        date,
        dueDate: date,
        memo: `Returned check fee${payment.reference ? ` (check #${payment.reference})` : ''}`,
        overrideCreditLimit: true,
        lines: [
          {
            accountId: feeIncomeId,
            description: 'Returned check fee',
            quantity: 1,
            rate: toAmountString(customerFee),
            taxable: false,
          },
        ],
      });
      customerFeeInvoiceId = feeInvoice.id;
    }

    const [row] = await tx.db
      .insert(bouncedChecks)
      .values({
        companyId: tx.companyId,
        paymentId: payment.id,
        customerId: payment.customerId,
        date,
        amount: toAmountString(amount),
        bankAccountId: bankAccountId!,
        reversalEntryId: reversal.id,
        bankFee: toAmountString(bankFee),
        bankFeeAccountId,
        bankFeeEntryId,
        customerFee: toAmountString(customerFee),
        customerFeeInvoiceId,
        applications: applications.map((a) => ({
          invoiceId: a.invoiceId,
          amountApplied: a.amountApplied,
          discountAmount: a.discountAmount,
        })),
        memo: input.memo ?? null,
      })
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'payment_received',
      entityId: payment.id,
      oldValues: { unapplied: payment.unapplied, applications: row.applications },
      newValues: {
        action: 'bounced',
        bouncedCheckId: row.id,
        reversalEntryId: reversal.id,
        bankFee: toAmountString(bankFee),
        customerFee: toAmountString(customerFee),
        customerFeeInvoiceId,
        journalChargesReopened: reopenedJournal.map((j) => ({
          journalEntryId: j.journalEntryId,
          journalLineId: j.journalLineId,
          amount: j.amount,
        })),
      },
    });

    return row;
  });
}

export interface UnapplyFromInvoiceInput {
  paymentId: string;
  invoiceId: string;
  /** Amount to unapply; defaults to the full applied amount. */
  amount?: string | number | null;
}

/**
 * Unapply (part of) a payment application from an invoice — a partial correction
 * that keeps the payment itself posted. The freed amount becomes `unapplied` on
 * the payment (an available customer credit), and the invoice's balanceDue is
 * restored via markPaidAmount with a negative delta.
 *
 * GL note: the FULL payment amount (applied + unapplied) was credited to A/R at
 * receive time, so moving an amount between "applied" and "unapplied" does not
 * itself change the A/R control account — except for an FX plug when the invoice
 * was booked at a different rate than the payment settled at.
 */
export async function unapplyFromInvoice(ctx: ServiceContext, input: UnapplyFromInvoiceInput) {
  // Load + validate in the same transaction as the write (no lost update between two unapplies).
  return inTransaction(ctx, (tx) => unapplyFromInvoiceInTx(tx, input));
}

async function unapplyFromInvoiceInTx(ctx: ServiceContext, input: UnapplyFromInvoiceInput) {
  const [payment] = await ctx.db
    .select()
    .from(paymentsReceived)
    .where(
      and(eq(paymentsReceived.id, input.paymentId), eq(paymentsReceived.companyId, ctx.companyId)),
    );
  if (!payment) throw notFound('Payment');
  if (payment.voidedAt) {
    throw new ServiceError('CONFLICT', 'Cannot unapply a voided payment.');
  }
  if (!payment.postedEntryId && Money.gt(payment.amount, 0)) {
    await assertNotCondensed(ctx, payment.date, null, 'payment', 'edit');
  }
  // The application is part of the payment as of its date: removing it changes a closed period's
  // A/R aging (same rule as journalApplications).
  const periodCheck = await assertPeriodOpen(ctx, payment.date, { movable: false });
  await recordClosingDateException(ctx, periodCheck, {
    entryId: payment.id,
    operation: 'unapply',
    transactionDate: payment.date,
    sourceRef: `payment:${payment.id}`,
  });

  const [app] = await ctx.db
    .select()
    .from(paymentApplications)
    .where(
      and(
        eq(paymentApplications.paymentId, input.paymentId),
        eq(paymentApplications.invoiceId, input.invoiceId),
      ),
    );
  if (!app) throw notFound('Payment application for that invoice');

  const applied = Money.of(app.amountApplied);
  const amount = Money.round2(input.amount ?? applied);
  if (!amount.greaterThan(0)) throw validation('Unapply amount must be greater than zero.');
  if (amount.greaterThan(applied)) {
    throw validation(
      `Unapply amount (${toAmountString(amount)}) exceeds the applied amount (${toAmountString(applied)}).`,
    );
  }

  const [invoice] = await ctx.db
    .select({ exchangeRate: invoices.exchangeRate, currency: invoices.currency, balanceDue: invoices.balanceDue })
    .from(invoices)
    .where(and(eq(invoices.id, input.invoiceId), eq(invoices.companyId, ctx.companyId)));
  if (!invoice) throw notFound('Invoice');

  const arAccountId = await getArAccountId(ctx);

  // Home A/R this unapply puts back on the invoice: all of what the application relieved when the
  // whole application goes, else the part at the invoice's booked rate.
  const invRate = Money.of(invoice.exchangeRate ?? 1);
  const appHome = applicationHome(app, invRate);
  const discountLeft = Money.of(app.discountAmount ?? 0);
  const homeBack =
    amount.equals(applied) && !discountLeft.greaterThan(0)
      ? appHome
      : (() => {
          const part = Money.round2(amount.times(invRate));
          return part.greaterThan(appHome) ? appHome : part;
        })();
  const homeLeft = Money.round2(appHome.minus(homeBack));

  return inTransaction(ctx, async (tx) => {
    // 0. FX plug if the invoice was booked at a different rate than the payment (p1 fx: before the
    //    application row changes, so the home amount still open is read as it was).
    await postFxAdjustmentForApplication(tx, {
      unapplyHome: homeBack,
      amount,
      invoiceId: input.invoiceId,
      invoiceCurrency: invoice.currency,
      invoiceRate: invoice.exchangeRate,
      invoiceBalanceBefore: invoice.balanceDue,
      paymentId: input.paymentId,
      paymentRate: payment.exchangeRate,
      unappliedBefore: payment.unapplied,
      arAccountId,
      // Today on the company's calendar (with the relief record it writes), never the UTC day.
      date: await companyToday(tx),
      sign: -1,
      description: 'FX adjustment — payment unapplied from invoice',
      sourceRef: `payment:${input.paymentId}`,
    });

    // 1. Restore the invoice's balanceDue / status.
    await markPaidAmount(tx, input.invoiceId, toAmountString(Money.neg(amount)));

    // 2. Shrink or delete the application row.
    const remaining = Money.round2(applied.minus(amount));
    // A row that still carries an early-payment discount is kept (amountApplied 0) so a later
    // void/edit/bounce can roll the discount back too.
    if (remaining.isZero() && !Money.gt(app.discountAmount ?? 0, 0)) {
      await tx.db.delete(paymentApplications).where(eq(paymentApplications.id, app.id));
    } else {
      await tx.db
        .update(paymentApplications)
        .set({ amountApplied: toAmountString(remaining), amountHome: toAmountString(homeLeft) })
        .where(eq(paymentApplications.id, app.id));
    }

    // 3. Free the amount back onto the payment.
    const newUnapplied = Money.round2(Money.of(payment.unapplied).plus(amount));
    const [updatedPayment] = await tx.db
      .update(paymentsReceived)
      .set({ unapplied: toAmountString(newUnapplied) })
      .where(eq(paymentsReceived.id, input.paymentId))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'payment_received',
      entityId: input.paymentId,
      oldValues: { invoiceId: input.invoiceId, amountApplied: toAmountString(applied) },
      newValues: {
        action: 'unapply',
        invoiceId: input.invoiceId,
        amountUnapplied: toAmountString(amount),
        unapplied: toAmountString(newUnapplied),
      },
    });

    return updatedPayment;
  });
}

export interface ApplyPaymentInput {
  paymentId: string;
  applications: PaymentApplication[];
}

/**
 * Apply a payment's unapplied (overpaid) balance to open invoices after the fact.
 * Validates exactly like receivePayment (duplicate-id guard, over-application guard,
 * same customer, currency match); sum of applications must be <= the payment's
 * unapplied balance. No new A/R entry is needed — the full amount was already
 * credited to A/R at receive time — except for an FX plug when rates differ.
 */
export async function applyPayment(
  ctx: ServiceContext,
  input: ApplyPaymentInput,
  /**
   * salesar C4 (internal): the day the application happens — a Receive Payment that uses this
   * payment's credit passes its own date, so realized FX on a foreign credit is dated with it.
   * Default: today on the company's calendar (Apply later from the payment list).
   */
  opts: { date?: Date | null } = {},
) {
  // Load + validate in the same transaction as the write: two concurrent applies must not both
  // see the full unapplied amount.
  return inTransaction(ctx, (tx) => applyPaymentInTx(tx, input, opts));
}

async function applyPaymentInTx(ctx: ServiceContext, input: ApplyPaymentInput, opts: { date?: Date | null } = {}) {
  if (!input.applications || input.applications.length === 0) {
    throw validation('At least one application is required.');
  }

  const [payment] = await ctx.db
    .select()
    .from(paymentsReceived)
    .where(
      and(eq(paymentsReceived.id, input.paymentId), eq(paymentsReceived.companyId, ctx.companyId)),
    );
  if (!payment) throw notFound('Payment');
  if (payment.voidedAt) {
    throw new ServiceError('CONFLICT', 'Cannot apply a voided payment.');
  }
  // Applications belong to the payment's date: adding one changes a closed period's A/R aging
  // (same rule as applyPaymentToJournalCharges).
  const periodCheck = await assertPeriodOpen(ctx, payment.date, { movable: false });
  await recordClosingDateException(ctx, periodCheck, {
    entryId: payment.id,
    operation: 'apply',
    transactionDate: payment.date,
    sourceRef: `payment:${payment.id}`,
  });

  // Validate and sum amounts.
  let sumApplied = Money.zero();
  for (const app of input.applications) {
    const applied = Money.of(app.amountApplied);
    if (!applied.greaterThan(0)) throw validation('Each applied amount must be greater than zero.');
    // Dollars and cents only: a 3-decimal amount was rounded when written to the invoice but not
    // in the payment's own unapplied credit, so each such apply made (or lost) a cent of A/R.
    if (!applied.equals(Money.round2(applied))) throw validation('Each applied amount must be in dollars and cents (at most 2 decimals).');
    sumApplied = sumApplied.plus(applied);
  }
  const unapplied = Money.of(payment.unapplied);
  if (sumApplied.greaterThan(unapplied)) {
    throw validation(
      `Sum of applications (${toAmountString(sumApplied)}) exceeds the payment's unapplied balance (${toAmountString(unapplied)}).`,
    );
  }

  // Duplicate-id guard (same rationale as receivePayment).
  const invoiceIds = input.applications.map((a) => a.invoiceId);
  if (new Set(invoiceIds).size !== invoiceIds.length) {
    throw validation(
      'Duplicate invoiceId in applications — combine the amounts into a single application per invoice.',
    );
  }

  const invoiceRows = await ctx.db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      refNumber: invoices.refNumber,
      customerId: invoices.customerId,
      balanceDue: invoices.balanceDue,
      status: invoices.status,
      currency: invoices.currency,
      exchangeRate: invoices.exchangeRate,
    })
    .from(invoices)
    .where(and(eq(invoices.companyId, ctx.companyId), inArray(invoices.id, invoiceIds)));
  // A Currency field holding the home code (any case) or a lower-case foreign code is the same
  // currency as the normalised code; compare normalised codes, as postPayment does.
  for (const r of invoiceRows) r.currency = await normalizeCurrency(ctx, r.currency);
  const paymentCurrency = await normalizeCurrency(ctx, payment.currency);
  const invoiceById = new Map(invoiceRows.map((r) => [r.id, r]));

  for (const app of input.applications) {
    const inv = invoiceById.get(app.invoiceId);
    if (!inv) throw notFound(`Invoice ${app.invoiceId}`);
    // Named by the number people see on the invoice ("Invoice #1042"), not its internal id.
    const invNo = `#${docRef(inv.refNumber, inv.invoiceNumber)}`;
    if (inv.customerId !== payment.customerId) {
      throw validation(`Invoice ${invNo} does not belong to the payment's customer.`);
    }
    if (inv.status === 'void') {
      throw validation(`Invoice ${invNo} is voided and cannot receive payments.`);
    }
    if (inv.status === 'draft') {
      // A pending invoice posted nothing to A/R; paying it would credit A/R with no matching charge.
      throw validation(`Invoice ${invNo} is still a draft. Post it before applying a payment to it.`);
    }
    if ((inv.currency ?? null) !== paymentCurrency) {
      throw validation(
        `Invoice ${invNo} currency (${inv.currency ?? 'home'}) does not match payment currency (${paymentCurrency ?? 'home'}).`,
      );
    }
    if (Money.of(app.amountApplied).greaterThan(inv.balanceDue)) {
      throw validation(
        `Applied amount (${toAmountString(app.amountApplied)}) for invoice ${invNo} exceeds its balance due (${toAmountString(inv.balanceDue)}).`,
      );
    }
  }

  // Existing application rows for this payment — merge instead of inserting duplicates.
  const existingApps = await ctx.db
    .select()
    .from(paymentApplications)
    .where(eq(paymentApplications.paymentId, input.paymentId));
  const existingByInvoice = new Map(existingApps.map((a) => [a.invoiceId, a]));

  const arAccountId = await getArAccountId(ctx);
  // Today on the company's calendar (with the relief record it writes), never the UTC day — or the
  // date of the Receive Payment this credit is used in.
  const applyDate = opts.date ?? (await companyToday(ctx));

  return inTransaction(ctx, async (tx) => {
    let unappliedLeft = unapplied; // p1 fx: running payment credit for the FX relief rule
    for (const app of input.applications) {
      const applied = Money.round2(app.amountApplied);
      const appliedStr = toAmountString(applied);
      const inv = invoiceById.get(app.invoiceId)!;

      // FX plug if the invoice was booked at a different rate than the payment settled at (p1 fx:
      // before the application row changes, so the home amount still open is read as it was).
      // Home A/R relieved on the invoice (the payoff application clears its whole open home amount).
      const { invoiceHome: relief } = await postFxAdjustmentForApplication(tx, {
        amount: applied,
        invoiceId: app.invoiceId,
        invoiceCurrency: inv.currency,
        invoiceRate: inv.exchangeRate,
        invoiceBalanceBefore: inv.balanceDue,
        paymentId: input.paymentId,
        paymentRate: payment.exchangeRate,
        unappliedBefore: unappliedLeft,
        arAccountId,
        date: applyDate,
        sign: 1,
        description: 'FX adjustment — unapplied payment applied to invoice',
        sourceRef: `payment:${input.paymentId}`,
      });
      const existing = existingByInvoice.get(app.invoiceId);
      if (existing) {
        const prevHome = applicationHome(existing, Money.of(inv.exchangeRate ?? 1));
        await tx.db
          .update(paymentApplications)
          .set({
            amountApplied: toAmountString(Money.of(existing.amountApplied).plus(applied)),
            amountHome: toAmountString(prevHome.plus(relief)),
          })
          .where(eq(paymentApplications.id, existing.id));
      } else {
        await tx.db.insert(paymentApplications).values({
          paymentId: input.paymentId,
          invoiceId: app.invoiceId,
          amountApplied: appliedStr,
          amountHome: toAmountString(relief),
        });
      }

      await markPaidAmount(tx, app.invoiceId, appliedStr);

      unappliedLeft = unappliedLeft.minus(applied);
    }

    const newUnapplied = Money.round2(unapplied.minus(sumApplied));
    const [updatedPayment] = await tx.db
      .update(paymentsReceived)
      .set({ unapplied: toAmountString(newUnapplied) })
      .where(eq(paymentsReceived.id, input.paymentId))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'payment_received',
      entityId: input.paymentId,
      oldValues: { unapplied: toAmountString(unapplied) },
      newValues: {
        action: 'apply',
        applications: input.applications,
        unapplied: toAmountString(newUnapplied),
      },
    });

    return updatedPayment;
  });
}

export interface RefundPaymentInput {
  paymentId: string;
  /** Bank account the refund is paid from. */
  bankAccountId: string;
  /** Refund amount in the PAYMENT's currency; must be <= the payment's unapplied balance. */
  amount: string | number;
  date?: Date | null;
  memo?: string | null;
  /** Foreign payment: the rate the refund is paid at (blank = the payment's own rate). */
  exchangeRate?: string | number | null;
}

/**
 * Refund (part of) a payment's unapplied balance to the customer — e.g. an
 * overpayment returned by check.
 *
 * Posting (base currency; for a foreign payment the home value is the change in the credit's
 * home value, homeAt(unapplied before) - homeAt(unapplied after), at the payment rate):
 *   Dr  A/R (1200)      amount * rate   — removes the customer-credit sitting in A/R
 *   Cr  bank account    amount * rate   — money leaves the bank
 *
 * The unapplied remainder was credited to A/R at the settlement rate when the
 * payment was received, so debiting A/R at the same rate clears it exactly:
 * A/R control stays equal to the open-invoice / open-credit subledger. With a typed refund rate
 * the bank pays at THAT rate (what it actually cost in home currency) and the difference is a
 * realized exchange gain / loss, as for a vendor credit refund (vendorCreditsFx).
 */
export async function refundPayment(ctx: ServiceContext, input: RefundPaymentInput) {
  // Load + validate in the same transaction as the write (no double refund of one overpayment).
  return inTransaction(ctx, (tx) => refundPaymentInTx(tx, input));
}

async function refundPaymentInTx(ctx: ServiceContext, input: RefundPaymentInput) {
  const [payment] = await ctx.db
    .select()
    .from(paymentsReceived)
    .where(
      and(eq(paymentsReceived.id, input.paymentId), eq(paymentsReceived.companyId, ctx.companyId)),
    );
  if (!payment) throw notFound('Payment');
  if (payment.voidedAt) {
    throw new ServiceError('CONFLICT', 'Cannot refund a voided payment.');
  }

  const amount = Money.round2(input.amount);
  if (!amount.greaterThan(0)) throw validation('Refund amount must be greater than zero.');
  const unapplied = Money.of(payment.unapplied);
  if (amount.greaterThan(unapplied)) {
    throw validation(
      `Refund amount (${toAmountString(amount)}) exceeds the payment's unapplied balance (${toAmountString(unapplied)}).`,
    );
  }

  // Validate the bank account: must be a company-owned bank/cash asset.
  const [bankAcct] = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, code: accounts.code, currency: accounts.currency })
    .from(accounts)
    .where(and(eq(accounts.id, input.bankAccountId), eq(accounts.companyId, ctx.companyId)));
  if (!bankAcct) throw notFound('Bank account');
  // Bank accounts or another cash-like current asset — not Undeposited Funds or Retainage
  // Receivable (lib/accountTypes.ts).
  if (!isCustomerRefundSourceAccount(bankAcct)) {
    throw validation('Refunds must be paid from a bank/cash account.');
  }
  // review5 fx: refund from an account in the payment's currency or the home currency (a third
  // currency - or a home payment from a foreign bank - would book a list-rate conversion).
  {
    const bankCode = await normalizeCurrency(ctx, bankAcct.currency ?? null);
    const payCode = await normalizeCurrency(ctx, payment.currency ?? null);
    if (bankCode && bankCode !== payCode) {
      throw validation(
        `This is a ${bankCode} account. Refund this ${payCode ?? 'home-currency'} payment from ${payCode ? `a ${payCode} account or ` : ''}a home-currency account.`,
      );
    }
  }

  const arAccountId = await getArAccountId(ctx);
  const rate = Money.of(payment.exchangeRate ?? 1);
  // p1 fx: the credit's home value is telescoped exactly like apply/unapply
  // (homeAt(unapplied before) - homeAt(unapplied after)), so A/R stays equal to the aging
  // after any number of partial refunds and a refund of the whole remainder clears it exactly.
  // `todayAmount` telescopes today's credit; the refund itself telescopes the credit AS OF its own
  // date (a refund backdated before applies / later refunds entered earlier), and dated plugs
  // (postPaymentCreditFxPlugs) re-telescope the later steps, so A/R equals the aging on every date.
  const refundDate = input.date ?? (await companyToday(ctx));
  // The credit only exists from the payment's date: a refund dated earlier would debit A/R on
  // days when the customer held no credit (A/R and the aging would disagree in between).
  if (ymd(refundDate) < ymd(payment.date)) {
    throw validation(
      `The refund date (${ymd(refundDate)}) is before the payment date (${ymd(payment.date)}). Date the refund on or after the payment.`,
    );
  }
  const todayAmount = Money.round2(homeAt(unapplied, rate).minus(homeAt(Money.round2(unapplied.minus(amount)), rate)));
  let baseAmount = todayAmount;
  if (!rate.equals(1)) {
    const events = (await paymentCreditEvents(ctx, [payment], { after: refundDate })).get(payment.id);
    const thenUnapplied = unappliedAsOf(unapplied, events, refundDate);
    if (thenUnapplied.greaterThanOrEqualTo(amount)) {
      baseAmount = Money.round2(homeAt(thenUnapplied, rate).minus(homeAt(Money.round2(thenUnapplied.minus(amount)), rate)));
    }
  }

  // A foreign refund paid at a typed rate (what the bank actually paid out): the bank is credited
  // at that rate and the difference is a realized exchange gain / loss. Without one it is paid at
  // the payment's own rate (the credit's booked value, telescoped as above).
  const typedRate = input.exchangeRate != null && String(input.exchangeRate).trim() !== '' ? input.exchangeRate : null;
  const fx = typedRate != null && payment.currency ? await currencyRate(ctx, payment.currency, typedRate) : null;
  const bankHome = fx?.currency && !fx.rate.equals(rate) ? toHome(amount, fx.rate) : baseAmount;
  if (!bankHome.greaterThan(0)) throw validation('This refund is too small to convert to your home currency.');

  return inTransaction(ctx, async (tx) => {
    const lines: PostingLine[] = [
      {
        accountId: arAccountId,
        debit: toAmountString(baseAmount),
        memo: 'Customer overpayment refunded',
        controlLine: true,
      },
      {
        accountId: input.bankAccountId,
        credit: toAmountString(bankHome),
        memo: 'Refund paid to customer',
        // p1 fx: refunded from a bank in the payment's currency -> register shows the foreign amount.
        ...(payment.currency && bankAcct.currency === payment.currency ? { foreignAmount: toAmountString(amount) } : {}),
      },
    ];
    const fxLine = await exchangeGainLossLine(tx, baseAmount.minus(bankHome));
    if (fxLine) lines.push(fxLine);
    const entry = await postJournalEntry(tx, {
      date: refundDate,
      description: input.memo ?? 'Refund of unapplied customer payment',
      sourceRef: `refund:${input.paymentId}`,
      lines,
    });

    const newUnapplied = Money.round2(unapplied.minus(amount));
    const [updatedPayment] = await tx.db
      .update(paymentsReceived)
      .set({ unapplied: toAmountString(newUnapplied) })
      .where(eq(paymentsReceived.id, input.paymentId))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'payment_received',
      entityId: input.paymentId,
      oldValues: { unapplied: toAmountString(unapplied) },
      newValues: {
        action: 'refund',
        amount: toAmountString(amount),
        bankAccountId: input.bankAccountId,
        unapplied: toAmountString(newUnapplied),
        postedEntryId: entry.id,
      },
    });

    // p1 fx: later-dated steps of the credit (applies / unapplies / refunds entered before this
    // backdated refund) now telescope from a different credit: re-plug them on their own dates.
    if (!rate.equals(1)) {
      await postPaymentCreditFxPlugs(tx, {
        payment,
        arAccountId,
        from: refundDate,
        rate,
        unappliedNow: newUnapplied,
        total: Money.round2(baseAmount.minus(todayAmount)),
        description: 'Exchange rounding on refund of a foreign-currency payment',
      });
    }

    return { payment: updatedPayment, entry };
  });
}
