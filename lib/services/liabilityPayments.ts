/**
 * Liability payment workflows — the core QuickBooks "Pay Sales Tax" and
 * "Pay Payroll Liabilities" flows.
 *
 * All GL impact is routed through postJournalEntry (the only writer of balances).
 * Balances of 2200 / 2300 are derived from posted journal entries, not cached
 * columns, so they remain accurate even after void/adjustment entries.
 *
 * p1 purchases: Sales Tax Payments and Pay Payroll Liabilities are CHECK documents
 * (payment_checks): payee, check number or "To be printed" (Print Checks queue), memo, a bank
 * pay-from account, voidable, one check per tax agency when several agencies are paid at once.
 * The journal entry stays the ledger record (sales tax: sourceRef "tax_agency:<agencyId>").
 *
 * A check memo left blank is the payee's full account number ("Acct # …"), stored on the check and
 * printed as such. It lives on the check only: the journal entry's lines get "Sales tax — <agency>"
 * instead, because the journal, the reports and the assistant answer line memos as they are. The
 * payment checks this service answers with pass the memo through checkMemoFor, so a caller without
 * "view full account numbers" sees only its last 4 digits (plan 5.9, D6).
 */
import { stripLineDetail } from '@/lib/payrollLineNames';
import { systemAccountIdByCodeOrNull } from './accountRoles';
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { isBankAccount, isCreditCardAccount } from '@/lib/accountTypes';
import {
  accounts,
  creditMemos,
  customers,
  journalEntries,
  journalEntryLines,
  paycheckLines,
  paychecks,
  paymentChecks,
  payrollItems,
  paymentsReceived,
  taxAgencies,
  vendors,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { maskAccountNumber } from '@/lib/permissions/mask';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { hasFlag } from './access';
import { assertNotControlAccount, postJournalEntry, voidJournalEntry } from './posting';
import { allocateCheckNumber } from './checkNumbers';
import { assertClosedPeriodEdit } from './postedEdit';
import { effectiveHomeCurrency } from './multiCurrency';
import { foreignCode } from './fxLines';
import { getPreferences } from './company';
import { parseDateInput } from '@/lib/validation/helpers';
import { todayInTimeZone } from '@/lib/preferences';
import { accountFitsKind } from './prefAccounts';
import {
  type SalesTaxBasis,
  type SalesTaxDueRow,
  type SalesTaxFrequency,
  lastFilingPeriod,
  salesTaxDueThrough,
  salesTaxLiabilityReport,
} from './accountant/salesTaxLedger';

// ── COA codes fixed by the project spec ─────────────────────────────────────
const CODE_SALES_TAX_PAYABLE = '2200';
const CODE_PAYROLL_LIABILITIES = '2300';

// ── helpers ──────────────────────────────────────────────────────────────────

/** Resolve an account ID by code for this company. Throws VALIDATION when missing. */
async function accountIdByCode(ctx: ServiceContext, code: string): Promise<string> {
  // 2200 Sales Tax Payable / 2300 Payroll Liabilities resolve by role (lib/services/accountRoles.ts).
  const id = await systemAccountIdByCodeOrNull(ctx, code);
  if (!id) {
    throw validation(`Required account ${code} not found in this company's chart of accounts.`);
  }
  return id;
}

/**
 * Compute the current credit-normal balance of an account from the posted GL.
 * Liability accounts are credit-normal: credit balance = amount owed.
 * Returns a string (2dp) representing the natural (credit) balance.
 * A positive result means the company owes that amount.
 */
async function creditBalance(ctx: ServiceContext, accountId: string): Promise<string> {
  const [row] = await ctx.db
    .select({
      totalDebit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      totalCredit: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        eq(journalEntryLines.accountId, accountId),
      ),
    );

  if (!row) return '0.00';
  // Credit-normal: natural balance = credit - debit
  const net = Money.sub(row.totalCredit, row.totalDebit);
  return toAmountString(net);
}

// ── Payroll liability accounts (shared with paycheck posting and the payroll forms) ─────────

/**
 * The default account paychecks credit withholdings to — the same rule as runPaycheck: the
 * Preferences payroll liabilities account when it is set, active and of the right kind, else
 * 2300 Payroll Liabilities.
 */
export async function defaultPayrollLiabilityAccountId(ctx: ServiceContext): Promise<string> {
  const prefs = await getPreferences(ctx);
  const preferredId = prefs.payrollLiabilityAccountId ?? null;
  if (preferredId && UUID_RE.test(preferredId)) {
    const [row] = await ctx.db
      .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, code: accounts.code, isActive: accounts.isActive })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, preferredId)));
    if (row?.isActive && accountFitsKind(row, 'payroll_liability')) return row.id;
  }
  return accountIdByCode(ctx, CODE_PAYROLL_LIABILITIES);
}

/**
 * Every account a paycheck can credit a payroll liability to: 2300, the Preferences payroll
 * liabilities account, and each payroll item's liability account.
 */
export async function payrollLiabilityAccountIds(ctx: ServiceContext): Promise<string[]> {
  const ids = new Set<string>();
  const [base] = await ctx.db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, CODE_PAYROLL_LIABILITIES)));
  if (base) ids.add(base.id);
  try {
    ids.add(await defaultPayrollLiabilityAccountId(ctx));
  } catch {
    /* no 2300 and no preferred account */
  }
  const itemAccts = await ctx.db
    .select({ id: payrollItems.liabilityAccountId })
    .from(payrollItems)
    .where(eq(payrollItems.companyId, ctx.companyId));
  for (const i of itemAccts) if (i.id) ids.add(i.id);
  return [...ids];
}

/** Strip a "(…)" suffix ("State Withholding (CA)" → "State Withholding"), as the balances report does. */
function liabilityBaseName(name: string): string {
  return stripLineDetail(name).toLowerCase();
}

/**
 * The account an itemized liability payment relieves: the account the paychecks actually credited
 * for this item name — the latest paycheck line of that name posts to its payroll item's liability
 * account, or (no item / no item account) to the default payroll liabilities account. Only when no
 * paycheck line has that name does the payroll item named so decide. A same-named item the
 * paychecks never used (e.g. the seeded "Social Security" item while engine lines carry no item)
 * must not win, or the payment relieves an account that was never credited.
 */
