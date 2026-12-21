/**
 * Bank feed rules (team bankrules) — management, learning offers and testing.
 *
 * A rule = conditions (up to five description / payee text conditions joined by "all" or "any",
 * each contains / doesn't contain / starts with / ends with / is exactly / wildcard pattern; plus
 * money in / out, amount equals or range, bank account) + actions (account or a
 * percentage split, class, payee name, memo) + a mode ('suggest' pre-fills the review screen,
 * 'auto' posts on its own) + priority order + an on/off switch. Rules live in transaction_rules
 * (extended by migration 0048); evaluation is the pure code in lib/bankRules/core.ts, shared with
 * the legacy rules service (lib/services/rules.ts) used at import time.
 *
 * Learning: every categorization through bankCategorize.categorize is recorded in
 * bank_categorization_history under the line's normalized description. Once the user sends the
 * same pattern to the same account (and class) LEARN_THRESHOLD times without a rule covering it,
 * `ruleOffers` proposes "Always categorize SHELL OIL as Fuel?"; accepting creates a learned rule,
 * "No thanks" stores a dismissal so the offer does not come back.
 *
 * Every query is scoped by ctx.companyId; every referenced id is checked with assertRefInCompany.
 */
import { and, desc, eq, gte, inArray, isNotNull, max, sql } from 'drizzle-orm';
import {
  accounts,
  bankAccounts,
  bankCategorizationHistory,
  bankRuleDismissals,
  bankTransactions,
  classes,
  journalEntries,
  transactionRules,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import {
  type ServiceContext,
  ServiceError,
  assertRefInCompany,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { glHistoryPatterns } from './historyPatterns';
import {
  LEARN_THRESHOLD,
  MAX_RULE_CONDITIONS,
  RULE_DIRECTIONS,
  RULE_FIELDS,
  RULE_JOINS,
  RULE_MODES,
  RULE_OPERATORS,
  RULE_TEXT_FIELDS,
  patternOf,
  patternNamesNoPayee,
  pickRule,
  ruleMatches,
  sortRules,
  splitError,
  type RuleCondition,
  type RuleDirection,
  type RuleField,
  type RuleJoin,
  type RuleLike,
  type RuleMode,
  type RuleOperator,
  type RuleSplit,
} from '@/lib/bankRules/core';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';

export type BankRule = typeof transactionRules.$inferSelect;

export interface BankRuleInput {
  name: string;
  matchField?: RuleField;
  matchOperator?: RuleOperator;
  matchValue?: string | null;
  /**
   * Text conditions after the first one (matchField / matchOperator / matchValue), at most
   * MAX_RULE_CONDITIONS - 1. Null or [] = a single-condition rule.
   */
  moreConditions?: RuleCondition[] | null;
  /** How the text conditions combine: 'all' (default) or 'any'. */
  conditionJoin?: RuleJoin;
  bankAccountId?: string | null;
  direction?: RuleDirection;
  /** Absolute amount bounds (strings). Set both equal for "amount equals". */
  amountMin?: string | null;
  amountMax?: string | null;
  setAccountId?: string | null;
  setClassId?: string | null;
  setPayee?: string | null;
  setMemo?: string | null;
  splits?: RuleSplit[] | null;
  mode?: RuleMode;
  enabled?: boolean;
  /** Higher = checked first. Default: above every existing rule. */
  priority?: number;
  learned?: boolean;
}

const MAX_TEXT = 255;
/** Rule priorities are small integers; anything outside this range is a client bug. */
export const MAX_PRIORITY = 1_000_000;

function checkPriority(priority: number | undefined | null): void {
  if (priority === undefined || priority === null) return;
  if (!Number.isInteger(priority) || Math.abs(priority) > MAX_PRIORITY) {
    throw validation(`Priority must be a whole number between -${MAX_PRIORITY.toLocaleString('en-US')} and ${MAX_PRIORITY.toLocaleString('en-US')}.`);
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** All rules (enabled and disabled; deleted ones excluded) in the order they are checked. */
export async function listBankRules(ctx: ServiceContext): Promise<BankRule[]> {
  const rows = await ctx.db
    .select()
    .from(transactionRules)
    .where(and(eq(transactionRules.companyId, ctx.companyId), eq(transactionRules.isActive, true)));
  return sortRules(rows);
}

/** Rules that can fire (enabled + not deleted), in precedence order. */
export async function activeBankRules(ctx: ServiceContext): Promise<BankRule[]> {
  return (await listBankRules(ctx)).filter((r) => r.enabled);
}

export async function getBankRule(ctx: ServiceContext, id: string): Promise<BankRule> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Rule');
  const [row] = await ctx.db
    .select()
    .from(transactionRules)
    .where(and(eq(transactionRules.id, id), eq(transactionRules.companyId, ctx.companyId), eq(transactionRules.isActive, true)));
  if (!row) throw notFound('Rule');
  return row;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function amountOrNull(v: string | number | null | undefined, label: string): string | null {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  let d;
  try {
    d = Money.of(String(v).trim());
  } catch {
    throw validation(`${label} must be a number.`);
  }
  if (d.isNegative()) throw validation(`${label} cannot be negative — use "Money in / out" for the direction.`);
  if (d.decimalPlaces() > 2) throw validation(`${label} can have at most 2 decimal places.`);
  return toAmountString(d);
}

function trimOrNull(v: string | null | undefined, label: string): string | null {
  const t = (v ?? '').trim();
  if (!t) return null;
  if (t.length > MAX_TEXT) throw validation(`${label} is too long (max ${MAX_TEXT} characters).`);
  return t;
}

export type RuleValues = Omit<typeof transactionRules.$inferInsert, 'id' | 'companyId' | 'createdAt'>;

/**
 * Check a rule's input and return the column values to save. Exported for the rule file import
 * (lib/services/bankRulesTransfer.ts), which checks every row of a file before saving any.
 */
export async function validateBankRuleInput(
  ctx: ServiceContext,
  input: BankRuleInput,
  opts: { keepAccountIds?: ReadonlySet<string> } = {},
): Promise<RuleValues> {
  return validateInput(ctx, input, opts);
}

async function validateInput(
  ctx: ServiceContext,
  input: BankRuleInput,
  opts: { conditionsOnly?: boolean; keepAccountIds?: ReadonlySet<string> } = {},
): Promise<RuleValues> {
  const name = (input.name ?? '').trim() || (opts.conditionsOnly ? 'Draft rule' : '');
  if (!name) throw validation('Give the rule a name.');
  if (name.length > MAX_TEXT) throw validation(`Rule name is too long (max ${MAX_TEXT} characters).`);

  const matchField = input.matchField ?? 'description';
  if (!RULE_FIELDS.includes(matchField)) throw validation(`Unknown field "${matchField}".`);
  const matchOperator = input.matchOperator ?? 'contains';
  if (!RULE_OPERATORS.includes(matchOperator)) throw validation(`Unknown condition "${matchOperator}".`);
  const matchValue = trimOrNull(input.matchValue, 'Text to match') ?? '';
  if (matchOperator === 'pattern' && matchValue && !/[^*?\s]/.test(matchValue)) {
    throw validation('A pattern needs at least one letter or number besides * and ?.');
  }
  // Further text conditions (0099). The first one stays in the three fields above.
  const moreIn = input.moreConditions ?? [];
  if (!Array.isArray(moreIn)) throw validation('The extra conditions must be a list.');
  if (moreIn.length > MAX_RULE_CONDITIONS - 1) {
    throw validation(`A rule can have at most ${MAX_RULE_CONDITIONS} text conditions.`);
  }
  const moreConditions: RuleCondition[] = [];
  for (const c of moreIn) {
    const field = c?.field ?? 'any';
    if (!RULE_TEXT_FIELDS.includes(field)) throw validation(`Unknown field "${field}" in an extra condition.`);
    const operator = c?.operator ?? 'contains';
    if (!RULE_OPERATORS.includes(operator)) throw validation(`Unknown condition "${operator}".`);
    const value = trimOrNull(c?.value, 'Text to match');
    if (!value) throw validation('Every condition needs its text. Fill it in or remove the empty condition.');
    if (operator === 'pattern' && !/[^*?\s]/.test(value)) {
      throw validation('A pattern needs at least one letter or number besides * and ?.');
    }
    moreConditions.push({ field, operator, value });
  }
  if (moreConditions.length > 0 && (!matchValue || matchField === 'amount')) {
    throw validation('Fill in the first text condition before adding more.');
  }
  const conditionJoin = input.conditionJoin ?? 'all';
  if (!RULE_JOINS.includes(conditionJoin)) throw validation(`Unknown way to combine conditions "${conditionJoin}".`);
  const direction = input.direction ?? 'any';
  if (!RULE_DIRECTIONS.includes(direction)) throw validation(`Unknown direction "${direction}".`);
  const amountMin = amountOrNull(input.amountMin, 'Smallest amount');
  const amountMax = amountOrNull(input.amountMax, 'Largest amount');
  if (amountMin && amountMax && Money.gt(amountMin, amountMax)) {
    throw validation('The smallest amount is bigger than the largest amount.');
  }
  const bankAccountId = input.bankAccountId || null;
  if (bankAccountId) await assertRefInCompany(ctx, bankAccounts, bankAccountId, 'Bank account');

  if (!matchValue && !amountMin && !amountMax && !bankAccountId && direction === 'any') {
    throw validation('Add at least one condition (text, amount, money in/out or bank account).');
  }

  const mode = input.mode ?? 'suggest';
  if (!RULE_MODES.includes(mode)) throw validation(`Unknown mode "${mode}".`);

  const splits = input.splits && input.splits.length > 0 ? input.splits.map((s) => ({
    accountId: s.accountId,
    classId: s.classId || null,
    percent: String(s.percent ?? '').trim(),
  })) : null;
  if (splits) {
    const err = splitError(splits);
    if (err) throw validation(err);
    for (const s of splits) {
      await assertRefInCompany(ctx, accounts, s.accountId, 'Split account');
      if (s.classId) await assertRefInCompany(ctx, classes, s.classId, 'Split class');
    }
  }
  const setAccountId = splits ? null : input.setAccountId || null;
  if (!splits && !setAccountId && !opts.conditionsOnly) {
    throw validation('Choose the account this rule puts transactions in.');
  }
  if (setAccountId) await assertRefInCompany(ctx, accounts, setAccountId, 'Account');
  // A bank-feed line can't be added to Undeposited Funds or an inventory asset account
  // (bankCategorize.categorize refuses it), so a rule pointing there could never post a line —
  // an "Add automatically" rule skipped every line it matched. Rules saved before keep theirs.
  const targets = [...(setAccountId ? [setAccountId] : []), ...(splits ?? []).map((s) => s.accountId)];
  for (const id of new Set(targets)) {
    if (opts.conditionsOnly || opts.keepAccountIds?.has(id)) continue;
    const [a] = await ctx.db
      .select({ name: accounts.name, type: accounts.type, subtype: accounts.subtype })
      .from(accounts)
      .where(and(eq(accounts.id, id), eq(accounts.companyId, ctx.companyId)));
    const reason = a ? subledgerAccountReason(a) : null;
    if (reason) throw validation(`${reason} A bank rule can't put transactions there.`);
  }
  const setClassId = input.setClassId || null;
  if (setClassId) await assertRefInCompany(ctx, classes, setClassId, 'Class');

  return {
    name,
    matchField,
    matchOperator,
    matchValue,
    moreConditions: moreConditions.length > 0 ? moreConditions : null,
    // With a single condition there is nothing to combine: keep the column at its default.
    conditionJoin: moreConditions.length > 0 ? conditionJoin : 'all',
    bankAccountId,
    direction,
    amountMin,
    amountMax,
    setAccountId,
    setClassId,
    setPayee: trimOrNull(input.setPayee, 'Payee'),
    setMemo: trimOrNull(input.setMemo, 'Memo'),
    splits,
    mode,
    enabled: input.enabled ?? true,
    learned: input.learned ?? false,
  };
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

async function topPriority(ctx: ServiceContext): Promise<number> {
  const [row] = await ctx.db
    .select({ p: max(transactionRules.priority) })
    .from(transactionRules)
    .where(and(eq(transactionRules.companyId, ctx.companyId), eq(transactionRules.isActive, true)));
  return row?.p ?? 0;
}

export async function createBankRule(ctx: ServiceContext, input: BankRuleInput): Promise<BankRule> {
  checkPriority(input.priority);
  const values = await validateInput(ctx, input);
  return inTransaction(ctx, async (tx) => {
    const priority = Number.isInteger(input.priority) ? input.priority! : (await topPriority(tx)) + 1;
    const [row] = await tx.db
      .insert(transactionRules)
      .values({ ...values, priority, companyId: tx.companyId })
      .returning();
    await writeAudit(tx, { action: 'create', entityType: 'transaction_rule', entityId: row.id, newValues: row });
    return row;
  });
}

/**
 * Update a rule. `expectedUpdatedAt` (the version the editor loaded) turns on record locking:
 * when someone else saved the rule in the meantime the save is refused with CONFLICT.
 */
export async function updateBankRule(
  ctx: ServiceContext,
  id: string,
  input: Partial<BankRuleInput>,
  expectedUpdatedAt?: string | Date | null,
): Promise<BankRule> {
  checkPriority(input.priority);
  const before = await getBankRule(ctx, id);
  const merged: BankRuleInput = {
    name: input.name ?? before.name,
    matchField: input.matchField ?? (before.matchField as RuleField),
    matchOperator: input.matchOperator ?? (before.matchOperator as RuleOperator),
    matchValue: input.matchValue !== undefined ? input.matchValue : before.matchValue,
    moreConditions: input.moreConditions !== undefined ? input.moreConditions : (before.moreConditions as RuleCondition[] | null),
    conditionJoin: input.conditionJoin ?? (before.conditionJoin as RuleJoin),
    bankAccountId: input.bankAccountId !== undefined ? input.bankAccountId : before.bankAccountId,
    direction: input.direction ?? (before.direction as RuleDirection),
    amountMin: input.amountMin !== undefined ? input.amountMin : before.amountMin,
    amountMax: input.amountMax !== undefined ? input.amountMax : before.amountMax,
    setAccountId: input.setAccountId !== undefined ? input.setAccountId : before.setAccountId,
    setClassId: input.setClassId !== undefined ? input.setClassId : before.setClassId,
    setPayee: input.setPayee !== undefined ? input.setPayee : before.setPayee,
    setMemo: input.setMemo !== undefined ? input.setMemo : before.setMemo,
    splits: input.splits !== undefined ? input.splits : before.splits,
    mode: input.mode ?? (before.mode as RuleMode),
    enabled: input.enabled ?? before.enabled,
    learned: before.learned,
  };
  const keepAccountIds = new Set([...(before.setAccountId ? [before.setAccountId] : []), ...(before.splits ?? []).map((s) => s.accountId)]);
  const values = await validateInput(ctx, merged, { keepAccountIds });
  return inTransaction(ctx, async (tx) => {
    const conds = [eq(transactionRules.id, id), eq(transactionRules.companyId, tx.companyId), eq(transactionRules.isActive, true)];
    // Lock the row, then compare versions at millisecond precision (what JSON round-trips).
    const [locked] = await tx.db.select().from(transactionRules).where(and(...conds)).for('update');
    if (!locked) throw notFound('Rule');
    if (expectedUpdatedAt) {
      const want = new Date(expectedUpdatedAt);
      if (Number.isNaN(want.getTime())) throw validation('Invalid record version.');
      if (locked.updatedAt.getTime() !== want.getTime()) throw staleRule(locked);
    }
    const now = new Date(Math.max(Date.now(), locked.updatedAt.getTime() + 1));
    const [row] = await tx.db
      .update(transactionRules)
      .set({ ...values, ...(Number.isInteger(input.priority) ? { priority: input.priority } : {}), updatedAt: now })
      .where(and(...conds))
      .returning();
    if (!row) throw notFound('Rule');
    await writeAudit(tx, { action: 'update', entityType: 'transaction_rule', entityId: id, oldValues: before, newValues: row });
    await refreshStaleSuggestions(tx);
    return row;
  });
}

function staleRule(r: BankRule) {
  return new ServiceError('CONFLICT', 'This rule was changed by someone else. Reload to see the latest.', {
    staleVersion: true,
    entity: 'transaction_rule',
    id: r.id,
    currentUpdatedAt: r.updatedAt.toISOString(),
  });
}

/** Delete a rule (soft: is_active = false, kept for the audit trail). */
export async function deleteBankRule(ctx: ServiceContext, id: string): Promise<void> {
  const before = await getBankRule(ctx, id);
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .update(transactionRules)
      .set({ isActive: false, enabled: false, updatedAt: new Date() })
      .where(and(eq(transactionRules.id, id), eq(transactionRules.companyId, tx.companyId)));
    await writeAudit(tx, { action: 'delete', entityType: 'transaction_rule', entityId: id, oldValues: before, newValues: { isActive: false } });
    await refreshStaleSuggestions(tx);
  });
}

/**
 * Re-check the import-time suggestion (bank_transactions.suggested_account_id, written by the
 * rule pass at import / "Apply rules") of every unreviewed line against the rules as they are
 * NOW. Called after a rule is edited, switched off or deleted, so a rule that no longer fires
 * cannot keep pre-filling the review screen or feeding "Add all suggested". A line whose current
 * winning rule gives another account is moved to it; a line no live rule covers is cleared.
 * Returns the number of lines changed.
 */
export async function refreshStaleSuggestions(ctx: ServiceContext, opts: { bankAccountId?: string } = {}): Promise<number> {
  const conds = [
    eq(bankTransactions.companyId, ctx.companyId),
    eq(bankTransactions.matched, false),
    isNotNull(bankTransactions.suggestedAccountId),
  ];
  if (opts.bankAccountId) conds.push(eq(bankTransactions.bankAccountId, opts.bankAccountId));
  const lines = await ctx.db
    .select({
      id: bankTransactions.id,
      description: bankTransactions.description,
      payee: bankTransactions.payee,
      bankPayee: bankTransactions.bankPayee,
      amount: bankTransactions.amount,
      bankAccountId: bankTransactions.bankAccountId,
      suggestedAccountId: bankTransactions.suggestedAccountId,
    })
    .from(bankTransactions)
    .where(and(...conds));
  if (lines.length === 0) return 0;
  const rules = await activeBankRules(ctx);
  let changed = 0;
  for (const t of lines) {
    const live = pickRule(rules, t)?.setAccountId ?? null;
    if (live === t.suggestedAccountId) continue;
    await ctx.db
      .update(bankTransactions)
      .set({ suggestedAccountId: live })
      .where(and(eq(bankTransactions.id, t.id), eq(bankTransactions.companyId, ctx.companyId)));
    changed += 1;
  }
  return changed;
}

/**
 * Reorder: `orderedIds` is the complete list of the company's rules, first = checked first.
 * Priorities are rewritten n..1 so the order is explicit and stable.
 */
export async function reorderBankRules(ctx: ServiceContext, orderedIds: string[]): Promise<BankRule[]> {
  const current = await listBankRules(ctx);
  const known = new Set(current.map((r) => r.id));
  const unique = new Set(orderedIds);
  if (unique.size !== orderedIds.length) throw validation('A rule is listed twice.');
  for (const id of orderedIds) if (!known.has(id)) throw validation('A rule in the new order does not exist in this company.');
  if (orderedIds.length !== current.length) throw validation('The new order must include every rule.');
  await inTransaction(ctx, async (tx) => {
    const n = orderedIds.length;
    for (let i = 0; i < n; i++) {
      await tx.db
        .update(transactionRules)
        .set({ priority: n - i, updatedAt: new Date() })
        .where(and(eq(transactionRules.id, orderedIds[i]), eq(transactionRules.companyId, tx.companyId)));
    }
    await writeAudit(tx, {
      action: 'update',
      entityType: 'transaction_rule',
      entityId: orderedIds[0] ?? ctx.companyId,
      oldValues: { order: current.map((r) => r.id) },
      newValues: { order: orderedIds },
    });
  });
  return listBankRules(ctx);
}

/** Record that a rule categorized `count` more lines (usage statistics on the Rules page). */
export async function noteRuleApplied(ctx: ServiceContext, ruleId: string, count = 1): Promise<void> {
  await ctx.db
    .update(transactionRules)
    .set({ appliedCount: sql`${transactionRules.appliedCount} + ${count}`, lastAppliedAt: new Date() })
    .where(and(eq(transactionRules.id, ruleId), eq(transactionRules.companyId, ctx.companyId)));
}

// ---------------------------------------------------------------------------
// Test a rule against recent transactions
// ---------------------------------------------------------------------------

export interface RuleTestHit {
  bankTransactionId: string;
  date: Date;
  description: string | null;
  payee: string | null;
  amount: string;
  bankAccountId: string;
  status: 'to_review' | 'added' | 'excluded';
  /** A higher-priority rule would categorize this line first. */
  shadowedBy: { id: string; name: string } | null;
}

/**
 * Run a rule (saved or a draft from the editor) against the company's most recent bank lines
 * (default: last 365 days, newest 500) and list what it would catch. Nothing is changed.
 */
export async function testBankRule(
  ctx: ServiceContext,
  draft: BankRuleInput & { id?: string | null },
  opts: { days?: number; limit?: number } = {},
): Promise<{ checked: number; hits: RuleTestHit[] }> {
  checkPriority(draft.priority);
  const values = await validateInput(ctx, draft, { conditionsOnly: true });
  const days = Math.min(Math.max(opts.days ?? 365, 1), 3650);
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 2000);
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await ctx.db
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.companyId, ctx.companyId), gte(bankTransactions.date, since)))
    .orderBy(desc(bankTransactions.date))
    .limit(limit);

  const others = (await activeBankRules(ctx)).filter((r) => r.id !== draft.id);
  const priority = Number.isInteger(draft.priority)
    ? draft.priority!
    : draft.id
      ? (await getBankRule(ctx, draft.id)).priority
      : (await topPriority(ctx)) + 1;
  const probe: RuleLike = {
    id: draft.id ?? '__draft__',
    name: values.name,
    matchField: values.matchField ?? 'description',
    matchOperator: values.matchOperator ?? 'contains',
    matchValue: values.matchValue ?? '',
    moreConditions: values.moreConditions ?? null,
    conditionJoin: values.conditionJoin ?? 'all',
    bankAccountId: values.bankAccountId ?? null,
    direction: values.direction ?? 'any',
    amountMin: values.amountMin ?? null,
    amountMax: values.amountMax ?? null,
    priority,
    createdAt: new Date(),
  };

  const hits: RuleTestHit[] = [];
  for (const t of rows) {
    const txn = { description: t.description, payee: t.payee, bankPayee: t.bankPayee, amount: t.amount, bankAccountId: t.bankAccountId };
    if (!ruleMatches(probe, txn)) continue;
    const winner = pickRule([...others, probe], txn);
    hits.push({
      bankTransactionId: t.id,
      date: t.date,
      description: t.description,
      payee: t.payee,
      amount: t.amount,
      bankAccountId: t.bankAccountId,
      status: t.matched ? 'added' : t.excluded ? 'excluded' : 'to_review',
      shadowedBy: winner && winner.id !== probe.id ? { id: winner.id, name: winner.name } : null,
    });
  }
  return { checked: rows.length, hits };
}

