/**
 * Zod schema for POST /api/qb-import/open-items — bring in open invoices, credit memos, bills and
 * vendor credits at a QuickBooks cutover (lib/services/openItemsImport.ts previewOpenItems,
 * importOpenItems).
 *
 * The route reads this body by hand: a field of the wrong kind is not used (the service then works
 * as if it were left out) and the service checks the rest with its own messages. The schema is
 * checked after the route has read the body: it says what each field is, for agents
 * (describe_operation, plan §6.3), and every field is zLenient, so what the route takes is
 * unchanged.
 */
import { z } from 'zod';
import { zLenient, zUuid } from './helpers';

/** One open document typed by hand (lib/services/openItemsImport.ts OpenItem). */
const openItemSchema = z.object({
  kind: z.enum(['invoice', 'credit_memo', 'bill', 'vendor_credit']).describe('invoice, credit_memo (A/R), bill or vendor_credit (A/P).'),
  name: z.string().describe('Customer or vendor full name as in QuickBooks; "Customer:Job" names a job.'),
  date: z.string().describe('Date of the document, YYYY-MM-DD.'),
  dueDate: z.string().nullable().optional().describe('Due date, YYYY-MM-DD; leave out for none.'),
  number: z.string().nullable().optional().describe('Document number; leave out for none.'),
  terms: z.string().nullable().optional().describe('Terms name; leave out for none.'),
  memo: z.string().nullable().optional().describe('Memo; leave out for none.'),
  openBalance: z.string().describe('What is still open on it, as positive decimal text such as "250.00" (kind gives the direction).'),
});

export const openItemsImportSchema = z.object({
  action: zLenient(z.enum(['preview', 'import'])).describe(
    'preview (the default) shows what would be created and writes nothing; import creates the documents and answers the A/R and A/P proof. import needs the owner or an admin, and single-user mode while anyone else is working in the company.',
  ),
  file: zLenient(
    z.object({
      name: z.string().describe('File name with its extension (.xlsx, .csv or .pdf).'),
      data: z.string().describe("The file's bytes as base64 text, at most 60 MB."),
    }),
  ).describe("QuickBooks' Open Invoices or Unpaid Bills Detail report as exported; send this or items."),
  items: zLenient(z.array(openItemSchema)).describe('The open documents typed by hand (opening balances); send this or file.'),
  side: zLenient(z.enum(['ar', 'ap'])).describe('ar or ap; leave out to tell from the report (or the kinds of the items).'),
  alreadyInGl: zLenient(z.boolean()).describe(
    'true when a General Ledger import already brought the A/R and A/P balances, so the documents are netted against them; leave out for true when such an import exists.',
  ),
  arAccountId: zLenient(zUuid).describe(
    'Id of the A/R account (chart of accounts) to fall back on; each document normally goes to the account it posted to. Leave out to detect it.',
  ),
  apAccountId: zLenient(zUuid).describe('The same for A/P; leave out to detect it.'),
  createMissingNames: zLenient(z.boolean()).describe(
    'false leaves out the documents of customers and vendors the books do not have (they come back as skipped); leave out to add those names.',
  ),
});
