/**
 * Bill Payments (A/P) service — Pay Bills workflow.
 *
 * A bill payment settles one or more open bills for a vendor. The GL impact is:
 *   Dr  Accounts Payable  (2000)  [reduce liability]
 *   Cr  Payment Account          [reduce asset, e.g. Checking 1000]
 *   Cr  Discount account         [early-payment discounts taken, when any]
 *
 * Multi-currency (wave2 J10): a payment is in the currency of the bills it pays (all applied
 * bills must share one currency). A/P is relieved at the rate each bill was BOOKED at (the final
 * payment of a bill relieves exactly what is left of its home-currency A/P, so A/P clears to the
 * penny); cash and discounts are converted at the payment's rate; the difference is realized
 * exchange gain/loss on 6900 Exchange Gain/Loss.
 *
 * Print queue (wave2 D3): a check payment saved with toPrint has no number until it is printed
 * (markBillPaymentPrinted stamps the number on the payment and its journal entry).
 *
 * Edit after save (wave2 D1): updateBillPayment re-applies the payment in ONE transaction —
 * a header-only change (number / print flag) keeps the entry; anything else voids the entry,
 * rolls the bills back, and posts the new payment on the same document.
 *
 * All GL writes go through postJournalEntry; the returned entry.id is stored on
 * billPayments.postedEntryId so every payment is traceable to its journal entry.
 *
 * Multi-tenant safety: every query is scoped by ctx.companyId.
 * Money: all arithmetic uses Money/toAmountString — never JS floats.
 */
import { systemAccountIdOrNull } from './accountRoles';
import { assertAccountantDatesOpen } from './accountantCopy/guard';
import { overAppliedFixes } from '@/lib/errorFixes';
import { isBankAccount, isCreditCardAccount, isPaymentSourceAccount } from '@/lib/accountTypes';
import { renameLineMemos } from './entryLineMemos';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import { Money, toAmountString } from '@/lib/money';
import {
  accounts,
  bills,
  billPayments,
  billPaymentApplications,
  journalEntries,
  journalEntryLines,
  vendorCredits,
  vendors,
} from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { postJournalEntry, voidJournalEntry, type PostingLine } from './posting';
import { allocateCheckNumber, assertCheckNumberAvailable } from './checkNumbers';
import { getOrCreateExchangeGainLossAccount, resolveDocumentCurrency } from './currencies';
import { effectiveHomeCurrency } from './multiCurrency';
import { foreignCode } from './fxLines';
import { assertClosedPeriodEdit, assertNotCondensed } from './postedEdit';
import { armReconciledRepost, confirmReconciledRepost, getEntryReconciliationStatus } from './reconciledEdits';
import { assertPeriodOpen, recordClosingDateException } from './fiscalPeriods';
import { applyToBill } from './vendorCredits';
import { vendorCreditHomeOnBill } from './vendorCreditsFx';
import {
  type JournalCreditToBillInput,
  type JournalItemPaymentInput,
  type JournalOffsetInput,
  applyJournalCreditsToBills,
  applyJournalOffsets,
  journalOffsetsOf,
  listJournalApplications,
  recordJournalPayablesPaid,
  reverseJournalApplicationsForBillPayment,
  validateJournalPayablesForBillPayment,
} from './journalApplications';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PaymentMethod = 'cash' | 'check' | 'credit_card' | 'ach' | 'bank_transfer' | 'other';

export interface BillApplication {
  billId: string;
  /** CASH amount to apply from this payment toward that bill (decimal string, bill currency). */
  amountApplied: string | number;
  /**
   * Early-payment discount taken on this bill (QB "Set Discount").
   * The bill is settled for amountApplied + discountTaken, but only amountApplied
   * leaves the bank; discountTaken is credited to input.discountAccountId.
   */
  discountTaken?: string | number | null;
}

export interface PayBillsInput {
  vendorId: string;
  date: Date;
  method: PaymentMethod;
  reference?: string | null;
  /** GL account that funds come from — e.g. Checking (1000), Credit Card (2100). */
  paymentAccountId: string;
  /**
   * Account credited with discounts taken (income "Discounts Taken" or an
   * expense contra account). Required when any application has discountTaken > 0.
   */
  discountAccountId?: string | null;
  applications: BillApplication[];
  /** Check payments only: queue for Print Checks; the number is assigned when printed. */
  toPrint?: boolean;
  /** Home units per 1 unit of the bills' currency at payment (foreign-currency bills only). */
  exchangeRate?: string | number | null;
  /** Refuse a check number already used on the account unless the user confirmed (A3). */
  checkDuplicateNumber?: boolean;
  /** Edits: the user confirmed QB's "this transaction has been reconciled" warning (reconciledEdits.ts). */
  allowReconciledEdit?: boolean;
  /**
   * General Journal amounts owed to this vendor paid by this payment (QB I11): named A/P credits
   * from journal entries, listed in Pay Bills next to the bills. Home currency only.
   */
  journalItems?: JournalItemPaymentInput[] | null;
  /** General Journal A/P debits (vendor credits) applied to bills in this Pay Bills session. */
  journalCredits?: JournalCreditToBillInput[] | null;
  /**
   * P1: General Journal A/P debits (vendor credits) applied to General Journal A/P credits
   * (amounts owed) of the same vendor. No GL — both lines already sit in A/P.
   */
  journalOffsets?: JournalOffsetInput[] | null;
  /**
   * P1: vendor credit documents applied to bills in the same Pay Bills save (payBillsWithCredits),
   * so credits and the payment are saved together or not at all.
   */
  vendorCredits?: VendorCreditUse[] | null;
}

