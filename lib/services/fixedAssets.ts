/**
 * Fixed Assets service — QB Fixed Asset Manager equivalent.
 *
 * Supports:
 *  - listAssets      — list the company's active fixed assets (or all of them)
 *  - createAsset     — record a new fixed asset
 *  - getAsset        — fetch a single asset (with depreciation entry history)
 *  - updateAsset     — edit an asset (figures only while no depreciation is posted)
 *  - deactivateAsset / reactivateAsset — make an asset inactive (no more depreciation) or active
 *  - depreciationSchedule — compute the full straight-line schedule (no GL writes)
 *  - postDepreciation     — record one period of depreciation, write to GL
 *
 * Straight-line formula:
 *   monthlyAmount = (cost - salvageValue) / usefulLifeMonths
 *
 * GL posting (postDepreciation):
 *   Dr  6800  Depreciation Expense           (get-or-create)
 *   Cr  1590  Accumulated Depreciation       (get-or-create, contra-asset)
 *
 * Guard: accumulated depreciation cannot exceed (cost - salvageValue). Any attempt
 * to depreciate past full depreciation posts only the remaining balance.
 */

import { and, eq, sql } from 'drizzle-orm';
import { Money, toAmountString } from '@/lib/money';
import { accounts, fixedAssets, depreciationEntries } from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { postJournalEntry, type PostingLine } from './posting';
import { assertListDeleteAllowed } from './accountantCopy/guard';
import { isBankAccount } from '@/lib/accountTypes';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CreateAssetInput {
  name: string;
  /** Total acquisition cost (e.g. 12000). */
  cost: string | number;
  /** Residual / salvage value at end of useful life. Defaults to 0. */
  salvageValue?: string | number | null;
  /** Useful life in months (e.g. 60 = 5 years). */
  usefulLifeMonths: number;
  /** Date the asset was placed in service. */
  placedInService: Date;
  /** Optional: override the depreciation expense GL account (defaults to code 6800). */
  depreciationExpenseAccountId?: string | null;
  /** Optional: override the accumulated depreciation contra account (defaults to code 1590). */
  accumulatedDepreciationAccountId?: string | null;
  /** Optional: link to the asset GL account (code 1500 area). */
  assetAccountId?: string | null;
}

export interface DepreciationScheduleItem {
  /** 1-based period number. */
  period: number;
  /** Date of this period's depreciation (monthly from placedInService). */
  date: Date;
  /** Amount to depreciate this period. */
  amount: string;
  /** Cumulative accumulated depreciation after this period. */
  accumulated: string;
  /** Net book value after this period. */
  netBookValue: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** A default depreciation account: where to look for it and what to create when there is none. */
interface DefaultDepreciationAccount {
  /** Preferred number (used when it is free, or when the account there is this account). */
  code: string;
  name: string;
  type: 'asset' | 'expense';
  subtype: string;
  /** Account types that may hold it (base type + detail subtypes). */
  subtypes: readonly string[];
  /** What its name looks like in a chart the user built or converted from QuickBooks. */
  namePattern: RegExp;
}

const DEPRECIATION_EXPENSE: DefaultDepreciationAccount = {
  code: '6800',
  name: 'Depreciation Expense',
  type: 'expense',
  subtype: 'operating_expenses',
  subtypes: ['operating_expenses', 'other_expense'],
  namePattern: /depreciation|\bdepr\b/i,
};

const ACCUMULATED_DEPRECIATION: DefaultDepreciationAccount = {
  code: '1590',
  name: 'Accumulated Depreciation',
  type: 'asset',
  subtype: 'fixed_assets',
  subtypes: ['fixed_assets', 'other_asset'],
  namePattern: /depreciation|\bdepr\b|\baccum/i,
};

const FIXED_ASSET_COST: DefaultDepreciationAccount = {
  code: '1500',
  name: 'Fixed Assets',
  type: 'asset',
  subtype: 'fixed_assets',
  subtypes: ['fixed_assets', 'other_asset'],
  namePattern: /fixed\s*asset|equipment|property|machinery|furniture|vehicle/i,
};

const GAIN_LOSS_DISPOSAL: DefaultDepreciationAccount = {
  code: '7100',
  name: 'Gain/Loss on Disposal of Assets',
  type: 'expense',
  subtype: 'other_expense',
  subtypes: ['other_expense', 'operating_expenses'],
  namePattern: /gain.*disposal|loss.*disposal|disposal.*asset|sale\s+of\s+asset/i,
};

/**
 * The company's Depreciation Expense / Accumulated Depreciation account, created when it has none.
 * An account only qualifies when it is of the right kind AND named like one: the number alone is
 * not enough — in a chart converted from QuickBooks 1590 or 6800 can be a bank account or the
 * telephone expense, which would then have been credited / debited with the depreciation. The
 * preferred number wins among qualifying accounts; a new account takes the next free number.
 */
async function getOrCreateDepreciationAccount(ctx: ServiceContext, def: DefaultDepreciationAccount): Promise<string> {
  const rows = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, subtype: accounts.subtype, isActive: accounts.isActive })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const fits = (a: (typeof rows)[number]) =>
    a.type === def.type && def.subtypes.includes(a.subtype) && def.namePattern.test(a.name);
  const candidates = rows
    .filter(fits)
    .sort(
      (a, b) =>
        Number(b.code === def.code) - Number(a.code === def.code) ||
        Number(b.isActive) - Number(a.isActive) ||
        Number(b.name.toLowerCase() === def.name.toLowerCase()) - Number(a.name.toLowerCase() === def.name.toLowerCase()) ||
        a.code.localeCompare(b.code, undefined, { numeric: true }),
    );
  if (candidates.length) return candidates[0].id;

  const taken = new Set(rows.map((r) => r.code.trim()));
  let n = Number(def.code);
  while (taken.has(String(n))) n += 1;
  const [created] = await ctx.db
    .insert(accounts)
    .values({
      companyId: ctx.companyId,
      code: String(n),
      name: def.name,
      type: def.type as never,
      subtype: def.subtype as never,
    })
    .returning();
  await writeAudit(ctx, { action: 'create', entityType: 'account', entityId: created.id, newValues: created });
  return created.id;
}

