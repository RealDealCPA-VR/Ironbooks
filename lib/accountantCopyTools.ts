/**
 * The Accountant menu's tools in an Accountant's Copy (gap audit F53-03, F53-06).
 *
 * Pure data, so the app-wide Accountant's Copy banner (a client component) can say on a tool's own
 * page, and on the Accountant Center, which tools can't be used in the copy, instead of the
 * accountant finding out when the save is refused. routeGate.test.ts keeps this list in step with
 * the route gate (lib/services/accountantCopy/routeGate.ts), which is what actually refuses.
 */
export interface AccountantCopyTool {
  /** The tool's page. */
  href: string;
  title: string;
  /** The API its saves go through. */
  saveApi: string;
}

/** Tools whose saves an Accountant's Copy refuses, because the changes file can't carry them. */
export const TOOLS_REFUSED_IN_ACCOUNTANT_COPY: readonly AccountantCopyTool[] = [
  { href: '/accountant/client-data-review', title: 'Client Data Review fixes', saveApi: '/api/accountant/client-data-review' },
  { href: '/accountant/reclassify', title: 'Reclassify Transactions', saveApi: '/api/accountant/reclassify' },
  { href: '/accountant/client-questions', title: 'Ask the Client', saveApi: '/api/accountant/client-questions/apply' },
  { href: '/accountant/batch-void', title: 'Batch Delete/Void', saveApi: '/api/accountant/batch-void' },
  { href: '/accountant/write-off', title: 'Write Off Invoices', saveApi: '/api/accountant/write-off' },
  { href: '/accountant/fix-sales-tax', title: 'Fix Incorrectly Recorded Sales Tax', saveApi: '/api/accountant/sales-tax/fix' },
  { href: '/accountant/sales-tax-adjustment', title: 'Adjust Sales Tax Due', saveApi: '/api/accountant/sales-tax/adjustments' },
  { href: '/accountant/period-copy', title: 'Period Copy', saveApi: '/api/period-copy' },
];

/** Tools that save in the copy but whose saves stay in it (they are not sent back to the client). */
export const TOOLS_KEPT_IN_ACCOUNTANT_COPY: readonly AccountantCopyTool[] = [
  { href: '/accountant/list-changes', title: 'Review List Changes', saveApi: '/api/accountant/list-changes' },
];

const under = (pathname: string, href: string) => pathname === href || pathname.startsWith(`${href}/`);

/** The refused tool whose page this is, if any. */
export function toolRefusedInAccountantCopy(pathname: string): AccountantCopyTool | null {
  return TOOLS_REFUSED_IN_ACCOUNTANT_COPY.find((t) => under(pathname, t.href)) ?? null;
}

/** The tool whose page this is, if its saves stay in the copy. */
export function toolKeptInAccountantCopy(pathname: string): AccountantCopyTool | null {
  return TOOLS_KEPT_IN_ACCOUNTANT_COPY.find((t) => under(pathname, t.href)) ?? null;
}

/** "A, B and C" for the tools refused in the copy (the Accountant Center's note). */
export function refusedToolNames(): string {
  const names = TOOLS_REFUSED_IN_ACCOUNTANT_COPY.map((t) => t.title);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names.join('');
}
