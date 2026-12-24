/**
 * Sales Receipts service — point-of-sale sales that are paid in full immediately.
 *
 * Unlike an invoice (which debits A/R and waits for a payment), a sales receipt
 * records the income AND the money received in a single document. Every saved
 * receipt posts one balanced journal entry via `postJournalEntry`:
 *
 *   Dr  <deposit account>             total       (bank, or 1050 Undeposited Funds)
 *   Cr  <income account per line>     line.amount
 *   Cr  2200 Sales Tax Payable        taxAmount   (0 if no tax)
 *
 * Because total = subtotal + taxAmount the entry always balances; penny
 * allocation (money.allocate) is used on both sides so rounding can never
 * produce an unbalanced entry.
 *
 * Inventory lines ALSO relieve stock and post COGS — exactly like a QB sales
 * receipt. FIFO-tracked items (those with inventoryLayers rows) go through
 * `consumeStock` (fifo.ts); average-cost items go through `recordCOGS`
 * (inventory.ts). Each COGS entry is re-stamped with
 * sourceRef "salesreceipt:<id>" and reference = the receipt line id so that
 * voiding can find the entries, reverse the GL, and restore the stock.
 *
 * The default deposit account is 1050 Undeposited Funds so counter sales sit
 * with received payments until the bookkeeper makes a bank deposit.
 */
import { systemAccountIdByCode, systemAccountIdByCodeOrNull } from './accountRoles';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { assertSalesTaxAllowed } from '@/lib/featureGate';
import { Money, allocate, toAmountString } from '@/lib/money';
import {
  accounts,
  classes,
  customers,
  depositLines,
  deposits,
  inventoryLayers,
  items,
  journalEntries,
  journalEntryLines,
  salesReceiptLines,
  salesReceipts,
  taxRates,
} from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  assertRefInCompany,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { assertNotControlAccount, postJournalEntry, voidJournalEntry } from './posting';
import { armReconciledRepost, confirmReconciledRepost, getEntryReconciliationStatus } from './reconciledEdits';
import { recordCOGS, restoreItemCosts, snapshotItemCosts, valueRemainderAfter } from './inventory';
import { keptSaleCosts, withKeptSaleCostQueue } from './accountantCopy/inventoryCost';
import { accountantKeptLineTaxRates, accountantKeptTaxRate } from './accountantCopy/keptTaxRates';
import { assertClosedPeriodEdit, assertNotCondensed } from './postedEdit';
import { consumeStock, restoreConsumedStock } from './fifo';
import {
  type InventoryLineDetail,
  attachInventoryDetails,
  postDocumentInventory,
  reverseDocumentInventory,
} from './inventorySites';
import { type AppliedPricing, resolveLinePricing } from './pricing';
import { applyCustomerShipToDefault, applyCustomerTaxDefaults } from './customerDefaults';
import { resolveCustomerMessage, resolvePaymentMethod, storedLineTaxCode } from './salesFormLists';
import { allocateDocNumber, docRef, renumberDoc } from './docNumbers';
import { keepStoredLineAccounts, shippingColumns } from './invoices';
import { assertHomeCurrencyAccounts } from './currencies';
import { assertLineJobs } from './jobCustomers';
import { type SalesLineKind, SalesLineTotals, salesLineKind } from './salesLineKinds';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SalesReceiptMethod =
  | 'cash'
  | 'check'
  | 'credit_card'
  | 'ach'
  | 'bank_transfer'
  | 'other';

const VALID_METHODS = new Set<SalesReceiptMethod>([
  'cash',
  'check',
  'credit_card',
  'ach',
  'bank_transfer',
  'other',
]);

export interface SalesReceiptLineInput extends InventoryLineDetail {
  /** Optional product/service item; supplies incomeAccountId as fallback and triggers COGS for inventory items. */
  itemId?: string | null;
  /** Direct income account override; takes priority over item.incomeAccountId. */
  accountId?: string | null;
  description?: string | null;
  quantity: string | number;
  /** Unit price; omit on item lines to price server-side (lib/services/pricing.ts). */
  rate?: string | number | null;
  /** Whether this line participates in tax calculation. Defaults true. */
  taxable?: boolean;
  /** salesar (B9): the line's Sales Tax Code; `taxable` follows it (salesFormLists.applyLineTaxCodes). */
  salesTaxCodeId?: string | null;
  /** Per-line tax rate override (UUID of a taxRates row). */
  taxRateId?: string | null;
  /**
   * Customer:Job the line's income is for (job costing: Job Profitability counts it). Must be a
   * job of the receipt's customer (or of one of its parent customers).
   */
  jobId?: string | null;
}