/** A vendor credit document applied to a bill in Pay Bills. */
export interface VendorCreditUse {
  vendorCreditId: string;
  billId: string;
  amount: string | number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the A/P account (code '2000') for a company. */
async function resolveApAccount(ctx: ServiceContext): Promise<string> {
  // By role, not by number (lib/services/accountRoles.ts): the A/P account bills post to.
  const id = await systemAccountIdOrNull(ctx, 'accounts_payable');
  if (!id) {
    throw new ServiceError(
      'NOT_FOUND',
      'Accounts Payable account (code 2000) not found. Seed the default chart of accounts first.',
    );
  }
  return id;
}

/** Derive a bill's docStatus from its post-payment balances. */
function deriveBillStatus(
  balanceDue: string | number,
  amountPaid: string | number,
  amountCredited: string | number,
): 'open' | 'partial' | 'paid' {
  if (Money.of(balanceDue).lessThanOrEqualTo(0)) return 'paid';
  if (Money.add(amountPaid, amountCredited).greaterThan(0)) return 'partial';
  return 'open';
}

interface PreparedRow {
  id: string;
  applied: string; // cash from this payment (bill currency)
  discount: string; // discount taken on this bill (bill currency)
  settled: string; // applied + discount — total reduction of balanceDue
  apHome: string; // home-currency A/P relieved
}

interface PreparedPayment {
  vendor: { id: string; name: string };
  apAccountId: string;
  currency: string | null;
  rate: Decimal;
  rows: PreparedRow[];
  totalStr: string; // cash, payment currency
  discountTotalStr: string;
  cashHome: Decimal;
  discountHome: Decimal;
  apHomeTotal: Decimal;
  fxAccountId: string | null;
  fxDiff: Decimal; // > 0 gain, < 0 loss
  /** I11: cash paid on General Journal amounts owed (home currency). */
  journalTotal: Decimal;
}

/**
 * Validate a Pay Bills request against CURRENT bill balances (call inside the transaction when
 * editing, after the old applications were rolled back) and compute the home-currency split.
 */
async function preparePayment(ctx: ServiceContext, input: PayBillsInput): Promise<PreparedPayment> {
  const journalItems = input.journalItems ?? [];
  if ((!input.applications || input.applications.length === 0) && journalItems.length === 0) {
    throw validation(
      (input.journalCredits ?? []).length > 0
        ? 'Pick at least one bill or General Journal amount to pay. To apply only credits, use Apply credit on the bill.'
        : 'At least one bill application is required.',
    );
  }
  // Reject duplicate billIds — two applications against the same bill would each be
  // validated against the bill's ORIGINAL balance, bypassing the over-application guard.
  const appBillIds = input.applications.map((a) => a.billId);
  if (new Set(appBillIds).size !== appBillIds.length) {
    throw validation('Duplicate billId in applications. Combine amounts into a single application per bill.');
  }

  if (!input.paymentAccountId) throw validation('Select the account to pay from.');
  const [vendor] = await ctx.db
    .select({ id: vendors.id, name: vendors.displayName, currency: vendors.currency })
    .from(vendors)
    .where(and(eq(vendors.id, input.vendorId), eq(vendors.companyId, ctx.companyId)));
  if (!vendor) throw notFound('Vendor');

  const [payAcct] = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, currency: accounts.currency })
    .from(accounts)
    .where(and(eq(accounts.id, input.paymentAccountId), eq(accounts.companyId, ctx.companyId)));
  if (!payAcct) throw notFound('Payment account');
  // The funding source must be a bank/cash asset or a credit-card liability — not, say, A/R
  // or a revenue account, which would post a nonsensical bill-payment credit.
  // QB parity: bills are paid from a Bank or Credit Card account (lib/accountTypes.ts).
  const isFundable = isPaymentSourceAccount(payAcct);
  if (!isFundable) {
    throw validation('Payment account must be a bank/cash or credit-card account.');
  }
  // QB Pay Bills: "Check" pays from a bank account (as Write Checks does). A "check" from a credit
  // card account went into the Print Checks queue under the card and took a check number there.
  if (input.method === 'check' && !isBankAccount(payAcct)) {
    throw validation(
      'A check is written on a bank account. Pick a bank account to pay from, or choose Credit Card as the payment method.',
    );
  }
  // ... and a "Credit Card" payment is charged to a credit card account: one drawn on Checking was
  // accepted, and the 1099 card-settled exclusion then left a bank-paid bill off the 1099s.
  if (input.method === 'credit_card' && !isCreditCardAccount(payAcct)) {
    throw validation(
      'A credit card payment is charged to a credit card account. Pick the credit card to pay from, or choose another payment method (Check for a bank account).',
    );
  }

  const apAccountId = await resolveApAccount(ctx);

  // ── load + validate each bill ───────────────────────────────────────────
  type BillRow = {
    id: string;
    vendorId: string;
    total: string;
    balanceDue: string;
    status: string;
    currency: string | null;
    exchangeRate: string | null;
  };
  const billRows: Array<{ bill: BillRow; applied: Decimal; discount: Decimal }> = [];
  // A bill's Currency column may hold the home code in any case (imported / upgraded data):
  // that is a home bill. Normalise once so the FX path only ever sees genuinely foreign bills.
  // review5 fx: the home code as bills resolve it (also without a base row in the currency list).
  const home = await effectiveHomeCurrency(ctx);
  const billCurrencyOf = (code: string | null): string | null => foreignCode(code, home);
  for (const [appIdx, app] of input.applications.entries()) {
    const applied = Money.of(app.amountApplied);
    const discount = Money.of(app.discountTaken ?? 0);
    if (applied.lessThanOrEqualTo(0)) {
      throw validation(`amountApplied must be positive for bill ${app.billId}.`);
    }
    if (discount.lessThan(0)) {
      throw validation(`discountTaken cannot be negative for bill ${app.billId}.`);
    }
    const [bill] = await ctx.db
      .select({
        id: bills.id,
        vendorId: bills.vendorId,
        total: bills.total,
        balanceDue: bills.balanceDue,
        status: bills.status,
        currency: bills.currency,
        exchangeRate: bills.exchangeRate,
        date: bills.date,
        billNumber: bills.billNumber,
      })
      .from(bills)
      .where(and(eq(bills.id, app.billId), eq(bills.companyId, ctx.companyId)));
    if (!bill) throw notFound(`Bill ${app.billId}`);
    // Accountant's Copy (I1): bills dated after the dividing date belong to the client.
    await assertAccountantDatesOpen(ctx, [bill.date], 'A bill this payment pays');
    bill.currency = billCurrencyOf(bill.currency);
    if (bill.vendorId !== input.vendorId) {
      throw validation(`Bill ${app.billId} does not belong to the specified vendor.`);
    }
    if (bill.status === 'void') {
      throw new ServiceError('VALIDATION', `Bill ${app.billId} is void and cannot be paid.`);
    }
    if (bill.status === 'paid') {
      throw new ServiceError('CONFLICT', `Bill ${app.billId} is already fully paid.`);
    }
    // A bill can't be paid before it exists (as a vendor credit can't be applied before it does):
    // the payment's A/P debit would sit on dates the bill is not on, so A/P aging as of those dates
    // no longer matched the A/P account.
    if (new Date(input.date).toISOString().slice(0, 10) < new Date(bill.date).toISOString().slice(0, 10)) {
      throw validation(
        `A bill can't be paid before its date. Date the payment on or after ${new Date(bill.date).toISOString().slice(0, 10)}, the date of bill ${bill.billNumber ?? app.billId}.`,
        { billId: app.billId, billDate: new Date(bill.date).toISOString().slice(0, 10) },
      );
    }
    const balance = Money.of(bill.balanceDue);
    const settled = applied.plus(discount);
    if (settled.greaterThan(balance)) {
      throw validation(
        `Amount applied plus discount (${toAmountString(settled)}) exceeds balance due ` +
          `(${toAmountString(balance)}) on bill ${app.billId}.`,
        { billId: app.billId, balanceDue: toAmountString(balance), requested: toAmountString(settled) },
        // Fix: pay exactly what the bill still owes after its discount.
        overAppliedFixes({
          path: `applications.${appIdx}.amountApplied`,
          balanceDue: balance,
          otherApplied: discount,
          label: 'this bill',
          allowZero: false,
        }),
      );
    }
    billRows.push({ bill, applied, discount });
  }

  // ── currency: one currency per payment (the bills') ─────────────────────
  const currencies = [...new Set(billRows.map((r) => r.bill.currency ?? null))];
  if (currencies.length > 1) {
    throw validation('Bills in different currencies must be paid with separate payments.');
  }
  // I11: General Journal amounts owed are in home currency.
  if (journalItems.length > 0 && currencies[0]) {
    throw validation(
      'General Journal amounts are in your home currency. Pay them separately from bills in another currency.',
    );
  }
  const journalTotal = await validateJournalPayablesForBillPayment(ctx, { vendorId: input.vendorId, items: journalItems });
  let fx: { currency: string | null; rate: Decimal };
  if (currencies[0]) {
    fx = await resolveDocumentCurrency(ctx, {
      currency: currencies[0],
      exchangeRate: input.exchangeRate,
      accountCurrency: payAcct.currency ?? null,
    });
  } else {
    // review5 fx: a bank tagged with the home code is a home account (pays home bills).
    const acctCur = foreignCode(payAcct.currency, home);
    if (acctCur) {
      throw validation(
        `The selected account is a ${acctCur} account. Pay home-currency bills from a home-currency account.`,
      );
    }
    fx = { currency: null, rate: Money.of(1) };
  }
  // A home payment account may pay foreign bills (converted at the payment rate); a foreign
  // account only pays bills in its own currency — resolveDocumentCurrency enforced that.

  // ── home-currency A/P relief per bill ────────────────────────────────────
  let total = Money.zero();
  let discountTotal = Money.zero();
  let apHomeTotal = Money.zero();
  const rows: PreparedRow[] = [];
  for (const { bill, applied, discount } of billRows) {
    const settled = applied.plus(discount);
    let apHome: Decimal;
    if (!bill.currency) {
      apHome = Money.round2(settled);
    } else {
      const billRate = Money.of(bill.exchangeRate ?? 1);
      if (settled.equals(Money.of(bill.balanceDue))) {
        // Final payment: relieve exactly the bill's remaining home A/P (anchor - prior relief).
        const billHome = Money.round2(Money.of(bill.total).times(billRate));
        const [prior] = await ctx.db
          .select({
            sum: sql<string>`COALESCE(SUM(COALESCE(${billPaymentApplications.amountHome}, ${billPaymentApplications.amountApplied})), 0)`,
          })
          .from(billPaymentApplications)
          .innerJoin(billPayments, eq(billPaymentApplications.billPaymentId, billPayments.id))
          .where(and(eq(billPaymentApplications.billId, bill.id), isNull(billPayments.voidedAt)));
        // p1 fx: foreign vendor credits applied to the bill relieved home A/P too.
        apHome = Money.round2(billHome.minus(Money.of(prior?.sum ?? 0)).minus(await vendorCreditHomeOnBill(ctx, bill.id)));
      } else {
        apHome = Money.round2(settled.times(billRate));
      }
    }
    total = total.plus(applied);
    discountTotal = discountTotal.plus(discount);
    apHomeTotal = apHomeTotal.plus(apHome);
    rows.push({
      id: bill.id,
      applied: toAmountString(applied),
      discount: toAmountString(discount),
      settled: toAmountString(settled),
      apHome: toAmountString(apHome),
    });
  }
  total = total.plus(journalTotal);
  apHomeTotal = apHomeTotal.plus(journalTotal);
  if (total.isZero()) throw validation('Total payment amount must be greater than zero.');

  if (discountTotal.greaterThan(0)) {
    if (!input.discountAccountId) {
      throw validation('discountAccountId is required when a discount is taken.');
    }
    const [discAcct] = await ctx.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, input.discountAccountId), eq(accounts.companyId, ctx.companyId)));
    if (!discAcct) throw notFound('Discount account');
  }

  const cashHome = Money.round2(total.times(fx.rate));
  const discountHome = Money.round2(discountTotal.times(fx.rate));
  if (!cashHome.greaterThan(0)) throw validation('The payment is too small to convert to your home currency.');
  const fxDiff = Money.round2(apHomeTotal.minus(cashHome).minus(discountHome));
  const fxAccountId = fxDiff.isZero() ? null : await getOrCreateExchangeGainLossAccount(ctx);

  return {
    vendor: { id: vendor.id, name: vendor.name },
    apAccountId,
    currency: fx.currency,
    rate: fx.rate,
    rows,
    totalStr: toAmountString(total),
    discountTotalStr: toAmountString(discountTotal),
    cashHome,
    discountHome,
    apHomeTotal,
    fxAccountId,
    fxDiff,
    journalTotal,
  };
}

