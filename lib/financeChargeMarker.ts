/**
 * The finance-charge marker of an invoice memo: "[FC:2026-03]".
 *
 * Assess Finance Charges writes it on the invoice it creates, and reads it back for three things:
 * a customer is charged once per month, interest runs from the last charge, and (unless the
 * preference says otherwise) a finance charge does not itself earn interest
 * (lib/services/financeCharges.ts).
 *
 * The memo is a box the user types in. Clearing it on a finance-charge invoice removed the marker:
 * the customer could be charged for the same month again, and the charge started earning interest.
 * Typing the marker on an ordinary invoice exempted it from finance charges. So the marker is not
 * the user's to change: an edit keeps the markers the invoice had, and drops any that were typed.
 */
const FC_MARKER = /\[FC:\d{4}-\d{2}\]/g;

/** The markers in a memo, in order, each once. */
export function fcMarkersOf(memo: string | null | undefined): string[] {
  return [...new Set((memo ?? '').match(FC_MARKER) ?? [])];
}

/**
 * The memo to store: `typed` without any marker in it, followed by the markers the invoice had
 * before (`stored`; null for a new invoice). null when nothing is left.
 */
export function memoKeepingFcMarkers(stored: string | null | undefined, typed: string | null | undefined): string | null {
  const text = (typed ?? '').replace(FC_MARKER, '').replace(/[ \t]{2,}/g, ' ').trim();
  const kept = fcMarkersOf(stored);
  const memo = [text, ...kept].filter(Boolean).join(' ');
  return memo === '' ? null : memo;
}
