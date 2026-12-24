/**
 * Bills (Accounts Payable) service.
 *
 * A Bill records an obligation to pay a vendor for goods or services received.
 * The posting pattern is the A/P mirror of an Invoice:
 *
 *   Dr  <expense / asset account>   (one line per bill line)
 *   Cr  Accounts Payable  2000      (consolidated total)
 *
 * Item lines (QB "Items tab"): a line may reference an item instead of a GL
 * account. For inventory-type items the debit is routed to the item's inventory
 * asset account (item.assetAccountId ?? code 1300) — Dr Inventory / Cr A/P — and
 * stock is received in the SAME transaction:
 *   - FIFO-tracked items (any inventoryLayers rows) get a new cost layer.
 *   - average-cost items get a weighted-average cost update.
 * The bill's own journal entry already carries the inventory debit, so the stock
 * side only updates quantityOnHand/averageCost/layers (no second GL posting —
 * calling fifo.receiveStock here would double-post Dr Inventory).
 * Non-inventory items route to line.accountId ?? item.expenseAccountId.
 *
 * All GL mutations go through `postJournalEntry`; `voidBill` delegates to
 * `voidJournalEntry`, reverses any stock received, and flips the status to 'void'.
 *
 * `updateBill` (QB "edit any saved transaction", mirror of updateInvoice) is
 * allowed while the bill has no payments or vendor credits applied: it voids
 * the original journal entry (period check on the OLD date), reverses the stock
 * received from item lines, replaces the lines, re-posts the GL (period check on
 * the NEW date), and re-receives stock — all inside one transaction.
 */
