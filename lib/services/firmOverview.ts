/**
 * Firm Multi-Company Overview & Per-Company Accent Color (Pillar 5) — lib/services/firmOverview.ts
 *
 * Strict multi-tenant isolation:
 *  - `getFirmOverview(db, userId, activeCompanyId)` ONLY returns companies where `userId`
 *    has an ACTIVE membership (`user_companies.is_active = true`) and the company is not archived.
 *  - Every health metric is aggregated via company-scoped batched SQL queries (`inArray(companyId, ids)`),
 *    so a firm with dozens of client files loads fast with zero N+1 queries and zero cross-tenant leakage.
 *  - `updateCompanyAccent(db, userId, companyId, accentColor)` strictly verifies membership,
 *    active status, non-archived status, and company admin/owner access before updating `companies.accentColor`.
 */
import { and, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { DB } from '@/lib/db';
import {
  bankAccounts,
  bankTransactions,
  bills,
  companies,
  errorDetections,
  invoices,
  reconciliations,
  reviewTickmarks,
  todos,
  userCompanies,
} from '@/lib/db/schema';
import { getAccessInCompany, isArchived } from '@/app/api/companies/[id]/manage';
import { resolveAccess } from './access';
import { assertSessionAllowed } from './sessions';
import { ServiceError, notFound, validation, writeAudit } from './_base';
import { can, legacyRoleFor } from '@/lib/permissions/model';
import { normalizeAccentColor } from '@/lib/validation/uxMassFirm';
import type { FirmCompanyOverview } from '@/lib/types/uxSuite';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_DOC_STATUSES = ['open', 'partial', 'overdue'] as const;

export interface FirmCompanyOverviewRow extends FirmCompanyOverview {
  /** Alias matching the explicit brief contract alongside `uncategorizedBankCount`. */
  unreviewedBankCount: number;
  /** Alias matching the explicit brief contract alongside `closingDate`. */
  closedThroughDate: string | null;
  isAdmin: boolean;
  lastOpenedAt: string | null;
  createdAt: string;
}

export interface FirmOverviewResponse {
  companies: FirmCompanyOverviewRow[];
  activeCompanyId: string | null;
  totals: {
    companyCount: number;
    unreviewedBankCount: number;
    openAttentionCount: number;
    openClientQuestionsCount: number;
  };
}

function isoDay(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
  const dt = d instanceof Date ? d : new Date(d);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
}

/**
 * Compute live firm overview metrics for EVERY active, non-archived company `userId` belongs to.
 */
export async function getFirmOverview(
  db: DB,
  userId: string,
  activeCompanyId?: string | null,
): Promise<FirmOverviewResponse> {
  if (!UUID_RE.test(userId)) {
    return {
      companies: [],
      activeCompanyId: null,
      totals: { companyCount: 0, unreviewedBankCount: 0, openAttentionCount: 0, openClientQuestionsCount: 0 },
    };
  }

  const memberships = await db
    .select({
      company: companies,
      membershipRole: userCompanies.role,
    })
    .from(companies)
    .innerJoin(userCompanies, eq(userCompanies.companyId, companies.id))
    .where(and(eq(userCompanies.userId, userId), eq(userCompanies.isActive, true)));

  const usable = memberships.filter((m) => !isArchived(m.company.settings as Record<string, unknown> | null));
  if (usable.length === 0) {
    return {
      companies: [],
      activeCompanyId: null,
      totals: { companyCount: 0, unreviewedBankCount: 0, openAttentionCount: 0, openClientQuestionsCount: 0 },
    };
  }

  const companyIds = usable.map((m) => m.company.id);
  const resolvedActiveId =
    activeCompanyId && companyIds.includes(activeCompanyId) ? activeCompanyId : companyIds[0];

  const todayIso = new Date().toISOString().slice(0, 10);
  const todayMidnight = new Date(`${todayIso}T00:00:00.000Z`);
  const billHorizon = new Date(todayMidnight.getTime() + 7 * 86_400_000 + 86_399_999);
  const billDueExpr = sql<Date>`COALESCE(${bills.dueDate}, ${bills.date})`;

  // Batched company-scoped queries — strictly constrained to `inArray(companyId, companyIds)`.
  const [
    unreviewedRows,
    bankLastRecRows,
    completedRecRows,
    overdueInvRows,
    dueBillRows,
    openErrorRows,
    dueTodoRows,
    clientQuestionRows,
    accessList,
  ] = await Promise.all([
    db
      .select({ companyId: bankTransactions.companyId, c: sql<number>`COUNT(*)::int` })
      .from(bankTransactions)
      .where(
        and(
          inArray(bankTransactions.companyId, companyIds),
          eq(bankTransactions.matched, false),
          eq(bankTransactions.excluded, false),
        ),
      )
      .groupBy(bankTransactions.companyId),
    db
      .select({
        companyId: bankAccounts.companyId,
        lastDate: sql<string | null>`MAX(${bankAccounts.lastReconciledDate})`,
      })
      .from(bankAccounts)
      .where(and(inArray(bankAccounts.companyId, companyIds), isNotNull(bankAccounts.lastReconciledDate)))
      .groupBy(bankAccounts.companyId),
    db
      .select({
        companyId: bankAccounts.companyId,
        lastDate: sql<string | null>`MAX(${reconciliations.statementDate})`,
      })
      .from(reconciliations)
      .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
      .where(and(inArray(bankAccounts.companyId, companyIds), eq(reconciliations.status, 'completed')))
      .groupBy(bankAccounts.companyId),
    db
      .select({ companyId: invoices.companyId, c: sql<number>`COUNT(*)::int` })
      .from(invoices)
      .where(
        and(
          inArray(invoices.companyId, companyIds),
          inArray(invoices.status, [...OPEN_DOC_STATUSES]),
          gt(invoices.balanceDue, '0'),
          isNotNull(invoices.dueDate),
          lt(invoices.dueDate, todayMidnight),
        ),
      )
      .groupBy(invoices.companyId),
    db
      .select({ companyId: bills.companyId, c: sql<number>`COUNT(*)::int` })
      .from(bills)
      .where(
        and(
          inArray(bills.companyId, companyIds),
          inArray(bills.status, [...OPEN_DOC_STATUSES]),
          gt(bills.balanceDue, '0'),
          lte(billDueExpr, billHorizon),
        ),
      )
      .groupBy(bills.companyId),
    db
      .select({ companyId: errorDetections.companyId, c: sql<number>`COUNT(*)::int` })
      .from(errorDetections)
      .where(and(inArray(errorDetections.companyId, companyIds), isNull(errorDetections.resolvedAt)))
      .groupBy(errorDetections.companyId),
    db
      .select({ companyId: todos.companyId, c: sql<number>`COUNT(*)::int` })
      .from(todos)
      .where(
        and(
          inArray(todos.companyId, companyIds),
          eq(todos.status, 'open'),
          or(isNull(todos.assignedUserId), eq(todos.assignedUserId, userId)),
          or(lte(todos.remindOn, todayIso), and(isNull(todos.remindOn), lte(todos.dueDate, todayIso))),
        ),
      )
      .groupBy(todos.companyId),
    db
      .select({ companyId: reviewTickmarks.companyId, c: sql<number>`COUNT(*)::int` })
      .from(reviewTickmarks)
      .where(
        and(inArray(reviewTickmarks.companyId, companyIds), eq(reviewTickmarks.status, 'needs_client')),
      )
      .groupBy(reviewTickmarks.companyId),
    Promise.all(
      usable.map(async (m) => {
        const resolved = await resolveAccess(db, m.company.id, userId);
        return { companyId: m.company.id, resolved };
      }),
    ),
  ]);

  const toCountMap = (rows: Array<{ companyId: string; c: number }>) =>
    new Map(rows.map((r) => [r.companyId, Number(r.c ?? 0)]));

  const unreviewedMap = toCountMap(unreviewedRows);
  const overdueInvMap = toCountMap(overdueInvRows);
  const dueBillMap = toCountMap(dueBillRows);
  const openErrorMap = toCountMap(openErrorRows);
  const dueTodoMap = toCountMap(dueTodoRows);
  const clientQMap = toCountMap(clientQuestionRows);

  const lastRecMap = new Map<string, string>();
  for (const r of [...bankLastRecRows, ...completedRecRows]) {
    const day = isoDay(r.lastDate);
    if (!day) continue;
    const prev = lastRecMap.get(r.companyId);
    if (!prev || day > prev) lastRecMap.set(r.companyId, day);
  }

  const accessMap = new Map(accessList.map((a) => [a.companyId, a.resolved]));

  const rows: FirmCompanyOverviewRow[] = usable.map(({ company }) => {
    const settings = (company.settings ?? {}) as Record<string, unknown>;
    const closingDate = typeof settings.closingDate === 'string' && settings.closingDate ? settings.closingDate : null;
    const currency = typeof settings.currency === 'string' && settings.currency ? settings.currency : 'USD';
    const lastOpenedAt = typeof settings.lastOpenedAt === 'string' && settings.lastOpenedAt ? settings.lastOpenedAt : null;

    const acc = accessMap.get(company.id);
    const eff = acc?.access;
    const canBank = !eff || can(eff, 'banking', 'view');
    const canCust = !eff || can(eff, 'customers', 'view');
    const canVend = !eff || can(eff, 'vendors', 'view');
    const canAcct = !eff || can(eff, 'accounting', 'view');

    const unreviewedBankCount = canBank ? (unreviewedMap.get(company.id) ?? 0) : 0;
    const openClientQuestionsCount = canAcct ? (clientQMap.get(company.id) ?? 0) : 0;
    const openAttentionCount =
      unreviewedBankCount +
      (canCust ? (overdueInvMap.get(company.id) ?? 0) : 0) +
      (canVend ? (dueBillMap.get(company.id) ?? 0) : 0) +
      (canAcct ? (openErrorMap.get(company.id) ?? 0) : 0) +
      (dueTodoMap.get(company.id) ?? 0);

    const isAdmin = Boolean(eff?.isAdmin);
    const role = acc ? legacyRoleFor(acc.access, acc.isOwner) : 'viewer';

    return {
      companyId: company.id,
      name: company.name,
      accentColor: company.accentColor ?? null,
      role,
      isAdmin,
      isActive: company.id === resolvedActiveId,
      currency,
      closingDate,
      closedThroughDate: closingDate,
      lastReconciledDate: canBank ? (lastRecMap.get(company.id) ?? null) : null,
      unreviewedBankCount,
      uncategorizedBankCount: unreviewedBankCount,
      openClientQuestionsCount,
      openAttentionCount,
      lastOpenedAt,
      createdAt: company.createdAt.toISOString(),
    };
  });

  // Sort: active company first, then most recently opened, then name ascending.
  rows.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    const ao = a.lastOpenedAt ?? '';
    const bo = b.lastOpenedAt ?? '';
    if (ao !== bo) return bo.localeCompare(ao);
    return a.name.localeCompare(b.name);
  });

  return {
    companies: rows,
    activeCompanyId: resolvedActiveId,
    totals: {
      companyCount: rows.length,
      unreviewedBankCount: rows.reduce((s, r) => s + r.unreviewedBankCount, 0),
      openAttentionCount: rows.reduce((s, r) => s + (r.openAttentionCount ?? 0), 0),
      openClientQuestionsCount: rows.reduce((s, r) => s + (r.openClientQuestionsCount ?? 0), 0),
    },
  };
}