// ---------------------------------------------------------------------------
// History + learning
// ---------------------------------------------------------------------------

/** Sources that represent a person's decision (and therefore teach the engine). */
export const LEARNING_SOURCES = ['user', 'bulk'] as const;

export interface HistoryRow {
  pattern: string;
  bankAccountId: string;
  direction: string;
  accountId: string;
  classId: string | null;
  payee: string | null;
  split: boolean;
  source: string;
  createdAt: Date;
}

/**
 * Past categorizations whose journal entry is still posted (an Unmatch voids the entry, which
 * removes it from history automatically), optionally limited to some patterns.
 */
export async function loadHistory(
  ctx: ServiceContext,
  opts: { patterns?: string[]; learningOnly?: boolean } = {},
): Promise<HistoryRow[]> {
  const conds = [eq(bankCategorizationHistory.companyId, ctx.companyId), eq(journalEntries.status, 'posted')];
  if (opts.patterns) {
    if (opts.patterns.length === 0) return [];
    conds.push(inArray(bankCategorizationHistory.pattern, opts.patterns));
  }
  if (opts.learningOnly) conds.push(inArray(bankCategorizationHistory.source, [...LEARNING_SOURCES]));
  return ctx.db
    .select({
      pattern: bankCategorizationHistory.pattern,
      bankAccountId: bankCategorizationHistory.bankAccountId,
      direction: bankCategorizationHistory.direction,
      accountId: bankCategorizationHistory.accountId,
      classId: bankCategorizationHistory.classId,
      payee: bankCategorizationHistory.payee,
      split: bankCategorizationHistory.split,
      source: bankCategorizationHistory.source,
      createdAt: bankCategorizationHistory.createdAt,
    })
    .from(bankCategorizationHistory)
    .innerJoin(
      journalEntries,
      and(eq(journalEntries.id, bankCategorizationHistory.journalEntryId), eq(journalEntries.companyId, ctx.companyId)),
    )
    .where(and(...conds))
    .orderBy(desc(bankCategorizationHistory.createdAt));
}

