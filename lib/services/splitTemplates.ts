/**
 * Saved Split Templates service (Pillar 4) — lib/services/splitTemplates.ts
 *
 * Full CRUD on the `split_templates` table (migration 0114) plus pure decimal
 * `applySplitTemplate(template, totalAmount)` allocation with penny-exact remainder
 * placement onto the final line (guaranteed to sum 100.00% to `totalAmount`).
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { accounts, classes, splitTemplates, type SplitTemplate } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import type {
  CreateSplitTemplateInput,
  SplitTemplateDTO,
  SplitTemplateLine,
  SplitTemplateMode,
  UpdateSplitTemplateInput,
} from '@/lib/types/uxSuite';
import {
  type ServiceContext,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AppliedSplitLine {
  accountId: string;
  classId: string | null;
  amount: string;
  memo: string | null;
  percent: number | null;
}

export interface AppliedSplitResult {
  mode: SplitTemplateMode;
  totalAmount: string;
  allocatedTotal: string;
  remainder: string;
  lines: AppliedSplitLine[];
}

/**
 * Pure penny-exact split allocator using `Decimal` / `Money`.
 *
 * - In `percent` mode: allocates each line `0..n-2` rounded to 2dp (`ROUND_HALF_UP`)
 *   and puts the exact penny remainder on the final line `n-1`, guaranteeing that
 *   `sum(lines.amount) === Money.round2(totalAmount)` with zero 1¢ drift (including
 *   1/3 splits, negative credit/refund amounts, and $0.01 edge cases).
 * - In `fixed` mode: allocates each line's fixed 2dp amount (preserving the sign of
 *   `totalAmount` when negative) and reports any difference from `totalAmount` in `remainder`.
 */
