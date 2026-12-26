/**
 * Zod schemas for Pillar 3 UX Guardrails & Missing-Recurring Radar:
 *  - POST /api/transactions/guardrails
 *  - GET  /api/attention/missing-recurring
 *
 * Every field carries its own specific .describe() text so agent operation discovery
 * (test/agentSchemas.described.test.ts) documents the contract completely.
 */
import { z } from 'zod';
import { parseDateInput } from './helpers';

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONEY_RE = /^-?\d+(\.\d{1,2})?$/;

export const ENTRY_GUARDRAIL_KINDS = [
  'expense',
  'bill',
  'deposit',
  'journal',
  'invoice',
  'sales_receipt',
  'credit_memo',
] as const;
export type EntryGuardrailKind = (typeof ENTRY_GUARDRAIL_KINDS)[number];

/** POST /api/transactions/guardrails — real-time non-blocking pre-save guardrail checks. */
export const entryGuardrailCheckSchema = z.object({
  kind: z
    .enum(ENTRY_GUARDRAIL_KINDS, {
      errorMap: () => ({
        message:
          "kind must be 'expense', 'bill', 'deposit', 'journal', 'invoice', 'sales_receipt', or 'credit_memo'",
      }),
    })
    .describe(
      'Kind of transaction form being checked: expense, bill, deposit, journal, invoice, sales_receipt, or credit_memo.',
    ),
  date: z
    .string({
      required_error: 'date is required (YYYY-MM-DD)',
      invalid_type_error: 'date must be text (YYYY-MM-DD)',
    })
    .trim()
    .regex(ISO_DAY_RE, 'date must be YYYY-MM-DD')
    .refine((s) => parseDateInput(s) !== null, 'date must be a real calendar day')
    .describe('Draft transaction date in YYYY-MM-DD format.'),
  amount: z
    .union([z.string(), z.number()], {
      errorMap: () => ({ message: 'amount must be a decimal amount (string or number)' }),
    })
    .transform((v) => (typeof v === 'number' ? (Number.isFinite(v) ? v.toFixed(2) : '') : v.trim()))
    .refine((s) => s !== '' && MONEY_RE.test(s), 'amount must be a valid decimal amount (max 2 decimal places)')
    .describe('Draft transaction total or signed line amount as decimal text, such as "145.50" or "-25.00".'),
  payeeName: z
    .string({ invalid_type_error: 'payeeName must be text' })
    .trim()
    .max(255, 'payeeName can be at most 255 characters')
    .nullish()
    .describe('Draft payee, vendor, customer, or narration text used for duplicate and coding-memory matching; leave out when blank.'),
  vendorId: z
    .string({ invalid_type_error: 'vendorId must be a uuid' })
    .uuid('vendorId must be a valid uuid')
    .nullish()
    .describe('Id of the selected vendor on an expense, bill, or journal line; leave out when no vendor is selected.'),
  customerId: z
    .string({ invalid_type_error: 'customerId must be a uuid' })
    .uuid('customerId must be a valid uuid')
    .nullish()
    .describe('Id of the selected customer on an invoice, sales receipt, credit memo, deposit, or journal line; leave out when no customer is selected.'),
  accountIds: z
    .array(
      z
        .string({ invalid_type_error: 'each accountId must be a uuid' })
        .uuid('each accountId must be a valid uuid')
        .describe('Id of a GL account on a draft transaction line.'),
    )
    .max(100, 'at most 100 accountIds may be checked at once')
    .optional()
    .describe('Ids of the non-payment GL accounts currently chosen on the draft lines; leave out when no line accounts are picked yet.'),
  excludeEntryId: z
    .string({ invalid_type_error: 'excludeEntryId must be a uuid' })
    .uuid('excludeEntryId must be a valid uuid')
    .nullish()
    .describe('Posted journal entry id of the transaction currently being edited so duplicate detection ignores itself; leave out on a new entry.'),
  excludeDocId: z
    .string({ invalid_type_error: 'excludeDocId must be a uuid' })
    .uuid('excludeDocId must be a valid uuid')
    .nullish()
    .describe('Source document id (expense, bill, deposit, invoice, sales receipt, or credit memo) currently being edited so duplicate detection ignores itself; leave out on a new entry.'),
  isRefund: z
    .boolean({ invalid_type_error: 'isRefund must be true or false' })
    .optional()
    .describe('True when entering a credit card credit or refund where reversed signs are expected; leave out for standard entries.'),
});

export type EntryGuardrailCheckInput = z.infer<typeof entryGuardrailCheckSchema>;

/** GET /api/attention/missing-recurring — query parameters for overdue recurring transaction radar. */
export const missingRecurringQuerySchema = z.object({
  asOf: z
    .string({ invalid_type_error: 'asOf must be text (YYYY-MM-DD)' })
    .trim()
    .regex(ISO_DAY_RE, 'asOf must be YYYY-MM-DD')
    .refine((s) => parseDateInput(s) !== null, 'asOf must be a real calendar day')
    .optional()
    .describe('Reference calendar date (YYYY-MM-DD) used to determine whether monthly recurring items are overdue; leave out for today in the company time zone.'),
  lookbackMonths: z.coerce
    .number({ invalid_type_error: 'lookbackMonths must be a whole number' })
    .int('lookbackMonths must be a whole number')
    .min(3, 'lookbackMonths must be at least 3')
    .max(12, 'lookbackMonths can be at most 12')
    .optional()
    .describe('Number of prior calendar months (3 to 12) analyzed for monthly recurring patterns; leave out for 6.'),
  overdueGraceDays: z.coerce
    .number({ invalid_type_error: 'overdueGraceDays must be a whole number' })
    .int('overdueGraceDays must be a whole number')
    .min(0, 'overdueGraceDays cannot be negative')
    .max(25, 'overdueGraceDays can be at most 25')
    .optional()
    .describe('Days past the typical day-of-month before a missing recurring item is flagged as overdue (0 to 25); leave out for 5.'),
});

export type MissingRecurringQueryInput = z.infer<typeof missingRecurringQuerySchema>;