export interface CreateSalesReceiptInput {
  /**
   * Document number typed by the user (alphanumeric, e.g. "INV-1001"). Blank = the next number
   * (QB: last number used with its trailing digits + 1). See lib/services/docNumbers.ts.
   */
  refNumber?: string | null;
  /** The user confirmed the "this number is already used" warning. */
  allowDuplicateNumber?: boolean | null;
  /** Edits: the user confirmed QB's "this transaction has been reconciled" warning (reconciledEdits.ts). */
  allowReconciledEdit?: boolean | null;
  /** Optional — walk-in / counter sales have no customer. */
  customerId?: string | null;
  date: Date;
  lines: SalesReceiptLineInput[];
  /** Receipt-level tax rate (UUID of a taxRates row); if absent no tax is charged. */
  taxRateId?: string | null;
  /** Where the money lands. Defaults to 1050 Undeposited Funds. */
  depositAccountId?: string | null;
  /** Payment method type. Defaults to 'cash' (the Payment Method entry's type when one is picked). */
  method?: SalesReceiptMethod | null;
  /** salesar (B7): Payment Method list entry ("Visa", "E-Check"); its type becomes `method`. */
  paymentMethodId?: string | null;
  /** Free-form reference (check #, card auth, etc.). */
  reference?: string | null;
  memo?: string | null;
  classId?: string | null;
  // wave2 sales: shipping (B6) + send queues (C7)
  shipDate?: Date | null;
  shipVia?: string | null;
  fob?: string | null;
  trackingNumber?: string | null;
  shipTo?: Record<string, string> | null;
  poNumber?: string | null;
  toBePrinted?: boolean;
  toBeEmailed?: boolean;
  /** salesar (B8): Customer Message list entry printed at the foot of the receipt. Edit: omitted = kept. */
  customerMessageId?: string | null;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Look up an account id by code, scoped to the company. Throws NOT_FOUND. */
async function accountIdByCode(ctx: ServiceContext, code: string): Promise<string> {
  // The system numbers (2000 A/P, 1300 Inventory Asset, 5000 COGS, 2200 Sales Tax Payable, 2300
  // Payroll Liabilities) resolve by role, so a chart converted from QuickBooks with other numbers
  // posts to the right account (lib/services/accountRoles.ts). Other numbers: as before.
  return systemAccountIdByCode(ctx, code);
}

/** Look up an account by code, creating it if missing (older companies may lack 1050). */
async function getOrCreateAccountByCode(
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

/**
 * Is this item FIFO-tracked? Mirrors the detection used by inventory.ts
 * (`assertNotFifoTracked`): any inventoryLayers row means fifo.ts owns its costing.
 * Kept local because inventory.ts only exposes the throwing variant.
 */
async function isFifoTracked(ctx: ServiceContext, itemId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ cnt: sql<number>`count(*)` })
    .from(inventoryLayers)
    .where(and(eq(inventoryLayers.companyId, ctx.companyId), eq(inventoryLayers.itemId, itemId)));
  return Number(row?.cnt ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// createSalesReceipt
// ---------------------------------------------------------------------------

/** Validate a sales receipt input and compute every amount/account (read-only; create + edit). */
async function prepareSalesReceipt(
  ctx: ServiceContext,
  input: CreateSalesReceiptInput,
  keptTaxRate: string | null = null,
  keptLineRates: Record<string, string> | null = null,
) {
  // --- Validate inputs ---
  if (!input.lines || input.lines.length === 0) {
    throw validation('A sales receipt must have at least one line.');
  }

  const method: SalesReceiptMethod = input.method ?? 'cash';
  if (!VALID_METHODS.has(method)) {
    throw validation(`Invalid payment method "${method}".`);
  }

  // Customer is optional (walk-in sale); when given it must belong to the company.
  if (input.customerId) {
    const [customer] = await ctx.db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, input.customerId)));
    if (!customer) throw notFound('Customer');
  }
  // Each line's job must be a job of this company and of the receipt's customer: job
  // profitability would otherwise count this income on another customer's job.
  await assertLineJobs(
    ctx,
    input.lines.map((l) => ({ jobId: l.jobId ?? null })),
    { docCustomerId: input.customerId ?? null },
  );

  // Load the receipt-level tax rate if provided.
  let taxRateDecimal = Money.zero();
  if (input.taxRateId) {
    const [taxRow] = await ctx.db
      .select({ rate: taxRates.rate })
      .from(taxRates)
      .where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.id, input.taxRateId)));
    if (!taxRow) throw notFound('Tax rate');
    // An edit keeps the rate the document was charged at (never today's rate on an old one).
    // Accountant's Copy import (G3-3) keeps the rate the accountant's file charged.
    taxRateDecimal = Money.of(accountantKeptTaxRate() ?? keptTaxRate ?? taxRow.rate);
  }
  const taxRateValue = input.taxRateId ? taxRateDecimal.toFixed(6) : null;

  // Resolve the deposit account: explicit (must be an asset of this company),
  // otherwise default to 1050 Undeposited Funds (created if missing).
  let depositAccountId: string;
  if (input.depositAccountId) {
    const [acct] = await ctx.db
      .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, input.depositAccountId)));
    if (!acct) throw notFound('Deposit account');
    // Same rule as Receive Payments: A/R and Inventory are subledger control accounts,
    // so money can never be "deposited" into them (A/R would stop matching open invoices).
    if (acct.type !== 'asset' || acct.subtype === 'accounts_receivable' || acct.subtype === 'inventory') {
      throw validation('Deposit account must be a bank account or Undeposited Funds.');
    }
    assertNotControlAccount(acct, 'Deposit to');
    // review5 fx: a sales receipt is in home currency; a foreign-currency bank would book the
    // home amount as a list-rate conversion in its own currency.
    await assertHomeCurrencyAccounts(
      ctx,
      [acct.id],
      'Sales receipts',
      'Deposit this one to a home-currency bank account, then move the money into this account with Transfer Funds, where you enter the exchange rate.',
    );
    depositAccountId = acct.id;
  } else {
    depositAccountId = await getOrCreateAccountByCode(ctx, '1050', {
      name: 'Undeposited Funds',
      type: 'asset',
      subtype: 'undeposited_funds',
    });
  }

  // Fallback income + sales-tax payable accounts (from COA defaults), mirroring invoices.
  const defaultIncomeId = await accountIdByCode(ctx, '4000'); // Sales Income fallback
  const taxPayableId = await accountIdByCode(ctx, '2200'); // Sales Tax Payable

  // Pre-load referenced items (income account fallback + inventory typing for COGS).
  const itemIds = [...new Set(input.lines.filter((l) => l.itemId).map((l) => l.itemId as string))];
  const itemMap = new Map<string, { incomeAccountId: string | null; type: string; name: string }>();
  if (itemIds.length > 0) {
    const itemRows = await ctx.db
      .select({ id: items.id, incomeAccountId: items.incomeAccountId, type: items.type, name: items.name })
      .from(items)
      .where(and(eq(items.companyId, ctx.companyId), inArray(items.id, itemIds)));
    for (const r of itemRows) itemMap.set(r.id, r);
    for (const id of itemIds) {
      if (!itemMap.has(id)) throw notFound(`Item ${id}`);
    }
  }

  // Pre-load any per-line tax-rate overrides.
  const lineTaxRateIds = [...new Set(input.lines.map((l) => l.taxRateId).filter(Boolean) as string[])];
  const lineTaxRateMap = new Map<string, ReturnType<typeof Money.zero>>();
  if (lineTaxRateIds.length > 0) {
    const rateRows = await ctx.db
      .select({ id: taxRates.id, rate: taxRates.rate })
      .from(taxRates)
      .where(and(eq(taxRates.companyId, ctx.companyId), inArray(taxRates.id, lineTaxRateIds)));
    // An edit keeps the rate each line's tax item was charged at (as the receipt's own, 0090).
    // Accountant's Copy import (G3-3) keeps the per-line rates from the accountant's file.
    const mergedLineRates = { ...keptLineRates, ...accountantKeptLineTaxRates() };
    for (const r of rateRows) lineTaxRateMap.set(r.id, Money.of(mergedLineRates[r.id] ?? r.rate));
    for (const id of lineTaxRateIds) {
      if (!lineTaxRateMap.has(id)) throw notFound(`Tax rate ${id}`);
    }
  }
  const lineTaxRates = lineTaxRateMap.size
    ? Object.fromEntries([...lineTaxRateMap].map(([id, r]) => [id, r.toFixed(6)]))
    : null;
  let perLineTax = Money.zero();

  // --- Compute per-line amounts and subtotal (same math as createInvoice) ---
  type ComputedLine = {
    itemId: string | null;
    accountId: string; // resolved income account id
    description: string | null;
    quantity: string;
    rate: string;
    amount: string; // quantity * rate, 2dp
    taxable: boolean;
    taxRateId: string | null;
    lineOrder: number;
    pricing: AppliedPricing | null;
    kind: SalesLineKind;
  };

  // Advanced pricing: fill omitted item rates and record rule/level provenance.
  const pricedLines = await resolveLinePricing(
    ctx,
    { customerId: input.customerId ?? null, date: input.date, classId: input.classId ?? null },
    input.lines,
  );

  // Same item-type semantics as invoices (discount / subtotal / sales-tax items).
  const totals = new SalesLineTotals();
  const computedLines: ComputedLine[] = [];

  for (let i = 0; i < pricedLines.length; i++) {
    const l = pricedLines[i];
    const kind = salesLineKind(l.itemId ? itemMap.get(l.itemId)?.type : null, i + 1, 'sales receipt');

    // Resolve income account: explicit accountId > item.incomeAccountId > 4000.
    // (For a discount line this is the discount account that gets debited.)
    let resolvedAccountId = defaultIncomeId;
    if (l.accountId) {
      const [acctRow] = await ctx.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, l.accountId)));
      if (!acctRow) throw notFound(`Account ${l.accountId} (line ${i + 1})`);
      resolvedAccountId = acctRow.id;
    } else if (l.itemId) {
      const itemIncomeId = itemMap.get(l.itemId)?.incomeAccountId ?? null;
      if (itemIncomeId) resolvedAccountId = itemIncomeId;
    }

    if (kind === 'subtotal') {
      // Non-posting: the sum of the body lines above it, excluded from every total.
      const sub = totals.takeSubtotal();
      computedLines.push({
        itemId: l.itemId ?? null,
        accountId: resolvedAccountId,
        description: l.description ?? 'Subtotal',
        quantity: '1.0000',
        rate: sub,
        amount: sub,
        taxable: false,
        taxRateId: null,
        lineOrder: i,
        pricing: null,
        kind,
      });
      continue;
    }

    // Quantity and rate are stored at 4 decimals (the column scale); compute the
    // amount from the stored values so a later rebuild (convert, copy) re-prices exactly.
    const qty = Money.of(l.quantity).toDecimalPlaces(4);
    const rate = Money.of(l.rate).toDecimalPlaces(4);
    if (qty.lessThanOrEqualTo(0)) throw validation(`Line ${i + 1}: quantity must be positive.`);
    if (kind !== 'discount' && rate.lessThan(0)) throw validation(`Line ${i + 1}: rate cannot be negative.`);

    const added = totals.addLine(kind, Money.round2(Money.mul(qty, rate)), l.taxable !== false, {
      ownRate: l.taxRateId ? lineTaxRateMap.get(l.taxRateId)! : null,
      perLineTax: (t) => {
        perLineTax = perLineTax.plus(t);
      },
    });

    computedLines.push({
      itemId: l.itemId ?? null,
      accountId: resolvedAccountId,
      description: l.description ?? null,
      quantity: qty.toFixed(4),
      rate: rate.toFixed(4),
      amount: toAmountString(added.amount),
      taxable: added.taxable,
      taxRateId: kind === 'income' ? (l.taxRateId ?? null) : null,
      lineOrder: i,
      pricing: kind === 'income' ? l.pricing : null,
      kind,
    });
  }

  const subtotal = totals.subtotal;
  const grossIncome = totals.grossIncome;
  const taxAmount = totals.taxAmount(taxRateDecimal, perLineTax);
  const total = Money.round2(subtotal.plus(taxAmount));

  if (total.lessThanOrEqualTo(0)) {
    throw validation('Sales receipt total must be greater than zero.');
  }

  return { taxRateValue, lineTaxRates, method, depositAccountId, taxPayableId, itemMap, computedLines, subtotal, grossIncome, taxAmount, total };
}

