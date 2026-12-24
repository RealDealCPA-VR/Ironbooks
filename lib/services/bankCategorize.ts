/**
 * Bank-categorize service — the "Add to register" / "Match" step in the bank feed workflow.
 *
 * Flow:
 *  1. Transactions are staged in bank_transactions (matched = false) by the import module.
 *  2. `categorize` posts a GL journal entry and marks the transaction matched.
 *  3. `bulkApplyRules` runs active categorization rules against all unmatched transactions,
 *     writing suggestedAccountId where a rule fires (no GL posting yet).
 *  4. `categorizeSuggested` calls `categorize` for every unmatched txn whose suggestion a live
 *     rule still gives — the "Add all suggested" one-click batch.
 *  5. `unmatch` voids the GL entry and clears the matched flag (undo).
 *
 * IMPORTANT: GL writes happen ONLY through `postJournalEntry` (posting.ts).
 * All money arithmetic uses '@/lib/money'.
 */
import { and, desc, eq, gte, inArray, isNotNull, lte, ne, or, sql } from 'drizzle-orm';
import { Money, allocate, toAmountString } from '@/lib/money';
import {
  accounts,
  auditLogs,
  bankAccounts,
  bankCategorizationHistory,
  bankTransactions,
  classes,
  customers,
  journalEntries,
  journalEntryLines,
  otherNames,
  vendors,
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
import { patternOf, pickRule, splitError, type RuleSplit } from '@/lib/bankRules/core';
import { activeBankRules, noteRuleApplied } from './bankRules';
import { postJournalEntry, voidJournalEntry } from './posting';
import { retitleEntry } from './postedEdit';
import { createExpense, voidExpense } from './expenses';
import { createDeposit, voidDeposit } from './deposits';
import { createTransfer, voidTransfer } from './transfers';
import { applyRulesToAccount } from './rules';
import { accountSigned, foreignCurrencyOfAccount } from './fxLedger';
import { currencyRate, homeCode, toHome } from './exchangeRates';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';
import {
  isAccountsPayable,
  isAccountsReceivable,
  isBankAccount,
  isCreditCardAccount,
  isDepositTargetAccount,
  isUndepositedFunds,
} from '@/lib/accountTypes';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CategorizeSplitLineInput {
  accountId: string;
  amount: string | number;
  classId?: string | null;
  memo?: string | null;
}

export type CreatedBankDocument = {
  kind: 'expense' | 'deposit' | 'transfer' | 'journal';
  id: string;
};

export interface CategorizeInput {
  bankTransactionId: string;
  /** The offsetting GL account (income, expense, liability, etc.); optional when splits/splitLines given. */
  accountId?: string | null;
  payee?: string | null;
  /** Optional linked vendor (expenses/deposits — enables Vendor Center & 1099 tracking). */
  vendorId?: string | null;
  /** Optional linked Other Name (expenses/deposits). */
  otherNameId?: string | null;
  /** Optional linked customer (billable expense lines / deposit Received From). */
  customerId?: string | null;
  /** Optional check number / reference (defaults to staged txn.checkNumber from QBO/OFX/QIF/CSV). */
  reference?: string | null;
  memo?: string | null;
  /**
   * p1 fx: for a foreign-currency bank / credit-card account the feed amount is in the account's
   * currency; it is posted at this rate (home units per 1 unit), default the currency list's rate.
   */
  exchangeRate?: string | number | null;
  /** bankrules: class for the offset line(s). */
  classId?: string | null;
  /**
   * bankrules: split the offset by percentage across accounts (sums to 100). When given, each
   * split line uses its own account/class and `accountId` is only the "main" account recorded
   * for learning.
   */
  splits?: RuleSplit[] | null;
  /**
   * Manual multi-account split by exact transaction-currency amounts (must sum to abs(txn.amount)).
   */
  splitLines?: CategorizeSplitLineInput[] | null;
  /**
   * bankrules: who decided this categorization — recorded in the learning history. 'user' (the
   * default) and 'bulk' (user accepted suggestions in bulk) teach the rules engine; 'rule_auto'
   * and 'ai' (automatic posts) are kept for reference but never count towards learning.
   */
  source?: 'user' | 'bulk' | 'rule' | 'rule_auto' | 'ai';
  /** bankrules: the rule that produced this categorization (usage statistics). */
  ruleId?: string | null;
}

export type ReviewFilter = 'all' | 'unreviewed' | 'matched' | 'excluded';

export type MatchConfidence = 'high' | 'medium' | 'low';

/** A candidate existing GL entry that a staged bank transaction can be matched to. */
export interface MatchCandidate {
  entryId: string;
  entryNumber: number;
  date: Date;
  description: string;
  reference: string | null;
  sourceRef: string | null;
  /** Net signed effect of the entry on the bank GL account (debits − credits). */
  amount: string;
  /** Absolute distance in whole days between the entry date and the feed date. */
  dateDiffDays: number;
  /** Entry reference / check number found in the feed description or payee. */
  referenceMatch: boolean;
  confidence: MatchConfidence;
  /** 0–100 ranking score; 100 = exact reference match. */
  score: number;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * List staged bank-feed transactions for a bank account, newest first.
 *
 * Filters:
 *  - `filter: 'unreviewed'` — not matched AND not excluded (the review queue).
 *  - `filter: 'matched'`    — matched/categorized rows.
 *  - `filter: 'excluded'`   — rows the user excluded from review.
 *  - `filter: 'all'` (default) — everything.
 *  - `unmatchedOnly: true` is kept for back-compat and behaves like 'unreviewed'.
 */
export async function listStaged(
  ctx: ServiceContext,
  bankAccountId: string,
  opts: { unmatchedOnly?: boolean; filter?: ReviewFilter } = {},
) {
  const filter: ReviewFilter = opts.filter ?? (opts.unmatchedOnly ? 'unreviewed' : 'all');
  const conditions = [
    eq(bankTransactions.companyId, ctx.companyId),
    eq(bankTransactions.bankAccountId, bankAccountId),
  ];
  if (filter === 'unreviewed') {
    conditions.push(eq(bankTransactions.matched, false), eq(bankTransactions.excluded, false));
  } else if (filter === 'matched') {
    conditions.push(eq(bankTransactions.matched, true));
  } else if (filter === 'excluded') {
    conditions.push(eq(bankTransactions.excluded, true));
  }
  return ctx.db
    .select()
    .from(bankTransactions)
    .where(and(...conditions))
    .orderBy(desc(bankTransactions.date));
}

// ---------------------------------------------------------------------------
// Shared loaders
// ---------------------------------------------------------------------------

async function loadTransaction(ctx: ServiceContext, bankTransactionId: string) {
  const [txn] = await ctx.db
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.id, bankTransactionId),
        eq(bankTransactions.companyId, ctx.companyId),
      ),
    );
  if (!txn) throw notFound('Bank transaction');
  return txn;
}

async function loadBankAccount(ctx: ServiceContext, bankAccountId: string) {
  const [ba] = await ctx.db
    .select()
    .from(bankAccounts)
    .where(
      and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.companyId, ctx.companyId)),
    );
  if (!ba) throw notFound('Bank account');
  return ba;
}

// ---------------------------------------------------------------------------
// Categorize (Add to register)
// ---------------------------------------------------------------------------