function buildPaymentLines(prep: PreparedPayment, input: PayBillsInput, reference: string | null): PostingLine[] {
  // Dr A/P full settlement (home, at the bills' booked rates) / Cr payment account (cash) /
  // Cr discount account (discounts) / FX gain (Cr) or loss (Dr) plug on 6900.
  const lines: PostingLine[] = [
    // The payment's own A/P line (posting.ts PostingLine.controlLine).
    {
      accountId: prep.apAccountId,
      debit: toAmountString(prep.apHomeTotal),
      memo: `A/P payment to vendor ${prep.vendor.name}`,
      controlLine: true,
    },
    {
      accountId: input.paymentAccountId,
      credit: toAmountString(prep.cashHome),
      memo: `Bill payment — ref: ${reference ?? 'n/a'}`,
      // p1 fx: a foreign-currency bank line keeps the amount paid in its own currency.
      ...(prep.currency ? { foreignAmount: prep.totalStr } : {}),
    },
  ];
  if (prep.discountHome.greaterThan(0) && input.discountAccountId) {
    lines.push({
      accountId: input.discountAccountId,
      credit: toAmountString(prep.discountHome),
      memo: `Early-payment discounts taken — ${prep.vendor.name}`,
    });
  }
  if (prep.fxAccountId && prep.fxDiff.greaterThan(0)) {
    lines.push({ accountId: prep.fxAccountId, credit: toAmountString(prep.fxDiff), memo: 'Realized exchange gain' });
  } else if (prep.fxAccountId && prep.fxDiff.lessThan(0)) {
    lines.push({ accountId: prep.fxAccountId, debit: toAmountString(prep.fxDiff.abs()), memo: 'Realized exchange loss' });
  }
  return lines;
}

