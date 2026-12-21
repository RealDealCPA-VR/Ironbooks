/**
 * Zod schemas for /api/journal-entries — mirrors ManualEntryInput / PostingLine.
 * Debit-xor-credit and balance enforcement stay in postJournalEntry.
 */
import { z } from 'zod';
import { zDate, zDecimal, zLenient, zLines, zMoney, zUuid } from './helpers';

export const postingLineSchema = z.object({
  accountId: zUuid.describe('Id of the account this line posts to (chart of accounts).'),
  debit: zMoney.nullish().describe('Debit amount as decimal text such as "125.00"; give a debit or a credit on each line, not both.'),
  credit: zMoney.nullish().describe('Credit amount as decimal text such as "125.00"; give a debit or a credit on each line, not both.'),
  memo: z.string().nullish().describe('Text saved on the line.'),
  classId: zUuid.nullish().describe('Id of a class (class list) for reports by class.'),
  /** QB "Name" column (customer / vendor / employee / other) — required on A/R and A/P lines. */
  entityType: z
    .enum(['customer', 'vendor', 'employee', 'other'])
    .nullish()
    .describe('Which list the name on the line is from (other means the Other Names list); required on receivable and payable lines.'),
  entityId: zUuid
    .nullish()
    .describe('Id of the customer, vendor, employee or Other Names entry named on the line; goes with entityType.'),
});

/**
 * A General Journal line: a posting line plus, on a bank or credit card account kept in a foreign
 * currency, the amount in that currency (createManualEntry checks the account; fxLines.ts keeps it).
 */
export const journalLineSchema = postingLineSchema.extend({
  foreignAmount: zMoney
    .nullish()
    .describe(
      'Lines on a bank or credit card account kept in a foreign currency only: the amount in that currency, as decimal text such as "100.00"; leave out to convert the debit or credit at the exchange rate.',
    ),
});

export const createJournalEntrySchema = z.object({
  date: zDate.describe('Entry date, YYYY-MM-DD.'),
  description: z.string().trim().min(1, 'description is required').describe('What the entry is for, such as "Record March depreciation".'),
  /** QB "Entry No." — journal_entries.reference is varchar(100). */
  reference: z
    .string()
    .trim()
    .max(100, 'Entry No. can be at most 100 characters.')
    .nullish()
    .describe('Entry number (at most 100 characters); on an edit, leave out to keep it or send null to clear it.'),
  lines: zLines(journalLineSchema).describe('The entry lines; total debits must equal total credits.'),
  /** QB "Adjusting Entry" checkbox. */
  isAdjusting: z.boolean().optional().describe('True marks the entry as an adjusting entry.'),
  /** Multi-currency: the rate for lines on a foreign-currency bank / card account (fxLines.ts). */
  currency: z
    .string()
    .trim()
    .max(3)
    .nullish()
    .describe(
      '3-letter code of the foreign currency the exchange rate is for, such as "EUR"; leave out when the entry has accounts in one foreign currency only.',
    ),
  exchangeRate: zDecimal
    .nullish()
    .describe(
      "Home-currency units per 1 unit of the foreign currency, as decimal text such as \"1.10\", for lines on a bank or credit card account kept in that currency; leave out for the currency list's rate (on an edit, for the rate the entry was saved at).",
    ),
  /** Edits: the user confirmed QB's "this transaction has been reconciled" warning (reconciledEdits.ts). */
  allowReconciledEdit: z
    .boolean()
    .optional()
    .describe('Edits only: send true only after the app warned that this entry is reconciled with a statement, to save the change anyway.'),
});
export type CreateJournalEntryBody = z.infer<typeof createJournalEntrySchema>;

/**
 * PATCH /api/journal-entries/:id — the same body as a new entry (the edit re-posts it). An
 * omitted `reference` keeps the entry's number; `null` clears it.
 */
export const updateJournalEntrySchema = createJournalEntrySchema;
export type UpdateJournalEntryBody = z.infer<typeof updateJournalEntrySchema>;

/**
 * POST /api/journal-entries/:id/reverse — the body is optional. The route reads it by hand and its
 * own date check answers first, so the field is zLenient: what the route accepts is unchanged.
 */
export const reverseJournalEntrySchema = z.object({
  asOfDate: zLenient(z.string().nullable()).describe(
    'Date of the reversing entry, YYYY-MM-DD; leave out for the first day of the month after the original entry.',
  ),
});
