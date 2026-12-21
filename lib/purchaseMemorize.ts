/**
 * What the Memorize button of Enter Bills and Write Checks stores (Lists > Memorized
 * Transactions): the form exactly as Save would send it, less the things that belong to ONE
 * bill or check only. Same idea as lib/invoiceMemorize.ts.
 *
 * The template is later handed to createBill / createExpense as it is (lib/services/recurring.ts),
 * so anything left out here is missing from every entry the template makes. Both screens used to
 * build it by hand from a few fields: Enter Bills dropped the terms, memo, class and each line's
 * class, customer and job; Write Checks dropped every item line and each line's job. Building it
 * from the Save body keeps the two the same.
 */

const BILL_HEADER_KEYS = ['vendorId', 'date', 'dueDate', 'terms', 'memo', 'classId'] as const;

const EXPENSE_HEADER_KEYS = [
  'vendorId',
  'otherNameId',
  'payeeName',
  'date',
  'method',
  'isRefund',
  'toPrint',
  'paymentAccountId',
  'memo',
] as const;

/**
 * Line fields that repeat. Left out on purpose: serial and lot numbers and the site or bin a
 * line was received into (each receipt is its own).
 */
const LINE_KEYS = ['itemId', 'accountId', 'description', 'quantity', 'unitCost', 'amount', 'classId', 'customerId', 'jobId'] as const;

const blank = (v: unknown) => v === undefined || v === null || String(v).trim() === '';

function memorizedLines(saveBody: Record<string, unknown>): Array<Record<string, unknown>> {
  const lines = Array.isArray(saveBody.lines) ? (saveBody.lines as Array<Record<string, unknown>>) : [];
  const out: Array<Record<string, unknown>> = [];
  for (const l of lines) {
    const line: Record<string, unknown> = {};
    for (const k of LINE_KEYS) {
      if (!blank(l[k])) line[k] = l[k];
    }
    if (!blank(line.itemId)) {
      // Nothing checks a template when it is memorized, and an item line with no quantity is
      // refused when the template is entered: every scheduled entry would fail. A quantity left
      // blank is 1, and a line with neither a cost nor an amount costs 0, as on the form.
      if (blank(line.quantity)) line.quantity = '1';
      if (blank(line.unitCost) && blank(line.amount)) line.unitCost = '0';
      out.push(line);
    } else if (!blank(line.accountId) && !blank(line.amount)) {
      // An account line with no amount yet is unfinished: it is not part of the template.
      out.push(line);
    }
  }
  return out;
}

function memorized(saveBody: Record<string, unknown>, headerKeys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of headerKeys) {
    if (!blank(saveBody[k])) out[k] = saveBody[k];
  }
  out.lines = memorizedLines(saveBody);
  return out;
}

/**
 * Enter Bills. Left out of the header on purpose: the vendor's bill number (each bill has its
 * own), the exchange rate (each entry uses the rate of its own day) and this save's answers to
 * warnings.
 */
export function memorizedBillTemplate(saveBody: Record<string, unknown>): Record<string, unknown> {
  return memorized(saveBody, BILL_HEADER_KEYS);
}

/**
 * Write Checks (checks, card charges and credits, cash). Left out of the header on purpose: the
 * check number or reference (each entry gets its own) and the exchange rate.
 */
export function memorizedExpenseTemplate(saveBody: Record<string, unknown>): Record<string, unknown> {
  return memorized(saveBody, EXPENSE_HEADER_KEYS);
}
