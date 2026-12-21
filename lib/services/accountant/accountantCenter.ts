/**
 * Accountant Center (QB Accountant → Accountant Center) — wave2 accountant, I12.
 * One read-only summary: reconciliation status per bank/credit-card account, memorized reports,
 * closing date, sales tax owed (tied to the GL), list changes awaiting review and the last
 * Client Data Review.
 */
import { and, desc, eq, inArray } from 'drizzle-orm';
import { accounts, bankAccounts, companies, memorizedReports, reconciliations } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { salesTaxGlBalance } from './salesTaxLedger';
import { listListChanges } from './listChanges';
import { latestSnapshot } from './clientDataReview';

export interface ReconciliationStatusRow {
  bankAccountId: string;
  accountId: string;
  name: string;
  balance: string;
  lastReconciledDate: string | null;
  lastReconciledBalance: string | null;
  inProgress: boolean;
  daysSinceReconciled: number | null;
}

export interface MemorizedReportLinkRow {
  id: string;
  name: string;
  reportType: string;
  /** The standard report's saved settings, as URL parameters (empty for a Report Builder report). */
  params: Record<string, string>;
}

/**
 * A standard memorized report's saved settings as URL parameters. Same reading as running it
 * (memorizedReports.ts runMemorizedRow): `config.params`, or the config itself for rows saved
 * before settings were nested. Only plain values can go in a link; anything else is left out.
 */
function memorizedParams(config: Record<string, unknown> | null): Record<string, string> {
  const cfg = config ?? {};
  const raw = (cfg.params && typeof cfg.params === 'object' ? cfg.params : cfg) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

export async function accountantCenterSummary(ctx: ServiceContext) {
  const banks = await ctx.db
    .select({
      id: bankAccounts.id,
      accountId: bankAccounts.accountId,
      bankName: bankAccounts.bankName,
      code: accounts.code,
      name: accounts.name,
      balance: accounts.balance,
      lastReconciledDate: bankAccounts.lastReconciledDate,
      lastReconciledBalance: bankAccounts.lastReconciledBalance,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(eq(bankAccounts.companyId, ctx.companyId));
  const inProgress = banks.length
    ? await ctx.db
        .select({ bankAccountId: reconciliations.bankAccountId })
        .from(reconciliations)
        .where(and(inArray(reconciliations.bankAccountId, banks.map((b) => b.id)), eq(reconciliations.status, 'in_progress')))
    : [];
  const open = new Set(inProgress.map((r) => r.bankAccountId));
  const now = Date.now();
  const reconciliationStatus: ReconciliationStatusRow[] = banks
    .map((b) => ({
      bankAccountId: b.id,
      accountId: b.accountId,
      name: `${b.code} · ${b.name}`,
      balance: b.balance,
      lastReconciledDate: b.lastReconciledDate ? b.lastReconciledDate.toISOString() : null,
      lastReconciledBalance: b.lastReconciledBalance ?? null,
      inProgress: open.has(b.id),
      daysSinceReconciled: b.lastReconciledDate ? Math.floor((now - b.lastReconciledDate.getTime()) / 86_400_000) : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const memorizedRows = await ctx.db
    .select({ id: memorizedReports.id, name: memorizedReports.name, reportType: memorizedReports.reportType, config: memorizedReports.config })
    .from(memorizedReports)
    .where(eq(memorizedReports.companyId, ctx.companyId))
    .orderBy(desc(memorizedReports.createdAt));
  // The saved settings go with each report so its link opens it as it was memorized (the same
  // link the Memorized Report List builds), not just its name.
  const memorized: MemorizedReportLinkRow[] = memorizedRows.map((m) => ({
    id: m.id,
    name: m.name,
    reportType: m.reportType,
    params: m.reportType === 'custom' ? {} : memorizedParams(m.config),
  }));

  const [company] = await ctx.db
    .select({ settings: companies.settings })
    .from(companies)
    .where(eq(companies.id, ctx.companyId));
  const cd = ((company?.settings ?? {}) as Record<string, unknown>).closingDate;

  // Only the count is shown here (it covers every unreviewed change, whatever the row limit).
  const changes = await listListChanges(ctx, { includeReviewed: false, limit: 1 });
  const snap = await latestSnapshot(ctx);
  return {
    reconciliationStatus,
    memorizedReports: memorized,
    closingDate: typeof cd === 'string' && cd ? cd : null,
    salesTaxOwed: await salesTaxGlBalance(ctx),
    unreviewedListChanges: changes.unreviewed,
    lastReview: snap ? { asOf: snap.asOf, at: snap.createdAt.toISOString() } : null,
  };
}