/**
 * `months` calendar months after `date` on the UTC calendar (ledger dates are calendar days at
 * UTC midnight), keeping the day of the month and clamping it to the target month's last day:
 * Jan 31 + 1 = Feb 28 / 29, + 2 = Mar 31. A local-time setMonth overflowed (Jan 31 -> Mar 3, so
 * February had no period and March two) and shifted a day in time zones west of UTC.
 */
function addMonthsClampedUtc(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      y,
      m,
      Math.min(date.getUTCDate(), lastDay),
      date.getUTCHours(),
      date.getUTCMinutes(),
      date.getUTCSeconds(),
      date.getUTCMilliseconds(),
    ),
  );
}

// ---------------------------------------------------------------------------
// listAssets
// ---------------------------------------------------------------------------

/** Active assets, or every asset with `includeInactive` (the list's "Show inactive"). */
export async function listAssets(ctx: ServiceContext, opts: { includeInactive?: boolean } = {}) {
  return ctx.db
    .select()
    .from(fixedAssets)
    .where(
      opts.includeInactive
        ? eq(fixedAssets.companyId, ctx.companyId)
        : and(eq(fixedAssets.companyId, ctx.companyId), eq(fixedAssets.isActive, true)),
    )
    .orderBy(fixedAssets.createdAt);
}

// ---------------------------------------------------------------------------
// createAsset
// ---------------------------------------------------------------------------

/** Cost, salvage value and useful life of an asset, checked together (on create and on edit). */
function checkFigures(input: { cost: string | number; salvageValue?: string | number | null; usefulLifeMonths: number }) {
  const cost = Money.round2(input.cost);
  if (cost.lessThanOrEqualTo(0)) throw validation('Asset cost must be positive.');

  const salvage = Money.round2(input.salvageValue ?? 0);
  if (salvage.lessThan(0)) throw validation('Salvage value cannot be negative.');
  if (salvage.greaterThanOrEqualTo(cost)) throw validation('Salvage value must be less than cost.');

  if (!Number.isInteger(input.usefulLifeMonths) || input.usefulLifeMonths < 1) {
    throw validation('usefulLifeMonths must be a positive integer.');
  }
  return { cost, salvage };
}