type PreparedSalesReceipt = Awaited<ReturnType<typeof prepareSalesReceipt>>;

/**
 * Insert the receipt lines and post everything a saved sales receipt posts: the income/payment
 * entry, COGS entries (stock relief) and site movements. Shared by create and edit (C1).
 */
async function postSalesReceiptDocument(
  tx: ServiceContext,
  receipt: { id: string; receiptNumber: number; refNumber?: string | null },
  input: CreateSalesReceiptInput,
  prep: PreparedSalesReceipt,
  /** Edit: a line that sends no site / bin / serial / lot keeps the one it was saved with. */
  opts: { carryForward?: boolean } = {},
) {
  const { depositAccountId, taxPayableId, itemMap, computedLines, grossIncome, taxAmount, total } = prep;
  // The number shown on the GL: the typed ref number, else the legacy integer.
  const shownNumber = docRef(receipt.refNumber ?? null, receipt.receiptNumber);
  // 2) Insert receipt lines (returning ids so COGS entries can reference them).
  const insertedLines = await tx.db
    .insert(salesReceiptLines)
    .values(
      computedLines.map((cl) => ({
        salesReceiptId: receipt.id,
        itemId: cl.itemId,
        accountId: cl.accountId,
        description: cl.description,
        quantity: cl.quantity,
        rate: cl.rate,
        amount: cl.amount,
        taxable: cl.taxable,
        salesTaxCodeId: storedLineTaxCode(input.lines?.[cl.lineOrder], cl.taxable),
        classId: input.classId ?? null,
        // Job costing: the job this line's income counts toward (checked in prepareSalesReceipt).
        jobId: input.lines?.[cl.lineOrder]?.jobId ?? null,
        taxRateId: cl.taxRateId,
        lineOrder: cl.lineOrder,
        pricing: cl.pricing as Record<string, unknown> | null,
      })),
    )
    .returning();
  insertedLines.sort((a, b) => a.lineOrder - b.lineOrder);

  // 3) Post the income/payment entry.
  //
  //   Dr <deposit account>   total
  //   Dr <discount accounts> discount item lines (per account)
  //   Cr <income accounts>   income lines (per account)
  //   Cr 2200 Tax Payable    taxAmount (rate tax + sales-tax item lines)
  //
  // entryBase = grossIncome + taxAmount = total + discounts; both sides are penny-allocated
  // against the same anchor so the entry is always balanced. Subtotal lines post nothing.
  const entryBase = Money.round2(grossIncome.plus(taxAmount));

  const incomeCredits = new Map<string, ReturnType<typeof Money.zero>>();
  const discountDebits = new Map<string, ReturnType<typeof Money.zero>>();
  for (const cl of computedLines) {
    if (cl.kind !== 'income' && cl.kind !== 'discount') continue;
    const map = cl.kind === 'income' ? incomeCredits : discountDebits;
    const prev = map.get(cl.accountId) ?? Money.zero();
    map.set(cl.accountId, prev.plus(Money.abs(Money.of(cl.amount))));
  }

  // The receipt's class goes on its income and discount lines (P&L by Class), as on invoices.
  const classId = input.classId ?? null;
  const debitSpecs: Array<{ accountId: string; weight: ReturnType<typeof Money.zero>; memo: string; classId?: string | null }> = [
    { accountId: depositAccountId, weight: total, memo: `Sales Receipt #${shownNumber}` },
  ];
  for (const [acctId, amount] of discountDebits) {
    debitSpecs.push({ accountId: acctId, weight: amount, memo: `Sales Receipt #${shownNumber} — discount`, classId });
  }
  const creditSpecs: Array<{ accountId: string; weight: ReturnType<typeof Money.zero>; memo: string; classId?: string | null }> = [];
  for (const [acctId, amount] of incomeCredits) {
    creditSpecs.push({ accountId: acctId, weight: amount, memo: `Sales Receipt #${shownNumber} — income`, classId });
  }
  if (taxAmount.greaterThan(0)) {
    creditSpecs.push({
      accountId: taxPayableId,
      weight: taxAmount,
      memo: `Sales Receipt #${shownNumber} — sales tax`,
    });
  }

  const debitAlloc = allocate(entryBase, debitSpecs.map((s) => s.weight));
  const creditAlloc = allocate(entryBase, creditSpecs.map((s) => s.weight));

  const postingLines: Array<{ accountId: string; debit?: string; credit?: string; memo?: string; classId?: string | null }> = [];
  debitSpecs.forEach((s, i) => {
    if (debitAlloc[i].greaterThan(0)) {
      postingLines.push({ accountId: s.accountId, debit: toAmountString(debitAlloc[i]), memo: s.memo, ...(s.classId ? { classId: s.classId } : {}) });
    }
  });
  creditSpecs.forEach((s, i) => {
    if (creditAlloc[i].greaterThan(0)) {
      postingLines.push({ accountId: s.accountId, credit: toAmountString(creditAlloc[i]), memo: s.memo, ...(s.classId ? { classId: s.classId } : {}) });
    }
  });

  const entry = await postJournalEntry(tx, {
    date: input.date,
    description: `Sales Receipt #${shownNumber}`,
    reference: shownNumber,
    sourceRef: `salesreceipt:${receipt.id}`,
    lines: postingLines,
  });

  // 4) Relieve inventory + post COGS for inventory-item lines.
  //
  // FIFO-tracked items go through consumeStock (exact layer costing); the rest
  // through recordCOGS (weighted average). Both already validate stock levels
  // and keep item.quantityOnHand in sync. Each COGS entry is then re-stamped
  // with sourceRef "salesreceipt:<id>" and reference = the receipt line id so
  // voidSalesReceipt can find it, reverse the GL, and restore the stock.
  const cogsEntries: Array<{ entryId: string; lineId: string; itemId: string; cogs: string }> = [];
  for (const line of insertedLines) {
    if (!line.itemId) continue;
    const meta = itemMap.get(line.itemId);
    if (!meta || meta.type !== 'inventory') continue;

    const memo = `Sales Receipt #${shownNumber} — COGS (${meta.name})`;
    let entryId: string;
    let cogs: string;
    if (await isFifoTracked(tx, line.itemId)) {
      const res = await consumeStock(tx, {
        itemId: line.itemId,
        quantity: line.quantity,
        date: input.date,
        memo,
        classId, // COGS carries the receipt's class (P&L by Class)
      });
      entryId = res.entryId!; // a sale always posts COGS (consumeStock refuses a $0 sale)
      cogs = res.totalCOGS;
    } else {
      const res = await recordCOGS(tx, {
        itemId: line.itemId,
        quantity: line.quantity,
        date: input.date,
        memo,
        classId,
      });
      entryId = res.entry.id;
      cogs = res.cogsAmount;
    }

    // Re-stamp the COGS entry for traceability + void reversal.
    await tx.db
      .update(journalEntries)
      .set({ sourceRef: `salesreceipt:${receipt.id}`, reference: line.id })
      .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, tx.companyId)));

    cogsEntries.push({ entryId, lineId: line.id, itemId: line.itemId, cogs });
  }

  // 4b) Advanced Inventory: record the site/bin/serial/lot the stock left from.
  await postDocumentInventory(tx, {
    sourceType: 'sales_receipt',
    sourceId: receipt.id,
    date: input.date,
    direction: 'out',
    lines: insertedLines.map((line) => {
      const src = input.lines[line.lineOrder];
      return {
        lineOrder: line.lineOrder,
        itemId: line.itemId,
        quantity: line.quantity,
        siteId: src?.siteId,
        binId: src?.binId,
        serialNumbers: src?.serialNumbers,
        lotNumber: src?.lotNumber,
        lotExpiration: src?.lotExpiration,
      };
    }),
    memo: `Sales Receipt #${shownNumber}`,
    // An edit from a client that does not send the line detail must not move the stock to the
    // default site (invoices carry it forward the same way).
    carryForward: opts.carryForward === true,
  });

  return { insertedLines, entry, cogsEntries };
}