export interface RuleOffer {
  /** Normalized pattern, e.g. "SHELL OIL". */
  pattern: string;
  direction: 'in' | 'out';
  accountId: string;
  accountName: string;
  classId: string | null;
  className: string | null;
  /** Payee name the user gave every time (null when they differed or none was given). */
  payee: string | null;
  /** How many times the user made this exact choice. */
  count: number;
  /** "Always categorize SHELL OIL as Fuel?" */
  question: string;
  /** Ready-to-save rule for one-click "Yes". */
  rule: BankRuleInput;
}

/**
 * Learning offers: patterns the user categorized to the same account + class at least
 * LEARN_THRESHOLD times (manual or bulk-accepted choices only), which no enabled rule already
 * covers and which the user has not dismissed. Pass `pattern` to check a single pattern (used
 * right after a categorization).
 */
export async function ruleOffers(ctx: ServiceContext, opts: { pattern?: string } = {}): Promise<RuleOffer[]> {
  const history = await loadHistory(ctx, {
    learningOnly: true,
    ...(opts.pattern ? { patterns: [opts.pattern] } : {}),
  });
  // Imported QuickBooks history (lib/services/historyPatterns.ts): years of "Shell Oil → Fuel"
  // count exactly like choices made here, so rules are offered the moment the books are moved.
  for (const h of await glHistoryPatterns(ctx)) {
    if (opts.pattern && h.pattern !== opts.pattern) continue;
    history.push({
      pattern: h.pattern,
      bankAccountId: h.bankAccountId,
      direction: h.direction,
      accountId: h.accountId,
      classId: h.classId,
      payee: h.payee,
      split: false,
      source: 'qb_history',
      createdAt: h.createdAt,
    });
  }
  if (history.length === 0) return [];

  const rules = await activeBankRules(ctx);
  // Is (pattern, direction) already handled by a live rule on this bank account? A rule limited
  // to one bank account only covers that account's lines, so coverage is checked per bank
  // account. Probe with the pattern itself as the description (amount bounds ignored).
  const probeRules = rules.map((r) => ({ ...r, amountMin: null, amountMax: null }));
  const coveredCache = new Map<string, boolean>();
  const isCovered = (pattern: string, direction: 'in' | 'out', bankAccountId: string): boolean => {
    const key = `${pattern}|${direction}|${bankAccountId}`;
    let hit = coveredCache.get(key);
    if (hit === undefined) {
      hit = !!pickRule(probeRules, {
        description: pattern,
        payee: null,
        amount: direction === 'in' ? '1.00' : '-1.00',
        bankAccountId,
      });
      coveredCache.set(key, hit);
    }
    return hit;
  };

  type Group = { pattern: string; direction: 'in' | 'out'; accountId: string; classId: string | null; payees: Set<string | null>; count: number; fromHistory: number };
  const groups = new Map<string, Group>();
  for (const h of history) {
    if (h.split || !h.pattern) continue;
    const dir: 'in' | 'out' = h.direction === 'in' ? 'in' : 'out';
    // Choices on a bank account that a rule already covers do not count towards a new offer.
    if (isCovered(h.pattern, dir, h.bankAccountId)) continue;
    const key = `${h.pattern}|${dir}|${h.accountId}|${h.classId ?? ''}`;
    const g = groups.get(key) ?? {
      pattern: h.pattern,
      direction: dir,
      accountId: h.accountId,
      classId: h.classId,
      payees: new Set<string | null>(),
      count: 0,
      fromHistory: 0,
    };
    g.count += 1;
    if (h.source === 'qb_history') g.fromHistory += 1;
    g.payees.add(h.payee?.trim() || null);
    groups.set(key, g);
  }
  const eligible = [...groups.values()].filter((g) => g.count >= LEARN_THRESHOLD);
  if (eligible.length === 0) return [];

  const dismissed = await ctx.db
    .select({ pattern: bankRuleDismissals.pattern, direction: bankRuleDismissals.direction, accountId: bankRuleDismissals.accountId })
    .from(bankRuleDismissals)
    .where(eq(bankRuleDismissals.companyId, ctx.companyId));
  const dismissedKeys = new Set(dismissed.map((d) => `${d.pattern}|${d.direction}|${d.accountId}`));

  const acctIds = [...new Set(eligible.map((g) => g.accountId))];
  const acctRows = await ctx.db
    .select({ id: accounts.id, name: accounts.name, isActive: accounts.isActive })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, acctIds)));
  const acctById = new Map(acctRows.map((a) => [a.id, a]));
  const classIds = [...new Set(eligible.map((g) => g.classId).filter((c): c is string => !!c))];
  const classRows = classIds.length
    ? await ctx.db
        .select({ id: classes.id, name: classes.name })
        .from(classes)
        .where(and(eq(classes.companyId, ctx.companyId), inArray(classes.id, classIds)))
    : [];
  const classById = new Map(classRows.map((c) => [c.id, c.name]));

  const offers: RuleOffer[] = [];
  const seenPattern = new Set<string>();
  for (const g of eligible.sort((a, b) => b.count - a.count)) {
    const acct = acctById.get(g.accountId);
    if (!acct || !acct.isActive) continue;
    if (dismissedKeys.has(`${g.pattern}|${g.direction}|${g.accountId}`)) continue;
    // One offer per pattern + direction (the most frequent choice).
    const pkey = `${g.pattern}|${g.direction}`;
    if (seenPattern.has(pkey)) continue;
    seenPattern.add(pkey);
    const payee = g.payees.size === 1 ? [...g.payees][0] : null;
    const className = g.classId ? classById.get(g.classId) ?? null : null;
    offers.push({
      pattern: g.pattern,
      direction: g.direction,
      accountId: g.accountId,
      accountName: acct.name,
      classId: g.classId,
      className,
      payee,
      count: g.count,
      question:
        g.fromHistory > 0 && g.fromHistory === g.count
          ? `Your QuickBooks history put ${g.pattern} under ${acct.name}${className ? ` (${className})` : ''} ${g.count} times. Always categorize it that way?`
          : `Always categorize ${g.pattern} as ${acct.name}${className ? ` (${className})` : ''}?`,
      rule: {
        name: `${g.pattern} → ${acct.name}`.slice(0, MAX_TEXT),
        matchField: 'any',
        matchOperator: 'contains',
        matchValue: g.pattern,
        direction: g.direction,
        setAccountId: g.accountId,
        setClassId: g.classId,
        setPayee: payee,
        mode: 'suggest',
        enabled: true,
        learned: true,
      },
    });
  }
  return offers;
}

