/**
 * What an invoice's Memorize button stores (Lists > Memorized Transactions): the invoice exactly
 * as Save would send it, less the things that belong to ONE invoice only.
 *
 * The template is later handed to createInvoice as it is (lib/services/recurring.ts), so anything
 * left out here is simply missing from every invoice the template enters. It used to be built by
 * hand from a few fields: the header discount, terms, sales rep, currency, retainage, ship-to and
 * each line's class were dropped, subtotal lines were removed, and a percent discount line was
 * stored as its percent figure in dollars. Building it from the Save body keeps the two the same.
 */

/** Header fields that repeat on every entry. */
const HEADER_KEYS = [
  'customerId',
  'date',
  'dueDate',
  'terms',
  'taxRateId',
  'jobId',
  'classId',
  'salesRepId',
  'discount',
  'discountType',
  'currency',
  'retainagePercent',
  'memo',
  'customFields',
  'customerMessageId',
  'toBePrinted',
  'toBeEmailed',
  'shipVia',
  'fob',
  'poNumber',
  'shipTo',
] as const;

/**
 * Line fields that repeat. Left out on purpose: serial and lot numbers (each unit is sold once),
 * the estimate line and the billable cost or time a line billed (billed once).
 */
const LINE_KEYS = ['itemId', 'accountId', 'description', 'quantity', 'rate', 'taxable', 'salesTaxCodeId', 'taxRateId', 'jobId', 'classId', 'siteId', 'binId'] as const;

/**
 * Left out of the header on purpose: the invoice number (each entry gets the next one), pending
 * status, the exchange rate (each entry uses the rate of its own day), the ship date and tracking
 * number, the billable costs picked for this one invoice, and the answers to this save's warnings.
 */
const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';

export function memorizedInvoiceTemplate(saveBody: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of HEADER_KEYS) {
    if (saveBody[k] !== undefined) out[k] = saveBody[k];
  }
  const lines = Array.isArray(saveBody.lines) ? (saveBody.lines as Array<Record<string, unknown>>) : [];
  out.lines = lines
    // A line that names nothing (only a quantity or a rate typed so far) is not part of it.
    .filter((l) => !blank(l.itemId) || !blank(l.description) || !blank(l.accountId))
    .map((l) => {
      const line: Record<string, unknown> = {};
      for (const k of LINE_KEYS) {
        if (l[k] !== undefined) line[k] = l[k];
      }
      // Nothing checks a template when it is memorized, and an invoice line with no quantity is
      // refused when the template is entered: every scheduled entry would fail. A quantity left
      // blank is 1 and a rate left blank is 0, as on the form.
      if (blank(line.quantity)) line.quantity = '1';
      if (blank(line.rate)) line.rate = '0';
      return line;
    });
  return out;
}
