/**
 * Request schema for POST /api/conversion (Conversion Assistant, lib/services/conversion).
 */
import { z } from 'zod';

const zUpload = z.object({
  name: z.string().max(255),
  /** base64 file bytes */
  data: z.string().min(1, 'file is empty'),
});

export const conversionSchema = z.object({
  /**
   * plan     what each file is and the steps (writes nothing)
   * opening  the Trial Balance's lines and the account each one matched (writes nothing)
   * rehearse the whole conversion, then rolled back
   * run      the whole conversion, all of it or none
   */
  action: z.enum(['plan', 'opening', 'rehearse', 'run']),
  /**
   * How much history to bring (lib/services/conversion/run.ts ConversionPath): the balances on one
   * day from the Trial Balance ('start-fresh', the default), or every transaction from the
   * General Ledger ('full-history').
   */
  path: z.enum(['start-fresh', 'full-history']).optional(),
  files: z.array(zUpload).min(1, 'add at least one file').max(12),
  /**
   * Trial Balance lines the chart had no match for: { [line key]: account id }, or the `ref`
   * ("code:<code>") a stopped rehearsal offered in its error's details.questions.accounts.
   */
  accounts: z.record(z.string().max(64)).optional(),
});

export type ConversionRequest = z.infer<typeof conversionSchema>;

/** POST /api/conversion { action: 'sign-off' }: "Reviewed by" on a saved conversion's report card. */
export const conversionSignOffSchema = z.object({
  action: z.literal('sign-off'),
  id: z.string().uuid(),
  name: z.string().trim().min(1, "type the reviewer's name").max(120),
});

/** POST /api/conversion { action: 'checklist' }: tick or untick a step of "what is left after converting". */
export const conversionChecklistSchema = z.object({
  action: z.literal('checklist'),
  id: z.string().uuid(),
  key: z.string().min(1).max(32),
  done: z.boolean(),
});