/** The learning offer (if any) right after a line was categorized. */
export async function offerForTransaction(ctx: ServiceContext, bankTransactionId: string): Promise<RuleOffer | null> {
  const [t] = await ctx.db
    .select({ description: bankTransactions.description, payee: bankTransactions.payee, amount: bankTransactions.amount })
    .from(bankTransactions)
    .where(and(eq(bankTransactions.id, bankTransactionId), eq(bankTransactions.companyId, ctx.companyId)));
  if (!t) return null;
  const [h] = await ctx.db
    .select({ pattern: bankCategorizationHistory.pattern })
    .from(bankCategorizationHistory)
    .where(and(eq(bankCategorizationHistory.companyId, ctx.companyId), eq(bankCategorizationHistory.bankTransactionId, bankTransactionId)))
    .orderBy(desc(bankCategorizationHistory.createdAt))
    .limit(1);
  const pattern = h?.pattern ?? patternOf(t);
  if (!pattern) return null;
  const direction = Money.isNegative(t.amount) ? 'out' : 'in';
  const offers = await ruleOffers(ctx, { pattern });
  return offers.find((o) => o.direction === direction) ?? null;
}

/** Accept a learning offer: creates the learned rule. */
export async function acceptOffer(
  ctx: ServiceContext,
  input: { pattern: string; accountId: string; direction: 'in' | 'out'; mode?: RuleMode },
): Promise<BankRule> {
  const pattern = (input.pattern ?? '').trim();
  const offer = (await ruleOffers(ctx, { pattern })).find(
    (o) => o.accountId === input.accountId && o.direction === input.direction,
  );
  if (!offer) throw validation('That suggestion is no longer available (a rule may already cover it).');
  return createBankRule(ctx, { ...offer.rule, mode: input.mode ?? 'suggest' });
}