export function applySplitTemplate(
  template: Pick<SplitTemplateDTO, 'mode' | 'lines'>,
  totalAmount: string | number,
): AppliedSplitResult {
  if (!template.lines || template.lines.length < 2) {
    throw validation('Split template must contain at least 2 lines.');
  }

  let totalDec;
  try {
    totalDec = Money.round2(totalAmount);
  } catch {
    throw validation('Total amount must be a valid number.');
  }

  const isNegative = totalDec.isNegative();
  const absTotal = totalDec.abs();

  if (template.mode === 'percent') {
    let pctSum = Money.zero();
    for (const line of template.lines) {
      if (line.percent == null || !Number.isFinite(line.percent) || line.percent <= 0) {
        throw validation('Every percentage split line must have a positive percent.');
      }
      pctSum = pctSum.plus(Money.of(line.percent));
    }
    if (!pctSum.minus(100).abs().lessThanOrEqualTo(Money.of('0.01'))) {
      throw validation(`Split percentages must total 100% (currently ${pctSum.toString()}%).`);
    }

    const allocated: AppliedSplitLine[] = [];
    let running = Money.zero();
    const lastIdx = template.lines.length - 1;

    for (let i = 0; i < template.lines.length; i++) {
      const line = template.lines[i];
      let lineAbs;
      const remaining = absTotal.minus(running);
      if (i < lastIdx) {
        const rounded = Money.round2(absTotal.times(Money.of(line.percent!)).dividedBy(100));
        // Clamp against remaining total so tiny amounts (e.g. $0.02 split [30,30,30,10])
        // never overshoot and invert the final line's sign while staying 100.00% penny-exact.
        lineAbs = rounded.greaterThan(remaining) ? remaining : rounded;
        running = running.plus(lineAbs);
      } else {
        // Penny-exact remainder always lands on the final line.
        lineAbs = remaining;
      }
      const signed = isNegative && !lineAbs.isZero() ? lineAbs.negated() : lineAbs;
      allocated.push({
        accountId: line.accountId,
        classId: line.classId ?? null,
        amount: toAmountString(signed),
        memo: line.memo?.trim() || null,
        percent: line.percent ?? null,
      });
    }

    const sumCheck = Money.add(...allocated.map((l) => l.amount));
    return {
      mode: 'percent',
      totalAmount: toAmountString(totalDec),
      allocatedTotal: toAmountString(sumCheck),
      remainder: toAmountString(totalDec.minus(sumCheck)),
      lines: allocated,
    };
  }

  // Fixed-amount mode
  const allocated: AppliedSplitLine[] = [];
  let fixedRunning = Money.zero();
  for (const line of template.lines) {
    if (line.amount == null || String(line.amount).trim() === '') {
      throw validation('Every fixed split line must specify an amount.');
    }
    const lineAbs = Money.round2(line.amount).abs();
    if (!lineAbs.greaterThan(0)) {
      throw validation('Every fixed split line amount must be greater than zero.');
    }
    const signed = isNegative ? lineAbs.negated() : lineAbs;
    fixedRunning = fixedRunning.plus(signed);
    allocated.push({
      accountId: line.accountId,
      classId: line.classId ?? null,
      amount: toAmountString(signed),
      memo: line.memo?.trim() || null,
      percent: null,
    });
  }

  return {
    mode: 'fixed',
    totalAmount: toAmountString(totalDec),
    allocatedTotal: toAmountString(fixedRunning),
    remainder: toAmountString(totalDec.minus(fixedRunning)),
    lines: allocated,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function toDTO(row: SplitTemplate): SplitTemplateDTO {
  let parsedLines: SplitTemplateLine[] = [];
  try {
    const raw = JSON.parse(row.linesJson);
    if (Array.isArray(raw)) parsedLines = raw as SplitTemplateLine[];
  } catch {
    parsedLines = [];
  }
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    description: row.description ?? null,
    mode: row.mode === 'fixed' ? 'fixed' : 'percent',
    lines: parsedLines,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function validateAndNormalizeLines(
  ctx: ServiceContext,
  mode: SplitTemplateMode,
  rawLines: SplitTemplateLine[],
): Promise<SplitTemplateLine[]> {
  if (!Array.isArray(rawLines) || rawLines.length < 2) {
    throw validation('A split template must have at least 2 lines.');
  }
  if (rawLines.length > 50) {
    throw validation('A split template can have at most 50 lines.');
  }

  const accountIds = [...new Set(rawLines.map((l) => l.accountId))];
  for (const id of accountIds) {
    if (!UUID_RE.test(id)) throw validation('Every split line must specify a valid account.');
  }
  const foundAccounts = await ctx.db
    .select({ id: accounts.id, name: accounts.name, isActive: accounts.isActive })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, accountIds)));
  const foundById = new Map(foundAccounts.map((a) => [a.id, a]));
  for (const id of accountIds) {
    const acct = foundById.get(id);
    if (!acct) throw notFound(`Account ${id}`);
    if (!acct.isActive) throw validation(`Account "${acct.name}" is inactive and cannot be used in a split template.`);
  }

  const classIds = [...new Set(rawLines.map((l) => l.classId).filter((c): c is string => Boolean(c)))];
  if (classIds.length > 0) {
    for (const cid of classIds) {
      if (!UUID_RE.test(cid)) throw validation('Invalid class id on split line.');
    }
    const foundClasses = await ctx.db
      .select({ id: classes.id })
      .from(classes)
      .where(and(eq(classes.companyId, ctx.companyId), inArray(classes.id, classIds)));
    const foundClassIds = new Set(foundClasses.map((c) => c.id));
    for (const cid of classIds) {
      if (!foundClassIds.has(cid)) throw notFound(`Class ${cid}`);
    }
  }

  const normalized: SplitTemplateLine[] = [];
  if (mode === 'percent') {
    let pctSum = Money.zero();
    for (const [i, l] of rawLines.entries()) {
      if (l.percent == null || !Number.isFinite(l.percent) || l.percent <= 0 || l.percent > 100) {
        throw validation(`Line ${i + 1}: percent must be greater than 0 and at most 100.`);
      }
      pctSum = pctSum.plus(Money.of(l.percent));
      normalized.push({
        accountId: l.accountId,
        classId: l.classId ?? null,
        percent: Number(Money.of(l.percent).toDecimalPlaces(4).toString()),
        amount: null,
        memo: l.memo?.trim() || null,
      });
    }
    if (!pctSum.equals(100)) {
      throw validation(`Percentage split lines must sum to exactly 100% (currently ${pctSum.toString()}%).`);
    }
  } else {
    for (const [i, l] of rawLines.entries()) {
      if (l.amount == null || String(l.amount).trim() === '') {
        throw validation(`Line ${i + 1}: fixed amount is required.`);
      }
      let amt;
      try {
        amt = Money.round2(l.amount);
      } catch {
        throw validation(`Line ${i + 1}: amount must be a valid decimal.`);
      }
      if (!amt.greaterThan(0)) {
        throw validation(`Line ${i + 1}: fixed amount must be greater than zero.`);
      }
      normalized.push({
        accountId: l.accountId,
        classId: l.classId ?? null,
        percent: null,
        amount: toAmountString(amt),
        memo: l.memo?.trim() || null,
      });
    }
  }

  return normalized;
}