async function liabilityAccountResolver(ctx: ServiceContext, fallbackId: string): Promise<(name: string) => string> {
  const items = await ctx.db
    .select({ id: payrollItems.id, name: payrollItems.name, liabilityAccountId: payrollItems.liabilityAccountId })
    .from(payrollItems)
    .where(eq(payrollItems.companyId, ctx.companyId));
  // The latest paycheck line of each distinct name — one row per name, not every withholding line
  // of every paycheck in the file (which was read once per item paid: years of payroll made each
  // Pay Liabilities save load hundreds of thousands of rows).
  const latestByName = await ctx.db
    .selectDistinctOn([paycheckLines.name], { name: paycheckLines.name, itemId: paycheckLines.payrollItemId, payDate: paychecks.payDate })
    .from(paycheckLines)
    .innerJoin(paychecks, eq(paycheckLines.paycheckId, paychecks.id))
    .where(and(eq(paychecks.companyId, ctx.companyId), ne(paycheckLines.kind, 'earning')))
    .orderBy(paycheckLines.name, desc(paychecks.payDate));
  // "State Withholding (CA)" and "State Withholding (NY)" share a base name: the latest of them wins.
  const latestByBase = new Map<string, { itemId: string | null; payDate: Date }>();
  for (const l of latestByName) {
    const key = liabilityBaseName(l.name);
    const prev = latestByBase.get(key);
    if (!prev || new Date(l.payDate).getTime() > new Date(prev.payDate).getTime()) {
      latestByBase.set(key, { itemId: l.itemId ?? null, payDate: l.payDate });
    }
  }
  return (name: string) => {
    const key = liabilityBaseName(name);
    const hit = latestByBase.get(key);
    if (hit) {
      const item = hit.itemId ? items.find((i) => i.id === hit.itemId) : undefined;
      return item?.liabilityAccountId ?? fallbackId;
    }
    const named = items.find((i) => i.liabilityAccountId && liabilityBaseName(i.name) === key);
    return named?.liabilityAccountId ?? fallbackId;
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

// ── Payment check documents (QB Sales Tax Payment / Liability Check / refund check) ─────────────

export type PaymentCheckKind = 'sales_tax' | 'payroll_liability' | 'customer_refund';
type PaymentCheckRow = typeof paymentChecks.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "Acct # 000123456789", in any case and spacing: everything after the "#" is the number. */
const ACCOUNT_MEMO_RE = /(\bacct\s*#\s*)(\S[\s\S]*)$/i;

/** What maskAccountNumber itself writes ("••••6789", "••••"): text already masked, left as is. */
const OWN_MASK_RE = /^••••\S{0,4}$/;

/**
 * A check memo as this caller may see it. QB prints the payee's account number on the memo line
 * when the memo is blank ("Acct # 000123456789", built here and in printQueue.ts), and that text is
 * what the check stores. mask.ts masks account numbers by field name; a memo is free text, so
 * without this the full number reaches anyone who can list the checks. A caller without "view full
 * account numbers" sees "Acct # ••••6789".
 * Only answers go through this. The stored memo and the printed check keep the full number,
 * because the payee needs it to apply the payment. Trusted contexts (no `access`) see it as stored.
 * Everything after "Acct #" is masked, since an account number can hold spaces or run onto the
 * next line and we cannot tell where it ends. That errs on the safe side for typed memos too: a
 * caller without the right sees "Ref acct #5 of 12 invoices" as "Ref acct #••••ices". Text is
 * left alone only when it is exactly what the mask writes; a "*" or "•" anywhere else (a typed
 * "*rush*", an imported number) does not make the rest safe to show.
 */
export function checkMemoFor(ctx: Pick<ServiceContext, 'access'>, memo: string | null): string | null {
  if (!memo || hasFlag(ctx, 'fullAccountNumbers')) return memo;
  const m = ACCOUNT_MEMO_RE.exec(memo);
  if (!m || OWN_MASK_RE.test(m[2].trim())) return memo;
  return `${memo.slice(0, m.index)}${m[1]}${maskAccountNumber(m[2]) ?? '••••'}`;
}

/** A payment check as this caller may see it: the account number in its memo masked (checkMemoFor). */
function paymentCheckFor<T extends { memo: string | null }>(ctx: Pick<ServiceContext, 'access'>, row: T): T {
  const memo = checkMemoFor(ctx, row.memo);
  return memo === row.memo ? row : { ...row, memo };
}

/**
 * A payment amount typed on these forms: a plain-language VALIDATION for text that is not a number
 * ('abc', NaN, Infinity) instead of a MoneyParseError the routes answered with HTTP 500.
 */
function parsePaymentAmount(value: unknown, what = 'Enter a valid amount to pay.') {
  let amt;
  try {
    amt = Money.of(value as string | number);
  } catch {
    throw validation(what);
  }
  if (!amt.isFinite()) throw validation(what);
  return amt;
}

/** The check date must be a real date (an unparseable one surfaced as a RangeError -> HTTP 500). */
function assertPaymentDate(date: unknown): asserts date is Date {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw validation('Enter a valid date for the payment (for example 2026-07-15).');
  }
}

/**
 * Optional text fields of a payment request (memo, payee, check number) must be text: a number or
 * an object from a request body used to fail on `.trim()` with a TypeError (HTTP 500).
 */
function assertTextFields(input: object, fields: string[]) {
  for (const f of fields) {
    const v = (input as Record<string, unknown>)[f];
    if (v != null && typeof v !== 'string') throw validation(`${f} must be text.`);
  }
}

/** QB writes Sales Tax Payment and Liability checks from a Bank account only (home currency). */
async function assertPayFromBank(ctx: ServiceContext, accountId: string, what: string) {
  const [acct] = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, name: accounts.name, currency: accounts.currency })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, accountId)));
  if (!acct) throw notFound('Pay from account');
  assertNotControlAccount(acct, 'Pay from');
  if (!isBankAccount(acct)) {
    throw validation(`"${acct.name}" is not a bank account. ${what} is paid by check, so pick a checking or savings account.`);
  }
  if ((acct.currency ?? '').trim()) {
    // review5 fx: the home code also without a base row (it used to let any currency through then).
    const cur = foreignCode(acct.currency, await effectiveHomeCurrency(ctx));
    if (cur) {
      throw validation(`"${acct.name}" is a ${cur} account. Pay ${what.toLowerCase()} from a home-currency bank account.`);
    }
  }
  return acct;
}

/**
 * "1001" → "1002", "001001" → "001002" (leading zeros kept, as the account's next check number
 * keeps them); a non-numeric number can't be continued (null = take the account's next).
 */
function followingNumber(n: string): string | null {
  if (!/^\d{1,15}$/.test(n)) return null;
  return String(parseInt(n, 10) + 1).padStart(n.length, '0');
}

/**
 * The check number for the next check on `paymentAccountId`: none when it waits in the print
 * queue, the user's number (checked for duplicates), else the account's next number.
 */
async function resolveCheckNumber(
  ctx: ServiceContext,
  opts: { paymentAccountId: string; toPrint: boolean; number?: string | null; allowDuplicateNumber?: boolean },
): Promise<string | null> {
  if (opts.toPrint) return null;
  // Callers run this inside their transaction (see allocateCheckNumber).
  return allocateCheckNumber(ctx, {
    paymentAccountId: opts.paymentAccountId,
    number: opts.number,
    allowDuplicate: opts.allowDuplicateNumber,
  });
}

/**
 * The vendor a tax agency's checks are written to. QB tax agencies are vendors: when the agency is
 * not linked yet, link the vendor with the agency's name (created when missing).
 */