/** Insert applications + bump each bill's paid/balance (relative increments) for a payment. */
async function applyRows(tx: ServiceContext, paymentId: string, rows: PreparedRow[]) {
  for (const row of rows) {
    // amountApplied stores the FULL settlement (cash + discount) so voiding reverses the bill's
    // balanceDue and amountPaid symmetrically; amountHome is the home A/P it relieved.
    await tx.db.insert(billPaymentApplications).values({
      billPaymentId: paymentId,
      billId: row.id,
      amountApplied: row.settled,
      amountHome: row.apHome,
    });
    const [updatedBill] = await tx.db
      .update(bills)
      .set({
        amountPaid: sql`${bills.amountPaid} + ${row.settled}`,
        balanceDue: sql`${bills.balanceDue} - ${row.settled}`,
        updatedAt: new Date(),
      })
      .where(eq(bills.id, row.id))
      .returning({
        amountPaid: bills.amountPaid,
        amountCredited: bills.amountCredited,
        balanceDue: bills.balanceDue,
      });
    const newStatus = deriveBillStatus(updatedBill.balanceDue, updatedBill.amountPaid, updatedBill.amountCredited);
    await tx.db.update(bills).set({ status: newStatus }).where(eq(bills.id, row.id));
  }
}

/** Roll every bill applied by a payment back and delete the application rows. */
async function rollbackApplications(tx: ServiceContext, paymentId: string) {
  const applications = await tx.db
    .select()
    .from(billPaymentApplications)
    .where(eq(billPaymentApplications.billPaymentId, paymentId));
  for (const app of applications) {
    const [updatedBill] = await tx.db
      .update(bills)
      .set({
        amountPaid: sql`${bills.amountPaid} - ${app.amountApplied}`,
        balanceDue: sql`${bills.balanceDue} + ${app.amountApplied}`,
        updatedAt: new Date(),
      })
      .where(and(eq(bills.id, app.billId), eq(bills.companyId, tx.companyId)))
      .returning({
        amountPaid: bills.amountPaid,
        amountCredited: bills.amountCredited,
        balanceDue: bills.balanceDue,
      });
    if (!updatedBill) throw notFound(`Bill ${app.billId}`);
    if (Money.of(updatedBill.amountPaid).lessThan(0)) {
      // Should be impossible unless the subledger was already desynced; refuse to persist a
      // negative amountPaid (the transaction rolls back).
      throw new ServiceError(
        'CONFLICT',
        `Voiding this payment would make bill ${app.billId} amountPaid negative.`,
      );
    }
    const newStatus = deriveBillStatus(updatedBill.balanceDue, updatedBill.amountPaid, updatedBill.amountCredited);
    await tx.db.update(bills).set({ status: newStatus }).where(eq(bills.id, app.billId));
  }
  await tx.db.delete(billPaymentApplications).where(eq(billPaymentApplications.billPaymentId, paymentId));
  return applications;
}

/** I11: record the General Journal amounts this payment paid and the journal credits applied with it. */
async function applyJournalRows(tx: ServiceContext, paymentId: string, input: PayBillsInput) {
  await recordJournalPayablesPaid(tx, {
    billPaymentId: paymentId,
    vendorId: input.vendorId,
    date: input.date,
    items: input.journalItems ?? [],
  });
  await applyJournalCreditsToBills(tx, {
    vendorId: input.vendorId,
    date: input.date,
    billPaymentId: paymentId,
    credits: input.journalCredits ?? [],
  });
  await applyJournalOffsets(tx, {
    side: 'ap',
    entityId: input.vendorId,
    date: input.date,
    billPaymentId: paymentId,
    offsets: input.journalOffsets ?? [],
  });
}

/** Checks are numbered only on a bank account (a card account has no check sequence). */
async function isBankPayFrom(ctx: ServiceContext, paymentAccountId: string | null | undefined): Promise<boolean> {
  if (!paymentAccountId) return false;
  const [acct] = await ctx.db
    .select({ type: accounts.type, subtype: accounts.subtype })
    .from(accounts)
    .where(and(eq(accounts.id, paymentAccountId), eq(accounts.companyId, ctx.companyId)));
  return Boolean(acct && isBankAccount(acct));
}

function referenceFor(input: PayBillsInput): { reference: string | null; toPrint: boolean } {
  const toPrint = Boolean(input.toPrint) && input.method === 'check';
  return { reference: toPrint ? null : input.reference?.trim() || null, toPrint };
}

// ---------------------------------------------------------------------------
// payBills
// ---------------------------------------------------------------------------

/**
 * Pay one or more open bills for a vendor in a single payment.
 *
 * Steps (all inside one transaction):
 *  1. Validate vendor / payment account / each bill (same vendor, open balance,
 *     amountApplied + discountTaken <= balanceDue, one currency).
 *  2. Post GL: Dr A/P (cash + discounts, home at booked rates), Cr payment account (cash),
 *     Cr discount account (discounts), FX gain/loss plug for foreign bills.
 *  3. Insert billPayments + billPaymentApplications rows, update each bill.
 *  4. Write audit log.
 */