export async function createSalesReceipt(ctx: ServiceContext, input: CreateSalesReceiptInput) {
  await assertSalesTaxAllowed(ctx, input);
  input = await applyCustomerTaxDefaults(ctx, input, { defaultRate: true });
  input = await applyCustomerShipToDefault(ctx, input);
  if (input.classId) await assertRefInCompany(ctx, classes, input.classId, 'Class');
  // B7: a Payment Method list entry decides the method type stored with it.
  const pm = await resolvePaymentMethod(ctx, { paymentMethodId: input.paymentMethodId, method: input.method ?? 'cash' });
  input = { ...input, method: pm.method };
  const prep = await prepareSalesReceipt(ctx, input);
  const { method, depositAccountId, subtotal, taxAmount, total } = prep;

  return inTransaction(ctx, async (tx) => {
    const { refNumber, number: receiptNumber } = await allocateDocNumber(tx, 'sales_receipt', input.refNumber, {
      allowDuplicate: input.allowDuplicateNumber === true,
    });

    // 1) Insert receipt header (already fully paid by definition).
    const [receipt] = await tx.db
      .insert(salesReceipts)
      .values({
        companyId: tx.companyId,
        customerId: input.customerId ?? null,
        receiptNumber,
        refNumber,
        date: input.date,
        // Persisted for the sales-tax liability engine (lib/services/accountant/salesTaxLedger.ts).
        taxRateId: input.taxRateId ?? null,
        taxRateValue: prep.taxRateValue,
        lineTaxRates: prep.lineTaxRates,
        method,
        paymentMethodId: pm.paymentMethodId,
        reference: input.reference ?? null,
        status: 'paid',
        classId: input.classId ?? null,
        subtotal: toAmountString(subtotal),
        taxAmount: toAmountString(taxAmount),
        total: toAmountString(total),
        depositAccountId,
        memo: input.memo ?? null,
        ...shippingColumns(input),
        customerMessageId: await resolveCustomerMessage(tx, input.customerMessageId),
        // postedEntryId filled below after posting
      })
      .returning();

    const { insertedLines, entry, cogsEntries } = await postSalesReceiptDocument(tx, receipt, input, prep);

    // 5) Stamp postedEntryId on the receipt.
    const [updated] = await tx.db
      .update(salesReceipts)
      .set({ postedEntryId: entry.id })
      .where(eq(salesReceipts.id, receipt.id))
      .returning();

    // 6) Audit trail.
    await writeAudit(tx, {
      action: 'create',
      entityType: 'sales_receipt',
      entityId: receipt.id,
      newValues: {
        receiptNumber,
        customerId: input.customerId ?? null,
        total: toAmountString(total),
        depositAccountId,
        postedEntryId: entry.id,
        cogsEntries,
      },
    });

    return { ...updated, lines: insertedLines };
  });
}