export async function ensureAgencyVendor(
  ctx: ServiceContext,
  agencyId: string,
): Promise<{ agency: typeof taxAgencies.$inferSelect; vendor: typeof vendors.$inferSelect }> {
  const [agency] = await ctx.db
    .select()
    .from(taxAgencies)
    .where(and(eq(taxAgencies.companyId, ctx.companyId), eq(taxAgencies.id, agencyId)));
  if (!agency) throw notFound('Tax agency');
  if (agency.vendorId) {
    const [v] = await ctx.db
      .select()
      .from(vendors)
      .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.id, agency.vendorId)));
    if (v) return { agency, vendor: v };
  }
  return inTransaction(ctx, async (tx) => {
    let [vendor] = await tx.db
      .select()
      .from(vendors)
      .where(and(eq(vendors.companyId, tx.companyId), sql`lower(${vendors.displayName}) = lower(${agency.name})`));
    if (!vendor) {
      [vendor] = await tx.db
        .insert(vendors)
        .values({ companyId: tx.companyId, displayName: agency.name, notes: 'Sales tax agency' })
        .returning();
      await writeAudit(tx, { action: 'create', entityType: 'vendor', entityId: vendor.id, newValues: vendor });
    }
    await tx.db.update(taxAgencies).set({ vendorId: vendor.id }).where(eq(taxAgencies.id, agency.id));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'tax_agency',
      entityId: agency.id,
      oldValues: { vendorId: agency.vendorId },
      newValues: { vendorId: vendor.id },
    });
    return { agency: { ...agency, vendorId: vendor.id }, vendor };
  });
}

/** "Print on check as" name, else the vendor's display name. */
function vendorPayee(v: { displayName: string; printOnCheckAs: string | null } | null | undefined, fallback: string) {
  return (v?.printOnCheckAs ?? '').trim() || (v?.displayName ?? '').trim() || fallback;
}

async function insertPaymentCheck(
  tx: ServiceContext,
  values: Omit<typeof paymentChecks.$inferInsert, 'companyId'>,
): Promise<PaymentCheckRow> {
  const [row] = await tx.db
    .insert(paymentChecks)
    .values({ ...values, companyId: tx.companyId })
    .returning();
  await writeAudit(tx, { action: 'create', entityType: 'payment_check', entityId: row.id, newValues: row });
  return row;
}

export interface SalesTaxPaymentLine {
  agencyId: string;
  /** Amount to pay this agency (> 0). */
  amount: number | string;
}

export interface PaySalesTaxAgenciesInput {
  /** Check date. */
  date: Date;
  /** Bank account the checks are written on. */
  paymentAccountId: string;
  /** One check per agency (QB "Pay All Tax" writes one check per agency). */
  payments: SalesTaxPaymentLine[];
  /** Printed on the memo line; defaults to the agency vendor's account number. */
  memo?: string | null;
  /** Number for the first check; later checks continue the sequence. Ignored with toPrint. */
  checkNumber?: string | null;
  /** QB "To be printed": no number now, the checks wait in Print Checks. */
  toPrint?: boolean;
  /** "Show sales tax due through" date the user paid for (kept on the audit trail). */
  dueThrough?: string | null;
  /** The user confirmed a duplicate check number. */
  allowDuplicateNumber?: boolean;
}

export interface SalesTaxPaymentResult {
  checks: Array<PaymentCheckRow & { entryId: string }>;
  total: string;
}

/**
 * QB Pay Sales Tax: write one Sales Tax Payment check per agency.
 *   Dr 2200 Sales Tax Payable   amount
 *   Cr <bank account>           amount
 * Always 2200, the account every invoice / sales receipt / credit memo credits its tax to (QB keeps
 * all sales tax in one Sales Tax Payable account). An agency's own liabilityAccountId (Edit on an
 * agency, Sales Tax Items list) is not used for posting: debiting it while the sales sat in 2200
 * drove it negative and left 2200 overstated. The sales tax ledger still reads that account, so
 * payments posted there earlier keep counting for the agency.
 * The journal entry keeps sourceRef "tax_agency:<agencyId>" (the sales tax ledger attributes the
 * payment to the agency through it) and the check number as its reference, so the check shows in
 * the bank register, Check Detail and Missing Checks. The payment_checks row carries the payee
 * (the agency's vendor), the number and the "To be printed" flag.
 */
export async function paySalesTaxAgencies(
  ctx: ServiceContext,
  input: PaySalesTaxAgenciesInput,
): Promise<SalesTaxPaymentResult> {
  if (!input.payments?.length) throw validation('Pick at least one tax agency to pay.');
  assertPaymentDate(input.date);
  assertTextFields(input, ['memo', 'checkNumber']);
  const seen = new Set<string>();
  for (const p of input.payments) {
    if (!p.agencyId || !UUID_RE.test(p.agencyId)) throw validation('Pick the tax agency to pay.');
    if (seen.has(p.agencyId)) throw validation('Each tax agency can only be paid once per payment run.');
    seen.add(p.agencyId);
    const amt = parsePaymentAmount(p.amount);
    if (!amt.greaterThan(0)) throw validation('Payment amount must be greater than zero.');
  }
  await assertPayFromBank(ctx, input.paymentAccountId, 'Sales tax');
  const toPrint = Boolean(input.toPrint);

  return inTransaction(ctx, async (tx) => {
    // Agency vendors are linked/created inside the same transaction as the checks, so a run that
    // fails part-way (e.g. a used check number on the 2nd agency) leaves nothing behind.
    const resolved: Array<{ agency: typeof taxAgencies.$inferSelect; vendor: typeof vendors.$inferSelect; amount: string }> = [];
    for (const p of input.payments) {
      const { agency, vendor } = await ensureAgencyVendor(tx, p.agencyId);
      resolved.push({ agency, vendor, amount: toAmountString(Money.of(p.amount)) });
    }
    const salesTaxPayableId = await accountIdByCode(tx, CODE_SALES_TAX_PAYABLE);
    const checks: SalesTaxPaymentResult['checks'] = [];
    let number: string | null = input.checkNumber?.trim() || null;
    let total = Money.zero();
    for (const r of resolved) {
      const reference = await resolveCheckNumber(tx, {
        paymentAccountId: input.paymentAccountId,
        toPrint,
        number,
        allowDuplicateNumber: input.allowDuplicateNumber,
      });
      if (reference && number) number = followingNumber(reference);
      const payee = vendorPayee(r.vendor, r.agency.name);
      // The check's memo: stored and printed in full (the agency applies the payment by it); the
      // answers about the check mask it (checkMemoFor).
      const memo = input.memo?.trim() || (r.vendor.accountNumber ? `Acct # ${r.vendor.accountNumber}` : null);
      const entry = await postJournalEntry(tx, {
        date: input.date,
        description: input.memo?.trim() || `Pay Sales Tax — ${r.agency.name}`,
        reference,
        sourceRef: `tax_agency:${r.agency.id}`,
        lines: [
          // Not the account-number memo: the journal entry, the General Ledger, the transaction
          // reports and the assistant answer line memos as they are, unmasked. The printed voucher
          // still shows the check's memo for this line (checkPrintData in printQueue.ts).
          { accountId: salesTaxPayableId, debit: r.amount, memo: input.memo?.trim() || `Sales tax — ${r.agency.name}` },
          { accountId: input.paymentAccountId, credit: r.amount, memo: `Sales Tax Payment — ${payee}` },
        ],
      });
      const row = await insertPaymentCheck(tx, {
        kind: 'sales_tax',
        agencyId: r.agency.id,
        vendorId: r.vendor.id,
        payeeName: payee,
        paymentAccountId: input.paymentAccountId,
        date: input.date,
        amount: r.amount,
        reference,
        toPrint,
        memo,
        postedEntryId: entry.id,
      });
      if (input.dueThrough) {
        await writeAudit(tx, {
          action: 'update',
          entityType: 'payment_check',
          entityId: row.id,
          newValues: { action: 'sales_tax_paid', dueThrough: input.dueThrough, agencyId: r.agency.id },
        });
      }
      // The check stores (and prints) the full number; the answer shows it as the caller may see it.
      checks.push({ ...paymentCheckFor(ctx, row), entryId: entry.id });
      total = total.plus(Money.of(r.amount));
    }
    return { checks, total: toAmountString(total) };
  });
}