export async function payBills(ctx: ServiceContext, input: PayBillsInput) {
  const { reference: typed, toPrint } = referenceFor(input);

  return inTransaction(ctx, async (tx) => {
    // A check that is not "To be printed" gets a number like Write Checks does: the one typed
    // (duplicate-checked inside the transaction, so two payments at once see each other), else
    // the account's next check number (QB "Let QuickBooks assign check numbers"). Without it the
    // check had no number in the register, Missing Checks or the next-number sequence.
    let reference = typed;
    if (input.method === 'check' && !toPrint && (await isBankPayFrom(tx, input.paymentAccountId))) {
      reference = await allocateCheckNumber(tx, {
        paymentAccountId: input.paymentAccountId,
        number: typed,
        allowDuplicate: !typed || !input.checkDuplicateNumber,
      });
    }
    const prep = await preparePayment(tx, input);
    const entry = await postJournalEntry(tx, {
      date: input.date,
      description: `Bill payment — ${prep.vendor.name}`,
      reference,
      sourceRef: `vendor:${input.vendorId}`,
      lines: buildPaymentLines(prep, input, reference),
    });

    const [payment] = await tx.db
      .insert(billPayments)
      .values({
        companyId: tx.companyId,
        vendorId: input.vendorId,
        date: input.date,
        method: input.method,
        reference,
        amount: prep.totalStr,
        paymentAccountId: input.paymentAccountId,
        postedEntryId: entry.id,
        toPrint,
        currency: prep.currency,
        exchangeRate: prep.currency ? prep.rate.toFixed(8) : null,
      })
      .returning();

    await applyRows(tx, payment.id, prep.rows);
    await applyJournalRows(tx, payment.id, input);

    await writeAudit(tx, {
      action: 'create',
      entityType: 'bill_payment',
      entityId: payment.id,
      newValues: {
        vendorId: input.vendorId,
        amount: prep.totalStr,
        discountTotal: prep.discountTotalStr,
        discountAccountId: Money.gt(prep.discountTotalStr, 0) ? input.discountAccountId : null,
        method: input.method,
        reference,
        toPrint,
        currency: prep.currency,
        exchangeRate: prep.currency ? prep.rate.toFixed(8) : null,
        realizedFx: toAmountString(prep.fxDiff),
        postedEntryId: entry.id,
        journalItems: input.journalItems ?? [],
        journalCredits: input.journalCredits ?? [],
        journalOffsets: input.journalOffsets ?? [],
        applications: prep.rows.map((r) => ({
          billId: r.id,
          amountApplied: r.applied,
          discountTaken: r.discount,
          settled: r.settled,
          amountHome: r.apHome,
        })),
      },
    });

    return payment;
  });
}

// ---------------------------------------------------------------------------
// payBillsWithCredits — one Pay Bills save: credits and payment together (P1)
// ---------------------------------------------------------------------------

/**
 * Save a Pay Bills screen in ONE transaction (QuickBooks saves the credits and the bill payment
 * together): vendor credit documents applied to bills, General Journal credits applied to bills or
 * to General Journal amounts owed, and — when any cash is paid — the bill payment itself. If any
 * part is refused (a credit used twice, a bill over-applied, a closed period, a duplicate check
 * number…), nothing is saved.
 *
 * Returns the bill payment, or null when only credits were applied (no money left the bank).
 */
export async function payBillsWithCredits(
  ctx: ServiceContext,
  input: PayBillsInput,
): Promise<{ payment: typeof billPayments.$inferSelect | null; creditsApplied: string }> {
  const vendorCreditUses = input.vendorCredits ?? [];
  const journalCredits = input.journalCredits ?? [];
  const journalOffsets = input.journalOffsets ?? [];
  for (const a of input.applications) {
    if (!Money.of(a.amountApplied).greaterThan(0) && Money.of(a.discountTaken ?? 0).greaterThan(0)) {
      throw validation('An early-payment discount needs a cash payment on the same bill. Enter the amount you are paying.');
    }
  }
  const hasPayment =
    input.applications.some((a) => Money.of(a.amountApplied).greaterThan(0)) || (input.journalItems ?? []).length > 0;
  const { reference } = referenceFor(input);

  return inTransaction(ctx, async (tx) => {
    // Duplicate-number check inside the transaction (two payments at once see each other).
    if (hasPayment && reference && input.method === 'check' && input.checkDuplicateNumber) {
      await assertCheckNumberAvailable(tx, { paymentAccountId: input.paymentAccountId, number: reference });
    }
    const periodCheck = await assertPeriodOpen(tx, input.date);
    let creditsApplied = Money.zero();

    // 1. Vendor credit documents -> bills (balances drop before the cash is validated).
    for (const use of vendorCreditUses) {
      const [vc] = await tx.db
        .select({ vendorId: vendorCredits.vendorId })
        .from(vendorCredits)
        .where(and(eq(vendorCredits.id, use.vendorCreditId), eq(vendorCredits.companyId, tx.companyId)));
      if (!vc) throw notFound('Vendor credit');
      if (vc.vendorId !== input.vendorId) throw validation('A vendor credit you picked belongs to a different vendor.');
      await applyToBill(tx, { vendorCreditId: use.vendorCreditId, billId: use.billId, amount: use.amount, date: input.date });
      creditsApplied = creditsApplied.plus(Money.round2(use.amount));
    }
    for (const c of [...journalCredits, ...journalOffsets]) creditsApplied = creditsApplied.plus(Money.round2(c.amount));

    // 2. The bill payment (cash), with the General Journal credits linked to it.
    if (hasPayment) {
      const payment = await payBills(tx, {
        ...input,
        applications: input.applications.filter((a) => Money.of(a.amountApplied).greaterThan(0)),
        vendorCredits: null,
        checkDuplicateNumber: false, // checked above, before the transaction
      });
      return { payment, creditsApplied: toAmountString(creditsApplied) };
    }

    // 3. Credits only: no money moves, so there is no bill payment (as in QuickBooks).
    if (vendorCreditUses.length === 0 && journalCredits.length === 0 && journalOffsets.length === 0) {
      throw validation('Nothing to pay — enter cash amounts or credits.');
    }
    const journalRows = [
      ...(await applyJournalCreditsToBills(tx, { vendorId: input.vendorId, date: input.date, credits: journalCredits })),
      ...(await applyJournalOffsets(tx, { side: 'ap', entityId: input.vendorId, date: input.date, offsets: journalOffsets })),
    ];
    // No entry is posted (the cash payment's entry records its own override), so a closing-date
    // password override is recorded here.
    await recordClosingDateException(tx, periodCheck, {
      entryId: input.vendorId,
      operation: 'apply',
      transactionDate: input.date,
      sourceRef: `vendor:${input.vendorId}`,
    });
    await writeAudit(tx, {
      action: 'update',
      entityType: 'vendor',
      entityId: input.vendorId,
      newValues: {
        action: 'pay_bills_credits_only',
        vendorCredits: vendorCreditUses,
        journalCredits,
        journalOffsets,
        journalApplications: journalRows.map((r) => r.id),
      },
    });
    return { payment: null, creditsApplied: toAmountString(creditsApplied) };
  });
}

// ---------------------------------------------------------------------------
// updateBillPayment — edit a saved bill payment (D1)
// ---------------------------------------------------------------------------

