/**
 * Transfers service — move money between two accounts.
 *
 * A transfer from account A to account B posts a balanced journal entry:
 *   Dr  toAccount    amount   (money arrives here)
 *   Cr  fromAccount  amount   (money leaves here)
 *
 * For asset accounts (debit-normal) this means:
 *   - toAccount balance increases  (debit increases asset)
 *   - fromAccount balance decreases (credit decreases asset)
 *
 * The posted entry id is stored on the transfer row for full GL traceability.
 *
 * wave2 D1: updateTransfer edits a saved transfer (memo-only edits keep the entry, so they work on
 * reconciled transfers; anything else is void + repost in one transaction) and voidTransfer
 * reverses it.
 *
 * p1 fx — foreign-currency accounts (QB Enterprise multicurrency):
 *  - `amount` is in the FROM account's currency. Both GL lines carry ONE home amount, so the
 *    entry always balances; each line also carries its own account-currency amount.
 *  - Same currency on both sides (or both home): the to-amount equals the amount; the home
 *    amount is amount x rate (stated `exchangeRate`, else the currency list's rate).
 *  - Different currencies: the user states how much arrived (`toAmount`) or the cross rate
 *    (`exchangeRate` = to-units per 1 from-unit). The home amount is the home side's own amount
 *    when one side is in home currency, else amount x the from-currency's list rate;
 *    `homeAmount` overrides it.
 */
import { and, desc, eq } from 'drizzle-orm';
import { accounts, transfers } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { postJournalEntry, voidJournalEntry, type PostingLine } from './posting';
import { assertClosedPeriodEdit, assertNotCondensed, planPostedEdit, retitleEntry } from './postedEdit';
import { currencyRate, foreignCode, homeCode, parseRate, toHome } from './exchangeRates';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';
import { syncLineMemos } from './entryLineMemos';
import {
  carryReconciledLines,
  getEntryReconciliationStatus,
  rewriteReconciledOffsetsInPlace,
} from './reconciledEdits';
import Decimal from 'decimal.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CreateTransferInput {
  date: Date;
  fromAccountId: string;
  toAccountId: string;
  /** Decimal string or number — must be > 0. In the FROM account's currency. */
  amount: string | number;
  memo?: string | null;
  /**
   * p1 fx. Same-currency foreign transfer: home units per 1 unit (default: list rate).
   * Cross-currency transfer: units of the TO currency per 1 unit of the FROM currency.
   */
  exchangeRate?: string | number | null;
  /** p1 fx: amount that arrived in the TO account, in its currency (cross-currency transfers). */
  toAmount?: string | number | null;
  /** p1 fx: home-currency value of the transfer (overrides the computed one). */
  homeAmount?: string | number | null;
  /**
   * Edits: the user confirmed QB's "this transaction has been reconciled" warning, so a change to
   * the amount or account of a reconciled transfer is saved (reconciledEdits.ts).
   */
  allowReconciledEdit?: boolean;
}

/** p1 fx: currencies + amounts of a transfer, all resolved. */
interface TransferFx {
  fromCurrency: string | null;
  toCurrency: string | null;
  /** FROM-currency amount. */
  amount: string;
  /** TO-currency amount. */
  toAmount: string;
  /** Home amount both GL lines carry. */
  home: string;
  /** Stored rate: home per FROM unit (null for a home-to-home transfer). */
  rate: string | null;
}

function validateTransfer(input: CreateTransferInput): string {
  if (input.fromAccountId === input.toAccountId) {
    throw validation('From account and to account must be different.');
  }
  const amount = Money.of(input.amount);
  if (!amount.greaterThan(0)) {
    throw validation('Transfer amount must be greater than zero.');
  }
  return toAmountString(amount);
}