import { systemAccountIdByCode, systemAccountIdOrNull } from './accountRoles';
import { and, asc, desc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import {
  accounts,
  bills,
  billLines,
  classes,
  customers,
  inventoryLayers,
  items,
  jobs,
  journalEntries,
  journalEntryLines,
  loanPayments,
  paymentTerms,
  vendors,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type DiscountInfo, discountFor, dueDateFromTerms } from './billTerms';
import { computeDiscount, computeDueDate, findTermsRef, termsLabel, type TermsLike, type TermsRow } from './lists/terms';
import { duplicateNumberFixes } from '@/lib/errorFixes';
import { getPreferences } from './company';
import { assertLineAccountsInDocumentCurrency, homeAmounts, resolveDocumentCurrency, sameCurrencyAccountIds } from './currencies';
import { postJournalEntry, voidJournalEntry, type PostingLine } from '@/lib/services/posting';
import { voidOpenItemOffset } from './openItemsOffset';
import { assertClosedPeriodEdit, assertNotCondensed, retitleEntry, sameLedgerLines } from './postedEdit';
import { syncLineMemos } from './entryLineMemos';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';
import { companyToday } from './salesDates';
import {
  type DocumentInventoryLine,
  type InventoryLineDetail,
  attachInventoryDetails,
  loadDocumentInventoryDetails,
  postDocumentInventory,
  reverseDocumentInventory,
} from './inventorySites';
import { assertNoActiveLandedCost } from './landedCost';
import { valueRemainderAfter } from './inventory';
import { insertLayersWorth, layerRoundingTolerance, purchaseLayerRefs, takeFromDocumentLayers } from './fifo';
import {
  type ServiceContext,
  ServiceError,
  assertRefInCompany,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { billHasReceiptLinks, releaseReceiptBilling } from './receivingLinks';
import { assertRedateAfterVendorCreditSteps, clearSettledForeignApplications } from './vendorCreditsFx';
import { assertLineJobs } from './jobCustomers';

// ---------------------------------------------------------------------------
// Input / output types
// ---------------------------------------------------------------------------

export interface BillLineInput extends InventoryLineDetail {
  /** GL account to debit (expense or asset). Required unless itemId is set. */
  accountId?: string | null;
  /** Item being purchased; routes the debit and (for inventory items) receives stock. */
  itemId?: string | null;
  description?: string | null;
  /** Units purchased. Required (> 0) for item lines; informational otherwise. */
  quantity?: string | number | null;
  /** Per-unit cost for item lines. Provide unitCost or amount (or both). */
  unitCost?: string | number | null;
  /** The dollar amount for this line (must be > 0). Defaults to quantity * unitCost for item lines. */
  amount?: string | number | null;
  /** Class/department dimension — carried onto the GL debit line for P&L-by-class. */
  classId?: string | null;
  /** Billable customer (+ optional job) — makes the line available for invoice passthrough. */
  customerId?: string | null;
  jobId?: string | null;
}

export interface CreateBillInput {
  vendorId: string;
  billNumber?: string | null;
  date: Date;
  /** Explicit due date; when omitted it is computed from the terms (bill terms, else vendor terms). */
  dueDate?: Date | null;
  /** Payment terms ('net_30', '2_10_net_30', …); defaults to the vendor's terms. */
  terms?: string | null;
  memo?: string | null;
  classId?: string | null;
  /** Transaction currency (defaults to the vendor's currency; null/home = no conversion). */
  currency?: string | null;
  /** Home-currency units per 1 transaction-currency unit (defaults to the currency list rate). */
  exchangeRate?: string | number | null;
  /**
   * QB duplicate vendor reference warning (A4): when true, refuse (CONFLICT, details
   * { duplicateNumber: true }) a bill number already used on another open bill from the same
   * vendor. User-facing routes set it unless the user confirmed the duplicate; internal callers
   * (PO / receipt conversion, recurring) leave it off.
   */
  checkDuplicateNumber?: boolean;
  lines: BillLineInput[];
}

/** Other non-void bills from the same vendor that already use this vendor reference number. */
export async function findDuplicateBillNumbers(
  ctx: ServiceContext,
  params: { vendorId: string; billNumber: string | null | undefined; excludeId?: string },
) {
  const num = (params.billNumber ?? '').trim();
  if (!num) return [];
  return ctx.db
    .select({ id: bills.id, date: bills.date, total: bills.total, billNumber: bills.billNumber })
    .from(bills)
    .where(
      and(
        eq(bills.companyId, ctx.companyId),
        eq(bills.vendorId, params.vendorId),
        ne(bills.status, 'void'),
        sql`lower(trim(${bills.billNumber})) = ${num.toLowerCase()}`,
        ...(params.excludeId ? [ne(bills.id, params.excludeId)] : []),
      ),
    );
}

export async function assertBillNumberAvailable(
  ctx: ServiceContext,
  input: Pick<CreateBillInput, 'vendorId' | 'billNumber' | 'checkDuplicateNumber'>,
  excludeId?: string,
) {
  if (!input.checkDuplicateNumber) return;
  // Preferences > Bills: "Warn about duplicate bill numbers from same vendor" off accepts it silently.
  if (!(await getPreferences(ctx)).warnDuplicateBillNumbers) return;
  const matches = await findDuplicateBillNumbers(ctx, {
    vendorId: input.vendorId,
    billNumber: input.billNumber,
    excludeId,
  });
  if (matches.length > 0) {
    const num = (input.billNumber ?? '').trim();
    throw new ServiceError(
      'CONFLICT',
      `This vendor already has a bill with reference number ${num}. Check that this is not the same bill entered twice, or confirm to keep the duplicate.`,
      { duplicateNumber: true, number: num, matches },
    ).withFixes(
      // A vendor's own reference number has no "next" value: offer keeping it (existing override).
      duplicateNumberFixes({
        number: num,
        nextNumber: null,
        field: 'billNumber',
        overrideFlag: { path: 'allowDuplicateNumber', value: true },
        label: 'reference number',
      }),
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the Accounts Payable account (code '2000') for this company. */
async function resolveApAccount(ctx: ServiceContext): Promise<string> {
  // By role, not by number: the Accounts Payable account (lib/services/accountRoles.ts), the same
  // one bill payments, bill credits and item receipts use.
  const id = await systemAccountIdOrNull(ctx, 'accounts_payable');
  if (!id) {
    throw new ServiceError(
      'NOT_FOUND',
      'Accounts Payable account (code 2000) not found. Ensure the default chart of accounts is seeded.',
    );
  }
  return id;
}

/** Resolve an account id by code, scoped to the company. Throws NOT_FOUND. */
async function accountIdByCode(ctx: ServiceContext, code: string): Promise<string> {
  // The system numbers (2000 A/P, 1300 Inventory Asset, 5000 COGS, 2200 Sales Tax Payable, 2300
  // Payroll Liabilities) resolve by role, so a chart converted from QuickBooks with other numbers
  // posts to the right account (lib/services/accountRoles.ts). Other numbers: as before.
  return systemAccountIdByCode(ctx, code);
}

/**
 * Per-unit cost an item line stocks its units at. QB recalculates the cost from the amount when
 * the amount is typed over qty x cost, so a line whose amount differs from round2(qty x unit
 * cost) is costed at amount / qty — the value its entry debits to the inventory account (the FIFO
 * layer / average cost then equal the GL, and a void takes out exactly what the line added).
 * A consistent line keeps the cost typed (more precise than amount / qty).
 */
export function purchaseUnitCost(
  qty: Decimal,
  typedUnitCost: string | number | null | undefined,
  amount: Decimal,
): Decimal {
  if (typedUnitCost == null || (typeof typedUnitCost === 'string' && typedUnitCost.trim() === '')) {
    return amount.dividedBy(qty);
  }
  const typed = Money.of(typedUnitCost);
  return Money.round2(qty.times(typed)).equals(Money.round2(amount)) ? typed : amount.dividedBy(qty);
}

/** True when the item has ever had FIFO cost layers (mirrors inventory.assertNotFifoTracked). */
async function isFifoTracked(ctx: ServiceContext, itemId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: inventoryLayers.id })
    .from(inventoryLayers)
    .where(
      and(eq(inventoryLayers.companyId, ctx.companyId), eq(inventoryLayers.itemId, itemId)),
    )
    .limit(1);
  return Boolean(row);
}

// ---------------------------------------------------------------------------
// prepareBill — shared validation + line resolution for create/update
// ---------------------------------------------------------------------------

type ResolvedLine = {
  itemId: string | null;
  accountId: string;
  description: string | null;
  quantity: string; // 4dp
  amount: string; // 2dp, transaction currency
  /** Home-currency amount posted to the GL (== amount for home-currency bills). */
  homeAmount: string;
  /** Per-unit cost in HOME currency (Decimal) — only set for inventory item lines. */
  unitCost: ReturnType<typeof Money.zero> | null;
  isInventory: boolean;
  classId: string | null;
  customerId: string | null;
  jobId: string | null;
};

interface PreparedBill {
  vendor: { id: string; name: string };
  resolvedLines: ResolvedLine[];
  /** Bill total in the transaction currency. */
  totalStr: string;
  /** A/P credit in home currency (anchor; == totalStr for home-currency bills). */
  homeTotalStr: string;
  currency: string | null;
  rate: Decimal;
  terms: string | null;
  /** D5: the Terms list entry the terms resolved to (null for free text not on the list). */
  termsId: string | null;
  dueDate: Date | null;
  apAccountId: string;
  /** review5 fx: line accounts in the bill's own foreign currency (they take the typed amount). */
  sameCurrencyLineAccounts: Set<string>;
}

/**
 * D5 — a bill's terms and due date (QB Enter Bills: the vendor's terms fill in, the due date follows
 * them, a typed due date wins). The Terms list decides: the terms typed / picked on the bill (an
 * entry's code, name or id), else the vendor's Terms list entry (vendors.termsId — a renamed entry
 * still counts), else the vendor's legacy terms text. Standard (net / discount days) and
 * date-driven (day of month) entries both give the due date; free text that is not on the list
 * falls back to the legacy parser ('2/10 n/30', 'net 45').
 */
export async function billTermsFor(
  ctx: ServiceContext,
  input: { terms?: string | null; dueDate?: Date | null; date: Date },
  vendor: { terms: string | null; termsId: string | null },
  /** Edits: the bill's saved terms. Its label sent back unchanged keeps the entry it was entered with. */
  existing?: { terms: string | null; termsId: string | null } | null,
): Promise<{ terms: string | null; termsId: string | null; dueDate: Date | null }> {
  const typed = input.terms?.trim() || null;
  let row: TermsRow | null = null;
  let label: string | null = null;
  // The label the bill was saved with (an edit), else the vendor's own terms text (a new bill:
  // the Bills page sends the vendor's terms as it shows them), names the entry it was linked to.
  const sameLabel = (saved: string | null | undefined) =>
    !!typed && !!saved && saved.trim().toLowerCase() === typed.toLowerCase();
  const keptId = existing?.termsId && sameLabel(existing.terms) ? existing.termsId : vendor.termsId && sameLabel(vendor.terms) ? vendor.termsId : null;
  const keptEntry = keptId
    ? (
        await ctx.db
          .select()
          .from(paymentTerms)
          .where(and(eq(paymentTerms.companyId, ctx.companyId), eq(paymentTerms.id, keptId)))
      )[0]
    : undefined;
  if (keptEntry) {
    // The bill's (or vendor's) own entry, renamed since (the form sends the label it was saved
    // with): it keeps giving the due date and the Pay Bills discount, under its current name.
    row = keptEntry;
    label = termsLabel(keptEntry);
  } else if (typed) {
    row = await findTermsRef(ctx, typed);
    label = row && row.id === typed ? termsLabel(row) : typed.slice(0, 50);
  } else if (vendor.termsId) {
    const [byId] = await ctx.db
      .select()
      .from(paymentTerms)
      .where(and(eq(paymentTerms.companyId, ctx.companyId), eq(paymentTerms.id, vendor.termsId)));
    row = byId ?? null;
    label = row ? termsLabel(row) : vendor.terms;
  } else if (vendor.terms?.trim()) {
    row = await findTermsRef(ctx, vendor.terms);
    label = vendor.terms.trim().slice(0, 50);
  }
  const dueDate =
    input.dueDate ?? (row ? computeDueDate(row as TermsLike, input.date) : label ? dueDateFromTerms(input.date, label) : null);
  return { terms: label, termsId: row?.id ?? null, dueDate };
}

/**
 * Validate a bill input (vendor ownership, line shapes) and resolve each line to
 * { debit account, amount, qty, unitCost } using Money (no JS floats). Read-only.
 */
async function prepareBill(
  ctx: ServiceContext,
  input: CreateBillInput,
  opts: { keepLineAccountIds?: ReadonlySet<string>; existingTerms?: { terms: string | null; termsId: string | null } } = {},
): Promise<PreparedBill> {
  // --- Validate vendor belongs to this company ---
  const [vendorRow] = await ctx.db
    .select({
      id: vendors.id,
      name: vendors.displayName,
      terms: vendors.terms,
      termsId: vendors.termsId,
      currency: vendors.currency,
    })
    .from(vendors)
    .where(and(eq(vendors.id, input.vendorId), eq(vendors.companyId, ctx.companyId)));
  if (!vendorRow) throw notFound('Vendor');
  const vendor = { id: vendorRow.id, name: vendorRow.name };

  // --- Currency (vendor's currency by default) ---
  const fx = await resolveDocumentCurrency(ctx, {
    currency: input.currency,
    exchangeRate: input.exchangeRate,
    vendorCurrency: vendorRow.currency,
  });

  // --- Terms + due date (explicit due date wins; D5: the Terms list decides) ---
  const { terms, termsId, dueDate } = await billTermsFor(ctx, input, vendorRow, opts.existingTerms);

  // --- Validate lines ---
  if (!input.lines || input.lines.length === 0) {
    throw validation('A bill must have at least one line.');
  }

  // Class (bill and line) and billable customer:job must belong to this company.
  const refs: Array<[typeof classes | typeof customers | typeof jobs, Array<string | null | undefined>, string]> = [
    [classes, [input.classId, ...input.lines.map((l) => l.classId)], 'Class'],
    [customers, input.lines.map((l) => l.customerId), 'Customer'],
    [jobs, input.lines.map((l) => l.jobId), 'Job'],
  ];
  for (const [table, ids, label] of refs) {
    for (const id of new Set(ids.filter((v): v is string => !!v))) await assertRefInCompany(ctx, table, id, label);
  }

  // Pre-load referenced items (debit routing + inventory typing).
  const itemIds = [
    ...new Set(input.lines.filter((l) => l.itemId).map((l) => l.itemId as string)),
  ];
  const itemMap = new Map<
    string,
    {
      type: string;
      name: string;
      assetAccountId: string | null;
      expenseAccountId: string | null;
    }
  >();
  if (itemIds.length > 0) {
    const itemRows = await ctx.db
      .select({
        id: items.id,
        type: items.type,
        name: items.name,
        assetAccountId: items.assetAccountId,
        expenseAccountId: items.expenseAccountId,
      })
      .from(items)
      .where(and(eq(items.companyId, ctx.companyId), inArray(items.id, itemIds)));
    for (const r of itemRows) itemMap.set(r.id, r);
    for (const id of itemIds) {
      if (!itemMap.has(id)) throw notFound(`Item ${id}`);
    }
  }

  const resolvedLines: ResolvedLine[] = [];
  let total = Money.zero();

  // Lazily resolved 1300 fallback (only needed when an inventory item lacks assetAccountId).
  let defaultInventoryAcctId: string | null = null;

  for (const [i, line] of input.lines.entries()) {
    if (line.itemId) {
      const item = itemMap.get(line.itemId)!;
      const qty = Money.of(line.quantity ?? 0);
      if (qty.lessThanOrEqualTo(0)) {
        throw validation(`Line ${i + 1}: quantity must be greater than zero for item lines.`);
      }
      if (line.unitCost == null && line.amount == null) {
        throw validation(`Line ${i + 1}: provide a unit cost or an amount for item lines.`);
      }

      // amount = explicit amount, else qty * unitCost; unitCost = explicit, else amount / qty.
      const amount =
        line.amount != null
          ? Money.round2(line.amount)
          : Money.round2(qty.times(Money.of(line.unitCost!)));
      // A $0 item line is allowed (QB: items received at no charge — a no-charge line of a
      // purchase order): the units are stocked at $0 and the line posts nothing. The bill's total
      // must still be more than zero (below).
      if (amount.isNegative()) {
        throw validation(`Line ${i + 1}: amount cannot be negative.`);
      }
      const unitCost = purchaseUnitCost(qty, line.unitCost, amount);
      if (unitCost.isNegative() || (line.unitCost != null && Money.of(line.unitCost).isNegative())) {
        throw validation(`Line ${i + 1}: unit cost cannot be negative.`);
      }

      const isInventory = item.type === 'inventory';
      let accountId: string;
      if (isInventory) {
        // Dr Inventory Asset (item account or 1300 fallback) / Cr A/P.
        if (item.assetAccountId) {
          accountId = item.assetAccountId;
        } else {
          defaultInventoryAcctId ??= await accountIdByCode(ctx, '1300');
          accountId = defaultInventoryAcctId;
        }
      } else {
        const routed = line.accountId ?? item.expenseAccountId;
        if (!routed) {
          throw validation(
            `Line ${i + 1}: item "${item.name}" has no expense account — set one on the item or pass an accountId.`,
          );
        }
        accountId = routed;
      }

      resolvedLines.push({
        itemId: line.itemId,
        accountId,
        description: line.description ?? item.name,
        quantity: qty.toFixed(4),
        amount: toAmountString(amount),
        homeAmount: toAmountString(amount),
        unitCost: isInventory ? unitCost : null,
        isInventory,
        classId: line.classId ?? input.classId ?? null,
        customerId: line.customerId ?? null,
        jobId: line.jobId ?? null,
      });
      total = total.plus(amount);
    } else {
      if (!line.accountId) {
        throw validation(`Line ${i + 1}: select an account or an item.`);
      }
      const amt = Money.round2(line.amount ?? 0);
      // An explicit $0 account line (a no-charge line of a purchase order) is kept as a memo line
      // and posts nothing; a line with no amount at all is a mistake.
      if (amt.isNegative() || (amt.isZero() && (line.amount == null || String(line.amount).trim() === ''))) {
        throw validation(`Line ${i + 1}: amount must be greater than zero.`);
      }
      resolvedLines.push({
        itemId: null,
        accountId: line.accountId,
        description: line.description ?? null,
        quantity: line.quantity != null ? toAmountString(line.quantity) : '1.0000',
        amount: toAmountString(amt),
        homeAmount: toAmountString(amt),
        unitCost: null,
        isInventory: false,
        classId: line.classId ?? input.classId ?? null,
        customerId: line.customerId ?? null,
        jobId: line.jobId ?? null,
      });
      total = total.plus(amt);
    }
  }

  // A billable line's job must belong to its customer (a line with only a job takes its customer).
  await assertLineJobs(ctx, resolvedLines, { fill: true });

  if (!total.greaterThan(0)) {
    throw validation('The bill total must be more than zero.');
  }

  // An account line (no item) on Undeposited Funds or an inventory asset account moves a balance
  // that the Make Deposits list / inventory valuation never shows (QB lists inventory only through
  // items); the banking forms refuse both the same way. A saved bill keeps the lines it has.
  const accountLineIds = [
    ...new Set(resolvedLines.filter((l) => !l.itemId && !opts.keepLineAccountIds?.has(l.accountId)).map((l) => l.accountId)),
  ];
  if (accountLineIds.length > 0) {
    const rows = await ctx.db
      .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, accountLineIds)));
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    for (const [i, l] of resolvedLines.entries()) {
      if (l.itemId || opts.keepLineAccountIds?.has(l.accountId)) continue;
      const acct = byId.get(l.accountId);
      const reason = acct ? subledgerAccountReason(acct) : null;
      if (reason) throw validation(`Line ${i + 1}: ${reason}`);
    }
  }

  // review5 fx: no line on a bank / card account in a third currency (its amount would be invented).
  await assertLineAccountsInDocumentCurrency(ctx, resolvedLines.map((l) => l.accountId), fx.currency);
  // Home-currency amounts: one anchor (round2(total x rate)) penny-allocated across the lines,
  // so the entry balances exactly. Inventory cost is carried in home currency.
  const home = homeAmounts(
    resolvedLines.map((l) => l.amount),
    fx.rate,
  );
  if (fx.currency) {
    resolvedLines.forEach((l, i) => {
      if (Money.of(l.amount).greaterThan(0) && !home.lines[i].greaterThan(0)) {
        throw validation(`Line ${i + 1}: the amount is too small to convert to your home currency.`);
      }
      l.homeAmount = toAmountString(home.lines[i]);
      if (l.isInventory) l.unitCost = home.lines[i].dividedBy(Money.of(l.quantity));
    });
  }

  // Resolve A/P account up front (read-only; no need to hold a tx lock).
  const apAccountId = await resolveApAccount(ctx);
  const sameCurrencyLineAccounts = await sameCurrencyAccountIds(ctx, resolvedLines.map((l) => l.accountId), fx.currency);

  return {
    vendor,
    resolvedLines,
    totalStr: toAmountString(total),
    homeTotalStr: toAmountString(home.total),
    currency: fx.currency,
    rate: fx.rate,
    terms,
    termsId,
    dueDate,
    apAccountId,
    sameCurrencyLineAccounts,
  };
}