/**
 * Edit a saved bill payment (same vendor). In ONE transaction:
 *  - number / print-flag only (same date, account, method, bills and amounts): header update,
 *    the journal entry is kept (allowed on a check cleared in a completed reconciliation);
 *  - anything else: a check cleared in a completed reconciliation needs the user to confirm QB's
 *    warning (allowReconciledEdit; it then stays reconciled at its new amount); the old entry is voided (closing date on the OLD date), the bills are rolled back, and the
 *    new payment is validated and posted on the same document (closing date on the NEW date).
 */
export async function updateBillPayment(ctx: ServiceContext, id: string, input: PayBillsInput) {
  const [existing] = await ctx.db
    .select()
    .from(billPayments)
    .where(and(eq(billPayments.id, id), eq(billPayments.companyId, ctx.companyId)));
  if (!existing) throw notFound('Bill payment');
  if (existing.voidedAt) throw new ServiceError('CONFLICT', 'This payment is void and cannot be edited.');
  if (existing.vendorId !== input.vendorId) {
    throw validation('A bill payment cannot be moved to another vendor. Void it and pay the other vendor’s bills instead.');
  }

  const { reference: typed, toPrint } = referenceFor(input);

  return inTransaction(ctx, async (tx) => {
    const [cur] = await tx.db.select().from(billPayments).where(eq(billPayments.id, id));
    if (!cur || cur.voidedAt) throw new ServiceError('CONFLICT', 'This payment is void and cannot be edited.');
    // A check keeps its number when the edit leaves it blank (as Write Checks does); a check that
    // never had one (taken out of the print queue) gets the account's next number. Numbered and
    // duplicate-checked INSIDE the transaction, like a new check: PGlite serializes transactions,
    // so a check written at the same moment can't take the same next number.
    const keep = cur.method === 'check' ? cur.reference?.trim() || null : null;
    let reference = typed;
    if (!reference && input.method === 'check' && !toPrint && (await isBankPayFrom(tx, input.paymentAccountId))) {
      reference = keep ?? (await allocateCheckNumber(tx, { paymentAccountId: input.paymentAccountId, exclude: { source: 'bill_payment', id }, allowDuplicate: true }));
    }
    // The number already on this check is re-checked only when it moves to another bank account
    // (a check 1005 moved onto an account that already has a 1005 was saved as a duplicate).
    const sameCheck = reference === (cur.reference ?? '').trim() && cur.paymentAccountId === input.paymentAccountId;
    if (reference && input.method === 'check' && input.checkDuplicateNumber && !sameCheck) {
      await assertCheckNumberAvailable(tx, {
        paymentAccountId: input.paymentAccountId,
        number: reference,
        exclude: { source: 'bill_payment', id },
      });
    }
    const oldApps = await tx.db
      .select()
      .from(billPaymentApplications)
      .where(eq(billPaymentApplications.billPaymentId, id));
    const oldJournal = await listJournalApplications(tx, { billPaymentId: id });
    // A saved application holds the bill's full settlement (cash + discount); the discount itself
    // is only on the journal entry. A caller that reads the payment and sends its applications
    // back as they are (no discountTaken anywhere) would have the whole settlement paid in cash:
    // the discount gone and that much more out of the bank. Refuse; never guess the split. (The
    // Pay Bills screen opens such a payment read-only for the same reason.) Amounts that differ
    // from the stored ones are a real change of what is paid, and go through as before.
    const storedSettlement = new Map(oldApps.map((a) => [a.billId, Money.of(a.amountApplied)]));
    const sentBackAsStored =
      input.applications.length === oldApps.length &&
      input.applications.every((a) => storedSettlement.get(a.billId)?.equals(Money.of(a.amountApplied)) === true);
    if (cur.postedEntryId && sentBackAsStored && !input.applications.some((a) => a.discountTaken != null)) {
      const entryLines = await tx.db
        .select({ credit: journalEntryLines.credit, accountId: journalEntryLines.accountId, memo: journalEntryLines.memo })
        .from(journalEntryLines)
        .where(eq(journalEntryLines.journalEntryId, cur.postedEntryId));
      const oldDiscount = entryLines
        .filter((l) => l.accountId !== cur.paymentAccountId && (l.memo ?? '').startsWith('Early-payment discounts'))
        .reduce((sum, l) => sum.plus(Money.of(l.credit ?? 0)), Money.zero());
      if (oldDiscount.greaterThan(0)) {
        throw new ServiceError(
          'CONFLICT',
          `This payment took an early-payment discount of ${toAmountString(oldDiscount)}, and the amounts sent are each bill's full settlement (cash plus discount), not the cash paid. Send each bill's amountApplied as the cash paid, with its discountTaken and the discountAccountId (discountTaken 0 to pay the whole amount in cash), or void the payment and enter it again.`,
        );
      }
    }
    // P1: an edit that does not mention General Journal credit -> amount-owed applications keeps them.
    if (input.journalOffsets === undefined) {
      input = { ...input, journalOffsets: await journalOffsetsOf(tx, { billPaymentId: id }) };
    }
    // A foreign payment edited without a rate (same vendor, so same currency) keeps its booked rate
    // (as vendor credits do), not today's list rate.
    if (cur.currency && cur.vendorId === input.vendorId && (input.exchangeRate == null || String(input.exchangeRate).trim() === '')) {
      input = { ...input, exchangeRate: cur.exchangeRate };
    }

    // Header-only edit? Compare the financial shape (discounts live in the GL, so any
    // discount on the old payment forces the full path — it cannot be compared cheaply).
    const oldByBill = new Map(oldApps.map((a) => [a.billId, Money.of(a.amountApplied)]));
    const sameApps =
      input.applications.length === oldApps.length &&
      input.applications.every(
        (a) =>
          Money.of(a.discountTaken ?? 0).isZero() &&
          oldByBill.has(a.billId) &&
          oldByBill.get(a.billId)!.equals(Money.of(a.amountApplied)),
      ) &&
      Money.of(cur.amount).equals(
        oldApps.reduce((s, a) => s.plus(Money.of(a.amountApplied)), Money.zero()),
      );
    const sameRate =
      !cur.currency || input.exchangeRate == null || Money.of(input.exchangeRate).equals(Money.of(cur.exchangeRate ?? 1));
    const noJournal =
      oldJournal.length === 0 &&
      (input.journalItems ?? []).length === 0 &&
      (input.journalCredits ?? []).length === 0 &&
      (input.journalOffsets ?? []).length === 0;
    const headerOnly =
      noJournal &&
      sameApps &&
      sameRate &&
      cur.paymentAccountId === input.paymentAccountId &&
      cur.method === input.method &&
      new Date(cur.date).toISOString().slice(0, 10) === new Date(input.date).toISOString().slice(0, 10);

    let entryId = cur.postedEntryId;
    if (headerOnly) {
      // Closing date: even a number-only change to a closed-period payment needs the password.
      await assertClosedPeriodEdit(tx, { entryId: cur.postedEntryId, what: 'bill payment', date: cur.date });
      await tx.db.update(billPayments).set({ reference, toPrint }).where(eq(billPayments.id, id));
      if (entryId) {
        await tx.db
          .update(journalEntries)
          .set({ reference, updatedAt: new Date() })
          .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, tx.companyId)));
        // The bank line's memo names the check number (buildPaymentLines): keep it in step, or the
        // register / reports Memo column still shows the old number.
        await renameLineMemos(tx, entryId, [billPaymentMemoRename(cur.reference, reference)]);
      }
    } else {
      await assertNotCondensed(tx, cur.date, cur.postedEntryId, 'bill payment', 'edit');
      if (!cur.postedEntryId) {
        await assertClosedPeriodEdit(tx, { entryId: null, what: 'bill payment', date: cur.date });
      }
      // A reconciled payment: re-posted and kept reconciled. The new posting is only known after
      // the bills are rolled back, so QB's warning comes once it is posted (confirmReconciledRepost):
      // re-applying the same total to other bills keeps the bank line and asks nothing.
      await armReconciledRepost(tx, { entryId: cur.postedEntryId, newDate: input.date, what: 'bill payment' });
      if (cur.postedEntryId) await voidJournalEntry(tx, cur.postedEntryId);
      await rollbackApplications(tx, id);
      await reverseJournalApplicationsForBillPayment(tx, id);
      // The closing date on the NEW date is reported before anything about the bills.
      await assertPeriodOpen(tx, input.date);
      const prep = await preparePayment(tx, input);
      const entry = await postJournalEntry(tx, {
        date: input.date,
        description: `Bill payment — ${prep.vendor.name}`,
        reference,
        sourceRef: `vendor:${input.vendorId}`,
        lines: buildPaymentLines(prep, input, reference),
      });
      entryId = entry.id;
      await confirmReconciledRepost(tx, {
        oldEntryId: cur.postedEntryId,
        newEntryId: entry.id,
        what: 'bill payment',
        allowReconciledEdit: input.allowReconciledEdit,
      });
      await tx.db
        .update(billPayments)
        .set({
          date: input.date,
          method: input.method,
          reference,
          amount: prep.totalStr,
          paymentAccountId: input.paymentAccountId,
          postedEntryId: entry.id,
          toPrint,
          currency: prep.currency,
          exchangeRate: prep.currency ? prep.rate.toFixed(8) : null,
        })
        .where(eq(billPayments.id, id));
      await applyRows(tx, id, prep.rows);
      await applyJournalRows(tx, id, input);
    }

    const [updated] = await tx.db.select().from(billPayments).where(eq(billPayments.id, id));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'bill_payment',
      entityId: id,
      oldValues: {
        date: cur.date,
        method: cur.method,
        reference: cur.reference,
        amount: cur.amount,
        paymentAccountId: cur.paymentAccountId,
        postedEntryId: cur.postedEntryId,
        applications: oldApps.map((a) => ({ billId: a.billId, amountApplied: a.amountApplied })),
        journalApplications: oldJournal.map((j) => ({ kind: j.kind, journalLineId: j.journalLineId, billId: j.billId, amount: j.amount })),
      },
      newValues: {
        date: updated.date,
        method: updated.method,
        reference: updated.reference,
        amount: updated.amount,
        paymentAccountId: updated.paymentAccountId,
        ledger: headerOnly ? 'unchanged' : 'reposted',
        postedEntryId: entryId,
        applications: input.applications,
        journalItems: input.journalItems ?? [],
        journalCredits: input.journalCredits ?? [],
      },
    });
    return updated;
  });
}