function transferLines(input: CreateTransferInput, fx: TransferFx): PostingLine[] {
  return [
    {
      accountId: input.toAccountId,
      debit: fx.home,
      memo: input.memo ?? null,
      ...(fx.toCurrency ? { foreignAmount: fx.toAmount } : {}),
    },
    {
      accountId: input.fromAccountId,
      credit: fx.home,
      memo: input.memo ?? null,
      ...(fx.fromCurrency ? { foreignAmount: fx.amount } : {}),
    },
  ];
}

async function currencyOfAccount(ctx: ServiceContext, id: string, home: string | null) {
  const [row] = await ctx.db
    .select({ currency: accounts.currency })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, id)));
  return foreignCode(row?.currency ?? null, home);
}

/** Parse an optional stated home amount (> 0). A money amount, not a rate: no rate ceiling. */
function parseHomeAmount(v: string | number | null | undefined): Decimal | null {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  let r: Decimal;
  try {
    r = Money.of(v);
  } catch {
    throw validation('Home amount is not a number.');
  }
  if (!r.isFinite() || !r.greaterThan(0)) throw validation('Home amount must be greater than zero.');
  if (r.greaterThan('9999999999999.99')) throw validation('Home amount is too large.');
  return Money.round2(r);
}

/**
 * Resolve currencies and the home / to amounts of a transfer (see the header). `saved` (edits):
 * the transfer as booked — with no rate and no home amount typed, a foreign FROM side keeps its
 * booked home rate (the exact saved home value when the amount is unchanged) instead of today's
 * list rate, as long as both accounts keep the currencies it was booked in (QB keeps a
 * transaction's exchange rate when it is edited; review5 fx / banking: Transfer Funds re-sends no
 * rate, so a memo edit re-posted the transfer at the new list rate and was refused once reconciled).
 */
async function resolveTransferFx(
  ctx: ServiceContext,
  input: CreateTransferInput,
  amountStr: string,
  saved?: { currency: string | null; toCurrency: string | null; exchangeRate: string | null; amount: string; homeAmount: string | null },
): Promise<TransferFx> {
  const home = await homeCode(ctx);
  const fromCurrency = await currencyOfAccount(ctx, input.fromAccountId, home);
  const toCurrency = await currencyOfAccount(ctx, input.toAccountId, home);
  const amount = Money.of(amountStr);
  const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';
  const keep =
    !!saved && !!fromCurrency && foreignCode(saved.currency, home) === fromCurrency &&
    foreignCode(saved.toCurrency, home) === toCurrency && saved.exchangeRate != null &&
    blank(input.homeAmount) && (fromCurrency === toCurrency ? blank(input.exchangeRate) : true);
  const savedHome =
    keep && saved!.homeAmount != null && Money.eq(saved!.amount, amount) ? saved!.homeAmount : null;
  const homeOverride = parseHomeAmount(input.homeAmount) ?? (savedHome != null && fromCurrency === toCurrency ? Money.round2(savedHome) : null);
  const savedRate = keep ? saved!.exchangeRate : null;
  const homeLabel = home ?? 'home currency';

  if (!fromCurrency && !toCurrency) {
    return { fromCurrency, toCurrency, amount: amountStr, toAmount: amountStr, home: amountStr, rate: null };
  }

  let toAmount: Decimal;
  let homeAmt: Decimal;
  if (fromCurrency === toCurrency) {
    // Same foreign currency on both sides.
    const fx = await currencyRate(ctx, fromCurrency, blank(input.exchangeRate) ? savedRate : input.exchangeRate);
    toAmount = amount;
    homeAmt = homeOverride ? Money.round2(homeOverride) : toHome(amount, fx.rate);
  } else {
    const statedTo = input.toAmount != null && String(input.toAmount).trim() !== '' ? Money.round2(input.toAmount) : null;
    const cross = parseRate(input.exchangeRate);
    if (!statedTo && !cross) {
      throw validation(
        `This transfer moves money from ${fromCurrency ?? homeLabel} to ${toCurrency ?? homeLabel}. Enter the amount that arrived in ${toCurrency ?? homeLabel} (or the exchange rate).`,
      );
    }
    toAmount = statedTo ?? Money.round2(amount.times(cross!));
    if (!toAmount.greaterThan(0)) throw validation('The amount that arrived must be greater than zero.');
    if (homeOverride) homeAmt = Money.round2(homeOverride);
    else if (!fromCurrency) homeAmt = amount; // home -> foreign: the home side is the home value
    else if (!toCurrency) homeAmt = toAmount; // foreign -> home: what arrived is the home value
    else homeAmt = savedHome != null ? Money.round2(savedHome) : toHome(amount, (await currencyRate(ctx, fromCurrency, savedRate)).rate);
  }
  if (!homeAmt.greaterThan(0)) throw validation('The transfer is too small to convert to your home currency.');
  const rate = fromCurrency ? homeAmt.dividedBy(amount) : Money.of(1);
  return {
    fromCurrency,
    toCurrency,
    amount: amountStr,
    toAmount: toAmountString(toAmount),
    home: toAmountString(homeAmt),
    rate: rate.toFixed(8),
  };
}

