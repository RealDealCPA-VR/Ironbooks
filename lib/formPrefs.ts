'use client';
/**
 * Form-side checks driven by Preferences, shared by the transaction forms so each form needs only
 * a one-line call before saving:
 *  - confirmTransactionDate: Accounting > "Warn if transactions are N days in the past/future".
 *  - confirmClassAssigned: Accounting > class tracking "Warn when a transaction has no class", on
 *    the forms with no Fix panel (sales receipts, credit memos, estimates, vendor credits and
 *    purchase orders). Bills, checks / expenses, invoices and journal entries offer "Use class"
 *    fixes instead: they call classWarningApplies and lib/errorFixes.ts missingClassCheck.
 * Each returns true when the user may continue (no warning, or they chose to go ahead).
 *
 * Not enough stock and duplicate numbers are not checked here but by the server, and the forms ask
 * about its answer: the NEGATIVE_STOCK warning (lib/services/stockWarning.ts) and the
 * duplicate-number 409 (components/sales/DocNumberField.tsx useDuplicateNumberConfirm).
 */
import { missingClassCheck } from '@/lib/errorFixes';
import { transactionDateWarning } from '@/lib/preferences';
import type { PreferencesState } from '@/lib/usePreferences';

function ask(message: string): boolean {
  if (typeof window === 'undefined') return true;
  return window.confirm(`${message}\n\nSave anyway?`);
}

export function confirmTransactionDate(dateIso: string, prefs: PreferencesState): boolean {
  const warning = transactionDateWarning(dateIso, prefs.company, prefs.today);
  return warning ? ask(warning) : true;
}

/** True when "warn when a transaction has no class" applies (class tracking on, warning on, no class). */
export function classWarningApplies(classId: string | null | undefined, prefs: PreferencesState): boolean {
  return Boolean(prefs.company.classTrackingEnabled && prefs.company.warnUnassignedClass && !classId);
}

/**
 * "Warn when a transaction has no class" on a form with no Fix panel. `classId` is the
 * transaction's own class (null on forms that have none): it covers every line left blank, as
 * the services fill it in. Without it, each of `lines` (the lines being saved) needs a class of
 * its own; a form whose lines carry no class passes no `lines`.
 */
export function confirmClassAssigned(
  classId: string | null | undefined,
  prefs: PreferencesState,
  lines?: readonly { classId?: string | null }[],
): boolean {
  if (!classWarningApplies(classId, prefs)) return true;
  if (!lines) return ask('This transaction has no class, and your preferences ask for one.');
  const missing = missingClassCheck(lines, []);
  return missing ? ask(missing.message) : true;
}