// The single-payment paySalesTax (which could also write a check to no agency) was removed in the
// gap audit of 2026-12-20 (F34-03): nothing in the app called it. Pay Sales Tax pays agencies
// through paySalesTaxAgencies; agency-less checks written by older versions are still read.

export interface PaymentCheckListRow extends PaymentCheckRow {
  paymentAccountName: string | null;
  /** True when the check (or its journal entry) was voided. */
  isVoid: boolean;
}

/** Sales Tax Payment / Liability / refund checks, newest first. */
export async function listPaymentChecks(
  ctx: ServiceContext,
  opts?: { kind?: PaymentCheckKind; agencyId?: string },
): Promise<PaymentCheckListRow[]> {
  const conds = [eq(paymentChecks.companyId, ctx.companyId)];
  if (opts?.kind) conds.push(eq(paymentChecks.kind, opts.kind));
  if (opts?.agencyId) conds.push(eq(paymentChecks.agencyId, opts.agencyId));
  const rows = await ctx.db
    .select({ c: paymentChecks, acctName: accounts.name, entryStatus: journalEntries.status })
    .from(paymentChecks)
    .leftJoin(accounts, eq(paymentChecks.paymentAccountId, accounts.id))
    .leftJoin(journalEntries, eq(paymentChecks.postedEntryId, journalEntries.id))
    .where(and(...conds))
    .orderBy(desc(paymentChecks.date), desc(paymentChecks.createdAt));
  return rows.map((r) => ({
    ...paymentCheckFor(ctx, r.c),
    paymentAccountName: r.acctName ?? null,
    isVoid: Boolean(r.c.voidedAt) || r.entryStatus === 'void',
  }));
}

/** The check as stored (full memo), for this module's own work. Answers use getPaymentCheck. */
async function loadPaymentCheck(ctx: ServiceContext, id: string): Promise<PaymentCheckRow> {
  if (!UUID_RE.test(id)) throw notFound('Check');
  const [row] = await ctx.db
    .select()
    .from(paymentChecks)
    .where(and(eq(paymentChecks.companyId, ctx.companyId), eq(paymentChecks.id, id)));
  if (!row) throw notFound('Check');
  return row;
}

export async function getPaymentCheck(ctx: ServiceContext, id: string): Promise<PaymentCheckRow> {
  return paymentCheckFor(ctx, await loadPaymentCheck(ctx, id));
}

/**
 * Void a Sales Tax Payment / Liability / refund check (QB Void Check): the journal entry is voided
 * (the liability is owed again and the bank gets the money back; a voided customer refund gives the
 * customer the credit back) and the check keeps its number, marked void.
 */
export async function voidPaymentCheck(ctx: ServiceContext, id: string): Promise<PaymentCheckRow> {
  const check = await loadPaymentCheck(ctx, id);
  if (check.voidedAt) return paymentCheckFor(ctx, check);
  const voided = await inTransaction(ctx, async (tx) => {
    if (check.postedEntryId) {
      const [entry] = await tx.db
        .select({ status: journalEntries.status })
        .from(journalEntries)
        .where(eq(journalEntries.id, check.postedEntryId));
      if (entry && entry.status !== 'void') await voidJournalEntry(tx, check.postedEntryId);
    }
    const [updated] = await tx.db
      .update(paymentChecks)
      .set({ voidedAt: new Date(), toPrint: false })
      .where(eq(paymentChecks.id, check.id))
      .returning();
    await writeAudit(tx, {
      action: 'void',
      entityType: 'payment_check',
      entityId: check.id,
      oldValues: { voidedAt: null, toPrint: check.toPrint },
      newValues: { voidedAt: updated.voidedAt, kind: check.kind },
    });
    return updated;
  });
  return paymentCheckFor(ctx, voided);
}

/** Stamp the check number on a queued payment check (and its journal entry reference). */
export async function markPaymentCheckPrinted(
  ctx: ServiceContext,
  input: { id: string; checkNumber?: string; allowDuplicateNumber?: boolean },
): Promise<PaymentCheckRow> {
  // Load, number and stamp in one transaction (two checks printed at once get different numbers).
  return paymentCheckFor(ctx, await inTransaction(ctx, (tx) => markPaymentCheckPrintedInTx(tx, input)));
}

async function markPaymentCheckPrintedInTx(
  ctx: ServiceContext,
  input: { id: string; checkNumber?: string; allowDuplicateNumber?: boolean },
): Promise<PaymentCheckRow> {
  const check = await loadPaymentCheck(ctx, input.id);
  if (check.voidedAt) throw new ServiceError('CONFLICT', 'This check is void and cannot be printed.');
  if (check.postedEntryId) {
    // The journal entry may have been voided another way (Void journal entry, Batch Void).
    const [entry] = await ctx.db
      .select({ status: journalEntries.status })
      .from(journalEntries)
      .where(and(eq(journalEntries.id, check.postedEntryId), eq(journalEntries.companyId, ctx.companyId)));
    if (entry?.status === 'void') throw new ServiceError('CONFLICT', 'This check is void and cannot be printed.');
  }
  if (!check.toPrint) throw new ServiceError('CONFLICT', 'This check is not in the print queue.');
  const checkNumber = await allocateCheckNumber(ctx, {
    paymentAccountId: check.paymentAccountId,
    number: input.checkNumber,
    exclude: { source: 'payment_check', id: check.id },
    allowDuplicate: input.allowDuplicateNumber,
  });
  return inTransaction(ctx, async (tx) => {
    await assertClosedPeriodEdit(tx, { entryId: check.postedEntryId, what: 'check number', date: check.date });
    const [updated] = await tx.db
      .update(paymentChecks)
      .set({ toPrint: false, reference: checkNumber })
      .where(eq(paymentChecks.id, check.id))
      .returning();
    if (check.postedEntryId) {
      await tx.db
        .update(journalEntries)
        .set({ reference: checkNumber, updatedAt: new Date() })
        .where(and(eq(journalEntries.id, check.postedEntryId), eq(journalEntries.companyId, tx.companyId)));
    }
    await writeAudit(tx, {
      action: 'update',
      entityType: 'payment_check',
      entityId: check.id,
      oldValues: { toPrint: true, reference: check.reference },
      newValues: { toPrint: false, reference: checkNumber },
    });
    return updated;
  });
}

