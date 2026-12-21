/**
 * Zod schema for POST /api/condense — Condense Data: replace the journal detail dated before a
 * cutoff with one summary entry per month (lib/services/condense.ts condensePeriod).
 *
 * The route reads this body by hand, and its own checks answer first with the messages they always
 * gave (beforeDate is required, YYYY-MM-DD, and a real day). The schema is checked after them: it
 * says what each field is, for agents (describe_operation, plan §6.3), and refuses nothing the
 * route took. The route runs a preview only when dryRun is exactly true, so any other value of it
 * passes here as it always did (zLenient).
 */
import { z } from 'zod';
import { zLenient } from './helpers';

/** POST /api/condense — condense (or preview condensing) the journal detail before a date. */
export const condenseSchema = z.object({
  beforeDate: z
    .string()
    .describe(
      'Cutoff day, YYYY-MM-DD: journal entries dated strictly before it are condensed into one summary entry per month. Everything before it must already be closed (a closed fiscal period or the closing date). Entries that still back an open invoice, bill or credit, drafts, and entries in a reconciliation in progress are kept.',
    ),
  dryRun: zLenient(z.boolean()).describe(
    'true for a read-only preview of what would be condensed (nothing is changed, and it needs no single-user mode). Leave it out, or send anything but true, to condense for real: that needs an owner or admin, and single-user mode while anyone else is using the company, writes an archive copy of the company file first, and cannot be undone except by restoring that archive.',
  ),
});
