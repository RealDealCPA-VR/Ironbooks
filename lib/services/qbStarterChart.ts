/**
 * "Replace the chart of accounts" for a conversion (IIF, CSV or Excel chart import): the chart
 * from the client's previous books REPLACES whatever chart the company file has (Ironbooks'
 * starter chart, or accounts added by hand) instead of landing next to it.
 *
 *  1. BEFORE the accounts are created (prepareChartReplace):
 *     - an account the file also has (same full name) IS that account: it takes the file's
 *       number, so '64900 · Office Supplies' is 64900, not Ironbooks' 6300;
 *     - a system starter account Ironbooks posts to (A/R 1200, A/P 2000, Undeposited Funds 1050,
 *       Inventory Asset 1300, Sales Tax Payable 2200, Payroll Liabilities 2300, Retained Earnings
 *       3900, Sales Income 4000, Cost of Goods Sold 5000, Payroll Expense 6500) whose counterpart
 *       in the file has another name ("A/R - Trade") takes that name and number, so the import
 *       uses it instead of creating a second A/R account. The posting services find these
 *       accounts by kind when the number changed (accountRoles.ts), and the role accounts are
 *       pinned in Setup > System Accounts;
 *     - every other account holding a number the file uses moves aside ('4000' → '4000-2'), so
 *       the client's accounts keep their own numbers.
 *  2. AFTER the import (finishChartReplace): every account that was in the chart before and that
 *     the file did not bring is removed when it was never used. The system accounts Ironbooks
 *     posts to on its own are made inactive instead (hidden from the chart, still there if a
 *     document needs one), as is 1000 Checking when the file brings no bank account.
 *
 * Nothing that has a transaction, a sub-account that stays, is chosen in Preferences or is
 * referenced by another record is ever deleted; each one kept is reported.
 */
import { and, eq, sql } from 'drizzle-orm';
import { accounts, companies, journalEntryLines } from '@/lib/db/schema';
import { type ServiceContext, inTransaction, writeAudit } from './_base';
import { ACCOUNT_ROLES_KEY, roleForCode } from './accountRoles';
import type { ImportCounts } from './qbImport';

export interface ChartRowLike {
  /** Full path ('Parent:Child'). */
  name: string;
  /** QuickBooks IIF type code (BANK, AR, OCASSET, …). */
  accntType: string;
  /** The account's number in the file, when it has one. */
  number?: string;
}

type IssueSink = Pick<ImportCounts, 'issues'>;

/** What step 1 decided, for step 2 and for the import in between. */
export interface ChartReplacePlan {
  /** Accounts already in the chart that the file brings (by name, or merged by kind). */
  matched: Set<string>;
  /** Every account that was in the chart before the import (id + number now). */
  before: Array<{ id: string; code: string; name: string }>;
  /** Ids of the system accounts Ironbooks posts to on its own (kept inactive, never deleted). */
  system: Set<string>;
}

/** System starters: merged with their counterpart in the file by kind. */
const SYSTEM_STARTERS: Array<{ code: string; match: (a: ChartRowLike) => boolean }> = [
  { code: '1200', match: (a) => a.accntType === 'AR' },
  { code: '2000', match: (a) => a.accntType === 'AP' },
  { code: '1050', match: (a) => a.accntType === 'OCASSET' && /undeposited/i.test(a.name) },
  { code: '1300', match: (a) => a.accntType === 'OCASSET' && /inventory/i.test(a.name) },
  { code: '2200', match: (a) => a.accntType === 'OCLIAB' && /sales\s*tax/i.test(a.name) },
  { code: '2300', match: (a) => a.accntType === 'OCLIAB' && /payroll/i.test(a.name) },
  { code: '3900', match: (a) => a.accntType === 'EQUITY' && /retained\s+earnings/i.test(a.name) },
  { code: '4000', match: (a) => a.accntType === 'INC' && /^(sales|sales income|income|revenue)$/i.test(a.name.trim()) },
  { code: '5000', match: (a) => a.accntType === 'COGS' },
  { code: '6500', match: (a) => a.accntType === 'EXP' && /^payroll\s+expenses?$/i.test(a.name.trim()) },
];
/** Never deleted (made inactive instead): posted to by number / kind (accountRoles.ts). */
const SYSTEM_CODES = new Set(SYSTEM_STARTERS.map((s) => s.code));