/**
 * Customer refund checks (D3): put an existing customer refund (credit memo or overpayment refund,
 * journal entry sourceRef "refund:<id>" paid from a bank account) in the Print Checks queue as a
 * check to the customer. The refund itself is already posted; this only adds the check document.
 */
export async function queueCustomerRefundCheck(
  ctx: ServiceContext,
  input: { entryId: string; memo?: string | null },
): Promise<PaymentCheckRow> {
  // "Already has a check" is checked in the same transaction as the insert, so a double-submit
  // cannot queue two checks for one refund.
  return paymentCheckFor(ctx, await inTransaction(ctx, (tx) => queueCustomerRefundCheckInTx(tx, input)));
}

async function queueCustomerRefundCheckInTx(
  ctx: ServiceContext,
  input: { entryId: string; memo?: string | null },
): Promise<PaymentCheckRow> {
  if (!UUID_RE.test(input.entryId)) throw notFound('Refund');
  const [entry] = await ctx.db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.id, input.entryId)));
  if (!entry || !entry.sourceRef?.startsWith('refund:')) throw notFound('Customer refund');
  if (entry.status !== 'posted') throw new ServiceError('CONFLICT', 'This refund is void.');
  const [existing] = await ctx.db
    .select({ id: paymentChecks.id })
    .from(paymentChecks)
    .where(and(eq(paymentChecks.companyId, ctx.companyId), eq(paymentChecks.postedEntryId, entry.id)));
  if (existing) throw new ServiceError('CONFLICT', 'This refund already has a check.');
  const refund = (await unprintedRefunds(ctx)).find((r) => r.entryId === entry.id);
  if (!refund) {
    throw validation('Only a customer refund paid from a bank account can be printed as a check.');
  }
  return inTransaction(ctx, async (tx) =>
    insertPaymentCheck(tx, {
      kind: 'customer_refund',
      customerId: refund.customerId,
      payeeName: refund.payee,
      paymentAccountId: refund.paymentAccountId,
      date: entry.date,
      amount: refund.amount,
      reference: null,
      toPrint: true,
      memo: input.memo?.trim() || entry.description || 'Refund',
      postedEntryId: entry.id,
    }),
  );
}

export interface UnprintedRefund {
  entryId: string;
  date: Date;
  customerId: string | null;
  payee: string;
  amount: string;
  paymentAccountId: string;
  paymentAccountName: string;
  description: string;
}

/**
 * Customer refunds paid from a bank account that have no check document yet —
 * the candidates for "Add refund checks" on Print Checks.
 */
export async function unprintedRefunds(ctx: ServiceContext): Promise<UnprintedRefund[]> {
  const rows = await ctx.db
    .select({
      entryId: journalEntries.id,
      date: journalEntries.date,
      description: journalEntries.description,
      sourceRef: journalEntries.sourceRef,
      accountId: journalEntryLines.accountId,
      credit: journalEntryLines.credit,
      acctName: accounts.name,
      acctType: accounts.type,
      acctSubtype: accounts.subtype,
    })
    .from(journalEntries)
    .innerJoin(journalEntryLines, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        sql`${journalEntries.sourceRef} LIKE 'refund:%'`,
        sql`COALESCE(${journalEntryLines.credit}, 0) > 0`,
        sql`NOT EXISTS (SELECT 1 FROM payment_checks pc WHERE pc.posted_entry_id = ${journalEntries.id})`,
      ),
    );
  // The refund entry's reference is the credit memo / payment number, not a check number, so a
  // refund counts as unprinted until it has a check document.
  const banks = rows.filter((r) => isBankAccount({ type: r.acctType, subtype: r.acctSubtype }));
  if (banks.length === 0) return [];
  const docIds = [...new Set(banks.map((r) => r.sourceRef!.slice('refund:'.length)).filter((x) => UUID_RE.test(x)))];
  const memoRows = docIds.length
    ? await ctx.db
        .select({ id: creditMemos.id, customerId: creditMemos.customerId, name: customers.displayName })
        .from(creditMemos)
        .innerJoin(customers, eq(creditMemos.customerId, customers.id))
        .where(and(eq(creditMemos.companyId, ctx.companyId), inArray(creditMemos.id, docIds)))
    : [];
  const payRows = docIds.length
    ? await ctx.db
        .select({ id: paymentsReceived.id, customerId: paymentsReceived.customerId, name: customers.displayName })
        .from(paymentsReceived)
        .innerJoin(customers, eq(paymentsReceived.customerId, customers.id))
        .where(and(eq(paymentsReceived.companyId, ctx.companyId), inArray(paymentsReceived.id, docIds)))
    : [];
  const byDoc = new Map([...memoRows, ...payRows].map((r) => [r.id, r] as const));
  const out: UnprintedRefund[] = [];
  for (const r of banks) {
    const doc = byDoc.get(r.sourceRef!.slice('refund:'.length));
    if (!doc) continue; // vendor-credit refunds bring money IN — not a check to a customer
    out.push({
      entryId: r.entryId,
      date: r.date,
      customerId: doc.customerId,
      payee: doc.name,
      amount: toAmountString(Money.of(r.credit ?? 0)),
      paymentAccountId: r.accountId,
      paymentAccountName: r.acctName,
      description: r.description,
    });
  }
  return out.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** One itemized payroll-liability payment line (e.g. "Federal Income Tax" → $300). */
export interface PayrollLiabilityItemInput {
  /** Payroll item name as reported by payrollLiabilityBalances (e.g. "Federal Income Tax",
   * "401k", "Employer Social Security"). Stamped as the journal-line memo so the
   * payment reconciles against this specific item. */
  name: string;
  /** Amount to remit for this item. Must be > 0. */
  amount: number | string;
}