/**
 * Categorize a single staged bank transaction:
 *  - Loads the txn and its bank account's GL account.
 *  - amount > 0 (money IN):  Dr bankGL / Cr accountId
 *  - amount < 0 (money OUT): Dr accountId / Cr bankGL  (uses abs amount)
 *  - Posts via postJournalEntry, sets matched = true + matchedEntryId.
 */
export async function categorize(ctx: ServiceContext, input: CategorizeInput) {
  // Load the bank transaction (company-scoped).
  const [txn] = await ctx.db
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.id, input.bankTransactionId),
        eq(bankTransactions.companyId, ctx.companyId),
      ),
    );
  if (!txn) throw notFound('Bank transaction');
  if (txn.matched) {
    throw new ServiceError('CONFLICT', 'Bank transaction is already matched/categorized.');
  }
  if (txn.excluded) {
    throw new ServiceError('CONFLICT', 'Bank transaction is excluded. Restore it before categorizing.');
  }

  // Load the bank account to find its linked GL account.
  const [ba] = await ctx.db
    .select()
    .from(bankAccounts)
    .where(
      and(
        eq(bankAccounts.id, txn.bankAccountId),
        eq(bankAccounts.companyId, ctx.companyId),
      ),
    );
  if (!ba) throw notFound('Bank account');

  const bankGlAccountId = ba.accountId;
  const amt = Money.of(txn.amount);
  const absAmt = toAmountString(Money.abs(txn.amount));

  if (amt.isZero()) {
    throw validation('Cannot categorize a zero-amount transaction.');
  }
  // The feed line keeps the payee (varchar 255); refuse a longer one plainly instead of failing
  // in the database.
  if (input.payee != null && typeof input.payee !== 'string') throw validation('Payee must be text.');
  if (input.memo != null && typeof input.memo !== 'string') throw validation('Memo must be text.');
  if (input.payee && input.payee.length > 255) throw validation('The payee is too long (max 255 characters).');

  // p1 fx: a foreign-currency bank / card account's feed is in the account's currency. Post the
  // home value at the stated rate (else the currency list's rate) and keep the feed amount on the
  // bank line, so the register and reconciliation stay in the account's currency.
  const feedCurrency = await foreignCurrencyOfAccount(ctx, bankGlAccountId);
  const fx = feedCurrency ? await currencyRate(ctx, feedCurrency, input.exchangeRate) : null;
  const homeAmt = fx ? toAmountString(toHome(Money.abs(txn.amount), fx.rate)) : absAmt;
  if (fx && !Money.gt(homeAmt, 0)) {
    throw validation('This amount is too small to convert to your home currency.');
  }
  const bankFx = fx ? { foreignAmount: absAmt } : {};

  // Optional entity links (vendor / otherName / customer) — validated in-company.
  if (input.vendorId && input.otherNameId) {
    throw validation('Pick either a vendor or an Other Names entry as the payee, not both.');
  }
  let resolvedEntityPayee: string | null = null;
  if (input.vendorId) {
    const [v] = await ctx.db
      .select({ id: vendors.id, name: vendors.displayName })
      .from(vendors)
      .where(and(eq(vendors.id, input.vendorId), eq(vendors.companyId, ctx.companyId)));
    if (!v) throw notFound('Vendor');
    resolvedEntityPayee = v.name;
  }
  if (input.otherNameId) {
    const [o] = await ctx.db
      .select({ id: otherNames.id, name: otherNames.name })
      .from(otherNames)
      .where(and(eq(otherNames.id, input.otherNameId), eq(otherNames.companyId, ctx.companyId)));
    if (!o) throw notFound('Other name');
    resolvedEntityPayee = o.name;
  }
  if (input.customerId) {
    await assertRefInCompany(ctx, customers, input.customerId, 'Customer');
  }

  // bankrules: class + percentage splits OR manual exact-amount splitLines for the offset side.
  const splits = input.splits && input.splits.length > 0 ? input.splits : null;
  const splitLines = input.splitLines && input.splitLines.length > 0 ? input.splitLines : null;
  if (splits && splitLines) {
    throw validation('Provide either percentage splits or exact splitLines, not both.');
  }
  if (splits) {
    const err = splitError(splits);
    if (err) throw validation(err);
    for (const sp of splits) {
      await assertRefInCompany(ctx, accounts, sp.accountId, 'Split account');
      if (sp.classId) await assertRefInCompany(ctx, classes, sp.classId, 'Split class');
    }
  } else if (splitLines) {
    let splitSum = Money.zero();
    for (const [i, sl] of splitLines.entries()) {
      if (!sl.accountId) throw validation(`Split line ${i + 1}: select an account.`);
      await assertRefInCompany(ctx, accounts, sl.accountId, `Split line ${i + 1} account`);
      if (sl.classId) await assertRefInCompany(ctx, classes, sl.classId, `Split line ${i + 1} class`);
      const lineAmt = Money.round2(sl.amount);
      if (!lineAmt.greaterThan(0)) {
        throw validation(`Split line ${i + 1}: amount must be greater than zero.`);
      }
      splitSum = splitSum.plus(lineAmt);
    }
    if (!Money.eq(splitSum, absAmt)) {
      throw validation(
        `Split lines total (${toAmountString(splitSum)}) must equal the transaction amount (${absAmt}).`,
      );
    }
  } else if (!input.accountId) {
    throw validation('Choose an account.');
  }
  if (input.classId) await assertRefInCompany(ctx, classes, input.classId, 'Class');

  const offsetAccountIds = splits
    ? splits.map((sp) => sp.accountId)
    : splitLines
      ? splitLines.map((sl) => sl.accountId)
      : [input.accountId!];

  // The offset is the OTHER side of the bank line: categorizing to the feed's own account posts
  // Dr Checking / Cr Checking — the line shows as added but the books never get the money.
  if (offsetAccountIds.includes(bankGlAccountId)) {
    throw validation('Choose a different account: this line came from this bank account, so it cannot also be the account it goes to.');
  }

  const [bankGlAcct] = await ctx.db
    .select({
      id: accounts.id,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      currency: accounts.currency,
    })
    .from(accounts)
    .where(and(eq(accounts.id, bankGlAccountId), eq(accounts.companyId, ctx.companyId)));
  if (!bankGlAcct) throw notFound('Bank GL account');

  // Undeposited Funds / Inventory Asset belong to their own lists (Make Deposits, the inventory
  // valuation). Adding a bank deposit "to Undeposited Funds" took money out of it while every
  // payment stayed in the Make Deposits list — the classic double count; such a line is the bank's
  // side of a deposit already made with Make Deposits, so it is Matched to it instead.
  const uniqueOffsetIds = [...new Set(offsetAccountIds)];
  const offsetAccts = await ctx.db
    .select({
      id: accounts.id,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      currency: accounts.currency,
    })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, uniqueOffsetIds)));
  const offsetAcctMap = new Map(offsetAccts.map((a) => [a.id, a]));
  for (const accountId of uniqueOffsetIds) {
    const offset = offsetAcctMap.get(accountId);
    if (!offset) throw notFound('Account');
    const reason = subledgerAccountReason(offset);
    if (reason) {
      throw validation(
        isUndepositedFunds(offset)
          ? `${reason} If this bank line is the deposit of those payments, record it with Make Deposits and then Match the line to that deposit.`
          : reason,
      );
    }
  }

  // Build resolved offset rows with BOTH transaction-currency (`txnAmount`) and home-currency (`amount`) values.
  const offsets: {
    accountId: string;
    classId: string | null;
    txnAmount: string;
    amount: string;
    memo: string | null;
    foreign?: string;
  }[] = splits
    ? (() => {
        const homeShares = allocate(homeAmt, splits.map((sp) => sp.percent));
        const txnShares = allocate(absAmt, splits.map((sp) => sp.percent));
        return splits
          .map((sp, i) => ({
            accountId: sp.accountId,
            classId: sp.classId ?? input.classId ?? null,
            txnAmount: toAmountString(txnShares[i]),
            amount: toAmountString(homeShares[i]),
            memo: input.memo ?? null,
            ...(fx ? { foreign: toAmountString(txnShares[i]) } : {}),
          }))
          .filter((o) => Money.gt(o.txnAmount, 0) && Money.gt(o.amount, 0));
      })()
    : splitLines
      ? (() => {
          const txnAmts = splitLines.map((sl) => Money.round2(sl.amount));
          const homeShares = fx ? allocate(homeAmt, txnAmts) : txnAmts;
          return splitLines.map((sl, i) => ({
            accountId: sl.accountId,
            classId: sl.classId ?? input.classId ?? null,
            txnAmount: toAmountString(txnAmts[i]),
            amount: toAmountString(homeShares[i]),
            memo: sl.memo ?? input.memo ?? null,
            ...(fx ? { foreign: toAmountString(txnAmts[i]) } : {}),
          }));
        })()
      : [
          {
            accountId: input.accountId!,
            classId: input.classId ?? null,
            txnAmount: absAmt,
            amount: homeAmt,
            memo: input.memo ?? null,
            ...(fx ? { foreign: absAmt } : {}),
          },
        ];

  // review5 fx: an offset on a bank / card account in ANOTHER currency than the feed (a home
  // Checking line "to the Euro bank", a EUR line paying a GBP card) has no amount in that account's
  // currency: the ledger would invent one at the list rate. QB needs Transfer Funds (or a check /
  // deposit) with the exchange rate for that, so it is refused here.
  const home = ((await homeCode(ctx)) ?? '').trim().toUpperCase();
  const norm = (c: string | null) => {
    const v = (c ?? '').trim().toUpperCase();
    return v === '' || v === home ? null : v;
  };
  {
    const other = offsetAccts.find((a) => norm(a.currency) && norm(a.currency) !== (fx?.currency ?? null));
    if (other) {
      throw validation(
        `"${other.name}" is a ${norm(other.currency)} account and this bank line is in ${fx?.currency ?? (home || 'your home currency')}. Use Transfer Funds (or Write Checks / Make Deposits) to enter the exchange rate.`,
      );
    }
  }
  if (fx) {
    const sameCur = new Set(
      offsetAccts.filter((a) => (a.currency ?? '').trim().toUpperCase() === fx.currency).map((a) => a.id),
    );
    for (const o of offsets) if (!sameCur.has(o.accountId)) delete o.foreign;
  }
  const offsetFx = (o: { foreign?: string }) => (o.foreign != null ? { foreignAmount: o.foreign } : {});
  const isSplit = Boolean(splits || splitLines);
  const mainAccountId = isSplit
    ? [...offsets].sort((a, b) => (Money.gt(b.amount, a.amount) ? 1 : Money.gt(a.amount, b.amount) ? -1 : 0))[0].accountId
    : input.accountId!;

  // Fallback GL lines (used only when the linked account is neither a bank nor a credit card).
  const memo = input.memo ?? null;
  const fallbackLines =
    amt.greaterThan(0)
      ? [
          { accountId: bankGlAccountId, debit: homeAmt, memo, ...bankFx },
          ...offsets.map((o) => ({ accountId: o.accountId, credit: o.amount, memo: o.memo ?? memo, classId: o.classId, ...offsetFx(o) })),
        ]
      : [
          ...offsets.map((o) => ({ accountId: o.accountId, debit: o.amount, memo: o.memo ?? memo, classId: o.classId, ...offsetFx(o) })),
          { accountId: bankGlAccountId, credit: homeAmt, memo, ...bankFx },
        ];

  const payeeText = input.payee?.trim() || resolvedEntityPayee || null;
  const description =
    payeeText
      ? `${payeeText}${txn.description ? ` — ${txn.description}` : ''}`
      : txn.description ?? 'Bank transaction';

  // Determine the first-class transaction document created by Bank Review "Add":
  //  - Bank/CC ↔ Bank/CC (single offset, no class/name): Transfer
  //  - Bank money OUT, or Credit Card charge/credit: Expense (check/cash or credit_card)
  //  - Bank/deposit-target money IN (no A/R or A/P control line): Bank Deposit
  //  - Any other linked balance-sheet account (e.g. loan): Journal Entry
  const isBank = isBankAccount(bankGlAcct);
  const isDepTarget = isDepositTargetAccount(bankGlAcct) && !isUndepositedFunds(bankGlAcct);
  const isCC = isCreditCardAccount(bankGlAcct);
  const singleOffset = offsets.length === 1 ? offsetAcctMap.get(offsets[0].accountId) ?? null : null;
  const hasControlOffset = offsets.some((o) => {
    const a = offsetAcctMap.get(o.accountId);
    return !!a && (isAccountsReceivable(a) || isAccountsPayable(a));
  });
  const isTransferPair =
    (isBank || isCC) &&
    !!singleOffset &&
    (isBankAccount(singleOffset) || isCreditCardAccount(singleOffset)) &&
    !offsets[0].classId &&
    !input.vendorId &&
    !input.otherNameId &&
    !input.customerId;

  // Post real document + flag + audit in ONE transaction so a failure after posting cannot leave
  // a live GL entry with the staging row still unmatched.
  return inTransaction(ctx, async (tx) => {
    // Post on the feed line's calendar day (UTC midnight): older staged rows may carry a time of
    // day, which would push the entry outside "as of <that day>" reports.
    const feedDay = new Date(txn.date);
    const feedDate = new Date(Date.UTC(feedDay.getUTCFullYear(), feedDay.getUTCMonth(), feedDay.getUTCDate()));

    let entryId: string;
    let createdDoc: CreatedBankDocument;
    const refText = (input.reference?.trim() || txn.checkNumber?.trim() || '').slice(0, 100) || null;

    if (isTransferPair && singleOffset) {
      const offsetCur = norm(singleOffset.currency);
      const feedCur = fx?.currency ?? null;
      const transferMemo = input.memo ?? txn.description ?? null;
      const tr = amt.lessThan(0)
        ? await createTransfer(tx, {
            date: feedDate,
            fromAccountId: bankGlAccountId,
            toAccountId: singleOffset.id,
            amount: absAmt,
            memo: transferMemo,
            ...(feedCur && !offsetCur
              ? { toAmount: homeAmt, homeAmount: homeAmt }
              : fx
                ? { exchangeRate: fx.rate.toFixed(8) }
                : {}),
          })
        : await createTransfer(tx, {
            date: feedDate,
            fromAccountId: singleOffset.id,
            toAccountId: bankGlAccountId,
            amount: feedCur && !offsetCur ? homeAmt : absAmt,
            memo: transferMemo,
            ...(feedCur && !offsetCur
              ? { toAmount: absAmt, homeAmount: homeAmt }
              : fx
                ? { exchangeRate: fx.rate.toFixed(8) }
                : {}),
          });
      entryId = tr.postedEntryId!;
      if (refText) await retitleEntry(tx, entryId, { reference: refText });
      createdDoc = { kind: 'transfer', id: tr.id };
    } else if ((isBank && amt.lessThan(0)) || isCC) {
      const fallbackPayee = (
        input.payee?.trim() ||
        txn.payee?.trim() ||
        txn.description?.trim() ||
        'Bank transaction'
      ).slice(0, 255);
      // Treat a bank outflow as a paper check ONLY when OFX explicitly labeled it CHECK, or when
      // a non-OFX source (CSV/QIF, no trnType) populated txn.checkNumber from its check column.
      // Never turn POS/ATM/DEBIT/FEE numeric trace IDs or typed confirmation numbers into checks
      // (which would advance the account's next check number).
      const isCheckOutflow =
        isBank &&
        amt.lessThan(0) &&
        (txn.trnType === 'CHECK' || (!txn.trnType && Boolean(txn.checkNumber?.trim()) && Boolean(refText)));
      const exp = await createExpense(tx, {
        date: feedDate,
        method: isCC ? 'credit_card' : isCheckOutflow ? 'check' : 'cash',
        isRefund: isCC && amt.greaterThan(0),
        paymentAccountId: bankGlAccountId,
        vendorId: input.vendorId ?? null,
        otherNameId: input.otherNameId ?? null,
        payeeName: !input.vendorId && !input.otherNameId ? fallbackPayee : null,
        reference: refText,
        checkDuplicateNumber: false,
        memo: input.memo ?? txn.description ?? null,
        ...(fx ? { currency: fx.currency, exchangeRate: fx.rate.toFixed(8) } : {}),
        lines: offsets.map((o) => ({
          accountId: o.accountId,
          amount: o.txnAmount,
          description: o.memo ?? input.memo ?? null,
          classId: o.classId,
          customerId: input.customerId ?? null,
        })),
      });
      entryId = exp.postedEntryId!;
      createdDoc = { kind: 'expense', id: exp.id };
    } else if (isDepTarget && amt.greaterThan(0) && !hasControlOffset) {
      const receivedFrom = input.customerId
        ? { entityType: 'customer' as const, entityId: input.customerId }
        : input.vendorId
          ? { entityType: 'vendor' as const, entityId: input.vendorId }
          : input.otherNameId
            ? { entityType: 'other' as const, entityId: input.otherNameId }
            : {};
      const dep = await createDeposit(tx, {
        depositAccountId: bankGlAccountId,
        date: feedDate,
        memo: input.memo ?? txn.description ?? null,
        ...(fx ? { exchangeRate: fx.rate.toFixed(8) } : {}),
        extraLines: offsets.map((o) => ({
          accountId: o.accountId,
          amount: o.txnAmount,
          description: o.memo ?? input.memo ?? null,
          classId: o.classId,
          ...receivedFrom,
        })),
      });
      entryId = dep.postedEntryId!;
      if (refText) await retitleEntry(tx, entryId, { reference: refText });
      createdDoc = { kind: 'deposit', id: dep.id };
    } else {
      const je = await postJournalEntry(tx, {
        date: feedDate,
        description,
        reference: refText ?? (input.memo ? input.memo.slice(0, 100) : undefined),
        sourceRef: `bank_transaction:${txn.id}`,
        lines: fallbackLines,
        ...(fx ? { currency: fx.currency, exchangeRate: fx.rate.toFixed(8) } : {}),
      });
      entryId = je.id;
      createdDoc = { kind: 'journal', id: je.id };
    }

    const [entry] = await tx.db
      .select()
      .from(journalEntries)
      .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, tx.companyId)));
    if (!entry) throw notFound('Journal entry');

    // Mark the staging row as matched. The matched=false guard in the WHERE makes
    // this race-safe: if another caller matched it since our read, zero rows come
    // back and the whole transaction (including the created document & GL entry) rolls back.
    const [updated] = await tx.db
      .update(bankTransactions)
      .set({
        matched: true,
        matchedEntryId: entry.id,
        ...(payeeText ? { payee: payeeText.slice(0, 255) } : {}),
      })
      .where(and(eq(bankTransactions.id, txn.id), eq(bankTransactions.matched, false), eq(bankTransactions.excluded, false)))
      .returning();
    if (!updated) throw await lineNoLongerOpen(tx, txn.id);

    await writeAudit(tx, {
      action: 'update',
      entityType: 'bank_transaction',
      entityId: txn.id,
      oldValues: { matched: false },
      newValues: {
        matched: true,
        matchedEntryId: entry.id,
        createdByCategorize: true,
        createdDoc,
        ...(fx ? { currency: fx.currency, exchangeRate: fx.rate.toFixed(8), homeAmount: homeAmt } : {}),
        ...(splits ? { splits } : {}),
        ...(splitLines ? { splitLines } : {}),
        ...(input.classId ? { classId: input.classId } : {}),
        ...(input.vendorId ? { vendorId: input.vendorId } : {}),
        ...(input.otherNameId ? { otherNameId: input.otherNameId } : {}),
        ...(input.customerId ? { customerId: input.customerId } : {}),
      },
    });

    // bankrules: remember the choice under the line's normalized description (learning + history).
    const pattern = patternOf(txn);
    if (pattern) {
      await tx.db.insert(bankCategorizationHistory).values({
        companyId: tx.companyId,
        bankTransactionId: txn.id,
        bankAccountId: txn.bankAccountId,
        journalEntryId: entry.id,
        pattern,
        direction: amt.greaterThan(0) ? 'in' : 'out',
        accountId: mainAccountId,
        classId: isSplit ? null : input.classId ?? null,
        payee: payeeText,
        split: isSplit,
        source: input.source ?? 'user',
        ruleId: input.ruleId ?? null,
      });
    }

    return { transaction: updated, entry, document: createdDoc };
  });
}

