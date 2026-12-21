/**
 * Zod schemas for closing the books: POST /api/fiscal-periods (close a period;
 * lib/services/fiscalPeriods.ts closePeriod) and POST /api/year-end-close (post the closing entry
 * of a fiscal year; lib/services/fiscalClose.ts yearEndClose).
 *
 * These routes read their body by hand, and their own checks answer first with the messages they
 * always gave. The schema is checked after them: it says what each field is, for agents
 * (describe_operation, plan §6.3), and refuses nothing the route took.
 */
import { z } from 'zod';
import { zAsText } from './helpers';

/** POST /api/fiscal-periods — close a period: entries dated in it can no longer be posted or voided. */
export const closeFiscalPeriodSchema = z.object({
  periodStart: z.string().describe('First day of the period to close, YYYY-MM-DD.'),
  periodEnd: z
    .string()
    .describe(
      'Last day of the period to close, YYYY-MM-DD, on or after periodStart. It may not overlap a period already closed; entries dated from periodStart to periodEnd can then no longer be posted, changed or voided until the period is reopened.',
    ),
});

/** POST /api/year-end-close — post the closing entry of a fiscal year. */
export const yearEndCloseSchema = z.object({
  // The route reads it with Number(), so a year sent as text ("2025") works as well.
  fiscalYear: zAsText(z.union([z.number(), z.string()])).describe(
    "The fiscal year to close, as the year it ends in, such as 2025 (1900 to 2100): one balanced entry on the year's last day moves its income and expenses into Retained Earnings.",
  ),
});
