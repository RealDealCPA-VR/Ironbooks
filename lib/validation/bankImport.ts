/**
 * Zod schema for POST /api/import — bring a bank or card file (OFX, QFX, QBO or CSV), or the rows of
 * a statement a person reviewed, into the bank feed for review (lib/services/import.ts
 * importTransactions). Nothing is posted to the books here.
 *
 * The route reads this body by hand, and its own checks answer first with the messages they always
 * gave (bankAccountId, fileType, the file text or the rows and the statement they must tie out to).
 * The schema is checked after them: it says what each field is, for agents (describe_operation,
 * plan §6.3), and refuses nothing the route took: the fields the route passes on to the service, or
 * reads only for some file types, are zLenient.
 */
import { z } from 'zod';
import { zLenient } from './helpers';

const column = z.union([z.string(), z.number()]);

/** Which column holds what (lib/services/import.ts CsvMapping). */
const csvMappingSchema = z.object({
  dateCol: column.describe('Column of the date: its heading, or its number counting from 0.'),
  descriptionCol: column.describe('Column of the description.'),
  amountCol: column.describe('Column of the signed amount (not used when debitCol and creditCol are given).'),
  debitCol: column.optional().describe('Column of money out, for a file with separate columns; send it with creditCol.'),
  creditCol: column.optional().describe('Column of money in, for a file with separate columns; send it with debitCol.'),
  fitIdCol: column.optional().describe("Column of the bank's own id of each line, used to skip lines imported before."),
  dateFormat: z
    .string()
    .optional()
    .describe('How the dates are written, such as "MM/DD/YYYY"; leave out to tell day-first from month-first by the whole column.'),
  skipRows: z.number().optional().describe('Lines to drop before the heading row (a bank export preamble).'),
  flipSign: z.boolean().optional().describe('true for a bank that exports money out as positive amounts.'),
  decimalSeparator: z.enum(['.', ',']).optional().describe('Decimal separator for European CSVs (default ".").'),
  payeeCol: column.optional().describe('Column of the payee; leave out for none.'),
  memoCol: column.optional().describe('Column of a memo, added to the description; leave out for none.'),
  checkNumberCol: column.optional().describe('Column of the check number; leave out for none.'),
});

/** A reviewed statement row (lib/services/import.ts ImportRowInput). */
const statementRowSchema = z.object({
  date: z.string().describe('Date of the line, YYYY-MM-DD.'),
  description: z.string().describe('Description of the line as on the statement.'),
  amount: column.describe('Signed amount as decimal text such as "-42.10"; not zero.'),
  payee: z.string().nullable().optional().describe('Payee; leave out for none.'),
});

export const importBankFileSchema = z.object({
  bankAccountId: z.string().describe('Id of the bank or credit card account (bank account list) the lines are for.'),
  fileType: z
    .enum(['ofx', 'qfx', 'qbo', 'qif', 'csv', 'rows'])
    .describe('ofx, qfx, qbo, qif or csv for a file sent in content; rows for the rows of a statement a person reviewed, sent in rows.'),
  content: zLenient(z.string()).describe('ofx, qfx, qbo, qif and csv: the text of the file as it is (not base64). Not used for rows.'),
  csvMapping: zLenient(csvMappingSchema).describe('csv only, and needed there: which column holds what. Not used for the other file types.'),
  flipSign: zLenient(z.boolean()).describe('ofx, qfx, qbo, qif: true flips the sign of imported amounts (for credit cards that export charges as positive).'),
  statementIndex: zLenient(z.number().int().min(0)).describe('ofx, qfx, qbo: 0-based statement index when a file contains multiple accounts.'),
  rows: zLenient(z.array(statementRowSchema).max(5000)).describe('rows only: the statement lines, at most 5,000.'),
  statement: zLenient(
    z.object({
      kind: z
        .enum(['bank', 'card'])
        .describe('bank (opening plus the rows is the closing balance) or card (the balance is what is owed: opening minus the rows).'),
      openingBalance: z.string().nullable().optional().describe('Opening balance on the statement, as decimal text.'),
      closingBalance: z.string().nullable().optional().describe('Closing balance on the statement, as decimal text.'),
      acknowledgeDifference: z
        .boolean()
        .optional()
        .describe('true imports the rows even though they do not add up from the opening to the closing balance.'),
    }),
  ).describe('rows only, and needed there: the statement the rows must tie out to.'),
  filename: zLenient(z.string()).describe('Name of the file, kept with the import; leave out for none.'),
});

/** POST /api/import/ofx-preview — parse a QBO/OFX/QFX/QIF file in memory without saving. */
export const previewOfxSchema = z.object({
  content: z.string().min(1, 'content is required').describe('Raw text of the QBO, OFX, QFX, or QIF file to preview.'),
  fileType: zLenient(z.enum(['ofx', 'qfx', 'qbo', 'qif'])).describe('File format: ofx, qfx, qbo, or qif (defaults to ofx).'),
  bankAccountId: zLenient(z.string().nullable()).describe('Optional linked bank account id to check for duplicates against.'),
  statementIndex: zLenient(z.number().int().min(0)).describe('0-based statement index to preview when the file contains multiple statements.'),
  flipSign: zLenient(z.boolean()).describe('true flips transaction signs in the preview (for cards that export charges as positive).'),
});