export interface PayPayrollLiabilitiesInput {
  /**
   * Lump-sum amount to remit (e.g. 941 tax deposit). Required when `items` is
   * omitted/empty. When `items` IS provided, this is optional — if present it must
   * equal the sum of the item amounts.
   */
  amount?: number | string;
  /** Payment date. */
  date: Date;
  /** Bank / cash account used to make the payment. */
  paymentAccountId: string;
  /** Optional memo. */
  memo?: string | null;
  /**
   * Per-item amounts (QB Pay Liabilities). Each item posts its own Dr 2300 line
   * with the item name as the memo, so payments can be reconciled per tax/deduction.
   */
  items?: PayrollLiabilityItemInput[];
  /** QB Liability Check payee: the vendor (tax agency / benefits provider) being paid. */
  vendorId?: string | null;
  /** Free-text payee when there is no vendor. */
  payeeName?: string | null;
  /** Check number (bank pay-from only); next number when omitted, none with toPrint. */
  checkNumber?: string | null;
  /** "To be printed": the check waits in Print Checks. */
  toPrint?: boolean;
  allowDuplicateNumber?: boolean;
  /**
   * false: refuse (CONFLICT, details.overpayment) a payment that is more than its liability
   * account shows owed, which is what paying the same liability twice looks like (a lump-sum
   * check, then a by-item check for the same taxes). true: the person was warned and records it
   * anyway (a deposit made ahead of the paychecks). The two routes always send one or the other;
   * left out (callers inside the app, such as an import), nothing is checked.
   */
  allowOverpayment?: boolean;
}

/**
 * Post a payroll liability payment. Paid from a bank account it is a QB Liability Check: a
 * payment_checks row (payee, number / "To be printed") linked to the entry. Other pay-from
 * accounts (legacy callers) post the plain entry.
 */
async function postLiabilityPayment(
  ctx: ServiceContext,
  input: PayPayrollLiabilitiesInput,
  entry: { description: string; lines: Array<{ accountId: string; debit?: string; credit?: string; memo?: string | null }> },
  total: string,
) {
  const [payFrom] = await ctx.db
    .select({ type: accounts.type, subtype: accounts.subtype, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, input.paymentAccountId)));
  if (payFrom) assertNotControlAccount(payFrom, 'Pay from');
  if (!payFrom || !isBankAccount(payFrom)) {
    return postJournalEntry(ctx, { date: input.date, description: entry.description, lines: entry.lines });
  }
  let payee = input.payeeName?.trim() || '';
  let vendorId: string | null = null;
  if (input.vendorId) {
    const [v] = await ctx.db
      .select()
      .from(vendors)
      .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.id, input.vendorId)));
    if (!v) throw notFound('Vendor');
    vendorId = v.id;
    payee = vendorPayee(v, payee || v.displayName);
  }
  const toPrint = Boolean(input.toPrint);
  return inTransaction(ctx, async (tx) => {
    const reference = await resolveCheckNumber(tx, {
      paymentAccountId: input.paymentAccountId,
      toPrint,
      number: input.checkNumber,
      allowDuplicateNumber: input.allowDuplicateNumber,
    });
    const posted = await postJournalEntry(tx, {
      date: input.date,
      description: payee ? `${entry.description} — ${payee}` : entry.description,
      reference,
      lines: entry.lines,
    });
    await insertPaymentCheck(tx, {
      kind: 'payroll_liability',
      vendorId,
      payeeName: payee || 'Payroll liabilities',
      paymentAccountId: input.paymentAccountId,
      date: input.date,
      amount: total,
      reference,
      toPrint,
      memo: input.memo?.trim() || null,
      postedEntryId: posted.id,
    });
    return posted;
  });
}

/**
 * Refuse a payment that pays more than a liability account shows owed, unless the caller said
 * that is intended (PayPayrollLiabilitiesInput.allowOverpayment). Nothing stopped a liability
 * from being paid twice before: the second check simply took the account below zero.
 */
async function assertNotOverpaying(
  ctx: ServiceContext,
  input: PayPayrollLiabilitiesInput,
  lines: Array<{ accountId: string; debit: string }>,
) {
  if (input.allowOverpayment !== false) return;
  const paying = new Map<string, ReturnType<typeof Money.zero>>();
  for (const l of lines) paying.set(l.accountId, (paying.get(l.accountId) ?? Money.zero()).plus(Money.of(l.debit)));
  const over: Array<{ accountId: string; account: string; owed: string; paying: string }> = [];
  for (const [accountId, amount] of paying) {
    const owed = Money.of(await creditBalance(ctx, accountId));
    if (!amount.greaterThan(owed)) continue;
    const [a] = await ctx.db
      .select({ name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, accountId)));
    over.push({ accountId, account: a?.name ?? 'the liability account', owed: toAmountString(owed), paying: toAmountString(amount) });
  }
  if (!over.length) return;
  const first = over[0];
  const owes = Money.of(first.owed).greaterThan(0) ? `shows ${first.owed} owed` : 'shows nothing owed';
  const more = over.length > 1 ? `, and ${over.length - 1} more account${over.length > 2 ? 's are' : ' is'} overpaid the same way` : '';
  throw new ServiceError(
    'CONFLICT',
    `This pays ${first.paying} toward ${first.account}, which ${owes}${more}. A liability that an earlier check already paid would be paid twice. Record it anyway only when that is intended, such as a deposit made ahead of the paychecks.`,
    { overpayment: true, accounts: over },
  );
}

/**
 * Pay payroll liabilities:
 *   Dr 2300 Payroll Liabilities  <amount>      (one line per item when itemized)
 *   Cr <paymentAccountId>        <total>
 *
 * Reduces the Payroll Liabilities balance and drains the bank account. Itemized
 * payments stamp each item's name as the 2300 debit-line memo — that memo is how
 * payrollLiabilityBalances attributes payments back to specific payroll items.
 */