/** The QuickBooks IIF account type code for an Ironbooks type / detail type (CSV / Excel charts). */
export function iifTypeFor(type: string, subtype: string | null | undefined): string {
  const st = subtype ?? '';
  if (type === 'asset') {
    if (st === 'checking' || st === 'savings') return 'BANK';
    if (st === 'accounts_receivable') return 'AR';
    if (st === 'fixed_assets') return 'FIXASSET';
    if (st === 'other_asset') return 'OASSET';
    return 'OCASSET';
  }
  if (type === 'liability') {
    if (st === 'accounts_payable') return 'AP';
    if (st === 'credit_card') return 'CCARD';
    if (st === 'long_term_liability') return 'LTLIAB';
    return 'OCLIAB';
  }
  if (type === 'equity') return 'EQUITY';
  if (type === 'revenue') return st === 'other_income' ? 'EXINC' : 'INC';
  if (type === 'expense') return st === 'cost_of_goods_sold' ? 'COGS' : st === 'other_expense' ? 'EXEXP' : 'EXP';
  return '';
}

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const normPath = (s: string) =>
  s
    .split(':')
    .map((x) => norm(x))
    .filter(Boolean)
    .join(':');
const topLevel = (a: ChartRowLike) => !a.name.includes(':');

interface Row {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
}

async function chartRows(ctx: ServiceContext): Promise<Row[]> {
  return ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, parentId: accounts.parentId })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
}

function pathsOf(rows: Row[]): Map<string, string> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, string>();
  const pathOf = (r: Row, depth = 0): string => {
    if (out.has(r.id)) return out.get(r.id)!;
    const parent = r.parentId ? byId.get(r.parentId) : undefined;
    const p = parent && depth < 20 ? `${pathOf(parent, depth + 1)}:${r.name}` : r.name;
    out.set(r.id, normPath(p));
    return out.get(r.id)!;
  };
  for (const r of rows) pathOf(r);
  return out;
}

