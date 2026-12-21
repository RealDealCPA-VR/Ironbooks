/**
 * Pay Bills for several vendors at once (app/pay-bills/page.tsx, "All vendors"). QuickBooks lists
 * every vendor's open bills and writes one bill payment per vendor. A bill payment here belongs to
 * one vendor too (lib/services/billPayments.ts payBillsWithCredits), so the screen splits the
 * ticked bills by vendor and saves each vendor's payment in turn.
 */

/** The value of the "All vendors" choice in the vendor picker (never a vendor id: those are UUIDs). */
export const ALL_VENDORS = '*all';

/** Ticked items grouped by vendor, the vendors in the order their first item is listed. */
export function groupByVendor<T extends { vendorId: string }>(items: readonly T[]): Array<{ vendorId: string; items: T[] }> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const list = groups.get(item.vendorId);
    if (list) list.push(item);
    else groups.set(item.vendorId, [item]);
  }
  return [...groups].map(([vendorId, list]) => ({ vendorId, items: list }));
}

/**
 * The Reference / Check # of the n-th vendor's payment (0 is the first). A check number belongs to
 * one check: the first vendor's check takes the number typed and the others are sent without one,
 * so the server gives each the account's next number (allocateCheckNumber), as Write Checks does.
 * A check "to be printed" gets its number in Print Checks. Any other method (ACH, bank transfer)
 * keeps the same reference on every payment, as a batch reference.
 */
export function referenceForVendorPayment(
  index: number,
  opts: { method: string; toPrint: boolean; reference: string },
): string | undefined {
  const typed = opts.reference.trim();
  if (!typed) return undefined;
  if (opts.method === 'check') return opts.toPrint || index > 0 ? undefined : typed;
  return typed;
}