// ---------------------------------------------------------------------------
// Bulk: apply rules
// ---------------------------------------------------------------------------

/**
 * Run all active categorization rules against every unmatched bank transaction
 * for the given bank account, setting suggestedAccountId where a rule fires.
 * Returns the number of transactions updated.
 */
export async function bulkApplyRules(
  ctx: ServiceContext,
  bankAccountId: string,
): Promise<number> {
  // Validate the bank account belongs to this company.
  const [ba] = await ctx.db
    .select({ id: bankAccounts.id })
    .from(bankAccounts)
    .where(
      and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.companyId, ctx.companyId)),
    );
  if (!ba) throw notFound('Bank account');

  return applyRulesToAccount(ctx, bankAccountId);
}

// ---------------------------------------------------------------------------
// Bulk: categorize all suggested
// ---------------------------------------------------------------------------

/**
 * For every unmatched transaction whose suggestedAccountId a currently enabled rule still gives, call
 * `categorize` so it gets posted to the GL. Returns the count of categorized rows.
 */
export async function categorizeSuggested(
  ctx: ServiceContext,
  bankAccountId: string,
  /**
   * Foreign-currency account only: the rate typed on the review screen, used for every line this
   * run adds (as single Add and bulk accept do). Left out, each line takes the currency list's rate.
   */
  opts: { exchangeRate?: string | number | null } = {},
): Promise<number> {
  // Validate ownership.
  const [ba] = await ctx.db
    .select({ id: bankAccounts.id, accountId: bankAccounts.accountId })
    .from(bankAccounts)
    .where(
      and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.companyId, ctx.companyId)),
    );
  if (!ba) throw notFound('Bank account');
  // A rate that cannot be used is said once, up front: below, a line that fails is only skipped,
  // so a mistyped rate would otherwise add nothing and say nothing.
  if (opts.exchangeRate != null && opts.exchangeRate !== '') {
    const feedCurrency = await foreignCurrencyOfAccount(ctx, ba.accountId);
    if (feedCurrency) await currencyRate(ctx, feedCurrency, opts.exchangeRate);
  }

  const candidates = await ctx.db
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, ctx.companyId),
        eq(bankTransactions.bankAccountId, bankAccountId),
        eq(bankTransactions.matched, false),
        eq(bankTransactions.excluded, false),
        isNotNull(bankTransactions.suggestedAccountId),
      ),
    );

  // bankrules: suggestedAccountId was written by the rule pass at import time. Only post a line
  // when a rule that is live NOW still puts it in that account — a rule switched off, deleted or
  // edited since must not keep posting. These posts are the rule's doing, not a person's choice,
  // so they are recorded as source 'rule' (never counted towards learning offers).
  const rules = await activeBankRules(ctx);
  // A bulk post: never double-book or redo an Unmatch (lib/services/autoPostGuard.ts).
  const { autoPostBlockers } = await import('./autoPostGuard');
  const blockers = await autoPostBlockers(ctx, bankAccountId, candidates.map((t) => t.id));
  // Accounts made inactive since the rule was written. A person can still choose one on a line;
  // a rule must not go on posting there unseen, so its lines stay in review with the suggestion.
  const inactiveAccounts = new Set(
    (
      await ctx.db
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.isActive, false)))
    ).map((a) => a.id),
  );
  let count = 0;
  for (const txn of candidates) {
    if (!txn.suggestedAccountId || blockers.has(txn.id)) continue;
    const rule = pickRule(rules, txn);
    if (!rule || rule.setAccountId !== txn.suggestedAccountId || (rule.splits && rule.splits.length > 0)) {
      // Stale import-time suggestion: bring it in line with the live rules and skip the line.
      const live = rule?.setAccountId ?? null;
      await ctx.db
        .update(bankTransactions)
        .set({ suggestedAccountId: live })
        .where(and(eq(bankTransactions.id, txn.id), eq(bankTransactions.companyId, ctx.companyId)));
      continue;
    }
    if (inactiveAccounts.has(rule.setAccountId!)) continue;
    try {
      await inTransaction(ctx, async (tx) => {
        await categorize(tx, {
          bankTransactionId: txn.id,
          accountId: rule.setAccountId!,
          classId: rule.setClassId ?? null,
          payee: rule.setPayee ?? null,
          memo: rule.setMemo ?? null,
          exchangeRate: opts.exchangeRate ?? null,
          source: 'rule',
          ruleId: rule.id,
        });
        await noteRuleApplied(tx, rule.id);
      });
      count += 1;
    } catch (err) {
      // Skip individual failures (already matched, zero amount, etc.) — don't abort
      // batch. Each categorize call is atomic, so a failure leaves no partial state;
      // log it so partial batches are not silently invisible.
      console.warn(
        `[bankCategorize] categorizeSuggested: skipped txn ${txn.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Match to existing transaction (QB Bank Feeds "Match")
// ---------------------------------------------------------------------------

/** Days on either side of the feed date to search for match candidates. */
const MATCH_WINDOW_DAYS = 14;
/**
 * A check or payment written up to this many days BEFORE it cleared the bank is still offered (low
 * confidence; first when its number matches): checks often clear weeks later, and with no
 * candidate the person clicked Add and the expense was entered twice.
 */
const LATE_CLEARING_DAYS = 120;
const DAY_MS = 86_400_000;

/** Digit runs (2+ digits, leading zeros stripped) found in a string — check #s, refs. */
function digitTokens(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  for (const m of text.matchAll(/\d{2,}/g)) {
    out.add(m[0].replace(/^0+/, '') || '0');
  }
  return out;
}

/** Does the entry's reference (check number) appear in the feed line's checkNumber or text? */
function referenceMatches(
  entryReference: string | null,
  txn: { description: string | null; payee: string | null; checkNumber?: string | null },
): boolean {
  const ref = entryReference?.trim();
  if (!ref) return false;
  const refDigits = ref.replace(/\D/g, '').replace(/^0+/, '');
  const txnChk = txn.checkNumber?.trim();
  if (txnChk) {
    if (txnChk.toLowerCase() === ref.toLowerCase()) return true;
    const chkDigits = txnChk.replace(/\D/g, '').replace(/^0+/, '');
    if (refDigits && chkDigits && refDigits === chkDigits) return true;
  }
  const haystack = `${txn.description ?? ''} ${txn.payee ?? ''}`;
  if (refDigits && digitTokens(haystack).has(refDigits)) return true;
  return haystack.toLowerCase().includes(ref.toLowerCase());
}

/**
 * Suggest existing GL entries a staged bank transaction can be matched to.
 *
 * Candidates are POSTED journal entries whose net effect on the bank account's GL
 * account (debits − credits across all of the entry's lines on that account) equals
 * the feed line's signed amount — i.e. amount-equal AND sign-compatible — dated
 * within ±14 days (or, for money out and reference matches, up to 120 days before the line: a
 * check that cleared late), and not already matched by any other feed line.
 *
 * Ranking: exact check-number/reference matches first, then by date proximity.
 */
export async function suggestMatches(
  ctx: ServiceContext,
  bankTransactionId: string,
): Promise<MatchCandidate[]> {
  const txn = await loadTransaction(ctx, bankTransactionId);
  if (txn.matched) {
    throw new ServiceError('CONFLICT', 'Bank transaction is already matched/categorized.');
  }
  if (txn.excluded) {
    throw new ServiceError('CONFLICT', 'Bank transaction is excluded. Restore it first.');
  }
  const ba = await loadBankAccount(ctx, txn.bankAccountId);
  return (await matchCandidatesFor(ctx, ba, [txn])).get(txn.id) ?? [];
}

/**
 * Match candidates for EVERY line waiting for review on a bank account (or the listed ones), in
 * one pass: one read of the account's taken entries and one of its register around the lines'
 * dates. The review screen used to ask suggestMatches once per line — a first import of a year of
 * bank history fired thousands of requests, each re-reading every matched entry of the account,
 * and the screen took minutes to open.
 */
export async function suggestMatchesForAccount(
  ctx: ServiceContext,
  bankAccountId: string,
  opts: { bankTransactionIds?: string[] } = {},
): Promise<Record<string, MatchCandidate[]>> {
  const ba = await loadBankAccount(ctx, bankAccountId);
  let txns = await ctx.db
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, ctx.companyId),
        eq(bankTransactions.bankAccountId, bankAccountId),
        eq(bankTransactions.matched, false),
        eq(bankTransactions.excluded, false),
      ),
    );
  if (opts.bankTransactionIds) {
    const want = new Set(opts.bankTransactionIds);
    txns = txns.filter((t) => want.has(t.id));
  }
  const byLine = await matchCandidatesFor(ctx, ba, txns);
  return Object.fromEntries(txns.map((t) => [t.id, byLine.get(t.id) ?? []]));
}

interface EntryOnBank {
  entryNumber: number;
  date: Date;
  description: string;
  reference: string | null;
  sourceRef: string | null;
  net: ReturnType<typeof Money.of>;
}

async function matchCandidatesFor(
  ctx: ServiceContext,
  ba: { id: string; accountId: string },
  txns: Array<{ id: string; date: Date; amount: string; description: string | null; payee: string | null }>,
): Promise<Map<string, MatchCandidate[]>> {
  const out = new Map<string, MatchCandidate[]>();
  const live = txns.filter((t) => !Money.of(t.amount).isZero());
  if (live.length === 0) return out;
  // p1 fx: a foreign-currency account's feed is compared in the account's currency.
  const foreign = !!(await foreignCurrencyOfAccount(ctx, ba.accountId));

  const times = live.map((t) => new Date(t.date).getTime());
  const from = new Date(Math.min(...times) - LATE_CLEARING_DAYS * DAY_MS);
  const to = new Date(Math.max(...times) + MATCH_WINDOW_DAYS * DAY_MS);

  // Entries already linked by a feed line OF THIS BANK ACCOUNT (whether matched or created via
  // categorize) are taken — a register transaction clears each bank only once. A transfer between
  // two feed-connected accounts is one entry that appears on both feeds, so the other account's
  // link does not take it.
  const takenRows = await ctx.db
    .select({ entryId: bankTransactions.matchedEntryId })
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, ctx.companyId),
        eq(bankTransactions.bankAccountId, ba.id),
        isNotNull(bankTransactions.matchedEntryId),
      ),
    );
  const taken = new Set(takenRows.map((r) => r.entryId).filter((id): id is string => !!id));

  // All lines on the bank GL account from posted entries inside the lines' date window.
  const rows = await ctx.db
    .select({
      entryId: journalEntries.id,
      entryNumber: journalEntries.entryNumber,
      date: journalEntries.date,
      description: journalEntries.description,
      reference: journalEntries.reference,
      sourceRef: journalEntries.sourceRef,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      foreignAmount: journalEntryLines.foreignAmount,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        eq(journalEntryLines.accountId, ba.accountId),
        gte(journalEntries.date, from),
        lte(journalEntries.date, to),
      ),
    );

  // Net bank-GL effect per entry (an entry may hit the bank account on >1 line).
  const byEntry = new Map<string, EntryOnBank>();
  for (const r of rows) {
    const existing = byEntry.get(r.entryId);
    const delta = accountSigned(r, foreign);
    if (existing) {
      existing.net = existing.net.plus(delta);
    } else {
      byEntry.set(r.entryId, {
        entryNumber: r.entryNumber,
        date: new Date(r.date),
        description: r.description,
        reference: r.reference,
        sourceRef: r.sourceRef,
        net: delta,
      });
    }
  }
  // Untaken entries by net amount, so each line only looks at the entries of its own amount.
  const byAmount = new Map<string, Array<[string, EntryOnBank]>>();
  for (const [entryId, e] of byEntry) {
    if (taken.has(entryId)) continue;
    const key = toAmountString(e.net);
    const list = byAmount.get(key);
    if (list) list.push([entryId, e]);
    else byAmount.set(key, [[entryId, e]]);
  }

  for (const txn of live) {
    const txnDate = new Date(txn.date);
    const candidates: MatchCandidate[] = [];
    // Same amount key = amount-equal AND sign-compatible; then this line's own ±14-day window.
    for (const [entryId, e] of byAmount.get(toAmountString(txn.amount)) ?? []) {
      const diffMs = Math.abs(e.date.getTime() - txnDate.getTime());
      const refMatch = referenceMatches(e.reference, txn);
      const clearedLate =
        e.date.getTime() <= txnDate.getTime() && diffMs <= LATE_CLEARING_DAYS * DAY_MS && (refMatch || Money.isNegative(Money.of(txn.amount)));
      if (diffMs > MATCH_WINDOW_DAYS * DAY_MS && !clearedLate) continue;
      const dateDiffDays = Math.round(diffMs / DAY_MS);
      const score = refMatch ? 100 : Math.max(10, 90 - dateDiffDays * 5);
      const confidence: MatchConfidence =
        refMatch || dateDiffDays <= 3 ? 'high' : dateDiffDays <= 7 ? 'medium' : 'low';

      candidates.push({
        entryId,
        entryNumber: e.entryNumber,
        date: e.date,
        description: e.description,
        reference: e.reference,
        sourceRef: e.sourceRef,
        amount: toAmountString(e.net),
        dateDiffDays,
        referenceMatch: refMatch,
        confidence,
        score,
      });
    }
    candidates.sort((a, b) => {
      if (a.referenceMatch !== b.referenceMatch) return a.referenceMatch ? -1 : 1;
      if (a.dateDiffDays !== b.dateDiffDays) return a.dateDiffDays - b.dateDiffDays;
      return b.entryNumber - a.entryNumber;
    });
    out.set(txn.id, candidates);
  }
  return out;
}

/**
 * Match a staged bank transaction to an EXISTING posted journal entry —
 * the books already have the transaction, so NO new GL entry is posted.
 * Validates that the entry hits the bank account's GL account for exactly
 * the feed line's signed amount and is not already matched elsewhere.
 */
export async function matchTransaction(
  ctx: ServiceContext,
  bankTransactionId: string,
  journalEntryId: string,
) {
  // "Entry already matched on this feed" is checked in the same transaction as the match, so two
  // feed lines matched at once cannot both clear the same register transaction.
  return inTransaction(ctx, (tx) => matchTransactionInTx(tx, bankTransactionId, journalEntryId));
}

async function matchTransactionInTx(
  ctx: ServiceContext,
  bankTransactionId: string,
  journalEntryId: string,
) {
  const txn = await loadTransaction(ctx, bankTransactionId);
  if (txn.matched) {
    throw new ServiceError('CONFLICT', 'Bank transaction is already matched/categorized.');
  }
  if (txn.excluded) {
    throw new ServiceError('CONFLICT', 'Bank transaction is excluded. Restore it first.');
  }

  const ba = await loadBankAccount(ctx, txn.bankAccountId);

  const [entry] = await ctx.db
    .select()
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.id, journalEntryId),
        eq(journalEntries.companyId, ctx.companyId),
      ),
    );
  if (!entry) throw notFound('Journal entry');
  if (entry.status !== 'posted') {
    throw validation('Only posted journal entries can be matched.');
  }

  // The entry must net to exactly the feed amount on the bank GL account (in the account's own
  // currency for a foreign-currency account — p1 fx).
  const foreign = !!(await foreignCurrencyOfAccount(ctx, ba.accountId));
  const lines = await ctx.db
    .select({
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      foreignAmount: journalEntryLines.foreignAmount,
    })
    .from(journalEntryLines)
    .where(
      and(
        eq(journalEntryLines.journalEntryId, entry.id),
        eq(journalEntryLines.accountId, ba.accountId),
      ),
    );
  if (lines.length === 0) {
    throw validation('Journal entry does not touch this bank account’s GL account.');
  }
  let net = Money.zero();
  for (const l of lines) net = net.plus(accountSigned(l, foreign));
  if (!Money.eq(net, txn.amount)) {
    throw validation(
      `Journal entry's effect on the bank account (${toAmountString(net)}) does not equal the bank transaction amount (${toAmountString(txn.amount)}).`,
    );
  }

  // One register transaction can clear each bank account's feed only once (a transfer's entry
  // may be matched once on each of its two accounts' feeds).
  const [alreadyTaken] = await ctx.db
    .select({ id: bankTransactions.id })
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, ctx.companyId),
        eq(bankTransactions.bankAccountId, txn.bankAccountId),
        eq(bankTransactions.matchedEntryId, entry.id),
      ),
    )
    .limit(1);
  if (alreadyTaken) {
    throw new ServiceError(
      'CONFLICT',
      'That journal entry is already matched to another bank-feed transaction.',
    );
  }

  return inTransaction(ctx, async (tx) => {
    // matched=false guard makes this race-safe (see categorize).
    const [updated] = await tx.db
      .update(bankTransactions)
      .set({ matched: true, matchedEntryId: entry.id })
      .where(and(eq(bankTransactions.id, txn.id), eq(bankTransactions.matched, false), eq(bankTransactions.excluded, false)))
      .returning();
    if (!updated) throw await lineNoLongerOpen(tx, txn.id);

    await writeAudit(tx, {
      action: 'update',
      entityType: 'bank_transaction',
      entityId: txn.id,
      oldValues: { matched: false, matchedEntryId: null },
      newValues: { matched: true, matchedEntryId: entry.id, matchType: 'matched_existing' },
    });

    return { transaction: updated, entry };
  });
}