// ---------------------------------------------------------------------------
// Stock subledger helpers (the GL side lives on the bill's own journal entry)
// ---------------------------------------------------------------------------

/** One purchased inventory line for the stock subledger (unit cost in HOME currency). */
export interface PurchasedStockLine {
  itemId: string | null;
  isInventory: boolean;
  quantity: string | number;
  unitCost: ReturnType<typeof Money.zero> | null;
  /** The HOME amount the document posted for the line (default round2(quantity × unitCost)). */
  homeAmount?: string | ReturnType<typeof Money.zero> | null;
}

/**
 * Receive stock for purchased inventory item lines (same transaction as the document's posting).
 * Shared by bills and by checks / credit-card charges with an Items tab. The document's own
 * journal entry already debited the inventory asset account, so this step only moves the
 * quantity/cost subledger:
 *   FIFO-tracked items  -> new cost layer at the line's unit cost (layer sourceRef = `sourceRef`).
 *   average-cost items  -> weighted-average cost update.
 */
export async function receivePurchasedStock(
  tx: ServiceContext,
  sourceRef: string,
  date: Date,
  lines: PurchasedStockLine[],
  reason: string,
) {
  for (const line of lines) {
    if (!line.isInventory || !line.itemId || !line.unitCost) continue;

    // Reload inside the tx so multiple lines for the same item compound correctly.
    const [item] = await tx.db
      .select()
      .from(items)
      .where(and(eq(items.companyId, tx.companyId), eq(items.id, line.itemId)));
    if (!item) throw notFound(`Item ${line.itemId}`);

    const qty = Money.of(line.quantity);
    const currentQty = Money.of(item.quantityOnHand ?? '0');
    const newQty = currentQty.plus(qty);
    // The HOME amount the document debited to the inventory account for this line.
    const posted = line.homeAmount != null ? Money.of(line.homeAmount) : Money.round2(qty.times(line.unitCost));

    if (await isFifoTracked(tx, line.itemId)) {
      // Layer(s) worth exactly what the entry posted for the line, so the inventory GL == FIFO
      // valuation to the cent (fifo.ts insertLayersWorth: 1500 units for $50.00 cannot be one
      // 4dp-cost layer).
      await insertLayersWorth(tx, { itemId: line.itemId, date, qty, value: posted, sourceRef });
      await tx.db
        .update(items)
        .set({ quantityOnHand: newQty.toFixed(4), updatedAt: new Date() })
        .where(eq(items.id, line.itemId));
    } else {
      const currentAvg = Money.of(item.averageCost ?? '0');
      const newAvg = newQty.isZero()
        ? line.unitCost
        : currentQty.times(currentAvg).plus(qty.times(line.unitCost)).dividedBy(newQty);
      // The cents the 4dp average cannot represent stay on record and leave with the last unit.
      await tx.db
        .update(items)
        .set({
          quantityOnHand: newQty.toFixed(4),
          averageCost: newAvg.toFixed(4),
          ...valueRemainderAfter(item, currentQty, newQty, newAvg, posted),
          updatedAt: new Date(),
        })
        .where(eq(items.id, line.itemId));
    }

    await writeAudit(tx, {
      action: 'update',
      entityType: 'item',
      entityId: line.itemId,
      oldValues: {
        quantityOnHand: item.quantityOnHand,
        averageCost: item.averageCost,
      },
      newValues: {
        quantityOnHand: newQty.toFixed(4),
        unitCost: line.unitCost.toFixed(4),
        reason,
      },
    });
  }
}

/** A previously received line to pull back out (HOME-currency line amount). */
export interface ReceivedStockLine {
  itemId: string | null;
  quantity: string | number;
  homeAmount: string | number | Decimal;
}

/**
 * Reverse stock received by purchased item lines. The matching GL reversal must already have
 * happened via voidJournalEntry; this step pulls the quantity/cost back out of the subledger.
 * `docLabel` is used in the plain-language error ("this bill's", "this check's").
 */