/**
 * Optional account overrides: they must belong to this company and be of the kind they stand
 * for (QB Fixed Asset Manager lists only expense accounts for depreciation expense and fixed /
 * other asset accounts for the asset and its accumulated depreciation) — a bank or A/R account
 * there would be credited or debited with every month's depreciation.
 */
async function checkAccountOverrides(
  ctx: ServiceContext,
  input: Pick<CreateAssetInput, 'depreciationExpenseAccountId' | 'accumulatedDepreciationAccountId' | 'assetAccountId'>,
) {
  const overrides: Array<{ id: string | null | undefined; label: string; ok: (a: { type: string; subtype: string }) => boolean }> = [
    { id: input.depreciationExpenseAccountId, label: 'The depreciation expense account', ok: (a) => a.type === 'expense' && a.subtype !== 'cost_of_goods_sold' },
    { id: input.accumulatedDepreciationAccountId, label: 'The accumulated depreciation account', ok: (a) => a.type === 'asset' && ACCUMULATED_DEPRECIATION.subtypes.includes(a.subtype) },
    { id: input.assetAccountId, label: 'The asset account', ok: (a) => a.type === 'asset' && ACCUMULATED_DEPRECIATION.subtypes.includes(a.subtype) },
  ];
  for (const o of overrides) {
    if (!o.id) continue;
    const [row] = await ctx.db
      .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, o.id)));
    if (!row) throw notFound(`Account ${o.id}`);
    if (!o.ok(row)) {
      throw validation(
        `${o.label} can't be "${row.name}". Pick ${o.label.includes('expense') ? 'an expense' : 'a Fixed Asset or Other Asset'} account.`,
      );
    }
  }
}

export async function createAsset(ctx: ServiceContext, input: CreateAssetInput) {
  const { cost, salvage } = checkFigures(input);
  await checkAccountOverrides(ctx, input);

  const [asset] = await ctx.db
    .insert(fixedAssets)
    .values({
      companyId: ctx.companyId,
      name: input.name.trim(),
      cost: toAmountString(cost),
      salvageValue: toAmountString(salvage),
      usefulLifeMonths: input.usefulLifeMonths,
      placedInService: input.placedInService,
      accumulatedDepreciation: '0.00',
      method: 'straight_line',
      assetAccountId: input.assetAccountId ?? null,
      depreciationExpenseAccountId: input.depreciationExpenseAccountId ?? null,
      accumulatedDepreciationAccountId: input.accumulatedDepreciationAccountId ?? null,
    })
    .returning();

  await writeAudit(ctx, {
    action: 'create',
    entityType: 'fixed_asset',
    entityId: asset.id,
    newValues: {
      name: asset.name,
      cost: asset.cost,
      salvageValue: asset.salvageValue,
      usefulLifeMonths: asset.usefulLifeMonths,
      placedInService: asset.placedInService,
    },
  });

  return asset;
}

// ---------------------------------------------------------------------------
// getAsset
// ---------------------------------------------------------------------------

export async function getAsset(ctx: ServiceContext, id: string) {
  const [asset] = await ctx.db
    .select()
    .from(fixedAssets)
    .where(and(eq(fixedAssets.companyId, ctx.companyId), eq(fixedAssets.id, id)));
  if (!asset) throw notFound('Fixed asset');

  const entries = await ctx.db
    .select()
    .from(depreciationEntries)
    .where(
      and(
        eq(depreciationEntries.companyId, ctx.companyId),
        eq(depreciationEntries.fixedAssetId, id),
      ),
    )
    .orderBy(depreciationEntries.date);

  return { ...asset, depreciationEntries: entries };
}

// ---------------------------------------------------------------------------
// updateAsset / deactivateAsset / reactivateAsset
// ---------------------------------------------------------------------------

export interface UpdateAssetInput {
  name?: string;
  cost?: string | number;
  salvageValue?: string | number | null;
  usefulLifeMonths?: number;
  placedInService?: Date;
  depreciationExpenseAccountId?: string | null;
  accumulatedDepreciationAccountId?: string | null;
  assetAccountId?: string | null;
}

const ACCOUNT_KEYS = ['depreciationExpenseAccountId', 'accumulatedDepreciationAccountId', 'assetAccountId'] as const;