// ---------------------------------------------------------------------------
// listSalesReceipts
// ---------------------------------------------------------------------------

export async function listSalesReceipts(
  ctx: ServiceContext,
  opts?: { customerId?: string; status?: string },
) {
  const conds = [eq(salesReceipts.companyId, ctx.companyId)];
  if (opts?.customerId) conds.push(eq(salesReceipts.customerId, opts.customerId));
  if (opts?.status) conds.push(eq(salesReceipts.status, opts.status as never));

  const rows = await ctx.db
    .select()
    .from(salesReceipts)
    .where(and(...conds))
    .orderBy(salesReceipts.receiptNumber);

  if (rows.length === 0) return [];

  // Enrich with customer display names for UI convenience (customer is optional).
  const custIds = [...new Set(rows.map((r) => r.customerId).filter(Boolean) as string[])];
  const custMap = new Map<string, string>();
  if (custIds.length > 0) {
    const custRows = await ctx.db
      .select({ id: customers.id, displayName: customers.displayName })
      .from(customers)
      .where(and(eq(customers.companyId, ctx.companyId), inArray(customers.id, custIds)));
    for (const c of custRows) custMap.set(c.id, c.displayName);
  }

  return rows.map((r) => ({
    ...r,
    customerName: r.customerId ? (custMap.get(r.customerId) ?? null) : null,
  }));
}

// ---------------------------------------------------------------------------
// getSalesReceipt (with lines)
// ---------------------------------------------------------------------------

export async function getSalesReceipt(ctx: ServiceContext, id: string) {
  const [receipt] = await ctx.db
    .select()
    .from(salesReceipts)
    .where(and(eq(salesReceipts.companyId, ctx.companyId), eq(salesReceipts.id, id)));
  if (!receipt) throw notFound('Sales receipt');

  const lines = await ctx.db
    .select()
    .from(salesReceiptLines)
    .where(eq(salesReceiptLines.salesReceiptId, id))
    .orderBy(salesReceiptLines.lineOrder);

  return {
    ...receipt,
    lines: await attachInventoryDetails(ctx, 'sales_receipt', id, lines),
    reconciled: await getEntryReconciliationStatus(ctx, receipt.postedEntryId),
  };
}

// ---------------------------------------------------------------------------
// voidSalesReceipt
// ---------------------------------------------------------------------------

/**
 * Reverse everything a saved sales receipt posted: COGS entries (stock put back on hand / new
 * FIFO layers, site movements reversed) and the main income/payment entry. Used by void and by
 * edit (C1, before re-posting).
 */
