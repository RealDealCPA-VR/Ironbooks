/**
 * Zod schemas for the Accountant Review & Executive Month-End Pack suite:
 *  - GL / Report Review Tickmarks (POST/DELETE /api/accountant/tickmarks, POST /api/accountant/tickmarks/bulk)
 *  - Ask the Client packet export, CSV re-import & answer application (/api/accountant/client-questions/export, /import, /apply)
 *  - One-Click Executive Month-End PDF Pack (POST /api/reports/month-end-pack)
 *
 * Every top-level and nested field carries its own domain-specific .describe() text so
 * describe_operation and test/agentSchemas.described.test.ts document every input cleanly.
 */
import { z } from 'zod';
import { TICKMARK_ENTITY_TYPES, TICKMARK_STATUSES } from '@/lib/types/uxSuite';
import { parseDateInput, zUuid } from './helpers';

const zIsoDay = z
  .string({
    required_error: 'date is required (YYYY-MM-DD)',
    invalid_type_error: 'must be a date string (YYYY-MM-DD)',
  })
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be formatted as YYYY-MM-DD')
  .refine((s) => parseDateInput(s) !== null, 'must be a real calendar date');

/** POST /api/accountant/tickmarks — create or update one review tickmark. */
export const upsertTickmarkSchema = z.object({
  entityType: z
    .enum(TICKMARK_ENTITY_TYPES)
    .describe('Kind of record being stamped: journal_line, journal_entry, or report_row.'),
  entityKey: z
    .string()
    .trim()
    .min(1, 'entityKey is required')
    .max(200, 'entityKey must be at most 200 characters')
    .describe('Stable identifier of the record being stamped: journal line UUID, journal entry UUID, or reportKey:rowId.'),
  status: z
    .enum(TICKMARK_STATUSES)
    .describe('Review status stamp: reviewed (verified), needs_client (flagged for client question), or adjusted (reclassified/resolved).'),
  note: z
    .string()
    .max(4000, 'note must be at most 4,000 characters')
    .nullish()
    .describe('Internal accountant workpaper note; omit or pass null to clear or leave blank.'),
  clientQuestion: z
    .string()
    .max(2000, 'clientQuestion must be at most 2,000 characters')
    .nullish()
    .describe('Question sent to the client when status is needs_client; omit or pass null for none.'),
  clientAnswer: z
    .string()
    .max(4000, 'clientAnswer must be at most 4,000 characters')
    .nullish()
    .describe('Answer received back from the client; omit or pass null when unanswered.'),
});

/** DELETE /api/accountant/tickmarks — clear one tickmark by id or by (entityType, entityKey). */
export const deleteTickmarkSchema = z
  .object({
    id: zUuid
      .optional()
      .describe('Id (uuid) of the review tickmark to remove; supply either id or both entityType and entityKey.'),
    entityType: z
      .enum(TICKMARK_ENTITY_TYPES)
      .optional()
      .describe('Kind of record whose tickmark is removed (journal_line, journal_entry, or report_row), paired with entityKey.'),
    entityKey: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Identifier of the record whose tickmark is removed, paired with entityType.'),
  })
  .refine((v) => Boolean(v.id) || (Boolean(v.entityType) && Boolean(v.entityKey)), {
    message: 'Provide either id or both entityType and entityKey.',
    path: ['id'],
  });

/** POST /api/accountant/tickmarks/bulk — upsert up to 500 tickmarks in one transaction. */
export const bulkUpsertTickmarksSchema = z.object({
  items: z
    .array(upsertTickmarkSchema)
    .min(1, 'provide at least one tickmark item')
    .max(500, 'bulk tickmarks supports at most 500 items per request')
    .describe('List of 1 to 500 review tickmarks to create or update in one atomic batch.'),
});

/** POST /api/accountant/client-questions/export — export flagged client questions as CSV or PDF. */
export const exportClientQuestionsSchema = z.object({
  format: z
    .enum(['csv', 'pdf'])
    .default('csv')
    .describe('Output file format for the client question packet: csv for spreadsheets or pdf for a printable branded packet.'),
  status: z
    .enum(['needs_client', 'reviewed', 'adjusted', 'all'])
    .optional()
    .describe('Which tickmark status to include; leave out to export open needs_client questions only.'),
  tickmarkIds: z
    .array(zUuid.describe('Id of a specific review tickmark to include in the packet.'))
    .max(1000, 'at most 1,000 tickmarkIds may be requested')
    .optional()
    .describe('Optional subset of tickmark ids to export; leave out to include every item matching status.'),
  includeAnswered: z
    .boolean()
    .optional()
    .describe('When false, exclude items that already have a clientAnswer; leave out or pass true to include them.'),
  title: z
    .string()
    .trim()
    .max(200, 'title must be at most 200 characters')
    .optional()
    .describe('Optional custom heading printed on the exported packet; leave out for "Client Questions Packet".'),
});