/**
 * Edit an asset (QB: Edit Fixed Asset Item). The name and the accounts can always change; a new
 * account only steers depreciation posted from now on, entries already posted stay where they are.
 * Cost, salvage value, useful life and the in-service date decide every period's amount, so they
 * can change only while none of the asset's depreciation is posted: changed under posted periods,
 * the books would hold amounts the schedule no longer shows. Voiding the posted depreciation
 * entries (lib/services/journal.ts removeDepreciationForEntry) takes those periods off the asset,
 * and the figures can then be corrected.
 */
export async function updateAsset(ctx: ServiceContext, id: string, input: UpdateAssetInput) {
  return inTransaction(ctx, async (tx) => {
    // Locked like postDepreciation, so a depreciation posted at the same moment can't slip in
    // between the "nothing posted yet" check and the new figures.
    const [asset] = await tx.db
      .select()
      .from(fixedAssets)
      .where(and(eq(fixedAssets.companyId, tx.companyId), eq(fixedAssets.id, id)))
      .for('update');
    if (!asset) throw notFound('Fixed asset');

    const patch: Partial<typeof fixedAssets.$inferInsert> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name) throw validation('Asset name is required.');
      if (name !== asset.name) patch.name = name;
    }

    const { cost, salvage } = checkFigures({
      cost: input.cost ?? asset.cost,
      salvageValue: input.salvageValue !== undefined ? input.salvageValue : asset.salvageValue,
      usefulLifeMonths: input.usefulLifeMonths ?? asset.usefulLifeMonths,
    });
    const placed = input.placedInService ?? new Date(asset.placedInService);
    if (Number.isNaN(placed.getTime())) throw validation('The in-service date is not a valid date.');
    if (!Money.eq(cost, asset.cost)) patch.cost = toAmountString(cost);
    if (!Money.eq(salvage, asset.salvageValue)) patch.salvageValue = toAmountString(salvage);
    if (input.usefulLifeMonths !== undefined && input.usefulLifeMonths !== asset.usefulLifeMonths) {
      patch.usefulLifeMonths = input.usefulLifeMonths;
    }
    if (placed.getTime() !== new Date(asset.placedInService).getTime()) patch.placedInService = placed;

    const figuresChanged = ['cost', 'salvageValue', 'usefulLifeMonths', 'placedInService'].some((k) => k in patch);
    if (figuresChanged) {
      const [posted] = await tx.db
        .select({ id: depreciationEntries.id })
        .from(depreciationEntries)
        .where(and(eq(depreciationEntries.companyId, tx.companyId), eq(depreciationEntries.fixedAssetId, id)))
        .limit(1);
      if (posted) {
        throw validation(
          `Depreciation of "${asset.name}" has already been posted, so its cost, salvage value, useful life and in-service date can't change. ` +
            'To correct them, void its depreciation entries in Journal Entries first. Its name and accounts can still be changed.',
        );
      }
    }

    const accountInput: Pick<UpdateAssetInput, (typeof ACCOUNT_KEYS)[number]> = {};
    for (const k of ACCOUNT_KEYS) {
      if (input[k] === undefined) continue;
      const v = input[k] || null;
      if (v !== asset[k]) {
        accountInput[k] = v;
        patch[k] = v;
      }
    }
    await checkAccountOverrides(tx, accountInput);

    // Nothing to change: a no-op save.
    if (Object.keys(patch).length === 0) return asset;

    const [updated] = await tx.db
      .update(fixedAssets)
      .set(patch)
      .where(and(eq(fixedAssets.id, id), eq(fixedAssets.companyId, tx.companyId)))
      .returning();

    const oldValues: Record<string, unknown> = {};
    for (const k of Object.keys(patch)) oldValues[k] = asset[k as keyof typeof asset];
    await writeAudit(tx, { action: 'update', entityType: 'fixed_asset', entityId: id, oldValues, newValues: patch });
    return updated;
  });
}

/** Set an asset's isActive, audited as an update of it. */
async function setAssetActive(ctx: ServiceContext, id: string, isActive: boolean) {
  return inTransaction(ctx, async (tx) => {
    const [asset] = await tx.db
      .select()
      .from(fixedAssets)
      .where(and(eq(fixedAssets.companyId, tx.companyId), eq(fixedAssets.id, id)))
      .for('update');
    if (!asset) throw notFound('Fixed asset');
    if (asset.isActive === isActive) return asset;
    const [updated] = await tx.db
      .update(fixedAssets)
      .set({ isActive })
      .where(and(eq(fixedAssets.id, id), eq(fixedAssets.companyId, tx.companyId)))
      .returning();
    await writeAudit(tx, {
      action: 'update',
      entityType: 'fixed_asset',
      entityId: id,
      oldValues: { isActive: asset.isActive },
      newValues: { isActive },
    });
    return updated;
  });
}

