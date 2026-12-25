/**
 * Cross-Company Setup Template Copy (Pillar 5) — lib/services/companyTemplateCopy.ts
 *
 * Copies selected configuration artifacts (`chartOfAccounts`, `bankRules`, `memorizedReports`)
 * from `sourceCompanyId` into `targetCompanyId`.
 *
 * Strict multi-tenant security & idempotency:
 *  - Caller MUST be an active member of BOTH companies (checked via `getAccessInCompany` —
 *    non-members receive NOT_FOUND without leaking tenant existence; deactivated members FORBIDDEN).
 *  - Source company requires read permission for every selected artifact.
 *  - Target company requires Admin or Company File modify access (plus write permission on each
 *    selected artifact when not Admin).
 *  - Existing duplicates in the target company are skipped cleanly by normalized code/name so
 *    running the copy repeatedly is 100% idempotent.
 *  - Foreign keys (account parentId, bank rule setAccountId/setClassId/splits, memorized report
 *    accountId filters) are remapped into the target company's IDs — zero cross-tenant IDs ever
 *    written into the target company!
 */
import { and, eq } from 'drizzle-orm';
import type { DB } from '@/lib/db';
import { accounts, classes, memorizedReports, transactionRules } from '@/lib/db/schema';
import { getAccessInCompany, isArchived } from '@/app/api/companies/[id]/manage';
import { can, canActivity } from '@/lib/permissions/model';
import { permissionDenied } from './access';
import { assertSessionAllowed } from './sessions';
import { activeCopy } from './accountantCopy/guard';
import { ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import type { RuleSplit } from '@/lib/bankRules/core';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CopyCompanyTemplateInput {
  sourceCompanyId: string;
  targetCompanyId: string;
  chartOfAccounts?: boolean;
  bankRules?: boolean;
  memorizedReports?: boolean;
}

export interface CopyCompanyTemplateResult {
  accountsCopied: number;
  rulesCopied: number;
  reportsCopied: number;
  skipped: {
    accounts: number;
    rules: number;
    reports: number;
    total: number;
    details: string[];
  };
}

function normKey(s: string | null | undefined): string {
  return (s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Entity-filter keys in memorized report configs whose UUIDs belong exclusively to the source company. */
const SOURCE_ONLY_ENTITY_FILTER_KEYS = new Set([
  'customerId',
  'customerIds',
  'vendorId',
  'vendorIds',
  'employeeId',
  'employeeIds',
  'itemId',
  'itemIds',
  'jobId',
  'jobIds',
  'locationId',
  'locationIds',
  'salesRepId',
  'salesRepIds',
  'entityId',
  'entityIds',
  'bankAccountId',
  'bankAccountIds',
  'accountId',
  'accountIds',
  'classId',
  'classIds',
]);

/**
 * Remap account and class UUIDs in a memorized report config into the target company,
 * and strip any unmapped source-company entity filter UUIDs so zero cross-tenant IDs ever leak.
 */
function remapReportConfig(
  raw: Record<string, unknown>,
  sourceAccountIdSet: ReadonlySet<string>,
  sourceToTargetAccount: ReadonlyMap<string, string>,
  sourceClassIdSet: ReadonlySet<string>,
  sourceToTargetClass: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const remapValue = (val: unknown, parentKey?: string): unknown => {
    if (typeof val === 'string') {
      if (sourceAccountIdSet.has(val)) {
        return sourceToTargetAccount.get(val) ?? null;
      }
      if (sourceClassIdSet.has(val)) {
        return sourceToTargetClass.get(val) ?? null;
      }
      // Drop any remaining UUID carried under an entity-filter key (customer/vendor/employee/item/job/etc.).
      if (parentKey && SOURCE_ONLY_ENTITY_FILTER_KEYS.has(parentKey) && UUID_RE.test(val)) {
        return null;
      }
      return val;
    }
    if (Array.isArray(val)) {
      const mapped = val.map((item) => remapValue(item, parentKey)).filter((item) => item !== null);
      // If an entity-filter array had source UUIDs that were all stripped, drop the empty filter key.
      if (val.length > 0 && mapped.length === 0 && parentKey && SOURCE_ONLY_ENTITY_FILTER_KEYS.has(parentKey)) {
        return null;
      }
      return mapped;
    }
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const next = remapValue(v, k);
        if (next !== null) out[k] = next;
      }
      return out;
    }
    return val;
  };
  return (remapValue(raw) as Record<string, unknown>) ?? {};
}

/** Sort source accounts so parents appear before children (with cycle safety). */
function topoSortAccounts<T extends { id: string; parentId: string | null; code: string }>(rows: T[]): T[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const out: T[] = [];

  const visit = (row: T) => {
    if (visited.has(row.id) || visiting.has(row.id)) return;
    visiting.add(row.id);
    if (row.parentId && byId.has(row.parentId)) {
      visit(byId.get(row.parentId)!);
    }
    visiting.delete(row.id);
    visited.add(row.id);
    out.push(row);
  };

  for (const r of [...rows].sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }))) {
    visit(r);
  }
  return out;
}