// ---------------------------------------------------------------------------
// Exclude / restore (QB Bank Feeds "Exclude")
// ---------------------------------------------------------------------------

/**
 * Exclude a staged bank transaction from review (duplicate / personal charge).
 * Excluded rows leave the review queue but stay in the table for restore.
 */
/**
 * Why a line that was open when it was read can no longer be marked. The writes that match,
 * categorize or exclude a line all require it to be still unmatched AND still not excluded: with
 * only "unmatched" checked, a line excluded in another window between the read and the write was
 * categorized anyway and ended up excluded with a posted entry behind it.
 */
async function lineNoLongerOpen(ctx: ServiceContext, id: string, doing: 'categorizing' | 'excluding' = 'categorizing'): Promise<ServiceError> {
  const [now] = await ctx.db
    .select({ matched: bankTransactions.matched, excluded: bankTransactions.excluded })
    .from(bankTransactions)
    .where(eq(bankTransactions.id, id));
  if (now?.excluded && !now.matched) {
    return new ServiceError(
      'CONFLICT',
      doing === 'excluding' ? 'Bank transaction is already excluded.' : 'Bank transaction is excluded. Restore it before categorizing.',
    );
  }
  return new ServiceError('CONFLICT', 'Bank transaction is already matched/categorized.');
}