function fxColumns(fx: TransferFx) {
  return {
    currency: fx.fromCurrency,
    exchangeRate: fx.fromCurrency || fx.toCurrency ? fx.rate : null,
    toCurrency: fx.toCurrency,
    toAmount: fx.fromCurrency || fx.toCurrency ? fx.toAmount : null,
    homeAmount: fx.fromCurrency || fx.toCurrency ? fx.home : null,
  };
}

function transferDescription(input: CreateTransferInput): string {
  return input.memo ? `Transfer: ${input.memo}` : 'Transfer between accounts';
}

/**
 * Both accounts must belong to this company, and neither may be Undeposited Funds or an inventory
 * asset account (subledgerAccountReason): a transfer out of Undeposited Funds took money out
 * without any payment leaving the Make Deposits list (and into it, money no deposit could ever
 * clear); one to Inventory Asset changed its balance without the inventory valuation. `keep` are
 * the accounts a saved transfer already uses — an older transfer can still be re-saved.
 */
async function assertAccountsOwned(ctx: ServiceContext, input: CreateTransferInput, keep: ReadonlyArray<string> = []) {
  for (const id of [input.fromAccountId, input.toAccountId]) {
    const [row] = await ctx.db
      .select({ id: accounts.id, name: accounts.name, type: accounts.type, subtype: accounts.subtype })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, id)));
    if (!row) throw notFound('Account');
    if (keep.includes(id)) continue;
    const reason = subledgerAccountReason(row) ?? transferAccountReason(row);
    if (reason) throw validation(`${reason} It can't be used in Transfer Funds.`);
  }
}

/**
 * QB Transfer Funds moves money between balance sheet accounts (banks, credit cards, other assets
 * and liabilities, equity). A/R and A/P need a customer / vendor on every amount (a transfer has
 * no name, so the control account would move without its subledger — invariant I11); income and
 * expense accounts are not transfers (use Write Checks / Make Deposits); a non-posting account
 * holds no money.
 */