/**
 * Update `companies.accentColor` for a specific company.
 * Requires active membership AND company Admin/Owner access in that company.
 */
export async function updateCompanyAccent(
  db: DB,
  userId: string,
  companyId: string,
  rawAccentColor: string | null,
  sessionId?: string | null,
): Promise<{ id: string; name: string; accentColor: string | null }> {
  if (!UUID_RE.test(companyId)) throw notFound('company');

  const normalized = normalizeAccentColor(rawAccentColor);
  if (normalized === undefined) {
    throw validation('accentColor must be a 6-digit hex color (e.g. #0f766e), a preset id, or null.');
  }

  // Verify membership & archived status BEFORE checking single-user mode so non-members
  // always receive 404 NOT_FOUND without leaking company existence or the single-user holder.
  const { company, access } = await getAccessInCompany(db, userId, companyId);
  if (isArchived(company.settings as Record<string, unknown> | null)) throw notFound('company');
  if (sessionId !== undefined) {
    await assertSessionAllowed(db, sessionId ?? undefined, companyId);
  }
  if (!access.isAdmin) {
    throw new ServiceError(
      'FORBIDDEN',
      'Only a company Admin or Owner can change the company accent color.',
    );
  }

  const [updated] = await db
    .update(companies)
    .set({ accentColor: normalized, updatedAt: new Date() })
    .where(eq(companies.id, companyId))
    .returning({ id: companies.id, name: companies.name, accentColor: companies.accentColor });

  await writeAudit(
    { db, companyId, userId },
    {
      action: 'update',
      entityType: 'company',
      entityId: companyId,
      oldValues: { accentColor: company.accentColor ?? null },
      newValues: { accentColor: updated.accentColor ?? null },
    },
  );

  return { id: updated.id, name: updated.name, accentColor: updated.accentColor ?? null };
}