export async function excludeTransaction(ctx: ServiceContext, bankTransactionId: string) {
  const txn = await loadTransaction(ctx, bankTransactionId);
  if (txn.matched) {
    throw new ServiceError(
      'CONFLICT',
      'Bank transaction is already matched/categorized. Unmatch it before excluding.',
    );
  }
  if (txn.excluded) {
    throw new ServiceError('CONFLICT', 'Bank transaction is already excluded.');
  }

  return inTransaction(ctx, async (tx) => {
    const [updated] = await tx.db
      .update(bankTransactions)
      .set({ excluded: true })
      .where(and(eq(bankTransactions.id, txn.id), eq(bankTransactions.matched, false), eq(bankTransactions.excluded, false)))
      .returning();
    if (!updated) throw await lineNoLongerOpen(tx, txn.id, 'excluding');

    await writeAudit(tx, {
      action: 'update',
      entityType: 'bank_transaction',
      entityId: txn.id,
      oldValues: { excluded: false },
      newValues: { excluded: true },
    });

    return updated;
  });
}

/** Restore an excluded bank transaction back into the review queue. */
export async function restoreExcluded(ctx: ServiceContext, bankTransactionId: string) {
  const txn = await loadTransaction(ctx, bankTransactionId);
  if (!txn.excluded) {
    throw new ServiceError('CONFLICT', 'Bank transaction is not excluded.');
  }

  return inTransaction(ctx, async (tx) => {
    const [updated] = await tx.db
      .update(bankTransactions)
      .set({ excluded: false })
      .where(eq(bankTransactions.id, txn.id))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'bank_transaction',
      entityId: txn.id,
      oldValues: { excluded: true },
      newValues: { excluded: false },
    });

    return updated;
  });
}