/**
 * Make an asset inactive (QB: Make Item Inactive on the Fixed Asset Item List), e.g. once it is
 * sold or scrapped: it leaves the list and takes no more depreciation. Nothing is posted — its cost
 * and the depreciation already posted stay in the ledger as they are.
 */
export async function deactivateAsset(ctx: ServiceContext, id: string) {
  await assertListDeleteAllowed(ctx, 'delete', 'fixed assets'); // Accountant's Copy (I1)
  return setAssetActive(ctx, id, false);
}

/** Make an inactive asset active again (the list's "Show inactive" view). */
export async function reactivateAsset(ctx: ServiceContext, id: string) {
  return setAssetActive(ctx, id, true);
}

// ---------------------------------------------------------------------------
// depreciationSchedule
// ---------------------------------------------------------------------------

/**
 * Compute the full straight-line depreciation schedule for an asset.
 * Does not read or write the database — pure computation.
 */
export function depreciationSchedule(asset: {
  cost: string | number;
  salvageValue: string | number;
  usefulLifeMonths: number;
  placedInService: Date;
}): DepreciationScheduleItem[] {
  const cost = Money.of(asset.cost);
  const salvage = Money.of(asset.salvageValue);
  const depreciableBase = cost.minus(salvage);
  const months = asset.usefulLifeMonths;

  // Monthly amount: evenly distribute over life, final period absorbs rounding remainder.
  const monthlyRaw = depreciableBase.dividedBy(months);
  const monthlyAmount = Money.round2(monthlyRaw);

  const schedule: DepreciationScheduleItem[] = [];
  let accumulated = Money.zero();

  for (let p = 1; p <= months; p++) {
    // On the last period, use whatever remains to avoid rounding drift.
    const isLast = p === months;
    const remaining = depreciableBase.minus(accumulated);
    const periodAmount = isLast ? Money.round2(remaining) : monthlyAmount;

    accumulated = accumulated.plus(periodAmount);

    // The date for this period: placedInService + p months.
    const d = addMonthsClampedUtc(new Date(asset.placedInService), p);

    schedule.push({
      period: p,
      date: d,
      amount: toAmountString(periodAmount),
      accumulated: toAmountString(accumulated),
      netBookValue: toAmountString(cost.minus(accumulated)),
    });
  }

  return schedule;
}

// ---------------------------------------------------------------------------
// postDepreciation
// ---------------------------------------------------------------------------

export interface PostDepreciationInput {
  assetId: string;
  /** The accounting date for this depreciation entry. */
  date: Date;
}

/**
 * Post one period of straight-line depreciation for an asset.
 *
 * Steps:
 *  1. Load the asset; verify it belongs to the company.
 *  2. Compute the monthly amount = (cost - salvage) / usefulLifeMonths.
 *  3. Guard: if accumulated depreciation is already at (cost - salvage), throw VALIDATION.
 *  4. Clamp: if the monthly amount would push accumulated past the depreciable base, use the remainder.
 *  5. Resolve or create the depreciation expense account (code 6800).
 *  6. Resolve or create the accumulated depreciation contra account (code 1590).
 *  7. Post the GL entry via postJournalEntry.
 *  8. Insert a depreciationEntries row.
 *  9. Bump fixedAssets.accumulatedDepreciation.
 */