export async function reversePurchasedStock(
  tx: ServiceContext,
  lines: ReceivedStockLine[],
  reason: string,
  docLabel = "this bill's",
  /**
   * inventory_layers.source_ref the document's receipt tagged its FIFO layers with (bill:<id>,
   * expense:<id>). Default: derived from the reason's trailing document id.
   */
  layerSourceRef?: string,
) {
  const ownRefs = layerSourceRef ? [layerSourceRef] : purchaseLayerRefs(reason);
  for (const line of lines) {
    if (!line.itemId) continue;
    const [item] = await tx.db
      .select()
      .from(items)
      .where(and(eq(items.companyId, tx.companyId), eq(items.id, line.itemId)));
    if (!item || item.type !== 'inventory') continue;

    const qty = Money.of(line.quantity);
    if (qty.lessThanOrEqualTo(0)) continue;
    const unitCost = Money.of(line.homeAmount).dividedBy(qty);

    const currentQty = Money.of(item.quantityOnHand ?? '0');
    if (currentQty.lessThan(qty)) {
      throw new ServiceError(
        'CONFLICT',
        `Cannot reverse ${docLabel} receipt: only ${currentQty.toFixed(4)} of "${item.name}" remain on hand (the received stock has already been consumed).`,
      );
    }
    const newQty = currentQty.minus(qty);

    const fifoTracked = await isFifoTracked(tx, line.itemId);
    // The document's own layers (tagged with its sourceRef when received): exactly what it added,
    // or a CONFLICT when its units were sold / revalued since (fifo.ts takeFromDocumentLayers).
    const own = fifoTracked
      ? await takeFromDocumentLayers(tx, {
          itemId: line.itemId,
          itemName: item.name,
          sourceRefs: ownRefs,
          qty,
          expectedValue: Money.of(line.homeAmount),
          unitCost,
          action: `reverse ${docLabel} receipt`,
        })
      : null;
    if (own) {
      await tx.db
        .update(items)
        .set({ quantityOnHand: newQty.toFixed(4), updatedAt: new Date() })
        .where(eq(items.id, line.itemId));
    } else if (fifoTracked) {
      // Older data (layers not tagged with their document): prefer layers at this document's unit
      // cost, newest first, then fall back to FIFO (oldest-first).
      const layers = await tx.db
        .select()
        .from(inventoryLayers)
        .where(
          and(
            eq(inventoryLayers.companyId, tx.companyId),
            eq(inventoryLayers.itemId, line.itemId),
          ),
        )
        .orderBy(asc(inventoryLayers.date), asc(inventoryLayers.createdAt));
      const available = layers.filter((l) => Money.of(l.quantityRemaining).greaterThan(0));
      const costKey = unitCost.toFixed(4);
      const ordered = [
        ...available.filter((l) => Money.of(l.unitCost).toFixed(4) === costKey).reverse(),
        ...available.filter((l) => Money.of(l.unitCost).toFixed(4) !== costKey),
      ];

      let remaining = qty;
      for (const layer of ordered) {
        if (remaining.lessThanOrEqualTo(0)) break;
        const layerQty = Money.of(layer.quantityRemaining);
        const take = remaining.lessThanOrEqualTo(layerQty) ? remaining : layerQty;
        await tx.db
          .update(inventoryLayers)
          .set({ quantityRemaining: layerQty.minus(take).toFixed(4) })
          .where(eq(inventoryLayers.id, layer.id));
        remaining = remaining.minus(take);
      }
      if (remaining.greaterThan(0)) {
        throw new ServiceError(
          'CONFLICT',
          `Cannot reverse ${docLabel} receipt: FIFO layers for "${item.name}" no longer hold the received quantity.`,
        );
      }
      await tx.db
        .update(items)
        .set({ quantityOnHand: newQty.toFixed(4), updatedAt: new Date() })
        .where(eq(items.id, line.itemId));
    } else {
      // Reverse the weighted-average receipt: back the line's value out of the pool.
      const currentAvg = Money.of(item.averageCost ?? '0');
      const remainingValue = currentQty.times(currentAvg).minus(qty.times(unitCost));
      // The voided entry takes the line's full amount off the inventory account. When the stock
      // left is worth less than that (written down, or sold at a lower average since), the GL
      // would go below the item's value — refuse rather than clamp the average and split them.
      if (remainingValue.lessThan(layerRoundingTolerance(currentQty).negated())) {
        throw new ServiceError(
          'CONFLICT',
          `Cannot reverse ${docLabel} receipt: the "${item.name}" on hand are valued at ${toAmountString(Money.round2(currentQty.times(currentAvg)))}, less than the ${toAmountString(line.homeAmount)} it added (their cost was written down or the units sold since). Reverse the value adjustment or those sales first.`,
        );
      }
      const newAvg = newQty.isZero()
        ? Money.zero()
        : remainingValue.lessThan(0)
          ? Money.zero()
          : remainingValue.dividedBy(newQty);
      await tx.db
        .update(items)
        .set({
          quantityOnHand: newQty.toFixed(4),
          averageCost: newAvg.toFixed(4),
          // The reversal took the line's home amount off the GL.
          ...valueRemainderAfter(item, currentQty, newQty, newAvg, Money.of(line.homeAmount).negated()),
          updatedAt: new Date(),
        })
        .where(eq(items.id, line.itemId));
    }

    await writeAudit(tx, {
      action: 'update',
      entityType: 'item',
      entityId: line.itemId,
      oldValues: {
        quantityOnHand: item.quantityOnHand,
        averageCost: item.averageCost,
      },
      newValues: {
        quantityOnHand: newQty.toFixed(4),
        reason,
      },
    });
  }
}

/** Receive stock for a bill's resolved inventory lines. */
async function receiveResolvedStock(
  tx: ServiceContext,
  billId: string,
  date: Date,
  resolvedLines: ResolvedLine[],
  reason: string,
) {
  await receivePurchasedStock(tx, `bill:${billId}`, date, resolvedLines, `${reason}:${billId}`);
}

/**
 * Reverse any stock received via the bill's inventory item lines (as currently saved in
 * bill_lines), at the HOME-currency cost they were received at.
 */
async function reverseReceivedStock(tx: ServiceContext, billId: string, reason: string) {
  const [bill] = await tx.db
    .select({ exchangeRate: bills.exchangeRate, currency: bills.currency })
    .from(bills)
    .where(eq(bills.id, billId));
  const lines = await tx.db
    .select()
    .from(billLines)
    .where(eq(billLines.billId, billId))
    .orderBy(asc(billLines.lineOrder));
  const home = homeAmounts(
    lines.map((l) => l.amount),
    bill?.currency ? (bill.exchangeRate ?? 1) : 1,
  );
  await reversePurchasedStock(
    tx,
    lines.map((l, i) => ({ itemId: l.itemId, quantity: l.quantity, homeAmount: home.lines[i] })),
    `${reason}:${billId}`,
  );
}

/** Advanced Inventory lines (site/bin/serial/lot) for a bill — lineOrder = input index. */
function billInventoryLines(input: CreateBillInput, prep: PreparedBill): DocumentInventoryLine[] {
  return prep.resolvedLines.map((line, idx) => {
    const src = input.lines[idx];
    return {
      lineOrder: idx,
      itemId: line.isInventory ? line.itemId : null,
      quantity: line.quantity,
      siteId: src?.siteId,
      binId: src?.binId,
      serialNumbers: src?.serialNumbers,
      lotNumber: src?.lotNumber,
      lotExpiration: src?.lotExpiration,
    };
  });
}

/** Build the GL posting lines for a prepared bill: Dr per line, Cr A/P total. */
/**
 * A bill's journal-entry description (the register's Payee / Description column, GL reports):
 * "Bill #1042 — Office Supply Co", or "Bill — Office Supply Co" without a bill number — never the
 * bill's internal id.
 */
export function billEntryDescription(billNumber: string | null | undefined, vendorName: string): string {
  const num = billNumber?.trim();
  return `Bill${num ? ` #${num}` : ''} — ${vendorName}`;
}

function buildPostingLines(prep: PreparedBill, billNumber: string | null, billId: string) {
  return [
    // Debit lines (one per bill line; a $0 no-charge line posts nothing)
    ...prep.resolvedLines
      .filter((line) => Money.of(line.homeAmount).greaterThan(0))
      .map((line) => ({
        accountId: line.accountId,
        debit: line.homeAmount,
        memo: line.description,
        classId: line.classId,
        // review5 fx: a CAD bill's line on the CAD card moves the card by the CAD amount typed.
        ...(prep.sameCurrencyLineAccounts.has(line.accountId) ? { foreignAmount: line.amount } : {}),
      })),
    // Credit line — Accounts Payable (home currency)
    {
      accountId: prep.apAccountId,
      credit: prep.homeTotalStr,
      memo: billEntryDescription(billNumber, prep.vendor.name),
      controlLine: true,
    },
  ];
}

// ---------------------------------------------------------------------------
// createBill
// ---------------------------------------------------------------------------