export async function payPayrollLiabilities(
  ctx: ServiceContext,
  input: PayPayrollLiabilitiesInput,
) {
  // Relieve the account(s) the paychecks credited (Preferences account / item accounts), not
  // always 2300 — otherwise the real liability never clears and 2300 goes negative.
  assertPaymentDate(input.date);
  assertTextFields(input, ['memo', 'payeeName', 'checkNumber']);
  if (input.items != null && !Array.isArray(input.items)) throw validation('items must be a list of { name, amount }.');
  const payrollAccountId = await defaultPayrollLiabilityAccountId(ctx);
  const items = input.items ?? [];

  // ── Itemized payment ──────────────────────────────────────────────────────
  if (items.length > 0) {
    let total = Money.zero();
    const debitLines: Array<{ accountId: string; debit: string; memo: string }> = [];
    const seen = new Set<string>();
    const accountFor = await liabilityAccountResolver(ctx, payrollAccountId);
    for (const item of items) {
      // A request body's item may be anything (null, a number for the name): a 400, not a 500.
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!name) throw validation('Each liability item needs a name.');
      if (seen.has(name)) {
        throw validation(`Duplicate liability item "${name}" — combine into one line.`);
      }
      seen.add(name);
      const amt = parsePaymentAmount(item.amount, `Liability item "${name}": amount is not a valid number.`);
      if (!amt.greaterThan(0)) {
        throw validation(`Liability item "${name}": amount must be greater than zero.`);
      }
      total = total.plus(amt);
      debitLines.push({
        accountId: accountFor(name),
        debit: toAmountString(amt),
        memo: name,
      });
    }

    if (input.amount != null && input.amount !== '' && !parsePaymentAmount(input.amount).equals(total)) {
      throw validation(
        `amount (${toAmountString(Money.of(input.amount))}) does not match the sum of the item amounts (${toAmountString(total)}).`,
      );
    }

    await assertNotOverpaying(ctx, input, debitLines);

    const description = input.memo?.trim()
      ? input.memo.trim()
      : `Pay Payroll Liabilities — ${items.length} item${items.length === 1 ? '' : 's'}`;

    return postLiabilityPayment(
      ctx,
      input,
      {
        description,
        lines: [...debitLines, { accountId: input.paymentAccountId, credit: toAmountString(total) }],
      },
      toAmountString(total),
    );
  }

  // ── Legacy lump-sum payment ───────────────────────────────────────────────
  if (input.amount == null || input.amount === '') {
    throw validation('Provide amount or at least one liability item.');
  }
  const amt = parsePaymentAmount(input.amount);
  if (!amt.greaterThan(0)) {
    throw validation('Payment amount must be greater than zero.');
  }

  const amtStr = toAmountString(amt);
  await assertNotOverpaying(ctx, input, [{ accountId: payrollAccountId, debit: amtStr }]);
  const description = input.memo?.trim() ? input.memo.trim() : 'Pay Payroll Liabilities';

  return postLiabilityPayment(
    ctx,
    input,
    {
      description,
      lines: [
        { accountId: payrollAccountId, debit: amtStr },
        { accountId: input.paymentAccountId, credit: amtStr },
      ],
    },
    amtStr,
  );
}

export interface PayCreditCardInput {
  /** GL liability account for the credit card (Dr side — reduces the amount owed). */
  creditCardAccountId: string;
  /** Bank / cash GL account the payment is drawn from (Cr side). */
  paymentAccountId: string;
  /** Amount to pay. Must be > 0. */
  amount: number | string;
  /** Payment date. */
  date: Date;
  /**
   * When the payment settles a completed credit-card reconciliation, pass its id:
   * the entry is stamped sourceRef "cc-payment:<reconciliationId>" and a second
   * payment for the same reconciliation is rejected (CONFLICT).
   */
  reconciliationId?: string | null;
  /** Optional memo / description. */
  memo?: string | null;
}

/**
 * Pay a credit card (QB "Write a check for the balance" after reconciling a CC):
 *   Dr <creditCardAccountId>  <amount>   — reduces the card liability
 *   Cr <paymentAccountId>     <amount>   — drains the bank account
 */
export async function payCreditCard(ctx: ServiceContext, input: PayCreditCardInput) {
  const amt = parsePaymentAmount(input.amount);
  assertPaymentDate(input.date);
  assertTextFields(input, ['memo']);
  if (!amt.greaterThan(0)) {
    throw validation('Payment amount must be greater than zero.');
  }
  if (!input.creditCardAccountId) throw validation('creditCardAccountId is required.');
  if (!input.paymentAccountId) throw validation('paymentAccountId is required.');
  if (input.creditCardAccountId === input.paymentAccountId) {
    throw validation('Payment account must be different from the credit card account.');
  }

  // Both accounts must belong to this company. QB's Pay Credit Card pays a Credit Card account
  // from a bank account: a loan or another liability is paid through Loan Manager / Write Checks,
  // and an expense, card or Undeposited Funds "pay from" is not a payment at all.
  const [cc] = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, input.creditCardAccountId)));
  if (!cc) throw notFound('Credit card account');
  if (!isCreditCardAccount(cc)) {
    throw validation(`"${cc.name}" is not a credit card account. Pay a loan or other liability with Loan Manager or Write Checks.`);
  }
  const [pay] = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, input.paymentAccountId)));
  if (!pay) throw notFound('Payment account');
  if (!isBankAccount(pay)) {
    throw validation(`"${pay.name}" is not a bank account. Pay the credit card from a checking or savings (bank) account.`);
  }
  // A home-currency card paid from a foreign-currency bank posted at the list rate (or 1:1 with
  // none) and ignored the rate typed: pay it from a home-currency account.
  {
    const [payCur] = await ctx.db.select({ currency: accounts.currency }).from(accounts).where(eq(accounts.id, input.paymentAccountId));
    const { foreignCode, homeCode } = await import('./exchangeRates');
    if (foreignCode(payCur?.currency ?? null, await homeCode(ctx))) {
      throw validation(`"${pay.name}" is a ${payCur!.currency} account. Pay this home-currency card from a home-currency bank account.`);
    }
  }

  const sourceRef = input.reconciliationId ? `cc-payment:${input.reconciliationId}` : undefined;
  const amtStr = toAmountString(amt);
  // Duplicate guard (one payment per reconciliation) in the SAME transaction as the posting:
  // PGlite serializes transactions, so a double-clicked "Write a check for the balance" sees the
  // first payment instead of both passing the check and posting twice.
  return inTransaction(ctx, async (tx) => {
    if (sourceRef) {
      const [existing] = await tx.db
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(
          and(
            eq(journalEntries.companyId, tx.companyId),
            eq(journalEntries.sourceRef, sourceRef),
            eq(journalEntries.status, 'posted'),
          ),
        );
      if (existing) {
        throw new ServiceError(
          'CONFLICT',
          'A credit card payment for this reconciliation has already been recorded.',
        );
      }
    }
    return postJournalEntry(tx, {
      date: input.date,
      description: input.memo?.trim() ? input.memo.trim() : 'Credit card payment',
      sourceRef,
      lines: [
        { accountId: input.creditCardAccountId, debit: amtStr },
        { accountId: input.paymentAccountId, credit: amtStr },
      ],
    });
  });
}

/**
 * Current credit balance of the payroll liability accounts (2300, the Preferences payroll
 * liabilities account and every payroll item's liability account — wherever paychecks credit).
 * A positive number means the company owes that amount in payroll taxes/withholdings.
 */
export async function payrollLiabilitiesDue(ctx: ServiceContext): Promise<string> {
  const ids = await payrollLiabilityAccountIds(ctx);
  if (!ids.length) await accountIdByCode(ctx, CODE_PAYROLL_LIABILITIES); // same error as before
  let total = Money.zero();
  for (const id of ids) total = total.plus(Money.of(await creditBalance(ctx, id)));
  return toAmountString(total);
}

// ── Sales tax by agency (QB Pay Sales Tax grid) ──────────────────────────────

export interface AgencyLiabilityRow {
  /** null = tax that cannot be tied to an agency (no rate/agency, or recorded outside sales tax). */
  agencyId: string | null;
  agencyName: string | null;
  /**
   * The agency's own liability account, if one is set (Edit on an agency, Sales Tax Items list, or
   * the API). Payments never post there (always 2200 Sales Tax Payable); the sales tax ledger
   * counts the account's activity as sales tax liability, and the report links to it.
   */
  liabilityAccountId: string | null;
  /** Owed before the range (all earlier activity). '0.00' when no `from`. */
  openingBalance: string;
  /** Net tax charged in the range: invoices + sales receipts − credit memos. */
  collected: string;
  /** Sales tax adjustments in the range (signed; + increases what is owed). */
  adjusted: string;
  /** Payments remitted to this agency in the range. */
  paid: string;
  /** Owed as of the end of the range: opening + collected + adjusted − paid. */
  balance: string;
}