// ---------------------------------------------------------------------------
// Matched lines follow their transaction (void / edit)
// ---------------------------------------------------------------------------

/**
 * The posted entry that replaced `entryId` when its document was edited (void + re-post): the
 * document's audit row names the old and new postedEntryId, a journal entry edit names
 * `replacedBy`. Follows a few edits in a row; null when the entry was simply voided.
 */
async function replacementEntry(ctx: ServiceContext, entryId: string): Promise<string | null> {
  let cur = entryId;
  for (let hop = 0; hop < 10; hop++) {
    const [row] = await ctx.db
      .select({ next: sql<string | null>`COALESCE(${auditLogs.newValues}->>'replacedBy', ${auditLogs.newValues}->>'postedEntryId')` })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.companyId, ctx.companyId),
          eq(auditLogs.action, 'update'),
          or(
            and(eq(auditLogs.entityType, 'journal_entry'), eq(auditLogs.entityId, cur), sql`${auditLogs.newValues}->>'replacedBy' IS NOT NULL`),
            and(
              sql`${auditLogs.oldValues}->>'postedEntryId' = ${cur}`,
              sql`${auditLogs.newValues}->>'postedEntryId' IS NOT NULL`,
              sql`${auditLogs.newValues}->>'postedEntryId' <> ${cur}`,
            ),
          ),
        ),
      )
      .orderBy(desc(auditLogs.createdAt))
      .limit(1);
    const next = row?.next;
    if (!next || !/^[0-9a-f-]{36}$/i.test(next)) return null;
    const [entry] = await ctx.db
      .select({ status: journalEntries.status })
      .from(journalEntries)
      .where(and(eq(journalEntries.id, next), eq(journalEntries.companyId, ctx.companyId)));
    if (!entry) return null;
    if (entry.status === 'posted') return next;
    cur = next;
  }
  return null;
}