// ---------------------------------------------------------------------------
// CRUD operations
// ---------------------------------------------------------------------------

export async function listSplitTemplates(
  ctx: ServiceContext,
  opts: { includeInactive?: boolean } = {},
): Promise<SplitTemplateDTO[]> {
  const conds = [eq(splitTemplates.companyId, ctx.companyId)];
  if (!opts.includeInactive) conds.push(eq(splitTemplates.isActive, true));
  const rows = await ctx.db
    .select()
    .from(splitTemplates)
    .where(and(...conds))
    .orderBy(asc(splitTemplates.name));
  return rows.map(toDTO);
}

export async function getSplitTemplate(ctx: ServiceContext, id: string): Promise<SplitTemplateDTO> {
  if (!UUID_RE.test(id)) throw notFound('Split template');
  const [row] = await ctx.db
    .select()
    .from(splitTemplates)
    .where(and(eq(splitTemplates.id, id), eq(splitTemplates.companyId, ctx.companyId)));
  if (!row) throw notFound('Split template');
  return toDTO(row);
}

export async function createSplitTemplate(
  ctx: ServiceContext,
  input: CreateSplitTemplateInput,
): Promise<SplitTemplateDTO> {
  const name = (input.name ?? '').trim();
  if (!name) throw validation('Template name is required.');
  if (name.length > 120) throw validation('Template name can be at most 120 characters.');
  const mode: SplitTemplateMode = input.mode === 'fixed' ? 'fixed' : 'percent';
  const lines = await validateAndNormalizeLines(ctx, mode, input.lines);

  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(splitTemplates)
      .values({
        companyId: tx.companyId,
        name,
        description: input.description?.trim() || null,
        mode,
        linesJson: JSON.stringify(lines),
        isActive: input.isActive ?? true,
      })
      .returning();

    const dto = toDTO(row);
    await writeAudit(tx, {
      action: 'create',
      entityType: 'split_template',
      entityId: row.id,
      newValues: { name: dto.name, mode: dto.mode, lineCount: dto.lines.length },
    });
    return dto;
  });
}

export async function updateSplitTemplate(
  ctx: ServiceContext,
  id: string,
  input: UpdateSplitTemplateInput,
): Promise<SplitTemplateDTO> {
  if (!UUID_RE.test(id)) throw notFound('Split template');
  const existing = await getSplitTemplate(ctx, id);

  const nextName = input.name !== undefined ? input.name.trim() : existing.name;
  if (!nextName) throw validation('Template name cannot be empty.');
  if (nextName.length > 120) throw validation('Template name can be at most 120 characters.');

  const nextMode: SplitTemplateMode =
    input.mode !== undefined ? (input.mode === 'fixed' ? 'fixed' : 'percent') : existing.mode;
  const nextLines =
    input.lines !== undefined || input.mode !== undefined
      ? await validateAndNormalizeLines(ctx, nextMode, input.lines ?? existing.lines)
      : existing.lines;
  const nextDescription =
    input.description !== undefined ? input.description?.trim() || null : existing.description;
  const nextActive = input.isActive !== undefined ? input.isActive : existing.isActive;

  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .update(splitTemplates)
      .set({
        name: nextName,
        description: nextDescription,
        mode: nextMode,
        linesJson: JSON.stringify(nextLines),
        isActive: nextActive,
        updatedAt: new Date(),
      })
      .where(and(eq(splitTemplates.id, id), eq(splitTemplates.companyId, tx.companyId)))
      .returning();
    if (!row) throw notFound('Split template');

    const dto = toDTO(row);
    await writeAudit(tx, {
      action: 'update',
      entityType: 'split_template',
      entityId: id,
      oldValues: { name: existing.name, mode: existing.mode, isActive: existing.isActive },
      newValues: { name: dto.name, mode: dto.mode, isActive: dto.isActive, lineCount: dto.lines.length },
    });
    return dto;
  });
}

export async function deleteSplitTemplate(ctx: ServiceContext, id: string): Promise<{ id: string; deleted: true }> {
  if (!UUID_RE.test(id)) throw notFound('Split template');
  const existing = await getSplitTemplate(ctx, id);

  return inTransaction(ctx, async (tx) => {
    await tx.db
      .update(splitTemplates)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(splitTemplates.id, id), eq(splitTemplates.companyId, tx.companyId)));

    await writeAudit(tx, {
      action: 'delete',
      entityType: 'split_template',
      entityId: id,
      oldValues: { name: existing.name, isActive: existing.isActive },
      newValues: { isActive: false },
    });
    return { id, deleted: true };
  });
}