/** Cost each average-cost line of a receipt was sold at (its COGS entry), with item and quantity. */
async function receiptSoldCosts(
  tx: ServiceContext,
  receipt: { id: string; postedEntryId: string | null },
): Promise<Array<{ itemId: string; quantity: string; cost: string }>> {
  const lines = await tx.db.select().from(salesReceiptLines).where(eq(salesReceiptLines.salesReceiptId, receipt.id));
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const entries = await tx.db
    .select({ id: journalEntries.id, reference: journalEntries.reference })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, tx.companyId),
        eq(journalEntries.sourceRef, `salesreceipt:${receipt.id}`),
        eq(journalEntries.status, 'posted'),
        receipt.postedEntryId ? ne(journalEntries.id, receipt.postedEntryId) : undefined,
      ),
    );
  const out: Array<{ itemId: string; quantity: string; cost: string }> = [];
  for (const e of entries) {
    const line = e.reference ? lineById.get(e.reference) : undefined;
    if (!line?.itemId || (await isFifoTracked(tx, line.itemId))) continue;
    const el = await tx.db.select({ debit: journalEntryLines.debit }).from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, e.id));
    const cost = el.reduce((sum, l) => sum.plus(Money.of(l.debit ?? '0')), Money.zero());
    if (cost.greaterThan(0)) out.push({ itemId: line.itemId, quantity: Money.of(line.quantity).toFixed(4), cost: toAmountString(cost) });
  }
  return out;
}

async function reverseSalesReceiptPostings(
  tx: ServiceContext,
  receipt: { id: string; date: Date; postedEntryId: string | null },
) {
  const lines = await tx.db
    .select()
    .from(salesReceiptLines)
    .where(eq(salesReceiptLines.salesReceiptId, receipt.id));
  const lineById = new Map(lines.map((l) => [l.id, l]));

  // Find all COGS entries stamped against this receipt (reference = line id).
  const relatedEntries = await tx.db
    .select({ id: journalEntries.id, reference: journalEntries.reference, status: journalEntries.status })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, tx.companyId),
        eq(journalEntries.sourceRef, `salesreceipt:${receipt.id}`),
        receipt.postedEntryId ? ne(journalEntries.id, receipt.postedEntryId) : undefined,
      ),
    );

  for (const cogsEntry of relatedEntries) {
    if (cogsEntry.status !== 'posted') continue;
    const line = cogsEntry.reference ? lineById.get(cogsEntry.reference) : undefined;

    // Reverse the GL first (Dr Inventory / Cr COGS via balance-delta reversal).
    await voidJournalEntry(tx, cogsEntry.id);

    if (!line?.itemId) continue; // defensive: entry not tied to an inventory line

    // COGS amount = the entry's total debits (the 5000 side).
    const entryLines = await tx.db
      .select({ debit: journalEntryLines.debit })
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, cogsEntry.id));
    const cogs = entryLines.reduce((s, l) => s.plus(Money.of(l.debit)), Money.zero());

    const qty = Money.of(line.quantity);

    if (await isFifoTracked(tx, line.itemId)) {
      // Put the units back into the layers the sale drew them from (fifo.ts restoreConsumedStock).
      const [it] = await tx.db
        .select({ name: items.name })
        .from(items)
        .where(and(eq(items.companyId, tx.companyId), eq(items.id, line.itemId)));
      await restoreConsumedStock(tx, {
        itemId: line.itemId,
        itemName: it?.name ?? 'item',
        entryId: cogsEntry.id,
        qty,
        value: cogs,
        date: receipt.date,
        action: 'sales receipt reversed',
      });
      await tx.db
        .update(items)
        .set({
          quantityOnHand: sql`COALESCE(${items.quantityOnHand}, 0) + ${qty.toFixed(4)}`,
          updatedAt: new Date(),
        })
        .where(and(eq(items.companyId, tx.companyId), eq(items.id, line.itemId)));
    } else {
      // Average cost: weight the restored COGS back into averageCost (the GL gets the original
      // COGS back, which differs from qty x today's average once the average has moved). The base
      // is the item's BOOK value round2(qty x average) — what the sale's relief was taken from
      // (inventory.ts bookValueRelief), as invoices.ts reverseInvoiceCOGS does: the unrounded
      // product moved the average (and the next relief by a cent) on every unchanged re-save.
      const [cur] = await tx.db
        .select({
          qty: items.quantityOnHand,
          avg: items.averageCost,
          valueRemainder: items.valueRemainder,
          valueRemainderAvg: items.valueRemainderAvg,
        })
        .from(items)
        .where(and(eq(items.companyId, tx.companyId), eq(items.id, line.itemId)));
      const curQty = Money.of(cur?.qty ?? '0');
      const curAvg = Money.of(cur?.avg ?? '0');
      const newQty = curQty.plus(qty);
      const newAvg = newQty.isZero() ? curAvg : Money.round2(curQty.times(curAvg)).plus(cogs).dividedBy(newQty);
      await tx.db
        .update(items)
        .set({
          quantityOnHand: newQty.toFixed(4),
          averageCost: newAvg.toFixed(4),
          // The void put `cogs` back on the inventory account; keep the value remainder (0061) equal
          // to what the GL carries beyond the new book value.
          ...valueRemainderAfter(
            { averageCost: cur?.avg ?? null, valueRemainder: cur?.valueRemainder ?? null, valueRemainderAvg: cur?.valueRemainderAvg ?? null },
            curQty,
            newQty,
            newAvg,
            Money.of(cogs),
          ),
          updatedAt: new Date(),
        })
        .where(and(eq(items.companyId, tx.companyId), eq(items.id, line.itemId)));
    }
  }

  // Put the stock back at the site/bin/serial it was sold from.
  await reverseDocumentInventory(tx, 'sales_receipt', receipt.id);

  // Reverse the main income/payment entry.
  if (receipt.postedEntryId) {
    await voidJournalEntry(tx, receipt.postedEntryId);
  } else {
    await assertClosedPeriodEdit(tx, { entryId: null, what: 'sales receipt', date: receipt.date });
  }
}

/**
 * Void a sales receipt: reverse the income/payment entry, reverse every COGS
 * entry, and put the relieved stock back.
 *
 * Stock restoration:
 *  - FIFO items get a NEW layer dated at the receipt date whose unit cost is the
 *    voided entry's COGS / quantity (value restored exactly matches the GL
 *    reversal; lot identity of the consumed layers is not resurrected).
 *  - Average-cost items get quantityOnHand bumped back, with the restored COGS
 *    weighted into averageCost so the item value stays tied to the GL.
 */