export async function copyCompanyTemplate(
  db: DB,
  userId: string,
  input: CopyCompanyTemplateInput,
  sessionId?: string | null,
): Promise<CopyCompanyTemplateResult> {
  const { sourceCompanyId, targetCompanyId } = input;
  const wantCoa = Boolean(input.chartOfAccounts);
  const wantRules = Boolean(input.bankRules);
  const wantReports = Boolean(input.memorizedReports);

  if (!UUID_RE.test(sourceCompanyId)) throw notFound('Source company');
  if (!UUID_RE.test(targetCompanyId)) throw notFound('Target company');
  if (sourceCompanyId === targetCompanyId) {
    throw validation('Source and target companies must be different.');
  }
  if (!wantCoa && !wantRules && !wantReports) {
    throw validation('Select at least one setup area to copy (chartOfAccounts, bankRules, or memorizedReports).');
  }

  // Verify active membership and non-archived status on BOTH companies BEFORE single-user checks
  // so non-members always get 404 without leaking tenant existence or single-user mode holders.
  const { company: srcCompany, access: srcAccess } = await getAccessInCompany(db, userId, sourceCompanyId);
  if (isArchived(srcCompany.settings as Record<string, unknown> | null)) throw notFound('Source company');

  const { company: tgtCompany, access: tgtAccess } = await getAccessInCompany(db, userId, targetCompanyId);
  if (isArchived(tgtCompany.settings as Record<string, unknown> | null)) throw notFound('Target company');

  if (sessionId !== undefined) {
    await assertSessionAllowed(db, sessionId ?? undefined, sourceCompanyId);
    await assertSessionAllowed(db, sessionId ?? undefined, targetCompanyId);
  }

  // Accountant's Copy guard: getSessionGate bypasses enforceAccountantCopyGate, so guard target here.
  const tgtCopy = await activeCopy(db, targetCompanyId);
  if (tgtCopy?.side === 'accountant') {
    throw new ServiceError(
      'FORBIDDEN',
      "Copying setup templates into an Accountant's Copy isn't supported because copied setup artifacts cannot travel back in the changes file.",
      { accountantCopy: true },
    );
  }

  // Source read checks per artifact.
  if (wantCoa && !srcAccess.isAdmin && !can(srcAccess, 'lists', 'view')) {
    throw permissionDenied('lists', 'view');
  }
  if (wantRules && !srcAccess.isAdmin && !can(srcAccess, 'banking', 'view')) {
    throw permissionDenied('banking', 'view');
  }
  if (wantReports && !srcAccess.isAdmin && !can(srcAccess, 'reports_financial', 'view')) {
    throw permissionDenied('reports_financial', 'view');
  }

  // Target admin / company-modify checks + per-artifact write/report rights.
  const canModifyTarget =
    tgtAccess.isAdmin || canActivity(tgtAccess, 'company.company_file', 'modify');
  if (!canModifyTarget) {
    throw new ServiceError(
      'FORBIDDEN',
      'Admin or Company File modify access on the target company is required to copy setup templates.',
    );
  }
  if (wantCoa && !tgtAccess.isAdmin && !can(tgtAccess, 'accounting', 'create')) {
    throw permissionDenied('accounting', 'create');
  }
  if (wantRules && !tgtAccess.isAdmin && !can(tgtAccess, 'banking', 'create')) {
    throw permissionDenied('banking', 'create');
  }
  if (wantReports && !tgtAccess.isAdmin && !can(tgtAccess, 'reports_financial', 'view')) {
    throw permissionDenied('reports_financial', 'view');
  }

  return inTransaction({ db, companyId: targetCompanyId, userId }, async (tx) => {
    const skippedDetails: string[] = [];
    let accountsCopied = 0;
    let rulesCopied = 0;
    let reportsCopied = 0;
    let accountsSkipped = 0;
    let rulesSkipped = 0;
    let reportsSkipped = 0;

    // Load source & target accounts (always needed for ID remapping when copying COA, rules, or reports).
    const [srcAccounts, tgtAccounts] = await Promise.all([
      tx.db
        .select()
        .from(accounts)
        .where(and(eq(accounts.companyId, sourceCompanyId), eq(accounts.isActive, true))),
      tx.db.select().from(accounts).where(eq(accounts.companyId, targetCompanyId)),
    ]);

    const sourceAccountIdSet = new Set(srcAccounts.map((a) => a.id));
    const tgtByCode = new Map<string, typeof tgtAccounts[number]>();
    const tgtByName = new Map<string, typeof tgtAccounts[number]>();
    for (const a of tgtAccounts) {
      const ck = normKey(a.code);
      const nk = normKey(a.name);
      if (ck && !tgtByCode.has(ck)) tgtByCode.set(ck, a);
      if (nk && !tgtByName.has(nk)) tgtByName.set(nk, a);
    }

    // Map sourceAccountId -> targetAccountId (from existing matches + newly created accounts).
    const sourceToTargetAccount = new Map<string, string>();
    for (const sa of srcAccounts) {
      const byCode = normKey(sa.code) ? tgtByCode.get(normKey(sa.code)) : undefined;
      const byName = normKey(sa.name) ? tgtByName.get(normKey(sa.name)) : undefined;
      const hit = byCode ?? byName;
      if (hit) sourceToTargetAccount.set(sa.id, hit.id);
    }

    // 1. Chart of Accounts
    if (wantCoa) {
      const ordered = topoSortAccounts(srcAccounts);
      for (const sa of ordered) {
        const ck = normKey(sa.code);
        const nk = normKey(sa.name);
        if ((ck && tgtByCode.has(ck)) || (nk && tgtByName.has(nk))) {
          accountsSkipped += 1;
          continue;
        }
        const mappedParentId = sa.parentId ? (sourceToTargetAccount.get(sa.parentId) ?? null) : null;
        const [inserted] = await tx.db
          .insert(accounts)
          .values({
            companyId: targetCompanyId,
            code: sa.code,
            name: sa.name,
            type: sa.type,
            subtype: sa.subtype,
            parentId: mappedParentId,
            balance: '0.00',
            isActive: true,
            description: sa.description,
            taxLine: sa.taxLine,
            currency: sa.currency,
          })
          .returning();
        sourceToTargetAccount.set(sa.id, inserted.id);
        if (ck) tgtByCode.set(ck, inserted);
        if (nk) tgtByName.set(nk, inserted);
        accountsCopied += 1;
      }
    }

    // Load classes once whenever copying rules or memorized reports (for classId remapping).
    const sourceClassIdSet = new Set<string>();
    const srcToTgtClass = new Map<string, string>();
    if (wantRules || wantReports) {
      const [srcClasses, tgtClasses] = await Promise.all([
        tx.db
          .select({ id: classes.id, name: classes.name })
          .from(classes)
          .where(eq(classes.companyId, sourceCompanyId)),
        tx.db
          .select({ id: classes.id, name: classes.name })
          .from(classes)
          .where(and(eq(classes.companyId, targetCompanyId), eq(classes.isActive, true))),
      ]);
      const tgtClassByName = new Map(tgtClasses.map((c) => [normKey(c.name), c.id]));
      for (const sc of srcClasses) {
        sourceClassIdSet.add(sc.id);
        const hit = tgtClassByName.get(normKey(sc.name));
        if (hit) srcToTgtClass.set(sc.id, hit);
      }
    }

    // 2. Bank Rules
    if (wantRules) {
      const [srcRules, tgtRules] = await Promise.all([
        tx.db
          .select()
          .from(transactionRules)
          .where(and(eq(transactionRules.companyId, sourceCompanyId), eq(transactionRules.isActive, true))),
        tx.db
          .select({ name: transactionRules.name, priority: transactionRules.priority })
          .from(transactionRules)
          .where(and(eq(transactionRules.companyId, targetCompanyId), eq(transactionRules.isActive, true))),
      ]);

      const existingRuleNames = new Set(tgtRules.map((r) => normKey(r.name)));

      let maxPriority = tgtRules.reduce((m, r) => Math.max(m, r.priority ?? 0), 0);

      for (const sr of srcRules) {
        const key = normKey(sr.name);
        if (existingRuleNames.has(key)) {
          rulesSkipped += 1;
          continue;
        }

        let mappedAccountId: string | null = null;
        if (sr.setAccountId) {
          mappedAccountId = sourceToTargetAccount.get(sr.setAccountId) ?? null;
          if (!mappedAccountId) {
            rulesSkipped += 1;
            skippedDetails.push(`Rule "${sr.name}": target account not found in destination company.`);
            continue;
          }
        }

        let mappedSplits: RuleSplit[] | null = null;
        if (sr.splits && sr.splits.length > 0) {
          const nextSplits: RuleSplit[] = [];
          let missingSplitAccount = false;
          for (const sp of sr.splits) {
            const mappedSpAcct = sourceToTargetAccount.get(sp.accountId);
            if (!mappedSpAcct) {
              missingSplitAccount = true;
              break;
            }
            nextSplits.push({
              accountId: mappedSpAcct,
              classId: sp.classId ? (srcToTgtClass.get(sp.classId) ?? null) : null,
              percent: sp.percent,
            });
          }
          if (missingSplitAccount) {
            rulesSkipped += 1;
            skippedDetails.push(`Rule "${sr.name}": one or more split accounts not found in destination company.`);
            continue;
          }
          mappedSplits = nextSplits;
        }

        if (!mappedAccountId && !mappedSplits) {
          rulesSkipped += 1;
          skippedDetails.push(`Rule "${sr.name}": no mapped destination account.`);
          continue;
        }

        const mappedClassId = sr.setClassId ? (srcToTgtClass.get(sr.setClassId) ?? null) : null;
        maxPriority += 1;

        await tx.db.insert(transactionRules).values({
          companyId: targetCompanyId,
          name: sr.name,
          matchField: sr.matchField,
          matchOperator: sr.matchOperator,
          matchValue: sr.matchValue,
          moreConditions: sr.moreConditions,
          conditionJoin: sr.conditionJoin,
          bankAccountId: null, // bank connections are company-specific
          direction: sr.direction,
          amountMin: sr.amountMin,
          amountMax: sr.amountMax,
          setAccountId: mappedSplits ? null : mappedAccountId,
          setClassId: mappedClassId,
          setPayee: sr.setPayee,
          setMemo: sr.setMemo,
          splits: mappedSplits,
          mode: sr.mode,
          enabled: sr.enabled,
          learned: false,
          appliedCount: 0,
          lastAppliedAt: null,
          priority: maxPriority,
          isActive: true,
        });

        existingRuleNames.add(key);
        rulesCopied += 1;
      }
    }

    // 3. Memorized Reports
    if (wantReports) {
      const [srcReports, tgtReports] = await Promise.all([
        tx.db.select().from(memorizedReports).where(eq(memorizedReports.companyId, sourceCompanyId)),
        tx.db
          .select({ name: memorizedReports.name })
          .from(memorizedReports)
          .where(eq(memorizedReports.companyId, targetCompanyId)),
      ]);
      const existingReportNames = new Set(tgtReports.map((r) => normKey(r.name)));

      for (const rep of srcReports) {
        const key = normKey(rep.name);
        if (existingReportNames.has(key)) {
          reportsSkipped += 1;
          continue;
        }
        const safeConfig = remapReportConfig(
          (rep.config ?? {}) as Record<string, unknown>,
          sourceAccountIdSet,
          sourceToTargetAccount,
          sourceClassIdSet,
          srcToTgtClass,
        );
        await tx.db.insert(memorizedReports).values({
          companyId: targetCompanyId,
          name: rep.name,
          reportType: rep.reportType,
          config: safeConfig,
          groupId: null,
        });
        existingReportNames.add(key);
        reportsCopied += 1;
      }
    }

    const skippedTotal = accountsSkipped + rulesSkipped + reportsSkipped;

    await writeAudit(tx, {
      action: 'create',
      entityType: 'company_template_copy',
      entityId: targetCompanyId,
      newValues: {
        sourceCompanyId,
        sourceCompanyName: srcCompany.name,
        targetCompanyId,
        targetCompanyName: tgtCompany.name,
        accountsCopied,
        rulesCopied,
        reportsCopied,
        skipped: { accounts: accountsSkipped, rules: rulesSkipped, reports: reportsSkipped, total: skippedTotal },
      },
    });

    return {
      accountsCopied,
      rulesCopied,
      reportsCopied,
      skipped: {
        accounts: accountsSkipped,
        rules: rulesSkipped,
        reports: reportsSkipped,
        total: skippedTotal,
        details: skippedDetails,
      },
    };
  });
}
