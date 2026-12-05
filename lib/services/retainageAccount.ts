/**
 * Which account is Retainage Receivable. Kept in a module of its own, with no service imports, so
 * that the QuickBooks imports and the invoice service can ask without pulling in the retainage
 * workflow (retainage.ts imports the invoice service).
 */
import { and, eq } from 'drizzle-orm';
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

/**
 * Account 1250 as the account the retainage workflow holds retainage in (invoices.ts,
 * retainage.ts, the sales tax ledger, undo): one named for retainage (any type, older files kept
 * it as an A/R account), or an Other Current Asset or Other Asset under any name (the person may
 * rename it, "Contract Holdbacks", and move long-term retainage to Other Asset). Any other account
 * numbered 1250 is not it: on a chart converted from QuickBooks 1250 can be the Accounts
 * Receivable account itself, or a bank account, and retainage must never be posted to, or taken
 * out of, those. (A converted 1250 that is an Other Current Asset under another name, "Prepaid
 * Expenses", is still taken for it: nothing on the account tells the two apart.)
 */
export const holdsRetainage = (a: { code: string; name: string; subtype: string | null }): boolean =>
  a.code === RETAINAGE_ACCOUNT_CODE &&
  (/retainage/i.test(a.name) || a.subtype === 'other_current_asset' || a.subtype === 'other_asset');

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
  return { account: { id: row.id, name: row.name, subtype: row.subtype }, holds: holdsRetainage(row) };
}

/** The id of the retainage account (holdsRetainage), or null when there is none. */
export async function retainageAccountIdOf(ctx: ServiceContext): Promise<string | null> {
  const { account, holds } = await retainageAccountState(ctx);
  return holds ? account!.id : null;
}

/**
 * The refusal when an invoice holds retainage but account 1250 is another account of the chart.
 * Names the account and says what to do; nothing is posted.
 */
export const retainageCodeTakenMessage = (name: string): string =>
  `Retainage is held in account ${RETAINAGE_ACCOUNT_CODE}, but ${RETAINAGE_ACCOUNT_CODE} is "${name}" in your chart of accounts, which is not a Retainage Receivable account. Give "${name}" another number in the Chart of Accounts, then save the invoice again (Ironbooks will then create Retainage Receivable as ${RETAINAGE_ACCOUNT_CODE}).`;