/** What learnRuleFromChoice did: a rule saved for the line's payee, or one moved to the new account. */
export interface LearnedRule {
  action: 'created' | 'updated';
  ruleId: string;
  name: string;
  pattern: string;
  accountName: string;
}

/**
 * Proactive rules (office feedback): the first time a bank line is categorized by hand (or a
 * hand-picked bulk accept), save a rule for its payee right away, so the next statement comes in
 * pre-filled instead of waiting for the same choice to be made LEARN_THRESHOLD times and an "Always
 * categorize…?" click. The rule only SUGGESTS (mode 'suggest'): nothing posts without review.
 *
 *  - No rule covers the line's pattern (in that direction, on that bank account) → a learned rule
 *    "<PATTERN> → <account>" is created (any bank account, money in or out as the line was).
 *  - A learned suggest-mode rule made for exactly this pattern exists but the user chose another
 *    account → the rule follows the latest choice (account, class, payee).
 *  - Any other covering rule (one the user wrote, an 'auto' rule, a split) is left alone, as is a
 *    pattern → account the user turned down ("No thanks"), and split lines.
 * Returns null when nothing changed. Best effort for callers: a failure must not undo the post.
 */
export async function learnRuleFromChoice(ctx: ServiceContext, bankTransactionId: string): Promise<LearnedRule | null> {
  const [h] = await ctx.db
    .select({
      pattern: bankCategorizationHistory.pattern,
      direction: bankCategorizationHistory.direction,
      accountId: bankCategorizationHistory.accountId,
      classId: bankCategorizationHistory.classId,
      payee: bankCategorizationHistory.payee,
      split: bankCategorizationHistory.split,
      source: bankCategorizationHistory.source,
      bankAccountId: bankCategorizationHistory.bankAccountId,
    })
    .from(bankCategorizationHistory)
    .where(
      and(
        eq(bankCategorizationHistory.companyId, ctx.companyId),
        eq(bankCategorizationHistory.bankTransactionId, bankTransactionId),
      ),
    )
    .orderBy(desc(bankCategorizationHistory.createdAt))
    .limit(1);
  if (!h || h.split || !h.pattern || (h.source !== 'user' && h.source !== 'bulk')) return null;
  // "CHECK 1234" leaves the pattern "CHECK": a rule on it would send every later check to the
  // account of this one, ahead of every other rule (a new rule goes on top).
  if (patternNamesNoPayee(h.pattern)) return null;
  const pattern = h.pattern.slice(0, MAX_TEXT);
  const direction: 'in' | 'out' = h.direction === 'in' ? 'in' : 'out';

  const [dismissed] = await ctx.db
    .select({ id: bankRuleDismissals.id })
    .from(bankRuleDismissals)
    .where(
      and(
        eq(bankRuleDismissals.companyId, ctx.companyId),
        eq(bankRuleDismissals.pattern, pattern),
        eq(bankRuleDismissals.direction, direction),
        eq(bankRuleDismissals.accountId, h.accountId),
      ),
    )
    .limit(1);
  if (dismissed) return null;

  const [acct] = await ctx.db
    .select({ name: accounts.name, isActive: accounts.isActive })
    .from(accounts)
    .where(and(eq(accounts.id, h.accountId), eq(accounts.companyId, ctx.companyId)));
  if (!acct || !acct.isActive) return null;
  const payee = h.payee?.trim() || null;

  // Probe the live rules with the pattern itself (amount bounds ignored), as ruleOffers does.
  const rules = await activeBankRules(ctx);
  const covering = pickRule(
    rules.map((r) => ({ ...r, amountMin: null, amountMax: null })),
    { description: pattern, payee: null, amount: direction === 'in' ? '1.00' : '-1.00', bankAccountId: h.bankAccountId },
  );
  if (covering) {
    const own =
      covering.learned &&
      covering.mode === 'suggest' &&
      !covering.splits?.length &&
      // A rule someone gave further conditions is theirs now: it does not follow the latest choice.
      !covering.moreConditions?.length &&
      covering.matchValue.trim().toUpperCase() === pattern.toUpperCase();
    if (!own || covering.setAccountId === h.accountId) return null;
    const rule = await updateBankRule(ctx, covering.id, {
      name: `${pattern} → ${acct.name}`.slice(0, MAX_TEXT),
      setAccountId: h.accountId,
      setClassId: h.classId,
      setPayee: payee,
    });
    return { action: 'updated', ruleId: rule.id, name: rule.name, pattern, accountName: acct.name };
  }
  const rule = await createBankRule(ctx, {
    name: `${pattern} → ${acct.name}`.slice(0, MAX_TEXT),
    matchField: 'any',
    matchOperator: 'contains',
    matchValue: pattern,
    direction,
    setAccountId: h.accountId,
    setClassId: h.classId,
    setPayee: payee,
    mode: 'suggest',
    enabled: true,
    learned: true,
  });
  return { action: 'created', ruleId: rule.id, name: rule.name, pattern, accountName: acct.name };
}

