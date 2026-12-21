/**
 * Lines of a bill or check that were already billed to a customer (Invoice > Time/Costs).
 *
 * Voiding the bill or check takes the cost out of the books but leaves the customer's invoice as
 * it is: the customer is still charged for a cost that no longer exists. The Void question said
 * nothing about it. It now says so, and the person decides (QuickBooks leaves the invoice alone
 * too; the charge may well still be right, e.g. when the bill is being entered again).
 */
import { useEffect, useState } from 'react';
import { api } from '@/lib/client';

export interface MaybeBilledLine {
  billedInvoiceId?: string | null;
}

/** How many lines were pulled onto a customer invoice. */
export function billedLineCount(lines: MaybeBilledLine[] | null | undefined): number {
  return (lines ?? []).filter((l) => Boolean(l.billedInvoiceId)).length;
}

/** The sentence added to the Void question ('' when no line was billed). */
export function billedLinesWarning(what: 'bill' | 'transaction', lines: MaybeBilledLine[] | null | undefined): string {
  const n = billedLineCount(lines);
  if (n === 0) return '';
  const invoices = new Set((lines ?? []).map((l) => l.billedInvoiceId).filter(Boolean)).size;
  const subject = n === 1 ? `1 line of this ${what} was` : `${n} lines of this ${what} were`;
  const where = invoices === 1 ? 'an invoice' : `${invoices} invoices`;
  return `${subject} already billed to a customer on ${where}. Voiding the ${what} does not change ${invoices === 1 ? 'that invoice' : 'those invoices'}: the customer is still charged. Take the charge off the invoice as well if it should not stand.`;
}

/**
 * The warning for the transaction about to be voided (`url` = its detail address, null = no
 * question open). '' until the answer arrives, and when the lines cannot be read: the Void
 * question still works without it.
 */
export function useBilledLinesWarning(what: 'bill' | 'transaction', url: string | null): string {
  const [warning, setWarning] = useState('');
  useEffect(() => {
    setWarning('');
    if (!url) return;
    let current = true;
    api
      .get<{ lines?: MaybeBilledLine[] }>(url)
      .then((d) => {
        if (current) setWarning(billedLinesWarning(what, d.lines));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [what, url]);
  return warning;
}