export async function postDepreciation(ctx: ServiceContext, input: PostDepreciationInput) {
  const { assetId, date } = input;

  // Everything — reading the asset's accumulated depreciation, the clamp to what is left, the
  // posting and the write-back — happens in ONE transaction with the asset row locked. Reading
  // the asset first and writing `accumulated + amount` later let two posts at once (two months,
  // two users) both start from the same total: the asset kept only one of them while the ledger
  // had both, and the last period could be depreciated twice past cost - salvage.
  return inTransaction(ctx, async (tx) => {
    const [asset] = await tx.db
      .select()
      .from(fixedAssets)
      .where(and(eq(fixedAssets.companyId, tx.companyId), eq(fixedAssets.id, assetId)))
      .for('update');
    if (!asset) throw notFound('Fixed asset');
    // An inactive asset was sold, scrapped or put aside: it takes no more depreciation.
    if (!asset.isActive) {
      throw validation(`"${asset.name}" is inactive, so no depreciation can be posted for it. Make it active again first.`);
    }

    const cost = Money.of(asset.cost);
    const salvage = Money.of(asset.salvageValue);
    const depreciableBase = cost.minus(salvage);
    const alreadyAccumulated = Money.of(asset.accumulatedDepreciation);

    // Guard: already fully depreciated.
    if (alreadyAccumulated.greaterThanOrEqualTo(depreciableBase)) {
      throw new ServiceError(
        'VALIDATION',
        `Asset "${asset.name}" is already fully depreciated (accumulated ${toAmountString(alreadyAccumulated)} of ${toAmountString(depreciableBase)}).`,
      );
    }

    // Standard monthly amount.
    const monthlyAmount = Money.round2(depreciableBase.dividedBy(asset.usefulLifeMonths));

    // Clamp to remaining depreciable amount to avoid over-depreciation.
    const remaining = depreciableBase.minus(alreadyAccumulated);
    // The asset's last useful-life period takes whatever remains (as depreciationSchedule does), so
    // a rounded-down monthly amount never leaves a cent to depreciate after the useful life ends.
    const postedPeriods = (
      await tx.db
        .select({ id: depreciationEntries.id })
        .from(depreciationEntries)
        .where(and(eq(depreciationEntries.companyId, tx.companyId), eq(depreciationEntries.fixedAssetId, assetId)))
    ).length;
    const isLastPeriod = postedPeriods + 1 >= asset.usefulLifeMonths;
    const periodAmount =
      isLastPeriod || monthlyAmount.greaterThan(remaining) ? Money.round2(remaining) : monthlyAmount;

    // Resolve GL accounts (use overrides if the asset has them; otherwise get-or-create defaults,
    // inside this transaction so two first posts never create the default accounts twice).
    const depExpenseAccountId =
      asset.depreciationExpenseAccountId ?? (await getOrCreateDepreciationAccount(tx, DEPRECIATION_EXPENSE));

    const accumDepAccountId =
      asset.accumulatedDepreciationAccountId ?? (await getOrCreateDepreciationAccount(tx, ACCUMULATED_DEPRECIATION));

    // Idempotency guard: refuse to post the same asset's depreciation twice for the same
    // date (e.g. a double-clicked "Run depreciation" or a re-run monthly job). Checked inside
    // the transaction so concurrent posts can't both pass.
    const [dup] = await tx.db
      .select({ id: depreciationEntries.id })
      .from(depreciationEntries)
      .where(
        and(
          eq(depreciationEntries.companyId, tx.companyId),
          eq(depreciationEntries.fixedAssetId, assetId),
          // Once per calendar month (posting on the 14th and again on the 21st booked two months
          // of expense in one; the schedule shows one row per month).
          sql`to_char(${depreciationEntries.date}, 'YYYY-MM') = ${date.toISOString().slice(0, 7)}`,
        ),
      );
    if (dup) {
      throw new ServiceError(
        'CONFLICT',
        `Depreciation for "${asset.name}" for ${date.toISOString().slice(0, 7)} has already been posted.`,
      );
    }
    if (asset.placedInService && date.getTime() < new Date(asset.placedInService).getTime()) {
      throw validation(`"${asset.name}" was placed in service on ${new Date(asset.placedInService).toISOString().slice(0, 10)}; depreciation can't be posted before that.`);
    }

    // Post GL entry: Dr Depreciation Expense / Cr Accumulated Depreciation.
    const entry = await postJournalEntry(tx, {
      date,
      description: `Depreciation — ${asset.name}`,
      reference: assetId,
      sourceRef: `fixed_asset:${assetId}`,
      lines: [
        {
          accountId: depExpenseAccountId,
          debit: toAmountString(periodAmount),
          memo: `Depreciation expense — ${asset.name}`,
        },
        {
          accountId: accumDepAccountId,
          credit: toAmountString(periodAmount),
          memo: `Accumulated depreciation — ${asset.name}`,
        },
      ],
    });

    // Insert depreciation entry record.
    const [depEntry] = await tx.db
      .insert(depreciationEntries)
      .values({
        companyId: tx.companyId,
        fixedAssetId: assetId,
        date,
        amount: toAmountString(periodAmount),
        postedEntryId: entry.id,
      })
      .returning();

    // Bump accumulatedDepreciation on the asset.
    const newAccumulated = toAmountString(alreadyAccumulated.plus(periodAmount));
    await tx.db
      .update(fixedAssets)
      .set({ accumulatedDepreciation: newAccumulated })
      .where(eq(fixedAssets.id, assetId));

    await writeAudit(tx, {
      action: 'update',
      entityType: 'fixed_asset',
      entityId: assetId,
      oldValues: { accumulatedDepreciation: toAmountString(alreadyAccumulated) },
      newValues: {
        accumulatedDepreciation: newAccumulated,
        depreciationEntryId: depEntry.id,
        journalEntryId: entry.id,
      },
    });

    return {
      depreciationEntry: depEntry,
      journalEntry: entry,
      periodAmount: toAmountString(periodAmount),
      newAccumulatedDepreciation: newAccumulated,
    };
  });
}