/**
 * "No thanks" on a learning offer: never offer this pattern → account again in the same
 * direction (dismissing a money-out offer leaves a later money-in offer for the pattern alone).
 */
export async function dismissOffer(
  ctx: ServiceContext,
  input: { pattern: string; accountId: string; direction: 'in' | 'out' },
): Promise<void> {
  const pattern = (input.pattern ?? '').trim().slice(0, MAX_TEXT);
  if (!pattern) throw validation('Pattern is required.');
  const direction = input.direction;
  if (direction !== 'in' && direction !== 'out') throw validation('Direction must be "in" or "out".');
  await assertRefInCompany(ctx, accounts, input.accountId, 'Account');
  await inTransaction(ctx, async (tx) => {
    await tx.db
      .insert(bankRuleDismissals)
      .values({ companyId: tx.companyId, pattern, direction, accountId: input.accountId })
      .onConflictDoNothing();
    await writeAudit(tx, {
      action: 'create',
      entityType: 'bank_rule_dismissal',
      entityId: input.accountId,
      newValues: { pattern, direction, accountId: input.accountId },
    });
  });
}

/**
 * Account merge support (lib/services/merge.ts): move rule splits, learning history and
 * dismissals from `fromId` to `toId` so learned choices survive a chart-of-accounts merge.
 * (transaction_rules.set_account_id is repointed by merge.ts itself.) Returns rows touched.
 */