/** A free number near `base` ('4000' → '4000-2'), skipping the ones the file will use. */
function freeCode(base: string, taken: Set<string>): string | null {
  for (let n = 2; n < 100; n++) {
    const suffix = `-${n}`;
    const candidate = base.slice(0, 20 - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  return null;
}

async function setCode(ctx: ServiceContext, row: Row, code: string, reason: string) {
  await inTransaction(ctx, async (tx) => {
    await tx.db.update(accounts).set({ code, updatedAt: new Date() }).where(eq(accounts.id, row.id));
    await writeAudit(tx, {
      action: 'update',
      entityType: 'account',
      entityId: row.id,
      oldValues: { code: row.code },
      newValues: { code, reason },
    });
  });
  row.code = code;
}

/**
 * Step 1 (before the accounts are created): match the chart that is there to the file's chart,
 * give matched accounts the file's names and numbers, and move every other account off a number
 * the file uses. Returns the plan step 2 needs.
 */
export async function prepareChartReplace(
  ctx: ServiceContext,
  file: ChartRowLike[],
  sink: IssueSink,
): Promise<ChartReplacePlan> {
  const rows = await chartRows(ctx);
  const before = rows.map((r) => ({ id: r.id, code: r.code, name: r.name }));
  const system = new Set(rows.filter((r) => !r.parentId && SYSTEM_CODES.has(r.code)).map((r) => r.id));
  const paths = pathsOf(rows);
  const fileByPath = new Map(file.map((f) => [normPath(f.name), f]));
  const counterpart = new Map<string, ChartRowLike>(); // existing id → file row

  // Same full name: that IS the account.
  for (const r of rows) {
    const f = fileByPath.get(paths.get(r.id)!);
    if (f) counterpart.set(r.id, f);
  }
  const claimed = new Set([...counterpart.values()].map((f) => normPath(f.name)));

  // System starters: merged with their counterpart by kind (renamed to the file's name).
  for (const rule of SYSTEM_STARTERS) {
    const starter = rows.find((r) => !r.parentId && r.code === rule.code);
    if (!starter || counterpart.has(starter.id)) continue;
    const candidates = file.filter((f) => topLevel(f) && rule.match(f) && !claimed.has(normPath(f.name)));
    if (candidates.length !== 1) continue; // none, or several (ambiguous): left as it is
    const f = candidates[0];
    const qbName = f.name.trim();
    // Another account already carries that name: leave both alone.
    if (rows.some((r) => r.id !== starter.id && norm(r.name) === norm(qbName))) continue;
    await inTransaction(ctx, async (tx) => {
      await tx.db.update(accounts).set({ name: qbName, updatedAt: new Date() }).where(eq(accounts.id, starter.id));
      await writeAudit(tx, {
        action: 'update',
        entityType: 'account',
        entityId: starter.id,
        oldValues: { name: starter.name },
        newValues: { name: qbName, reason: 'Chart of accounts import: uses the system account' },
      });
    });
    sink.issues.push({
      entity: 'account',
      name: qbName,
      code: f.number?.trim() || starter.code,
      reason: 'note',
      message: `"${qbName}" uses Ironbooks' system account (was "${starter.code} ${starter.name}"), so nothing is doubled.`,
    });
    starter.name = qbName;
    counterpart.set(starter.id, f);
    claimed.add(normPath(f.name));
  }

  // Numbers: the file's numbers win. Matched accounts take theirs; anything else on a number the
  // file uses moves aside first.
  const fileNumbers = new Set(file.map((f) => f.number?.trim()).filter((n): n is string => !!n));
  const wanted = new Map<string, string>(); // existing id → number from the file
  for (const [id, f] of counterpart) {
    const num = f.number?.trim();
    const row = rows.find((r) => r.id === id)!;
    if (num && num !== row.code) wanted.set(id, num);
  }
  const taken = new Set([...rows.map((r) => r.code), ...fileNumbers]);
  const movedAside: string[] = [];
  const pinRoles: Record<string, string> = {};
  for (const r of rows) {
    if (!fileNumbers.has(r.code)) continue;
    const f = counterpart.get(r.id);
    if (f && f.number?.trim() === r.code) continue; // already the file's account with that number
    const code = freeCode(r.code, taken);
    if (!code) continue;
    const old = r.code;
    taken.add(code);
    await setCode(ctx, r, code, 'Chart of accounts import: the number belongs to an account in the file');
    if (!wanted.has(r.id)) movedAside.push(`${old} ${r.name} (now ${code})`);
    // A role account (A/R, A/P, Inventory, COGS, Sales Tax, Payroll Liabilities) the file has no
    // counterpart for: pinned, or the file's account on its old number (a loan on 2000, accrued
    // wages on 2200) would become the role's account.
    const role = roleForCode(old);
    if (role && system.has(r.id) && !counterpart.has(r.id)) pinRoles[role] = r.id;
  }
  for (const [id, num] of wanted) {
    const row = rows.find((r) => r.id === id)!;
    if (rows.some((r) => r.id !== id && r.code === num)) continue; // still held: leave it
    const role = roleForCode(before.find((b) => b.id === id)!.code);
    await setCode(ctx, row, num, 'Chart of accounts import: the number from the file');
    if (role && system.has(id)) pinRoles[role] = id;
  }
  // The role accounts that changed number are pinned in Setup > System Accounts, so invoices,
  // bills, inventory, sales tax and payroll keep posting to them whatever other account holds 2000.
  if (Object.keys(pinRoles).length) {
    await ctx.db
      .update(companies)
      .set({
        settings: sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object(${ACCOUNT_ROLES_KEY}::text,
          coalesce(${companies.settings} -> ${ACCOUNT_ROLES_KEY}::text, '{}'::jsonb) || ${JSON.stringify(pinRoles)}::jsonb)`,
        updatedAt: new Date(),
      })
      .where(eq(companies.id, ctx.companyId));
    if (pinRoles.payroll_liabilities) {
      await ctx.db
        .update(companies)
        .set({
          settings: sql`coalesce(${companies.settings}, '{}'::jsonb) || jsonb_build_object('payrollLiabilityAccountId', ${pinRoles.payroll_liabilities}::text)`,
        })
        .where(eq(companies.id, ctx.companyId));
    }
  }
  if (movedAside.length) {
    sink.issues.push({
      entity: 'account',
      name: 'Chart of accounts',
      reason: 'note',
      message: `These accounts were on numbers your chart uses, so they moved aside: ${movedAside.join(', ')}.`,
    });
  }
  return { matched: new Set(counterpart.keys()), before, system };
}

/**
 * Step 2 (after the import): remove the accounts that were in the chart before and that the file
 * did not bring, when they were never used; system accounts are made inactive instead.
 * Returns how many were removed.
 */
export async function finishChartReplace(
  ctx: ServiceContext,
  file: ChartRowLike[],
  plan: ChartReplacePlan,
  sink: IssueSink,
): Promise<number> {
  const fileHasBank = file.some((a) => a.accntType === 'BANK');
  const [co] = await ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  const settingsText = JSON.stringify(co?.settings ?? {});
  const rows = await chartRows(ctx);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const fileCodes = new Set(file.map((f) => f.number?.trim()).filter(Boolean));
  const beforeIds = new Set(plan.before.map((b) => b.id));
  const origCode = new Map(plan.before.map((b) => [b.id, b.code]));
  const depth = (r: Row) => {
    let d = 0;
    for (let p = r.parentId; p && d < 20; p = byId.get(p)?.parentId ?? null) d++;
    return d;
  };
  // Deepest first, so a parent whose sub-accounts all go can go too.
  const candidates = rows
    .filter((r) => beforeIds.has(r.id) && !plan.matched.has(r.id))
    .sort((a, b) => depth(b) - depth(a));
  let removed = 0;
  const kept: string[] = [];
  const hidden: string[] = [];
  const keptSystem: string[] = [];
  for (const r of candidates) {
    const label = `${r.code} ${r.name}`;
    const orig = origCode.get(r.id)!;
    // A role account that moved aside is pinned to its role (prepareChartReplace), and a role
    // only uses an active account: it stays active.
    if (plan.system.has(r.id) && roleForCode(orig) && fileCodes.has(orig)) {
      keptSystem.push(label);
      continue;
    }
    const [line] = await ctx.db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(eq(journalEntryLines.accountId, r.id))
      .limit(1);
    const [child] = await ctx.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.parentId, r.id)))
      .limit(1);
    if (line || child || settingsText.includes(r.id)) {
      kept.push(label);
      continue;
    }
    // No bank account in the file: 1000 Checking stays as it is (the company needs one to start).
    if (orig === '1000' && !r.parentId && !fileHasBank) continue;
    if (plan.system.has(r.id)) {
      await inTransaction(ctx, async (tx) => {
        await tx.db.update(accounts).set({ isActive: false, updatedAt: new Date() }).where(eq(accounts.id, r.id));
        await writeAudit(tx, {
          action: 'update',
          entityType: 'account',
          entityId: r.id,
          oldValues: { isActive: true },
          newValues: { isActive: false, reason: 'Chart of accounts import replaced the chart (system account kept inactive)' },
        });
      });
      hidden.push(label);
      continue;
    }
    try {
      await inTransaction(ctx, async (tx) => {
        await tx.db.delete(accounts).where(and(eq(accounts.id, r.id), eq(accounts.companyId, tx.companyId)));
        await writeAudit(tx, {
          action: 'delete',
          entityType: 'account',
          entityId: r.id,
          oldValues: { code: r.code, name: r.name, reason: 'Chart of accounts import replaced the chart' },
        });
      });
      removed++;
    } catch {
      kept.push(label); // still referenced by another record (an item, a bank feed…)
    }
  }
  if (removed > 0) {
    sink.issues.push({
      entity: 'account',
      name: 'Chart of accounts',
      reason: 'note',
      message: `${removed} account(s) that your imported chart doesn't have were removed.`,
    });
  }
  if (hidden.length > 0) {
    sink.issues.push({
      entity: 'account',
      name: 'Chart of accounts',
      reason: 'note',
      message: `Made inactive (Ironbooks posts to these on its own when a document needs one, so they stay in the file): ${hidden.join(', ')}.`,
    });
  }
  if (keptSystem.length > 0) {
    sink.issues.push({
      entity: 'account',
      name: 'Chart of accounts',
      reason: 'note',
      message: `Kept: Ironbooks posts to these on its own and your chart has no account of that kind: ${keptSystem.join(', ')}. Choose your own in Setup > System Accounts if you have one.`,
    });
  }
  if (kept.length > 0) {
    sink.issues.push({
      entity: 'account',
      name: 'Chart of accounts',
      reason: 'note',
      message: `Kept because they are already in use: ${kept.join(', ')}. Make them inactive in the Chart of Accounts if you don't need them.`,
    });
  }
  return removed;
}
