/**
 * Which account is Retainage Receivable. Kept in a module of its own, with no service imports, so
 * that the QuickBooks imports and the invoice service can ask without pulling in the retainage
 * workflow (retainage.ts imports the invoice service).
 */
import { and, eq, sql } from 'drizzle-orm';
import { accounts } from '@/lib/db/schema';
import type { ServiceContext } from './_base';

/** The number Retainage Receivable is created with (retainage.ts). */
export const RETAINAGE_ACCOUNT_CODE = '1250';

/**
 * Retainage Receivable kept as an A/R-type account: the account retainage invoices post to
 * (retainage.ts) while it still carries that name, as in older company files (migration 0025
 * retypes it to an Other Current Asset by the same test). Recognised by what the account is for,
 * not by its number alone: on a chart converted from QuickBooks the Accounts Receivable account
 * itself can be numbered 1250, and it is part of A/R like any other.
 */
export const isRetainageAccount = (a: { code: string; name: string }): boolean => a.code === RETAINAGE_ACCOUNT_CODE && /retainage/i.test(a.name);

/** An Other Current Asset or Other Asset: the kinds of account retainage is held in. */
const isRetainageKind = (subtype: string | null): boolean => subtype === 'other_current_asset' || subtype === 'other_asset';

/**
 * Account 1250 as the account the retainage workflow holds retainage in (invoices.ts,
 * retainage.ts, the sales tax ledger, undo):
 *  - one named for retainage (any type: older files kept it as an A/R account);
 *  - an Other Current Asset or Other Asset named for what retainage is also called ("Retention",
 *    "Contract Holdbacks"; long-term retainage is moved to Other Asset);
 *  - an Other Current Asset or Other Asset under any other name that invoices have already held
 *    retainage in (`usedForRetainage`, see retainageAccountState): the person renamed it after
 *    using it.
 * Any other account numbered 1250 is not it. On a chart converted from QuickBooks 1250 can be the
 * Accounts Receivable account itself, a bank account, or an Other Current Asset such as "Prepaid
 * Expenses", and retainage must never be posted to, or taken out of, those. Nothing else on an
 * account says what it is for, so a converted "Prepaid Expenses" is told apart from a renamed
 * retainage account by its name and by what has been posted to it.
 */
export const holdsRetainage = (
  a: { code: string; name: string; subtype: string | null },
  usedForRetainage = false,
): boolean =>
  a.code === RETAINAGE_ACCOUNT_CODE &&
  (/retainage/i.test(a.name) ||
    // "Employee Retention Credit" (a payroll tax credit receivable) is not retainage.
    (isRetainageKind(a.subtype) && (/(?<!employee\s+)retention|hold[\s-]?backs?/i.test(a.name) || usedForRetainage)));

/**
 * True when an invoice that held retainage posted to this account: the account has been used as
 * the retainage account, whatever it is called now.
 */
async function heldRetainageIn(ctx: ServiceContext, accountId: string): Promise<boolean> {
  const res = await ctx.db.execute(sql`
    SELECT 1
      FROM journal_entry_lines l
      JOIN journal_entries e ON e.id = l.journal_entry_id
      JOIN invoices i ON e.source_ref = 'invoice:' || i.id::text
     WHERE e.company_id = ${ctx.companyId}::uuid
       AND i.company_id = ${ctx.companyId}::uuid
       AND l.account_id = ${accountId}::uuid
       AND CAST(i.retainage_amount AS NUMERIC) <> 0
     LIMIT 1`);
  return ((res as unknown as { rows: unknown[] }).rows ?? []).length > 0;
}

/**
 * Account 1250 of the company, and whether it is the retainage account (holdsRetainage).
 * `account` is null when the company has no account 1250.
 */
export async function retainageAccountState(
  ctx: ServiceContext,
): Promise<{ account: { id: string; name: string; subtype: string | null } | null; holds: boolean }> {
  const [row] = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, subtype: accounts.subtype })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, RETAINAGE_ACCOUNT_CODE)));
  if (!row) return { account: null, holds: false };
  // Only an asset under a name of its own needs the look at its postings.
  const holds = holdsRetainage(row) || (isRetainageKind(row.subtype) && holdsRetainage(row, await heldRetainageIn(ctx, row.id)));
  return { account: { id: row.id, name: row.name, subtype: row.subtype }, holds };
}

/** The id of the retainage account (holdsRetainage), or null when there is none. */
export async function retainageAccountIdOf(ctx: ServiceContext): Promise<string | null> {
  const { account, holds } = await retainageAccountState(ctx);
  return holds ? account!.id : null;
}

/**
 * The refusal when an invoice holds retainage but account 1250 is another account of the chart.
 * Names the account and says what to do; nothing is posted. An Other Current Asset or Other Asset
 * may be the person's own retainage account under another name, so the message says how to mark
 * it as one.
 */
export const retainageCodeTakenMessage = (name: string, subtype?: string | null): string =>
  `Retainage is held in account ${RETAINAGE_ACCOUNT_CODE}, but ${RETAINAGE_ACCOUNT_CODE} is "${name}" in your chart of accounts, which is not a Retainage Receivable account. Give "${name}" another number in the Chart of Accounts, then save the invoice again (Ironbooks will then create Retainage Receivable as ${RETAINAGE_ACCOUNT_CODE}).` +
  (isRetainageKind(subtype ?? null)
    ? ` If "${name}" is the account you hold retainage in, put the word "Retainage" in its name instead.`
    : '');