export async function createBill(ctx: ServiceContext, input: CreateBillInput) {
  const prep = await prepareBill(ctx, input);
  const { resolvedLines, totalStr } = prep;

  return inTransaction(ctx, async (tx) => {
    // Duplicate vendor-reference check INSIDE the transaction: PGlite serializes transactions, so
    // a double-clicked Save (or two users entering the same bill) sees the first bill instead of
    // both passing the check and saving the bill twice.
    await assertBillNumberAvailable(tx, input);
    // --- Insert the bill header ---
    const [bill] = await tx.db
      .insert(bills)
      .values({
        companyId: tx.companyId,
        vendorId: input.vendorId,
        billNumber: input.billNumber ?? null,
        date: input.date,
        dueDate: prep.dueDate,
        terms: prep.terms,
        termsId: prep.termsId,
        memo: input.memo ?? null,
        status: 'open',
        classId: input.classId ?? null,
        currency: prep.currency,
        exchangeRate: prep.currency ? prep.rate.toFixed(8) : null,
        total: totalStr,
        amountPaid: '0.00',
        amountCredited: '0.00',
        balanceDue: totalStr,
      })
      .returning();

    // --- Insert bill lines ---
    await tx.db.insert(billLines).values(
      resolvedLines.map((line, idx) => ({
        billId: bill.id,
        accountId: line.accountId,
        itemId: line.itemId,
        description: line.description,
        quantity: line.quantity,
        amount: line.amount,
        classId: line.classId,
        customerId: line.customerId,
        jobId: line.jobId,
        lineOrder: idx,
      })),
    );

    // --- Post to the GL ---
    const entry = await postJournalEntry(tx, {
      date: input.date,
      description: billEntryDescription(input.billNumber, prep.vendor.name),
      reference: input.billNumber ?? null,
      sourceRef: `bill:${bill.id}`,
      lines: buildPostingLines(prep, input.billNumber ?? null, bill.id),
    });

    // --- Store the journal entry reference on the bill ---
    const [updated] = await tx.db
      .update(bills)
      .set({ postedEntryId: entry.id, updatedAt: new Date() })
      .where(eq(bills.id, bill.id))
      .returning();

    // --- Receive stock for inventory item lines (same transaction) ---
    await receiveResolvedStock(tx, bill.id, input.date, resolvedLines, 'bill_receipt');
    await postDocumentInventory(tx, {
      sourceType: 'bill',
      sourceId: bill.id,
      date: input.date,
      direction: 'in',
      lines: billInventoryLines(input, prep),
      memo: `Bill ${input.billNumber ?? ''}`.trim(),
    });

    await writeAudit(tx, {
      action: 'create',
      entityType: 'bill',
      entityId: bill.id,
      newValues: { ...updated, linesCount: input.lines.length, total: totalStr },
    });

    return updated;
  });
}

// ---------------------------------------------------------------------------
// updateBill
// ---------------------------------------------------------------------------

/**
 * Edit a saved bill in place (mirror of updateInvoice).
 *
 * Allowed only while NO payments and NO vendor credits have been applied
 * (amountPaid == 0 && amountCredited == 0) and both accounting periods are
 * open — voidJournalEntry enforces the OLD entry's date, postJournalEntry
 * enforces the NEW date.
 *
 * All inside ONE transaction:
 *   1. Void the existing journal entry.
 *   2. Reverse stock received from inventory item lines.
 *   3. Replace the bill lines and update the header in place (createdAt kept).
 *   4. Re-post the GL entry and re-receive stock from the new lines.
 *   5. Audit trail records old and new values.
 */
/** A bill written by the Loan Manager "Set up payment" (its split must stay in step with the loan). */
async function assertNotLoanBill(ctx: ServiceContext, billId: string) {
  const [link] = await ctx.db
    .select({ id: loanPayments.id })
    .from(loanPayments)
    .where(and(eq(loanPayments.companyId, ctx.companyId), eq(loanPayments.billId, billId)))
    .limit(1);
  if (link) {
    throw new ServiceError(
      'CONFLICT',
      'This bill is a Loan Manager payment. To change it, void it and set up the loan payment again.',
    );
  }
}

/** Inventory detail of a line as the comparison key (null/undefined/empty treated alike). */
function detailKey(d: Partial<InventoryLineDetail> | null | undefined): string {
  const serials = [...(d?.serialNumbers ?? [])].map((s) => String(s).trim()).filter(Boolean).sort();
  const exp = d?.lotExpiration ? new Date(d.lotExpiration).toISOString().slice(0, 10) : '';
  return [d?.siteId ?? '', d?.binId ?? '', serials.join(','), (d?.lotNumber ?? '').trim(), exp].join('|');
}

/**
 * QB lets you fix the memo, the vendor's reference number, the terms / due date, a line's
 * description or its billable Customer:Job on ANY saved bill: paid, credited, received against
 * item receipts, or whose items were sold since. Such an edit changes nothing in the ledger, so the
 * posted entry, the stock and every application stay as they are. True when `input` is that kind
 * of edit of `bill`: same vendor, date, currency / rate, and the same lines (account, item,
 * quantity, amount, class, inventory site / bin / serials / lot) posting the same entry.
 */
async function isLedgerNeutralBillEdit(
  ctx: ServiceContext,
  bill: typeof bills.$inferSelect,
  input: CreateBillInput,
  prep: PreparedBill,
): Promise<boolean> {
  if (!bill.postedEntryId || bill.vendorId !== input.vendorId) return false;
  if (new Date(bill.date).toISOString().slice(0, 10) !== new Date(input.date).toISOString().slice(0, 10)) return false;
  if ((bill.currency ?? null) !== (prep.currency ?? null)) return false;
  if (prep.currency && !Money.of(bill.exchangeRate ?? 0).equals(prep.rate)) return false;
  const oldLines = await ctx.db
    .select()
    .from(billLines)
    .where(eq(billLines.billId, bill.id))
    .orderBy(asc(billLines.lineOrder));
  if (oldLines.length !== prep.resolvedLines.length) return false;
  const details = await loadDocumentInventoryDetails(ctx, 'bill', bill.id);
  for (const [i, n] of prep.resolvedLines.entries()) {
    const o = oldLines[i];
    if (
      o.accountId !== n.accountId ||
      (o.itemId ?? null) !== (n.itemId ?? null) ||
      !Money.eq(o.quantity ?? 0, n.quantity) ||
      !Money.eq(o.amount, n.amount) ||
      (o.classId ?? null) !== (n.classId ?? null)
    ) {
      return false;
    }
    if (n.isInventory) {
      const src = input.lines[i] ?? {};
      const given =
        src.siteId !== undefined ||
        src.binId !== undefined ||
        src.serialNumbers !== undefined ||
        src.lotNumber !== undefined ||
        src.lotExpiration !== undefined;
      // Details not sent keep the saved ones; sent ones must match them.
      if (given && detailKey(src) !== detailKey(details.get(o.lineOrder))) return false;
    }
  }
  // The entry itself must be the one this bill would post (a bill entered against item receipts
  // posts aggregated accrual / variance lines and is never ledger-neutral here).
  const [entry] = await ctx.db
    .select({ id: journalEntries.id, status: journalEntries.status })
    .from(journalEntries)
    .where(and(eq(journalEntries.id, bill.postedEntryId), eq(journalEntries.companyId, ctx.companyId)));
  if (!entry || entry.status !== 'posted') return false;
  const posted = await ctx.db
    .select()
    .from(journalEntryLines)
    .where(eq(journalEntryLines.journalEntryId, entry.id));
  return sameLedgerLines(
    posted.map((l) => ({
      accountId: l.accountId,
      debit: l.debit,
      credit: l.credit,
      classId: l.classId,
      entityType: (l.entityType ?? null) as never,
      entityId: l.entityId ?? null,
    })),
    buildPostingLines(prep, input.billNumber ?? null, bill.id),
  );
}

/**
 * The Enter Bills form shows no quantity on an expense (account) line and re-sends it as
 * { accountId, description, amount }, which prepareBill defaults to quantity 1. A saved account
 * line keeps its own quantity unless one is sent: a P.O. account line billed for 3 hours stayed
 * "3" on the bill, but any re-save (a date fix, even no change) turned it into 1, so the P.O.'s
 * billed quantity dropped from 3 to 1 and the same hours could be billed again; and the re-save
 * was never ledger-neutral (quantity 3 != 1). Lines map by position (as the edit does).
 */
function keepSavedAccountLineQuantities(
  input: CreateBillInput,
  prep: PreparedBill,
  saved: ReadonlyArray<{ lineOrder: number; itemId: string | null; quantity: string | null }>,
): void {
  const byOrder = new Map(saved.map((l) => [l.lineOrder, l] as const));
  prep.resolvedLines.forEach((n, i) => {
    const src = input.lines[i];
    if (!src || n.itemId || src.quantity != null) return;
    const o = byOrder.get(i);
    if (!o || o.itemId || o.quantity == null) return;
    n.quantity = Money.of(o.quantity).toFixed(4);
  });
}

/** What a header-only bill edit writes: terms / due date and each line's text and Customer:Job. */
type BillHeaderEdit = Pick<PreparedBill, 'terms' | 'termsId' | 'dueDate'> & {
  resolvedLines: Array<Pick<ResolvedLine, 'description' | 'customerId' | 'jobId'>>;
  /** The posting the bill would make (its line memos are copied onto the kept entry); null = skip. */
  postingLines: PostingLine[] | null;
};

/**
 * L20 — a header-only edit of a bill whose lines prepareBill refuses although they are the bill's
 * own: a bill for received items carries the signed price-variance lines Enter Bill for Received
 * Items posted (a vendor billing below the receipt cost gives a negative line). Such a bill can't
 * take the full edit (it is tied to its receipts), so fixing its memo or vendor reference number
 * used to mean voiding it. When the vendor, date, currency and every line's account / item /
 * quantity / amount / class are exactly the saved ones, the edit only touches the header and the
 * line text. Returns null otherwise (the full edit then gives its own message).
 */