export async function voidSalesReceipt(ctx: ServiceContext, id: string) {
  const [receipt] = await ctx.db
    .select()
    .from(salesReceipts)
    .where(and(eq(salesReceipts.companyId, ctx.companyId), eq(salesReceipts.id, id)));
  if (!receipt) throw notFound('Sales receipt');

  if (receipt.status === 'void') {
    throw new ServiceError('CONFLICT', 'Sales receipt is already voided.');
  }
  await assertNotCondensed(ctx, receipt.date, receipt.postedEntryId, 'sales receipt', 'void');
  // Swept into a bank deposit: voiding would take the money out of Undeposited Funds a second time.
  if (await isDeposited(ctx, id)) {
    throw new ServiceError(
      'CONFLICT',
      'This sales receipt has been included in a deposit, so it cannot be voided. Remove it from the deposit (or void the deposit) first.',
    );
  }

  return inTransaction(ctx, async (tx) => {
    // Re-checked inside the transaction: a second void at the same moment must not reverse again.
    const [current] = await tx.db
      .select()
      .from(salesReceipts)
      .where(and(eq(salesReceipts.companyId, tx.companyId), eq(salesReceipts.id, id)));
    if (!current || current.status === 'void') {
      throw new ServiceError('CONFLICT', 'Sales receipt is already voided.');
    }
    await assertNotCondensed(tx, current.date, current.postedEntryId, 'sales receipt', 'void');
    if (await isDeposited(tx, id)) {
      throw new ServiceError(
        'CONFLICT',
        'This sales receipt has been included in a deposit, so it cannot be voided. Remove it from the deposit (or void the deposit) first.',
      );
    }
    await reverseSalesReceiptPostings(tx, current);

    // Mark the receipt void.
    const [updated] = await tx.db
      .update(salesReceipts)
      .set({ status: 'void' })
      .where(eq(salesReceipts.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'void',
      entityType: 'sales_receipt',
      entityId: id,
      oldValues: { status: receipt.status },
      newValues: { status: 'void' },
    });

    return updated;
  });
}

// ---------------------------------------------------------------------------
// updateSalesReceipt (wave2 sales, C1 — edit a saved sales receipt)
// ---------------------------------------------------------------------------