export interface SalesTaxLiabilityByAgencyResult {
  rows: AgencyLiabilityRow[];
  totalCollected: string;
  totalPaid: string;
  totalBalance: string;
  /** Sales-tax liability accounts' GL balance at the end of the range. */
  glBalance: string;
  /** Σ balances == GL (accrual). */
  tiesToGl: boolean;
}

/**
 * Per-agency sales-tax liability for the QB "Pay Sales Tax" screen.
 *
 * GL-driven (lib/services/accountant/salesTaxLedger.ts): every posted line on a sales-tax
 * liability account is attributed to agencies — invoice / sales receipt / credit memo tax via the
 * document's rates and combined-rate components, Pay Sales Tax payments ("tax_agency:<id>"),
 * Sales Tax Adjustments ("sales_tax_adj:<id>") and lines linked by Fix Incorrectly Recorded Sales
 * Tax. Voided documents drop out automatically, and Σ balance equals the GL balance exactly.
 * Activity that cannot be attributed shows in the null-agency row.
 * No screen calls it any more: Pay Sales Tax reads paySalesTaxScreen (GET /api/sales-tax/pay) and
 * the Sales Tax Liability report is reportsSalesTax.ts. It stays as GET
 * /api/pay-liabilities/sales-tax, which agent access reads, and must give the same figures as that
 * report (legacyReports.gf-B040.test.ts).
 */
export async function salesTaxLiabilityByAgency(
  ctx: ServiceContext,
  range?: { from?: Date; to?: Date; basis?: SalesTaxBasis },
): Promise<SalesTaxLiabilityByAgencyResult> {
  const report = await salesTaxLiabilityReport(ctx, range ?? {});
  const rows: AgencyLiabilityRow[] = report.agencies.map((a) => ({
    agencyId: a.agencyId,
    agencyName: a.agencyName,
    liabilityAccountId: a.liabilityAccountId,
    openingBalance: a.openingBalance,
    collected: toAmountString(Money.add(a.collected, a.credited, a.unattributed)),
    adjusted: a.adjustments,
    paid: a.paid,
    balance: a.balance,
  }));
  // Largest balances first; the null bucket sorts by its balance too.
  rows.sort((a, b) => Money.of(b.balance).comparedTo(Money.of(a.balance)));
  return {
    rows,
    totalCollected: toAmountString(Money.add(report.totals.collected, report.totals.credited, report.totals.unattributed)),
    totalPaid: report.totals.paid,
    totalBalance: report.totals.balance,
    glBalance: report.glBalance,
    tiesToGl: report.tiesToGl,
  };
}

// ── Pay Sales Tax screen (QB Vendors > Sales Tax > Pay Sales Tax) ────────────────────────────────

export interface PaySalesTaxScreenRow extends SalesTaxDueRow {
  /** Payee on the check: the agency's vendor ("print on check as"), else the agency name. */
  payee: string | null;
  vendorId: string | null;
}

export interface PaySalesTaxScreen {
  /** Company preference: owe sales tax as of invoice date (accrual) or upon payment (cash). */
  basis: SalesTaxBasis;
  frequency: SalesTaxFrequency;
  /** Default "Show sales tax due through": the end of the last filing period. */
  defaultDueThrough: string;
  dueThrough: string;
  rows: PaySalesTaxScreenRow[];
  totalDue: string;
}

/**
 * Data for Pay Sales Tax: per-agency amounts due through `dueThrough` (default: end of the last
 * filing period for the company's filing frequency) on the company's sales tax basis.
 */
export async function paySalesTaxScreen(
  ctx: ServiceContext,
  opts: { dueThrough?: string | null; today?: Date } = {},
): Promise<PaySalesTaxScreen> {
  const prefs = await getPreferences(ctx);
  const basis: SalesTaxBasis = prefs.salesTaxBasis === 'cash' ? 'cash' : 'accrual';
  const frequency = prefs.salesTaxFrequency as SalesTaxFrequency;
  // Today on the company's calendar (Preferences > Company time zone), not the UTC instant: from
  // 8 PM on the last day of a quarter (EDT) the UTC month was already the next one, so "Show sales
  // tax due through" defaulted to the quarter that had not ended yet. A `today` instant is read on
  // the same calendar.
  const defaultDueThrough = lastFilingPeriod(frequency, todayInTimeZone(prefs.timezone, opts.today ?? new Date())).to;
  let dueThrough = defaultDueThrough;
  if (opts.dueThrough && /^\d{4}-\d{2}-\d{2}/.test(opts.dueThrough)) {
    dueThrough = opts.dueThrough.slice(0, 10);
    // "2026-13-01" failed deep in the ledger query (RangeError → HTTP 500); "2026-02-30" silently
    // rolled over to March 2. Only a real calendar day is accepted.
    if (!parseDateInput(dueThrough)) {
      throw validation(`"${dueThrough}" is not a valid date. Show sales tax due through a real day (YYYY-MM-DD).`);
    }
  }
  const due = await salesTaxDueThrough(ctx, { dueThrough, basis });
  const agencyRows = await ctx.db
    .select({ id: taxAgencies.id, name: taxAgencies.name, isActive: taxAgencies.isActive, vendorId: vendors.id, displayName: vendors.displayName, printOnCheckAs: vendors.printOnCheckAs })
    .from(taxAgencies)
    .leftJoin(vendors, eq(taxAgencies.vendorId, vendors.id))
    .where(eq(taxAgencies.companyId, ctx.companyId));
  const byId = new Map(agencyRows.map((a) => [a.id, a] as const));
  // An inactive agency (gap F13-03) is left out while nothing is owed to it and nothing was settled
  // after the date; one that is still owed stays, so the tax can be paid.
  const quiet = (r: (typeof due.rows)[number]) =>
    [r.owedThrough, r.settledLater, r.amountDue].every((v) => Money.of(v).isZero());
  const shown = due.rows.filter((r) => !(r.agencyId && byId.get(r.agencyId)?.isActive === false && quiet(r)));
  return {
    basis,
    frequency,
    defaultDueThrough,
    dueThrough: due.dueThrough,
    rows: shown.map((r) => {
      const a = r.agencyId ? byId.get(r.agencyId) : undefined;
      return {
        ...r,
        vendorId: a?.vendorId ?? null,
        payee: a ? (a.vendorId ? vendorPayee({ displayName: a.displayName ?? a.name, printOnCheckAs: a.printOnCheckAs }, a.name) : a.name) : null,
      };
    }),
    totalDue: due.totalDue,
  };
}