// ---------------------------------------------------------------------------
// disposeAsset — record sale, retirement, or write-off with full GL posting
// ---------------------------------------------------------------------------

export interface DisposeAssetInput {
  /** Disposal / sale date. */
  date: Date;
  /** Sale proceeds received (0 for retirement / scrap). */
  saleProceeds?: string | number | null;
  /** Bank/cash account receiving sale proceeds (required when saleProceeds > 0). */
  depositAccountId?: string | null;
  /** Fixed asset cost account to credit (defaults to asset.assetAccountId or 1500 Fixed Assets). */
  assetAccountId?: string | null;
  /** Accumulated depreciation account to debit (defaults to asset.accumulatedDepreciationAccountId or 1590). */
  accumulatedDepreciationAccountId?: string | null;
  /** Account for gain or loss on disposal (defaults to 7100 Gain/Loss on Disposal of Assets). */
  gainLossAccountId?: string | null;
  memo?: string | null;
}

/**
 * Dispose (sell or scrap) an active fixed asset and post the complete retirement journal entry:
 *   Dr  Deposit / Bank account (saleProceeds, if > 0)
 *   Dr  Accumulated Depreciation (asset.accumulatedDepreciation, if > 0)
 *   Dr  Loss on Disposal (if proceeds < netBookValue)
 *   Cr  Fixed Asset Cost (asset.cost)
 *   Cr  Gain on Disposal (if proceeds > netBookValue)
 * Marks the asset inactive so no further depreciation can be posted.
 */