// ---------------------------------------------------------------------------
// markBillPaymentPrinted — Print Checks (D3)
// ---------------------------------------------------------------------------

/** Stamp a printed bill-payment check: assign its number and clear the print flag. */
/**
 * The bank line memo of a bill payment names its check number (buildPaymentLines): the rename to
 * apply when the number changes without a re-post (an edit of the number, Print Checks, Reprint).
 */
export function billPaymentMemoRename(from: string | null | undefined, to: string | null | undefined) {
  return { from: `Bill payment — ref: ${from ?? 'n/a'}`, to: `Bill payment — ref: ${to ?? 'n/a'}` };
}

export async function markBillPaymentPrinted(
  ctx: ServiceContext,
  input: { billPaymentId: string; checkNumber?: string; allowDuplicateNumber?: boolean },
) {
  // Load, number and stamp in one transaction (two checks printed at once get different numbers).
  return inTransaction(ctx, (tx) => markBillPaymentPrintedInTx(tx, input));
}

async function markBillPaymentPrintedInTx(
  ctx: ServiceContext,
  input: { billPaymentId: string; checkNumber?: string; allowDuplicateNumber?: boolean },
) {
  const [payment] = await ctx.db
    .select()
    .from(billPayments)
    .where(and(eq(billPayments.id, input.billPaymentId), eq(billPayments.companyId, ctx.companyId)));
  if (!payment) throw notFound('Bill payment');
  if (payment.voidedAt) throw new ServiceError('CONFLICT', 'This payment is void and cannot be printed.');
  if (!payment.toPrint) throw new ServiceError('CONFLICT', 'This payment is not in the print queue.');
  if (!payment.paymentAccountId) throw validation('This payment has no bank account to print a check on.');

  const checkNumber = await allocateCheckNumber(ctx, {
    paymentAccountId: payment.paymentAccountId,
    number: input.checkNumber,
    exclude: { source: 'bill_payment', id: payment.id },
    allowDuplicate: input.allowDuplicateNumber,
    numberField: 'checkNumber',
  });

  return inTransaction(ctx, async (tx) => {
    await assertClosedPeriodEdit(tx, { entryId: payment.postedEntryId, what: 'check number', date: payment.date });
    const [updated] = await tx.db
      .update(billPayments)
      .set({ toPrint: false, reference: checkNumber })
      .where(eq(billPayments.id, payment.id))
      .returning();
    if (payment.postedEntryId) {
      await tx.db
        .update(journalEntries)
        .set({ reference: checkNumber, updatedAt: new Date() })
        .where(and(eq(journalEntries.id, payment.postedEntryId), eq(journalEntries.companyId, tx.companyId)));
      // The bank line's memo names the check number (buildPaymentLines): the printed number too.
      await renameLineMemos(tx, payment.postedEntryId, [billPaymentMemoRename(payment.reference, checkNumber)]);
    }
    await writeAudit(tx, {
      action: 'update',
      entityType: 'bill_payment',
      entityId: payment.id,
      oldValues: { toPrint: true, reference: payment.reference },
      newValues: { toPrint: false, reference: checkNumber },
    });
    return updated;
  });
}