async function receiptBillHeaderEdit(
  ctx: ServiceContext,
  bill: typeof bills.$inferSelect,
  input: CreateBillInput,
  saved: ReadonlyArray<typeof billLines.$inferSelect>,
): Promise<BillHeaderEdit | null> {
  if (bill.vendorId !== input.vendorId || !bill.postedEntryId) return null;
  if (new Date(bill.date).toISOString().slice(0, 10) !== new Date(input.date).toISOString().slice(0, 10)) return null;
  const inputCurrency = input.currency === undefined ? (bill.currency ?? null) : (input.currency?.trim().toUpperCase() || null);
  if ((bill.currency ?? null) !== inputCurrency) return null;
  if (
    bill.currency &&
    input.exchangeRate != null &&
    String(input.exchangeRate).trim() !== '' &&
    !Money.of(bill.exchangeRate ?? 0).equals(Money.of(input.exchangeRate))
  ) {
    return null;
  }
  if (!input.lines || input.lines.length !== saved.length) return null;
  const ordered = [...saved].sort((a, b) => a.lineOrder - b.lineOrder);
  for (const [i, l] of input.lines.entries()) {
    const o = ordered[i];
    let amount: Decimal;
    try {
      amount =
        l.amount != null && String(l.amount).trim() !== ''
          ? Money.round2(l.amount)
          : l.itemId
            ? Money.round2(Money.of(l.quantity ?? 0).times(Money.of(l.unitCost ?? 0)))
            : Money.zero();
    } catch {
      return null;
    }
    if ((l.itemId ?? null) !== (o.itemId ?? null)) return null;
    if (!l.itemId && (l.accountId ?? null) !== o.accountId) return null;
    if (l.itemId && l.accountId && l.accountId !== o.accountId) return null;
    if (l.itemId && !Money.of(l.quantity ?? 0).equals(Money.of(o.quantity))) return null;
    if (!amount.equals(Money.of(o.amount))) return null;
    if ((l.classId ?? input.classId ?? null) !== (o.classId ?? null)) return null;
  }
  // The changed header / line fields still have to be valid.
  for (const l of input.lines) {
    if (l.customerId) await assertRefInCompany(ctx, customers, l.customerId, 'Customer');
    if (l.jobId) await assertRefInCompany(ctx, jobs, l.jobId, 'Job');
  }
  if (input.classId) await assertRefInCompany(ctx, classes, input.classId, 'Class');
  const [vendorRow] = await ctx.db
    .select({ terms: vendors.terms, termsId: vendors.termsId })
    .from(vendors)
    .where(and(eq(vendors.id, input.vendorId), eq(vendors.companyId, ctx.companyId)));
  if (!vendorRow) throw notFound('Vendor');
  const t = await billTermsFor(ctx, input, vendorRow, bill);
  return {
    ...t,
    resolvedLines: input.lines.map((l, i) => ({
      description: l.description ?? ordered[i].description ?? null,
      customerId: l.customerId ?? null,
      jobId: l.jobId ?? null,
    })),
    // Its entry posts the receipts' accrual / variance lines, not one line per bill line.
    postingLines: null,
  };
}

/** Ledger-neutral bill edit (see isLedgerNeutralBillEdit): header and line text only. */
async function updateBillHeaderInTx(tx: ServiceContext, id: string, input: CreateBillInput, prep: BillHeaderEdit) {
  const [bill] = await tx.db
    .select()
    .from(bills)
    .where(and(eq(bills.id, id), eq(bills.companyId, tx.companyId)));
  if (!bill) throw notFound('Bill');
  if (bill.status === 'void') throw new ServiceError('CONFLICT', 'Cannot edit a voided bill.');
  // Closing date: even a memo change to a closed-period bill needs the password (QB), and is
  // recorded on the Closing Date Exception report.
  await assertClosedPeriodEdit(tx, { entryId: bill.postedEntryId, what: 'bill', date: bill.date });
  await assertBillNumberAvailable(tx, input, id);
  const oldLines = await tx.db
    .select()
    .from(billLines)
    .where(eq(billLines.billId, id))
    .orderBy(asc(billLines.lineOrder));
  const [updated] = await tx.db
    .update(bills)
    .set({
      billNumber: input.billNumber ?? null,
      dueDate: prep.dueDate,
      terms: prep.terms,
      termsId: prep.termsId,
      memo: input.memo ?? null,
      classId: input.classId ?? null,
      updatedAt: new Date(),
    })
    .where(eq(bills.id, id))
    .returning();
  for (const [i, o] of oldLines.entries()) {
    const n = prep.resolvedLines[i];
    await tx.db
      .update(billLines)
      .set({
        description: n.description,
        // A line already billed to a customer keeps the Customer:Job it was billed to.
        customerId: o.billedInvoiceId ? o.customerId : n.customerId,
        jobId: o.billedInvoiceId ? o.jobId : n.jobId,
      })
      .where(eq(billLines.id, o.id));
  }
  const [vendor] = await tx.db.select({ name: vendors.displayName }).from(vendors).where(eq(vendors.id, bill.vendorId));
  await retitleEntry(tx, bill.postedEntryId, {
    description: billEntryDescription(input.billNumber, vendor?.name ?? ''),
    reference: input.billNumber ?? null,
  });
  // The kept entry's line memos follow the edited descriptions (register / report Memo column).
  if (prep.postingLines) await syncLineMemos(tx, bill.postedEntryId, prep.postingLines);
  await writeAudit(tx, {
    action: 'update',
    entityType: 'bill',
    entityId: id,
    oldValues: {
      billNumber: bill.billNumber,
      dueDate: bill.dueDate,
      terms: bill.terms,
      memo: bill.memo,
      classId: bill.classId,
      lines: oldLines.map((l) => ({ description: l.description, customerId: l.customerId, jobId: l.jobId })),
    },
    newValues: {
      billNumber: input.billNumber ?? null,
      dueDate: prep.dueDate,
      terms: prep.terms,
      memo: input.memo ?? null,
      classId: input.classId ?? null,
      ledger: 'unchanged',
      postedEntryId: bill.postedEntryId,
      lines: prep.resolvedLines.map((l) => ({ description: l.description, customerId: l.customerId, jobId: l.jobId })),
    },
  });
  return updated;
}