export async function disposeAsset(ctx: ServiceContext, id: string, input: DisposeAssetInput) {
  const proceeds = Money.round2(input.saleProceeds ?? 0);
  if (proceeds.isNegative()) throw validation('Sale proceeds cannot be negative.');
  if (proceeds.greaterThan(0) && !input.depositAccountId) {
    throw validation('Choose the bank or cash account receiving the sale proceeds.');
  }
  const disposalDate = input.date;
  if (!(disposalDate instanceof Date) || Number.isNaN(disposalDate.getTime())) {
    throw validation('Disposal date is not a valid date.');
  }

  return inTransaction(ctx, async (tx) => {
    const [asset] = await tx.db
      .select()
      .from(fixedAssets)
      .where(and(eq(fixedAssets.companyId, tx.companyId), eq(fixedAssets.id, id)))
      .for('update');
    if (!asset) throw notFound('Fixed asset');
    if (!asset.isActive) {
      throw new ServiceError('CONFLICT', `"${asset.name}" is already inactive or disposed.`);
    }
    if (asset.placedInService && disposalDate.getTime() < new Date(asset.placedInService).getTime()) {
      throw validation(
        `"${asset.name}" was placed in service on ${new Date(asset.placedInService).toISOString().slice(0, 10)}; disposal date cannot be earlier.`,
      );
    }

    await checkAccountOverrides(tx, {
      assetAccountId: input.assetAccountId,
      accumulatedDepreciationAccountId: input.accumulatedDepreciationAccountId,
    });

    let depositAcctId: string | null = null;
    if (proceeds.greaterThan(0)) {
      const [dep] = await tx.db
        .select({ id: accounts.id, name: accounts.name, type: accounts.type, subtype: accounts.subtype })
        .from(accounts)
        .where(and(eq(accounts.companyId, tx.companyId), eq(accounts.id, input.depositAccountId!)));
      if (!dep) throw notFound('Deposit account');
      if (!isBankAccount(dep) && !(dep.type === 'asset' && ['other_current_asset', 'other_asset'].includes(dep.subtype))) {
        throw validation(`"${dep.name}" is not a bank or cash asset account for sale proceeds.`);
      }
      depositAcctId = dep.id;
    }

    const assetAcctId =
      input.assetAccountId ??
      asset.assetAccountId ??
      (await getOrCreateDepreciationAccount(tx, FIXED_ASSET_COST));

    const accumDep = Money.round2(asset.accumulatedDepreciation);
    const accumDepAcctId =
      accumDep.greaterThan(0)
        ? (input.accumulatedDepreciationAccountId ??
          asset.accumulatedDepreciationAccountId ??
          (await getOrCreateDepreciationAccount(tx, ACCUMULATED_DEPRECIATION)))
        : null;

    const cost = Money.round2(asset.cost);
    const netBookValue = cost.minus(accumDep);
    const gainOrLoss = proceeds.minus(netBookValue);

    let gainLossAcctId: string | null = null;
    if (!gainOrLoss.isZero()) {
      if (input.gainLossAccountId) {
        const [gl] = await tx.db
          .select({ id: accounts.id, name: accounts.name, type: accounts.type })
          .from(accounts)
          .where(and(eq(accounts.companyId, tx.companyId), eq(accounts.id, input.gainLossAccountId)));
        if (!gl) throw notFound('Gain/Loss account');
        if (gl.type !== 'revenue' && gl.type !== 'expense') {
          throw validation(`"${gl.name}" must be an income or expense account for gain/loss on disposal.`);
        }
        gainLossAcctId = gl.id;
      } else {
        gainLossAcctId = await getOrCreateDepreciationAccount(tx, GAIN_LOSS_DISPOSAL);
      }
    }

    const lines: PostingLine[] = [];
    const note = input.memo?.trim() || `Disposal of ${asset.name}`;
    if (proceeds.greaterThan(0) && depositAcctId) {
      lines.push({ accountId: depositAcctId, debit: toAmountString(proceeds), memo: `Sale proceeds — ${asset.name}` });
    }
    if (accumDep.greaterThan(0) && accumDepAcctId) {
      lines.push({ accountId: accumDepAcctId, debit: toAmountString(accumDep), memo: `Remove accumulated depreciation — ${asset.name}` });
    }
    if (gainOrLoss.isNegative() && gainLossAcctId) {
      lines.push({ accountId: gainLossAcctId, debit: toAmountString(gainOrLoss.abs()), memo: `Loss on disposal — ${asset.name}` });
    }
    lines.push({ accountId: assetAcctId, credit: toAmountString(cost), memo: `Remove asset cost — ${asset.name}` });
    if (gainOrLoss.greaterThan(0) && gainLossAcctId) {
      lines.push({ accountId: gainLossAcctId, credit: toAmountString(gainOrLoss), memo: `Gain on disposal — ${asset.name}` });
    }

    const entry = await postJournalEntry(tx, {
      date: disposalDate,
      description: note,
      reference: id,
      sourceRef: `fixed_asset:${id}`,
      lines,
    });

    const [updated] = await tx.db
      .update(fixedAssets)
      .set({ isActive: false })
      .where(and(eq(fixedAssets.id, id), eq(fixedAssets.companyId, tx.companyId)))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'fixed_asset',
      entityId: id,
      oldValues: { isActive: true },
      newValues: {
        isActive: false,
        disposed: true,
        disposalDate,
        saleProceeds: toAmountString(proceeds),
        netBookValue: toAmountString(netBookValue),
        gainOrLoss: toAmountString(gainOrLoss),
        journalEntryId: entry.id,
      },
    });

    return {
      asset: updated,
      journalEntry: entry,
      saleProceeds: toAmountString(proceeds),
      netBookValue: toAmountString(netBookValue),
      gainOrLoss: toAmountString(gainOrLoss),
    };
  });
}