/** True when the receipt has been swept into a (non-void) bank deposit. */
async function isDeposited(ctx: ServiceContext, receiptId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: depositLines.id })
    .from(depositLines)
    .innerJoin(deposits, eq(deposits.id, depositLines.depositId))
    .where(
      and(
        eq(deposits.companyId, ctx.companyId),
        isNull(deposits.voidedAt),
        eq(depositLines.description, `salesReceipt:${receiptId}`),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Edit a saved sales receipt in place (QB "edit any saved transaction").
 *
 * Sanctioned void/repost pattern inside ONE transaction: reverse the old version (COGS entries
 * and stock, then the income/payment entry — closing-date check on the old date), replace the
 * lines, re-post from the new lines (closing-date check on the new date) and audit old + new
 * values. receiptNumber and createdAt are preserved.
 *
 * Once the receipt has been included in a bank deposit its amount and deposit account are
 * locked (the deposit moved exactly that money); other details can still change.
 */
export async function updateSalesReceipt(ctx: ServiceContext, id: string, input: CreateSalesReceiptInput) {
  input = await applyCustomerTaxDefaults(ctx, input);
  if (input.classId) await assertRefInCompany(ctx, classes, input.classId, 'Class');
  const [existing] = await ctx.db
    .select()
    .from(salesReceipts)
    .where(and(eq(salesReceipts.companyId, ctx.companyId), eq(salesReceipts.id, id)));
  if (!existing) throw notFound('Sales receipt');
  if (existing.status === 'void') throw new ServiceError('CONFLICT', 'Cannot edit a voided sales receipt.');
  await assertNotCondensed(ctx, existing.date, existing.postedEntryId, 'sales receipt', 'edit');
  const storedLines = await ctx.db
    .select({
      itemId: salesReceiptLines.itemId,
      accountId: salesReceiptLines.accountId,
      description: salesReceiptLines.description,
      rate: salesReceiptLines.rate,
      taxRateId: salesReceiptLines.taxRateId,
    })
    .from(salesReceiptLines)
    .where(eq(salesReceiptLines.salesReceiptId, id))
    .orderBy(salesReceiptLines.lineOrder);
  if (input.lines?.length) {
    input = { ...input, lines: keepStoredLineAccounts(input.lines, storedLines) };
  }
  await assertSalesTaxAllowed(ctx, input, [existing.taxRateId, ...storedLines.map((l) => l.taxRateId)]);
  // B7: the Payment Method entry (an edit that does not send it keeps the saved one while the
  // method type stays the same).
  const pm = await resolvePaymentMethod(
    ctx,
    { paymentMethodId: input.paymentMethodId, method: input.method ?? 'cash' },
    { paymentMethodId: existing.paymentMethodId ?? null, method: existing.method },
  );
  input = { ...input, method: pm.method, paymentMethodId: pm.paymentMethodId };

  const prep = await prepareSalesReceipt(
    ctx,
    input,
    input.taxRateId && input.taxRateId === existing.taxRateId ? existing.taxRateValue : null,
    existing.lineTaxRates ?? null,
  );
  await assertDepositedReceiptEdit(ctx, id, existing, prep, input);

  return inTransaction(ctx, async (tx) => {
    const [receipt] = await tx.db
      .select()
      .from(salesReceipts)
      .where(and(eq(salesReceipts.companyId, tx.companyId), eq(salesReceipts.id, id)));
    if (!receipt || receipt.status === 'void') {
      throw new ServiceError('CONFLICT', 'Cannot edit a voided sales receipt.');
    }
    await assertNotCondensed(tx, receipt.date, receipt.postedEntryId, 'sales receipt', 'edit');
    // Again inside the transaction: a deposit (or an edit) saved since the check above.
    await assertDepositedReceiptEdit(tx, id, receipt, prep, input);
    return updateSalesReceiptInTx(tx, id, input, prep, receipt);
  });
}

/**
 * Once the receipt is in a bank deposit its amount and deposit account are locked (the deposit
 * moved exactly that money out of Undeposited Funds), and it cannot be dated after the deposit.
 */
async function assertDepositedReceiptEdit(
  ctx: ServiceContext,
  id: string,
  existing: { total: string; depositAccountId: string | null },
  prep: PreparedSalesReceipt,
  input: CreateSalesReceiptInput,
) {
  if (await isDeposited(ctx, id)) {
    if (!Money.eq(prep.total, existing.total) || prep.depositAccountId !== existing.depositAccountId) {
      throw new ServiceError(
        'CONFLICT',
        'This sales receipt is already part of a bank deposit, so its total and deposit account cannot change. Remove it from the deposit first, or change only the other details.',
      );
    }
    // The deposit took the money out of Undeposited Funds on its date, so the receipt cannot be
    // dated after it (same rule as a deposited received payment).
    const [dep] = await ctx.db
      .select({ date: deposits.date })
      .from(depositLines)
      .innerJoin(deposits, eq(deposits.id, depositLines.depositId))
      .where(
        and(
          eq(deposits.companyId, ctx.companyId),
          isNull(deposits.voidedAt),
          eq(depositLines.description, `salesReceipt:${id}`),
        ),
      )
      .limit(1);
    const day = (d: Date) => new Date(d).toISOString().slice(0, 10);
    if (dep && day(input.date) > day(dep.date)) {
      throw new ServiceError(
        'CONFLICT',
        `This sales receipt is part of the bank deposit made on ${day(dep.date)}, so its date cannot be later than the deposit date.`,
      );
    }
  }
}

async function updateSalesReceiptInTx(
  tx: ServiceContext,
  id: string,
  input: CreateSalesReceiptInput,
  prep: PreparedSalesReceipt,
  receipt: typeof salesReceipts.$inferSelect,
) {
  {
    const oldLines = await tx.db
      .select()
      .from(salesReceiptLines)
      .where(eq(salesReceiptLines.salesReceiptId, id))
      .orderBy(salesReceiptLines.lineOrder);

    const renum = await renumberDoc(
      tx, 'sales_receipt', id, { refNumber: receipt.refNumber, number: receipt.receiptNumber },
      input.refNumber, { allowDuplicate: input.allowDuplicateNumber === true },
    );

    // 1) Reverse the old version. Deposited straight to a bank and reconciled there: the re-post
    //    keeps it reconciled, and a changed amount / account gives QB's warning (step 2).
    await armReconciledRepost(tx, { entryId: receipt.postedEntryId, newDate: input.date, what: 'sales receipt' });
    // What each average-cost line was sold at, read before its COGS is voided: a kept line (same
    // item and quantity) is sold again at that cost, not today's average (see keptSaleCosts).
    const soldAt = await receiptSoldCosts(tx, receipt);
    const costsBefore = await snapshotItemCosts(tx, [...new Set(soldAt.map((x) => x.itemId))]);
    await reverseSalesReceiptPostings(tx, receipt);

    // 2) Replace lines + re-post.
    await tx.db.delete(salesReceiptLines).where(eq(salesReceiptLines.salesReceiptId, id));
    const keptCosts = keptSaleCosts(
      soldAt,
      input.lines
        .filter((l) => l.itemId && prep.itemMap.get(l.itemId)?.type === 'inventory')
        .map((l) => ({ itemId: l.itemId!, quantity: String(l.quantity) })),
    );
    const post = () =>
      postSalesReceiptDocument(
        tx,
        {
          id,
          receiptNumber: renum?.number ?? receipt.receiptNumber,
          refNumber: renum?.refNumber ?? receipt.refNumber,
        },
        input,
        prep,
        { carryForward: true },
      );
    const { insertedLines, entry, cogsEntries } = await (keptCosts ? withKeptSaleCostQueue(keptCosts, post) : post());
    // Kept lines sold exactly what the reversal put back: their items end where they started.
    if (keptCosts) await restoreItemCosts(tx, costsBefore, new Set(keptCosts.map((c) => c.itemId)));
    await confirmReconciledRepost(tx, {
      oldEntryId: receipt.postedEntryId,
      newEntryId: entry.id,
      what: 'sales receipt',
      allowReconciledEdit: input.allowReconciledEdit,
    });

    const [updated] = await tx.db
      .update(salesReceipts)
      .set({
        customerId: input.customerId ?? null,
        date: input.date,
        method: prep.method,
        paymentMethodId: input.paymentMethodId ?? null,
        reference: input.reference ?? null,
        classId: input.classId ?? null,
        subtotal: toAmountString(prep.subtotal),
        taxAmount: toAmountString(prep.taxAmount),
        total: toAmountString(prep.total),
        depositAccountId: prep.depositAccountId,
        memo: input.memo ?? null,
        taxRateId: input.taxRateId ?? null,
        taxRateValue: prep.taxRateValue,
        lineTaxRates: prep.lineTaxRates,
        ...(renum ? { refNumber: renum.refNumber, receiptNumber: renum.number } : {}),
        ...shippingColumns(input, receipt),
        customerMessageId: await resolveCustomerMessage(tx, input.customerMessageId, receipt.customerMessageId),
        postedEntryId: entry.id,
      })
      .where(eq(salesReceipts.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'sales_receipt',
      entityId: id,
      oldValues: {
        customerId: receipt.customerId,
        date: receipt.date,
        refNumber: receipt.refNumber,
        method: receipt.method,
        total: receipt.total,
        depositAccountId: receipt.depositAccountId,
        postedEntryId: receipt.postedEntryId,
        lines: oldLines.map((l) => ({ itemId: l.itemId, description: l.description, quantity: l.quantity, rate: l.rate, amount: l.amount })),
      },
      newValues: {
        customerId: input.customerId ?? null,
        date: input.date,
        refNumber: renum?.refNumber ?? receipt.refNumber,
        duplicateNumber: renum?.duplicate || undefined,
        method: prep.method,
        total: toAmountString(prep.total),
        depositAccountId: prep.depositAccountId,
        postedEntryId: entry.id,
        cogsEntries,
        lines: prep.computedLines.map((l) => ({ itemId: l.itemId, description: l.description, quantity: l.quantity, rate: l.rate, amount: l.amount })),
      },
    });

    return { ...updated, lines: insertedLines };
  }
}