export async function updateBill(ctx: ServiceContext, id: string, input: CreateBillInput) {
  // Pre-check outside the transaction for a fast, friendly error.
  const [existing] = await ctx.db
    .select()
    .from(bills)
    .where(and(eq(bills.id, id), eq(bills.companyId, ctx.companyId)));
  if (!existing) throw notFound('Bill');
  // A foreign bill edited without a rate (same vendor, so same currency) keeps its booked rate,
  // not today's list rate.
  if (existing.currency && existing.vendorId === input.vendorId && (input.exchangeRate == null || String(input.exchangeRate).trim() === '')) {
    input = { ...input, exchangeRate: existing.exchangeRate };
  }
  if (existing.status === 'void') {
    throw new ServiceError('CONFLICT', 'Cannot edit a voided bill.');
  }
  await assertNotCondensed(ctx, existing.date, existing.postedEntryId, 'bill', 'edit');
  // Loan Manager bills stay locked to the loan schedule (void and set the payment up again), and a
  // bill with landed cost allocated from it stays locked until the allocation is voided.
  await assertNotLoanBill(ctx, id);
  await assertNoActiveLandedCost(ctx, { billId: id });
  // A memo / number / terms / description edit never touches the ledger: allowed on any bill
  // (paid, credited, received, items sold since), and re-saving an unchanged bill is a no-op for
  // the books instead of a void + repost (which a sold-out stock line refused).
  // The bill's own line accounts may stay on it (the Undeposited Funds / inventory asset rule in
  // prepareBill applies to lines added now).
  const savedLines = await ctx.db.select().from(billLines).where(eq(billLines.billId, id));
  const keepLineAccountIds = new Set(savedLines.map((l) => l.accountId));
  {
    // An input the full edit would refuse anyway falls through to it, so its own checks give the
    // usual message.
    const neutralPrep = await prepareBill(ctx, input, { keepLineAccountIds, existingTerms: existing }).catch(() => null);
    if (neutralPrep) keepSavedAccountLineQuantities(input, neutralPrep, savedLines);
    if (neutralPrep && (await isLedgerNeutralBillEdit(ctx, existing, input, neutralPrep))) {
      return inTransaction(ctx, async (tx) => {
        const [cur] = await tx.db.select().from(bills).where(and(eq(bills.id, id), eq(bills.companyId, tx.companyId)));
        if (!cur) throw notFound('Bill');
        // Re-check inside the transaction (a concurrent edit may have changed the ledger side).
        if (!(await isLedgerNeutralBillEdit(tx, cur, input, neutralPrep))) {
          throw new ServiceError('CONFLICT', 'This bill was changed by someone else while you edited it. Reload it and try again.');
        }
        return updateBillHeaderInTx(tx, id, input, {
          ...neutralPrep,
          postingLines: buildPostingLines(neutralPrep, input.billNumber ?? null, id),
        });
      });
    }
    // A bill for received items (negative price-variance lines prepareBill refuses): the header
    // and line text can still be fixed without voiding it.
    if (!neutralPrep && (await billHasReceiptLinks(ctx, id))) {
      const headerEdit = await receiptBillHeaderEdit(ctx, existing, input, savedLines);
      if (headerEdit) {
        return inTransaction(ctx, async (tx) => {
          const [cur] = await tx.db.select().from(bills).where(and(eq(bills.id, id), eq(bills.companyId, tx.companyId)));
          if (!cur) throw notFound('Bill');
          const nowLines = await tx.db.select().from(billLines).where(eq(billLines.billId, id));
          if (!(await receiptBillHeaderEdit(tx, cur, input, nowLines))) {
            throw new ServiceError('CONFLICT', 'This bill was changed by someone else while you edited it. Reload it and try again.');
          }
          return updateBillHeaderInTx(tx, id, input, headerEdit);
        });
      }
    }
  }
  if (existing.amountPaid && Money.gt(existing.amountPaid, 0)) {
    throw new ServiceError(
      'CONFLICT',
      'Cannot edit a bill that has payments applied. Unapply payments first.',
    );
  }
  if (existing.amountCredited && Money.gt(existing.amountCredited, 0)) {
    throw new ServiceError(
      'CONFLICT',
      'Cannot edit a bill that has vendor credits applied. Unapply vendor credits first.',
    );
  }
  await assertNotLoanBill(ctx, id);
  // p1 fx: never move a bill after the dated vendor-credit steps recorded against it.
  await assertRedateAfterVendorCreditSteps(ctx, { billId: id }, input.date);
  if (await billHasReceiptLinks(ctx, id)) {
    throw new ServiceError(
      'CONFLICT',
      'This bill was entered against item receipts. Void it and enter the bill for the received items again.',
    );
  }

  // Validate + resolve the new document (read-only).
  const prep = await prepareBill(ctx, input, { keepLineAccountIds, existingTerms: existing });

  return inTransaction(ctx, async (tx) => {
    // Duplicate vendor-reference check in the same transaction as the save (see createBill).
    await assertBillNumberAvailable(tx, input, id);
    // Re-load inside the transaction to close the read-then-write race.
    const [bill] = await tx.db
      .select()
      .from(bills)
      .where(and(eq(bills.id, id), eq(bills.companyId, tx.companyId)));
    if (!bill) throw notFound('Bill');
    if (bill.status === 'void') {
      throw new ServiceError('CONFLICT', 'Cannot edit a voided bill.');
    }
    await assertNotCondensed(tx, bill.date, bill.postedEntryId, 'bill', 'edit');
    if (bill.amountPaid && Money.gt(bill.amountPaid, 0)) {
      throw new ServiceError(
        'CONFLICT',
        'Cannot edit a bill that has payments applied. Unapply payments first.',
      );
    }
    if (bill.amountCredited && Money.gt(bill.amountCredited, 0)) {
      throw new ServiceError(
        'CONFLICT',
        'Cannot edit a bill that has vendor credits applied. Unapply vendor credits first.',
      );
    }

    // Landed cost allocated from this bill's charge lines must be voided first.
    await assertNoActiveLandedCost(tx, { billId: id });

    // Snapshot old lines for the audit trail BEFORE replacing them.
    const oldLines = await tx.db
      .select()
      .from(billLines)
      .where(eq(billLines.billId, id))
      .orderBy(asc(billLines.lineOrder));
    // An account line sent without a quantity keeps the saved one (the P.O. sync below and the
    // billed-line match compare quantities).
    keepSavedAccountLineQuantities(input, prep, oldLines);

    // Billable lines already pulled onto a customer invoice keep that link (so they are not
    // offered for billing again) when the edit leaves them financially unchanged; changing one
    // is refused, as for checks/expenses (expenses.ts).
    const billedLinkByNewIdx = new Map<number, string>();
    // The re-inserted line keeps the billed line's id: the invoice line that bills it names it
    // (invoice_lines.billable_source), so removing the cost from the invoice later still finds and
    // releases it. A new id left the invoice pointing at a deleted line, and the cost stayed billed.
    const billedIdByNewIdx = new Map<number, string>();
    const billedOld = oldLines.filter((l) => l.billedInvoiceId);
    if (billedOld.length) {
      const sameCurrency = (prep.currency ?? null) === (bill.currency ?? null);
      for (const o of billedOld) {
        const idx = prep.resolvedLines.findIndex(
          (n, i) =>
            !billedLinkByNewIdx.has(i) &&
            n.accountId === o.accountId &&
            (n.itemId ?? null) === (o.itemId ?? null) &&
            Money.eq(n.amount, o.amount) &&
            Money.eq(n.quantity, o.quantity) &&
            (n.customerId ?? null) === (o.customerId ?? null) &&
            (n.jobId ?? null) === (o.jobId ?? null),
        );
        if (!sameCurrency || idx === -1) {
          throw new ServiceError(
            'CONFLICT',
            'A line of this bill was already billed to a customer on an invoice. Remove it from that invoice before changing its amount, account, item, quantity, customer or job.',
          );
        }
        billedLinkByNewIdx.set(idx, o.billedInvoiceId!);
        billedIdByNewIdx.set(idx, o.id);
      }
    }

    // A bill made from a purchase order: the PO's billed quantities follow the edited lines (and
    // its PO-linked lines must stay on the bill). Imported lazily: purchaseOrders.ts imports this
    // module (createBill).
    const { syncPoBillingForBillEdit } = await import('./purchaseOrders');
    await syncPoBillingForBillEdit(tx, {
      billId: id,
      vendorChanged: bill.vendorId !== input.vendorId,
      oldLines,
      newLines: prep.resolvedLines,
    });

    // 1) Void the original journal entry (assertPeriodOpen runs on its date).
    if (bill.postedEntryId) {
      await voidJournalEntry(tx, bill.postedEntryId);
    } else {
      await assertClosedPeriodEdit(tx, { entryId: null, what: 'bill', date: bill.date });
    }

    // 2) Reverse stock received from the OLD item lines (reads old lines — must
    //    precede the delete).
    await reverseReceivedStock(tx, id, 'bill_edit');
    await reverseDocumentInventory(tx, 'bill', id);

    // 3) Replace lines.
    await tx.db.delete(billLines).where(eq(billLines.billId, id));
    await tx.db.insert(billLines).values(
      prep.resolvedLines.map((line, idx) => ({
        ...(billedIdByNewIdx.has(idx) ? { id: billedIdByNewIdx.get(idx)! } : {}),
        billId: id,
        accountId: line.accountId,
        itemId: line.itemId,
        description: line.description,
        quantity: line.quantity,
        amount: line.amount,
        classId: line.classId,
        customerId: line.customerId,
        jobId: line.jobId,
        billedInvoiceId: billedLinkByNewIdx.get(idx) ?? null,
        lineOrder: idx,
      })),
    );

    // 4) Re-post the GL entry (assertPeriodOpen runs on the new date) and
    //    update the header in place — createdAt is intentionally NOT touched.
    const entry = await postJournalEntry(tx, {
      date: input.date,
      description: billEntryDescription(input.billNumber, prep.vendor.name),
      reference: input.billNumber ?? null,
      sourceRef: `bill:${id}`,
      lines: buildPostingLines(prep, input.billNumber ?? null, id),
    });

    const [updated] = await tx.db
      .update(bills)
      .set({
        vendorId: input.vendorId,
        billNumber: input.billNumber ?? null,
        date: input.date,
        dueDate: prep.dueDate,
        terms: prep.terms,
        termsId: prep.termsId,
        memo: input.memo ?? null,
        classId: input.classId ?? null,
        currency: prep.currency,
        exchangeRate: prep.currency ? prep.rate.toFixed(8) : null,
        status: 'open',
        total: prep.totalStr,
        amountPaid: '0.00',
        amountCredited: '0.00',
        balanceDue: prep.totalStr,
        postedEntryId: entry.id,
        updatedAt: new Date(),
      })
      .where(eq(bills.id, id))
      .returning();

    // 5) Re-receive stock for the NEW inventory item lines.
    await receiveResolvedStock(tx, id, input.date, prep.resolvedLines, 'bill_edit_receipt');
    await postDocumentInventory(tx, {
      sourceType: 'bill',
      sourceId: id,
      date: input.date,
      direction: 'in',
      lines: billInventoryLines(input, prep),
      memo: `Bill ${input.billNumber ?? ''}`.trim(),
      carryForward: true,
    });

    // 6) Audit trail with old + new values.
    await writeAudit(tx, {
      action: 'update',
      entityType: 'bill',
      entityId: id,
      oldValues: {
        vendorId: bill.vendorId,
        billNumber: bill.billNumber,
        date: bill.date,
        dueDate: bill.dueDate,
        memo: bill.memo,
        total: bill.total,
        postedEntryId: bill.postedEntryId,
        lines: oldLines.map((l) => ({
          accountId: l.accountId,
          itemId: l.itemId,
          description: l.description,
          quantity: l.quantity,
          amount: l.amount,
        })),
      },
      newValues: {
        vendorId: input.vendorId,
        billNumber: input.billNumber ?? null,
        date: input.date,
        dueDate: prep.dueDate,
        memo: input.memo ?? null,
        total: prep.totalStr,
        postedEntryId: entry.id,
        lines: prep.resolvedLines.map((l) => ({
          accountId: l.accountId,
          itemId: l.itemId,
          description: l.description,
          quantity: l.quantity,
          amount: l.amount,
        })),
      },
    });

    return updated;
  });
}

// ---------------------------------------------------------------------------
// listBills
// ---------------------------------------------------------------------------

export async function listBills(
  ctx: ServiceContext,
  opts?: { vendorId?: string; status?: string },
) {
  const conditions = [eq(bills.companyId, ctx.companyId)];
  if (opts?.vendorId) conditions.push(eq(bills.vendorId, opts.vendorId));
  if (opts?.status) conditions.push(eq(bills.status, opts.status as never));

  return ctx.db
    .select()
    .from(bills)
    .where(and(...conditions))
    .orderBy(desc(bills.date), asc(bills.createdAt));
}

// ---------------------------------------------------------------------------
// listBillsToPay — Pay Bills screen (due-date + discount filters, D5)
// ---------------------------------------------------------------------------