// ---------------------------------------------------------------------------
// listBillPayments
// ---------------------------------------------------------------------------

export interface ListBillPaymentsOptions {
  vendorId?: string;
  /** Only check payments waiting in the print queue. */
  toPrint?: boolean;
  /** Max rows; defaults to 100. */
  limit?: number;
  offset?: number;
}

/**
 * List bill payments for the company, optionally filtered by vendor.
 * Returns payments newest-first (by date desc, then createdAt desc).
 */
export async function listBillPayments(
  ctx: ServiceContext,
  opts?: ListBillPaymentsOptions,
) {
  const conditions = [eq(billPayments.companyId, ctx.companyId)];
  if (opts?.vendorId) {
    conditions.push(eq(billPayments.vendorId, opts.vendorId));
  }
  if (opts?.toPrint) {
    conditions.push(eq(billPayments.toPrint, true));
    conditions.push(isNull(billPayments.voidedAt));
  }

  const rows = await ctx.db
    .select()
    .from(billPayments)
    .where(and(...conditions))
    .limit(opts?.limit ?? 100)
    .offset(opts?.offset ?? 0)
    .orderBy(desc(billPayments.date), desc(billPayments.createdAt));

  return rows;
}

// ---------------------------------------------------------------------------
// getBillPayment
// ---------------------------------------------------------------------------

/** Fetch a single bill payment (with its bill applications). Throws NOT_FOUND. */
export async function getBillPayment(ctx: ServiceContext, id: string) {
  const [payment] = await ctx.db
    .select()
    .from(billPayments)
    .where(and(eq(billPayments.id, id), eq(billPayments.companyId, ctx.companyId)));
  if (!payment) throw notFound('Bill payment');

  const applications = await ctx.db
    .select()
    .from(billPaymentApplications)
    .where(eq(billPaymentApplications.billPaymentId, id));

  // Discounts are not stored per application; recover the discount total from the GL entry
  // (credit lines other than the payment account / FX) so the edit form can show it.
  let discountTotal = '0.00';
  let discountAccountId: string | null = null;
  if (payment.postedEntryId && applications.length > 0) {
    const lines = await ctx.db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, payment.postedEntryId));
    const discLine = lines.find(
      (l) => l.credit && l.accountId !== payment.paymentAccountId && (l.memo ?? '').startsWith('Early-payment discounts'),
    );
    if (discLine) {
      discountTotal = toAmountString(discLine.credit);
      discountAccountId = discLine.accountId;
    }
  }

  // I11: General Journal amounts this payment paid and journal credits applied with it.
  const journalApplications = await listJournalApplications(ctx, { billPaymentId: id });
  const journalOffsets = await journalOffsetsOf(ctx, { billPaymentId: id });

  return {
    ...payment,
    applications,
    journalApplications,
    journalOffsets,
    discountTotal,
    discountAccountId,
    reconciled: await getEntryReconciliationStatus(ctx, payment.postedEntryId),
  };
}

// ---------------------------------------------------------------------------
// voidBillPayment
// ---------------------------------------------------------------------------

/**
 * Void a bill payment — the symmetric correction path to voidPayment (A/R).
 *
 * Steps (all inside one transaction):
 *  1. Reverse the GL entry via voidJournalEntry (guards closed periods and lines
 *     cleared in a completed reconciliation).
 *  2. Roll back each applied bill with RELATIVE SQL increments
 *     (amountPaid -= applied, balanceDue += applied) and re-derive its status.
 *  3. Delete the application rows (history preserved in the audit log).
 *  4. Stamp voidedAt on the bill payment.
 */
export async function voidBillPayment(ctx: ServiceContext, id: string) {
  // Load + validate in the same transaction as the void (as voidBill / voidExpense do): a payment
  // edited at the same moment gets a NEW journal entry, and a void working from the row it read
  // before that edit voided the old (already void) entry — the payment ended up void, its bills
  // open again, but the edited payment's entry stayed posted (A/P and the bank no longer matched
  // the bills). A second, double-submitted void also sees the payment already void.
  return inTransaction(ctx, (tx) => voidBillPaymentInTx(tx, id));
}

async function voidBillPaymentInTx(ctx: ServiceContext, id: string) {
  const [payment] = await ctx.db
    .select()
    .from(billPayments)
    .where(and(eq(billPayments.id, id), eq(billPayments.companyId, ctx.companyId)));
  if (!payment) throw notFound('Bill payment');
  if (payment.voidedAt) return { ...payment, applications: [] }; // idempotent

  return inTransaction(ctx, async (tx) => {
    // 1. Refuse voiding condensed bill payments; otherwise reverse the GL entry.
    await assertNotCondensed(tx, payment.date, payment.postedEntryId, 'bill payment', 'void');
    if (payment.postedEntryId) {
      await voidJournalEntry(tx, payment.postedEntryId);
    } else {
      await assertClosedPeriodEdit(tx, { entryId: null, what: 'bill payment', date: payment.date });
    }

    // 2 + 3. Roll back each bill and delete the application rows.
    const applications = await rollbackApplications(tx, id);
    // I11: General Journal amounts it paid are owed again; journal credits applied with it come off.
    const journalApps = await reverseJournalApplicationsForBillPayment(tx, id);

    // 4. Stamp the payment void.
    const [updated] = await tx.db
      .update(billPayments)
      .set({ voidedAt: new Date(), toPrint: false })
      .where(eq(billPayments.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'void',
      entityType: 'bill_payment',
      entityId: id,
      oldValues: {
        amount: payment.amount,
        applications: applications.map((a) => ({
          billId: a.billId,
          amountApplied: a.amountApplied,
        })),
        journalApplications: journalApps.map((j) => ({ kind: j.kind, journalLineId: j.journalLineId, billId: j.billId, amount: j.amount })),
      },
      newValues: { voided: true },
    });

    return { ...updated, applications: [] };
  });
}
