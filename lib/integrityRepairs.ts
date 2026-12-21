/**
 * Verify Data (app/integrity/page.tsx): what to do when a check fails. A check that a Rebuild Data
 * action repairs names that action, and the page shows "Preview Rebuild" and "Rebuild" under it.
 * A check that no rebuild can repair says what to do instead, so a failed check never ends without
 * a next step (the help said every failed check could be rebuilt, but only two of six had a
 * button).
 *
 * Kept apart from lib/services/integrity.ts so the page can use it without loading server code.
 * lib/integrityRepairs.test.ts runs Verify Data and checks that every check it runs is listed.
 */
import type { RebuildAction } from '@/lib/services/integrity';

export interface CheckRepair {
  /** The Rebuild Data action that repairs this check (best match). */
  action?: RebuildAction;
  /** For a check no rebuild repairs: what to do instead, in plain words. */
  advice?: string;
  /** A screen that helps with the advice. */
  link?: { label: string; href: string };
}

const RESTORE = { label: 'Back Up & Restore', href: '/backup' };

/** Keyed by the check's name, exactly as lib/services/integrity.ts verifyIntegrity returns it. */
export const CHECK_REPAIRS: Record<string, CheckRepair> = {
  'Cached account balances match GL': { action: 'account_balances' },
  // The A/R check compares Accounts Receivable with the invoices' balances due, and the A/P check
  // compares Accounts Payable with what the bills say is still owed (the A/P aging, which reads each
  // bill's amount paid). Recomputing invoice and bill balances repairs a drift in either.
  'A/R control account matches open invoices': { action: 'document_balances' },
  'A/P control account matches open bills': { action: 'document_balances' },
  'Journal entries balanced': {
    advice:
      'No rebuild can repair this: the right amounts of an unbalanced entry cannot be worked out from anything else in the file. Restore a backup made before the problem, or ask your accountant to review the entries listed.',
    link: RESTORE,
  },
  'No cross-company journal entry lines': {
    advice:
      "No rebuild can repair this: those lines point at another company's accounts, so the file was changed outside Ironbooks. Restore a backup made before the problem.",
    link: RESTORE,
  },
  'Database ledger guards active': {
    advice:
      'No rebuild can repair this. Close and reopen the company file: Ironbooks puts every ledger guard back when a file is opened.',
  },
};

/** What to do about a failed check (an unknown check gets nothing). */
export function repairFor(checkName: string): CheckRepair | undefined {
  return Object.prototype.hasOwnProperty.call(CHECK_REPAIRS, checkName) ? CHECK_REPAIRS[checkName] : undefined;
}