export async function repointBankRuleAccount(ctx: ServiceContext, fromId: string, toId: string): Promise<number> {
  let touched = 0;
  const withSplits = await ctx.db
    .select({ id: transactionRules.id, splits: transactionRules.splits })
    .from(transactionRules)
    .where(eq(transactionRules.companyId, ctx.companyId));
  for (const r of withSplits) {
    if (!r.splits?.some((s) => s.accountId === fromId)) continue;
    const splits = r.splits.map((s) => (s.accountId === fromId ? { ...s, accountId: toId } : s));
    await ctx.db.update(transactionRules).set({ splits, updatedAt: new Date() }).where(eq(transactionRules.id, r.id));
    touched += 1;
  }
  touched += (
    await ctx.db
      .update(bankCategorizationHistory)
      .set({ accountId: toId })
      .where(and(eq(bankCategorizationHistory.companyId, ctx.companyId), eq(bankCategorizationHistory.accountId, fromId)))
      .returning({ id: bankCategorizationHistory.id })
  ).length;
  // A pattern + direction dismissed for BOTH accounts would collide on bank_rule_dismissals_uq
  // once repointed: drop the old account's duplicate first (the surviving dismissal still applies).
  touched += (
    await ctx.db
      .delete(bankRuleDismissals)
      .where(
        and(
          eq(bankRuleDismissals.companyId, ctx.companyId),
          eq(bankRuleDismissals.accountId, fromId),
          sql`exists (select 1 from bank_rule_dismissals e where e.company_id = ${ctx.companyId} and e.pattern = ${bankRuleDismissals.pattern} and e.direction = ${bankRuleDismissals.direction} and e.account_id = ${toId})`,
        ),
      )
      .returning({ id: bankRuleDismissals.id })
  ).length;
  touched += (
    await ctx.db
      .update(bankRuleDismissals)
      .set({ accountId: toId })
      .where(and(eq(bankRuleDismissals.companyId, ctx.companyId), eq(bankRuleDismissals.accountId, fromId)))
      .returning({ id: bankRuleDismissals.id })
  ).length;
  return touched;
}