function transferAccountReason(a: { type: string; subtype: string | null; name: string }): string | null {
  const name = `"${a.name}"`;
  if (a.subtype === 'accounts_receivable' || a.subtype === 'accounts_payable') {
    return `${name} needs a ${a.subtype === 'accounts_receivable' ? 'customer' : 'vendor'} on every amount (use Receive Payments, Pay Bills or a journal entry with the name).`;
  }
  if (a.subtype === 'non_posting') return `${name} is a non-posting account and holds no money.`;
  if (a.type === 'revenue' || a.type === 'expense') {
    return `${name} is an income or expense account, not a balance sheet account (use Write Checks or Make Deposits).`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// createTransfer
// ---------------------------------------------------------------------------

export async function createTransfer(ctx: ServiceContext, input: CreateTransferInput) {
  const amountStr = validateTransfer(input);
  await assertAccountsOwned(ctx, input);
  const fx = await resolveTransferFx(ctx, input, amountStr);

  return inTransaction(ctx, async (tx) => {
    // Insert the transfer record first, so its entry can carry `transfer:<id>` as its source:
    // reports label it "Transfer", QuickZoom opens the transfer, and the Journal screen refuses
    // to edit / void / reverse it on its own (which would leave the transfer row pointing at a
    // void entry and a later edit of the transfer posting the money a second time).
    const [inserted] = await tx.db
      .insert(transfers)
      .values({
        companyId: tx.companyId,
        date: input.date,
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
        amount: amountStr,
        memo: input.memo ?? null,
        ...fxColumns(fx),
      })
      .returning();

    // Post the journal entry: Dr toAccount, Cr fromAccount.
    const entry = await postJournalEntry(tx, {
      date: input.date,
      description: transferDescription(input),
      sourceRef: `transfer:${inserted.id}`,
      lines: transferLines(input, fx),
    });
    const [transfer] = await tx.db
      .update(transfers)
      .set({ postedEntryId: entry.id })
      .where(eq(transfers.id, inserted.id))
      .returning();

    await writeAudit(tx, {
      action: 'create',
      entityType: 'transfer',
      entityId: transfer.id,
      newValues: {
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
        amount: amountStr,
        postedEntryId: entry.id,
        ...fxColumns(fx),
      },
    });

    return transfer;
  });
}

// ---------------------------------------------------------------------------
// updateTransfer / voidTransfer (D1)
// ---------------------------------------------------------------------------

/**
 * Inside the edit / void transaction: the transfer is still the one read before it. Another edit
 * in between re-posted it (E1 void, E2 posted); working from the old copy voided E1 again (a no-op)
 * and left E2 posted next to this request's entry, or stamped the transfer void with E2 live.
 */
async function assertTransferUnchanged(tx: ServiceContext, existing: { id: string; postedEntryId: string | null }) {
  const [now] = await tx.db
    .select({ postedEntryId: transfers.postedEntryId, voidedAt: transfers.voidedAt })
    .from(transfers)
    .where(and(eq(transfers.companyId, tx.companyId), eq(transfers.id, existing.id)));
  if (!now) throw notFound('Transfer');
  if (now.voidedAt || now.postedEntryId !== existing.postedEntryId) {
    throw new ServiceError('CONFLICT', 'This transfer was changed by another request. Reload it and try again.');
  }
}

export async function updateTransfer(ctx: ServiceContext, id: string, input: CreateTransferInput) {
  const amountStr = validateTransfer(input);
  const [existing] = await ctx.db
    .select()
    .from(transfers)
    .where(and(eq(transfers.companyId, ctx.companyId), eq(transfers.id, id)));
  if (!existing) throw notFound('Transfer');
  if (existing.voidedAt) throw new ServiceError('CONFLICT', 'This transfer is void and cannot be edited.');
  await assertAccountsOwned(ctx, input, [existing.fromAccountId, existing.toAccountId]);
  // An edit that states no rate keeps the transfer's own booked rate while both accounts keep
  // their currencies (resolveTransferFx `saved`).
  const fx = await resolveTransferFx(ctx, input, amountStr, existing);

  return inTransaction(ctx, async (tx) => {
    await assertTransferUnchanged(tx, existing);
    await assertNotCondensed(tx, existing.date, existing.postedEntryId, 'transfer', 'edit');
    const lines = transferLines(input, fx);
    let plan = await planPostedEdit(tx, {
      entryId: existing.postedEntryId,
      docDate: existing.date,
      date: input.date,
      lines,
      what: 'transfer',
      allowReconciledEdit: input.allowReconciledEdit,
      inPlace: true,
    });
    // p1 fx: a change of the account-currency amount alone (same home value) still re-posts.
    if (plan === 'unchanged' && (fx.amount !== toAmountString(existing.amount) || fx.toAmount !== toAmountString(existing.toAmount ?? existing.amount))) {
      plan = 'repost';
    }
    let entryId = existing.postedEntryId;
    if (plan === 'repost') {
      const description = transferDescription(input);
      const rewrittenInPlace = await rewriteReconciledOffsetsInPlace(tx, {
        entryId: existing.postedEntryId,
        date: input.date,
        lines,
        description,
        sourceRef: `transfer:${id}`,
        what: 'transfer',
      });
      if (!rewrittenInPlace) {
        if (existing.postedEntryId) await voidJournalEntry(tx, existing.postedEntryId);
        const entry = await postJournalEntry(tx, {
          date: input.date,
          description,
          sourceRef: `transfer:${id}`,
          lines,
        });
        entryId = entry.id;
        await carryReconciledLines(tx, { oldEntryId: existing.postedEntryId, newEntryId: entry.id });
      }
    } else {
      await retitleEntry(tx, entryId, { description: transferDescription(input) });
      // The memo is on both lines too (the register's Memo column): keep them in step.
      await syncLineMemos(tx, entryId, lines);
    }
    const [updated] = await tx.db
      .update(transfers)
      .set({
        date: input.date,
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
        amount: amountStr,
        memo: input.memo ?? null,
        postedEntryId: entryId,
        ...fxColumns(fx),
      })
      .where(eq(transfers.id, id))
      .returning();
    await writeAudit(tx, {
      action: 'update',
      entityType: 'transfer',
      entityId: id,
      oldValues: {
        date: existing.date,
        fromAccountId: existing.fromAccountId,
        toAccountId: existing.toAccountId,
        amount: existing.amount,
        memo: existing.memo,
        postedEntryId: existing.postedEntryId,
      },
      newValues: {
        date: input.date,
        fromAccountId: input.fromAccountId,
        toAccountId: input.toAccountId,
        amount: amountStr,
        memo: input.memo ?? null,
        ledger: plan === 'unchanged' ? 'unchanged' : 'reposted',
        postedEntryId: entryId,
      },
    });
    return updated;
  });
}

export async function voidTransfer(ctx: ServiceContext, id: string) {
  const [existing] = await ctx.db
    .select()
    .from(transfers)
    .where(and(eq(transfers.companyId, ctx.companyId), eq(transfers.id, id)));
  if (!existing) throw notFound('Transfer');
  if (existing.voidedAt) return existing; // idempotent
  return inTransaction(ctx, async (tx) => {
    await assertTransferUnchanged(tx, existing);
    await assertNotCondensed(tx, existing.date, existing.postedEntryId, 'transfer', 'void');
    if (existing.postedEntryId) await voidJournalEntry(tx, existing.postedEntryId);
    else await assertClosedPeriodEdit(tx, { entryId: null, what: 'transfer', date: existing.date });
    const [updated] = await tx.db
      .update(transfers)
      .set({ voidedAt: new Date() })
      .where(eq(transfers.id, id))
      .returning();
    await writeAudit(tx, {
      action: 'void',
      entityType: 'transfer',
      entityId: id,
      oldValues: { amount: existing.amount, postedEntryId: existing.postedEntryId },
      newValues: { voided: true },
    });
    return updated;
  });
}

// ---------------------------------------------------------------------------
// listTransfers
// ---------------------------------------------------------------------------

export async function listTransfers(ctx: ServiceContext) {
  return ctx.db
    .select()
    .from(transfers)
    .where(eq(transfers.companyId, ctx.companyId))
    .orderBy(desc(transfers.date), desc(transfers.createdAt));
}

// ---------------------------------------------------------------------------
// getTransfer
// ---------------------------------------------------------------------------

export async function getTransfer(ctx: ServiceContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(transfers)
    .where(and(eq(transfers.companyId, ctx.companyId), eq(transfers.id, id)));
  if (!row) throw notFound('Transfer');
  return { ...row, reconciled: await getEntryReconciliationStatus(ctx, row.postedEntryId) };
}
