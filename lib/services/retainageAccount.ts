/**
 * Which account is Retainage Receivable. Kept in a module of its own, with no imports, so that
 * the QuickBooks imports can ask without pulling in the retainage workflow (retainage.ts imports
 * the invoice service).
 */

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