export interface BillToPay {
  id: string;
  vendorId: string;
  vendorName: string | null;
  billNumber: string | null;
  date: Date;
  dueDate: Date | null;
  terms: string | null;
  total: string;
  amountPaid: string;
  amountCredited: string;
  balanceDue: string;
  status: string;
  currency: string | null;
  exchangeRate: string | null;
  /** Last day of the early-payment discount window (null when the terms have none). */
  discountDate: Date | null;
  discountPercent: number;
  /** Suggested discount on the open balance when paid on `asOf` ('0.00' when none). */
  suggestedDiscount: string;
  discountAvailable: boolean;
  overdue: boolean;
}

/** Pay Bills discount from a Terms list entry (same shape as billTerms.discountFor). */
function listDiscount(row: TermsRow, bill: { date: Date; balanceDue: string | number }, asOf: Date): DiscountInfo {
  const r = computeDiscount(row as TermsLike, bill.date, asOf, bill.balanceDue);
  if (!r.discountDate) {
    return { discountDate: null, discountPercent: 0, suggestedDiscount: '0.00', available: false };
  }
  return {
    discountDate: r.discountDate,
    discountPercent: Number(r.percent),
    suggestedDiscount: r.amount ?? '0.00',
    available: r.eligible,
  };
}

/**
 * Open bills for Pay Bills (QB "Show bills: due on or before … / show all bills" plus the
 * "discount available" filter). The due date falls back to the terms when none was stored.
 */
export async function listBillsToPay(
  ctx: ServiceContext,
  opts?: {
    vendorId?: string;
    /** Only bills due on/before this date (bills with no due date are kept). */
    dueOnOrBefore?: Date;
    /** Only bills whose early-payment discount is still available on `asOf`. */
    discountAvailableOnly?: boolean;
    /** Payment date used for the discount suggestion (default: today). */
    asOf?: Date;
  },
): Promise<BillToPay[]> {
  const conditions = [
    eq(bills.companyId, ctx.companyId),
    notInArray(bills.status, ['void', 'paid', 'draft'] as never[]),
    sql`${bills.balanceDue} > 0`,
  ];
  if (opts?.vendorId) conditions.push(eq(bills.vendorId, opts.vendorId));
  const rows = await ctx.db
    .select({ bill: bills, vendorName: vendors.displayName, vendorTerms: vendors.terms, vendorTermsId: vendors.termsId })
    .from(bills)
    .leftJoin(vendors, eq(bills.vendorId, vendors.id))
    .where(and(...conditions))
    .orderBy(asc(bills.dueDate), asc(bills.date));

  // The payment date the discount is offered for: the day picked, else today in the company's
  // time zone (not the UTC day, which is tomorrow in the evening west of UTC).
  const asOf = opts?.asOf ?? (await companyToday(ctx));
  const todayKey = asOf.toISOString().slice(0, 10);
  const out: BillToPay[] = [];
  // D5: the Terms list entry of each bill — the one it was entered with (bills.termsId, which
  // survives a rename), else its terms text, else the vendor's entry / text. Resolved once each.
  const listRows = await ctx.db.select().from(paymentTerms).where(eq(paymentTerms.companyId, ctx.companyId));
  const termsById = new Map(listRows.map((r) => [r.id, r] as const));
  const termsCache = new Map<string, TermsRow | null>();
  const termsRow = async (ref: string | null) => {
    if (!ref) return null;
    if (!termsCache.has(ref)) termsCache.set(ref, await findTermsRef(ctx, ref));
    return termsCache.get(ref) ?? null;
  };
  for (const { bill, vendorName, vendorTerms, vendorTermsId } of rows) {
    const usesVendorTerms = !bill.termsId && !bill.terms;
    const terms = bill.terms ?? vendorTerms ?? null;
    const row =
      (bill.termsId ? termsById.get(bill.termsId) : undefined) ??
      (usesVendorTerms && vendorTermsId ? termsById.get(vendorTermsId) : undefined) ??
      (await termsRow(terms));
    const dueDate = bill.dueDate ?? (row ? computeDueDate(row as TermsLike, bill.date) : dueDateFromTerms(bill.date, terms));
    if (opts?.dueOnOrBefore && dueDate) {
      if (dueDate.toISOString().slice(0, 10) > opts.dueOnOrBefore.toISOString().slice(0, 10)) continue;
    }
    const d = row ? listDiscount(row, bill, asOf) : discountFor({ date: bill.date, terms, balanceDue: bill.balanceDue, total: bill.total }, asOf);
    if (opts?.discountAvailableOnly && !(d.available && Money.gt(d.suggestedDiscount, 0))) continue;
    out.push({
      id: bill.id,
      vendorId: bill.vendorId,
      vendorName: vendorName ?? null,
      billNumber: bill.billNumber,
      date: bill.date,
      dueDate,
      terms,
      total: bill.total,
      amountPaid: bill.amountPaid,
      amountCredited: bill.amountCredited,
      balanceDue: bill.balanceDue,
      status: bill.status,
      currency: bill.currency ?? null,
      exchangeRate: bill.exchangeRate ?? null,
      discountDate: d.discountDate,
      discountPercent: d.discountPercent,
      suggestedDiscount: d.suggestedDiscount,
      discountAvailable: d.available && Money.gt(d.suggestedDiscount, 0),
      overdue: dueDate ? dueDate.toISOString().slice(0, 10) < todayKey : false,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// getBill (header + lines)
// ---------------------------------------------------------------------------

export async function getBill(ctx: ServiceContext, id: string) {
  const [bill] = await ctx.db
    .select()
    .from(bills)
    .where(and(eq(bills.id, id), eq(bills.companyId, ctx.companyId)));
  if (!bill) throw notFound('Bill');

  const lines = await ctx.db
    .select()
    .from(billLines)
    .where(eq(billLines.billId, id))
    .orderBy(asc(billLines.lineOrder));

  return { ...bill, lines: await attachInventoryDetails(ctx, 'bill', id, lines) };
}

// ---------------------------------------------------------------------------
// voidBill
// ---------------------------------------------------------------------------

export async function voidBill(ctx: ServiceContext, id: string) {
  // Load + validate in the same transaction as the void: a second concurrent void then sees the
  // bill already void (idempotent) instead of releasing its PO / receipt quantities again.
  return inTransaction(ctx, (tx) => voidBillInTx(tx, id));
}

async function voidBillInTx(ctx: ServiceContext, id: string) {
  // Fetch the bill and verify company ownership.
  const [bill] = await ctx.db
    .select()
    .from(bills)
    .where(and(eq(bills.id, id), eq(bills.companyId, ctx.companyId)));
  if (!bill) throw notFound('Bill');

  if (bill.status === 'void') {
    // Idempotent — already voided.
    return bill;
  }
  await assertNotCondensed(ctx, bill.date, bill.postedEntryId, 'bill', 'void');

  if (bill.amountPaid && Money.gt(bill.amountPaid, 0)) {
    throw new ServiceError(
      'CONFLICT',
      'Cannot void a bill that has payments applied. Unapply payments first.',
    );
  }

  if (bill.amountCredited && Money.gt(bill.amountCredited, 0)) {
    throw new ServiceError(
      'CONFLICT',
      'Cannot void a bill that has vendor credits applied. Unapply vendor credits first.',
    );
  }

  return inTransaction(ctx, async (tx) => {
    // Landed cost allocated from this bill's charge lines must be voided first.
    await assertNoActiveLandedCost(tx, { billId: id });

    // p1 fx: settled (applied, then unapplied) foreign vendor-credit applications go with the bill.
    await clearSettledForeignApplications(tx, { billId: id });

    // Reverse the GL entry.
    await assertNotCondensed(tx, bill.date, bill.postedEntryId, 'bill', 'void');
    if (bill.postedEntryId) {
      await voidJournalEntry(tx, bill.postedEntryId);
    } else {
      await assertClosedPeriodEdit(tx, { entryId: null, what: 'bill', date: bill.date });
    }
    // An open item brought in from QuickBooks: its conversion offset goes with it (openItemsOffset.ts).
    await voidOpenItemOffset(tx, { kind: 'bill', memo: bill.memo, total: bill.total, date: bill.date });

    // Reverse any stock received via inventory item lines. The JE void above
    // already restored the GL (Dr A/P / Cr Inventory at the bill's cost); this
    // step pulls the quantity/cost back out of the subledger (and out of its site).
    await reverseReceivedStock(tx, id, 'bill_void');
    await reverseDocumentInventory(tx, 'bill', id);

    // Bills entered against item receipts: put the received quantities back to "awaiting bill"
    // and unwind any inventory cost adjustments made by price variances (GL reversed above).
    await releaseReceiptBilling(tx, id);

    // Bills converted from a purchase order: the PO gets the quantities back (it reopens).
    // Imported lazily: purchaseOrders.ts imports this module (createBill).
    const { releasePoBillingForBill } = await import('./purchaseOrders');
    await releasePoBillingForBill(tx, id);

    // Flip bill status to void and zero balanceDue.
    const [updated] = await tx.db
      .update(bills)
      .set({ status: 'void', balanceDue: '0.00', updatedAt: new Date() })
      .where(eq(bills.id, id))
      .returning();
    // A receipt saved as this bill goes back to the receipt inbox.
    await (await import('./attachments')).releaseReceiptsOfVoidedTxn(tx, 'bill', id);

    await writeAudit(tx, {
      action: 'void',
      entityType: 'bill',
      entityId: id,
      oldValues: { status: bill.status },
      newValues: { status: 'void' },
    });

    return updated;
  });
}