const applyClientQuestionItemSchema = z.object({
  tickmarkId: zUuid
    .optional()
    .describe('Id of the existing review tickmark if known; leave out to match or create the tickmark by lineId.'),
  lineId: zUuid.describe('Id of the posted journal entry line being answered and optionally reclassified.'),
  newAccountId: zUuid
    .nullish()
    .describe('Id of the destination non-control account to move this line to; omit or pass null to keep the current account.'),
  newClassId: zUuid
    .nullable()
    .optional()
    .describe('Id of the destination class; pass null to clear the class, or omit to leave the class unchanged.'),
  clientAnswer: z
    .string()
    .max(4000, 'clientAnswer must be at most 4,000 characters')
    .nullish()
    .describe('Client response text to save onto the tickmark; omit to keep the existing answer.'),
  note: z
    .string()
    .max(4000, 'note must be at most 4,000 characters')
    .nullish()
    .describe('Optional internal accountant note to save onto the tickmark; omit to keep the existing note.'),
  markStatus: z
    .enum(['adjusted', 'reviewed'])
    .optional()
    .describe('Target tickmark status after applying: adjusted (default when reclassified) or reviewed.'),
});

/** POST /api/accountant/client-questions/import — re-import client answers & optional suggested accounts from a CSV packet. */
export const importClientQuestionsCsvSchema = z.object({
  csvText: z
    .string({
      required_error: 'csvText is required',
      invalid_type_error: 'csvText must be CSV text',
    })
    .min(1, 'csvText cannot be empty')
    .max(5_000_000, 'csvText must be at most 5 MB')
    .describe('Raw UTF-8 CSV text exported from Ask the Client and completed with Client Answer and optional Suggested Account values.'),
});

/** POST /api/accountant/client-questions/apply — bulk-reclassify answered lines & stamp tickmarks. */
export const applyClientQuestionsSchema = z.object({
  items: z
    .array(applyClientQuestionItemSchema)
    .min(1, 'select at least one client question item to apply')
    .max(500, 'apply supports at most 500 items per request')
    .describe('Answered client-question lines to reclassify via the ledger reclassifier and mark adjusted or reviewed.'),
  defaultMarkStatus: z
    .enum(['adjusted', 'reviewed'])
    .optional()
    .describe('Fallback status stamped on applied items without a per-item markStatus; defaults to adjusted when reclassified, else reviewed.'),
});

/** POST /api/reports/month-end-pack — generate (and optionally email) the Executive Month-End PDF Pack. */
export const monthEndPackSchema = z.object({
  periodEnd: zIsoDay.describe('Last day of the month covered by the executive financial pack, formatted as YYYY-MM-DD.'),
  basis: z
    .enum(['accrual', 'cash'])
    .optional()
    .describe('Accounting basis for Profit & Loss and Balance Sheet: accrual or cash; leave out to use the company default.'),
  emailTo: z
    .string()
    .trim()
    .email('emailTo must be a valid email address')
    .max(320, 'emailTo must be at most 320 characters')
    .nullish()
    .describe('Optional recipient email address to send the PDF pack via configured SMTP; omit or pass null to download the PDF directly.'),
  emailSubject: z
    .string()
    .trim()
    .max(200, 'emailSubject must be at most 200 characters')
    .nullish()
    .describe('Optional custom email subject when emailTo is set; leave out for the default company + period subject.'),
  emailMessage: z
    .string()
    .trim()
    .max(4000, 'emailMessage must be at most 4,000 characters')
    .nullish()
    .describe('Optional cover note placed in the email body when emailTo is set; leave out for the standard summary note.'),
  includeReconciliations: z
    .boolean()
    .optional()
    .describe('Whether to include the bank and credit card reconciliation summary section; defaults to true.'),
});

export type UpsertTickmarkBody = z.infer<typeof upsertTickmarkSchema>;
export type DeleteTickmarkBody = z.infer<typeof deleteTickmarkSchema>;
export type BulkUpsertTickmarksBody = z.infer<typeof bulkUpsertTickmarksSchema>;
export type ExportClientQuestionsBody = z.infer<typeof exportClientQuestionsSchema>;
export type ImportClientQuestionsCsvBody = z.infer<typeof importClientQuestionsCsvSchema>;
export type ApplyClientQuestionsBody = z.infer<typeof applyClientQuestionsSchema>;
export type MonthEndPackBody = z.infer<typeof monthEndPackSchema>;