/**
 * QB: deleting or voiding a transaction a downloaded bank line was matched to puts the line back
 * in "For Review"; editing it keeps the match. Bank-feed lines matched to an entry that has since
 * been voided used to stay "added" for good — the bank showed money the books no longer had and
 * the line never came back to review. For every such line of the account: when the transaction
 * was edited (re-posted) and its new entry still moves the feed amount on this bank account, the
 * match follows it; otherwise the line returns to review. Runs when the bank feed is opened
 * (runAutoRules). Returns how many lines were re-pointed / returned.
 */
export async function resyncFeedMatches(
  ctx: ServiceContext,
  bankAccountId?: string,
): Promise<{ repointed: number; returned: number }> {
  const out = { repointed: 0, returned: 0 };
  const stale = await ctx.db
    .select({
      id: bankTransactions.id,
      bankAccountId: bankTransactions.bankAccountId,
      amount: bankTransactions.amount,
      matchedEntryId: bankTransactions.matchedEntryId,
    })
    .from(bankTransactions)
    .innerJoin(journalEntries, eq(journalEntries.id, bankTransactions.matchedEntryId))
    .where(
      and(
        eq(bankTransactions.companyId, ctx.companyId),
        eq(bankTransactions.matched, true),
        ne(journalEntries.status, 'posted'),
        ...(bankAccountId ? [eq(bankTransactions.bankAccountId, bankAccountId)] : []),
      ),
    );
  for (const s of stale) {
    if (!s.matchedEntryId) continue;
    await inTransaction(ctx, async (tx) => {
      const ba = await loadBankAccount(tx, s.bankAccountId);
      const foreign = !!(await foreignCurrencyOfAccount(tx, ba.accountId));
      let next = await replacementEntry(tx, s.matchedEntryId!);
      if (next) {
        const lines = await tx.db
          .select({ debit: journalEntryLines.debit, credit: journalEntryLines.credit, foreignAmount: journalEntryLines.foreignAmount })
          .from(journalEntryLines)
          .where(and(eq(journalEntryLines.journalEntryId, next), eq(journalEntryLines.accountId, ba.accountId)));
        let net = Money.zero();
        for (const l of lines) net = net.plus(accountSigned(l, foreign));
        const [taken] = await tx.db
          .select({ id: bankTransactions.id })
          .from(bankTransactions)
          .where(
            and(
              eq(bankTransactions.companyId, tx.companyId),
              eq(bankTransactions.bankAccountId, s.bankAccountId),
              eq(bankTransactions.matchedEntryId, next),
              ne(bankTransactions.id, s.id),
            ),
          )
          .limit(1);
        if (lines.length === 0 || !Money.eq(net, s.amount) || taken) next = null;
      }
      const [updated] = await tx.db
        .update(bankTransactions)
        .set(next ? { matchedEntryId: next } : { matched: false, matchedEntryId: null })
        .where(and(eq(bankTransactions.id, s.id), eq(bankTransactions.matchedEntryId, s.matchedEntryId!)))
        .returning({ id: bankTransactions.id });
      if (!updated) return;
      await writeAudit(tx, {
        action: 'update',
        entityType: 'bank_transaction',
        entityId: s.id,
        oldValues: { matched: true, matchedEntryId: s.matchedEntryId },
        newValues: next
          ? { matched: true, matchedEntryId: next, matchType: 'followed_edit' }
          : { matched: false, matchedEntryId: null, matchType: 'returned_to_review', reason: 'matched transaction was voided' },
      });
      if (next) out.repointed += 1;
      else out.returned += 1;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unmatch (undo)
// ---------------------------------------------------------------------------

/**
 * Reverse a categorization or a match:
 *  - If the linked entry was CREATED by `categorize` (sourceRef
 *    "bank_transaction:<id>"), void it — it exists only because of the feed line.
 *  - If the feed line was MATCHED to a pre-existing entry, the entry stays
 *    posted (the books had it before the feed) — only the link is cleared.
 *  - Either way, clears matched + matchedEntryId on the bank transaction row.
 */
export async function unmatch(ctx: ServiceContext, bankTransactionId: string) {
  const txn = await loadTransaction(ctx, bankTransactionId);
  if (!txn.matched || !txn.matchedEntryId) {
    throw new ServiceError('CONFLICT', 'Bank transaction is not currently matched.');
  }

  // Was the linked entry/document CREATED by `categorize` for THIS feed line?
  const [entry] = await ctx.db
    .select({ id: journalEntries.id, sourceRef: journalEntries.sourceRef, status: journalEntries.status })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.id, txn.matchedEntryId),
        eq(journalEntries.companyId, ctx.companyId),
      ),
    );

  let createdDoc: CreatedBankDocument | null = null;
  if (entry && entry.sourceRef === `bank_transaction:${txn.id}`) {
    createdDoc = { kind: 'journal', id: entry.id };
  } else if (entry) {
    const recentAudits = await ctx.db
      .select({ newValues: auditLogs.newValues })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.companyId, ctx.companyId),
          eq(auditLogs.entityType, 'bank_transaction'),
          eq(auditLogs.entityId, txn.id),
        ),
      )
      .orderBy(desc(auditLogs.createdAt))
      .limit(20);
    for (const a of recentAudits) {
      const nv = (a.newValues ?? {}) as {
        matchedEntryId?: string;
        matchType?: string;
        createdByCategorize?: boolean;
        createdDoc?: CreatedBankDocument;
      };
      // Stop searching once we hit an explicit Match-to-existing event for this entry.
      if (nv.matchType === 'matched_existing' && nv.matchedEntryId === txn.matchedEntryId) break;
      if (nv.createdByCategorize && nv.createdDoc?.id && nv.createdDoc?.kind) {
        const expectedPrefix =
          nv.createdDoc.kind === 'journal'
            ? `bank_transaction:${txn.id}`
            : `${nv.createdDoc.kind}:${nv.createdDoc.id}`;
        if (nv.matchedEntryId === txn.matchedEntryId || entry.sourceRef === expectedPrefix) {
          createdDoc = nv.createdDoc;
          break;
        }
      }
    }
  }
  const ownEntry = !!createdDoc;

  // A categorized transfer can also be matched on the other account's feed. Voiding it here would
  // leave that feed line linked to a void entry — unmatch the other line first.
  if (ownEntry) {
    const [otherLink] = await ctx.db
      .select({ id: bankTransactions.id })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.companyId, ctx.companyId),
          eq(bankTransactions.matchedEntryId, txn.matchedEntryId),
          ne(bankTransactions.id, txn.id),
        ),
      )
      .limit(1);
    if (otherLink) {
      throw new ServiceError(
        'CONFLICT',
        'This transaction is also matched on another bank account’s feed. Undo that match first.',
      );
    }
  }

  // Void + flag-clear + audit in ONE transaction so the document/GL entry and staging row never
  // diverge. All void helpers throw CONFLICT if any line was cleared in a completed reconciliation.
  return inTransaction(ctx, async (tx) => {
    if (createdDoc && entry?.status === 'posted') {
      if (createdDoc.kind === 'expense') {
        await voidExpense(tx, createdDoc.id);
      } else if (createdDoc.kind === 'deposit') {
        await voidDeposit(tx, createdDoc.id);
      } else if (createdDoc.kind === 'transfer') {
        await voidTransfer(tx, createdDoc.id);
      } else {
        await voidJournalEntry(tx, txn.matchedEntryId!);
      }
    }
    // Matched-to-existing: leave the entry posted; just unlink below.

    // Clear the match flags.
    const [updated] = await tx.db
      .update(bankTransactions)
      .set({ matched: false, matchedEntryId: null })
      .where(eq(bankTransactions.id, txn.id))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'bank_transaction',
      entityId: txn.id,
      oldValues: { matched: true, matchedEntryId: txn.matchedEntryId },
      newValues: {
        matched: false,
        matchedEntryId: null,
        voidedEntry: ownEntry,
        ...(createdDoc ? { voidedDoc: createdDoc } : {}),
      },
    });

    return updated;
  });
}
