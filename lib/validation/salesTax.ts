/**
 * Zod schemas for /api/tax-agencies/:id (lib/services/salesTax.ts updateTaxAgency). The sales tax
 * item (rate) schemas are in ./lists.ts.
 */
import { z } from 'zod';
import { zUuid } from './helpers';

/**
 * PATCH /api/tax-agencies/:id — rename a sales tax agency, set its extra sales tax liability
 * account, and/or make it inactive or active again. Send at least one (the route refuses an empty
 * body).
 */
export const taxAgencyPatchSchema = z.object({
  name: z
    .string({ invalid_type_error: 'name must be text' })
    .trim()
    .min(1, 'Agency name is required.')
    .max(255, 'Agency name is too long (255 characters at most).')
    .optional()
    .describe('New name of the sales tax agency, unique in the company; its sales tax items and payments stay with it. Leave out to keep it.'),
  liabilityAccountId: zUuid
    .nullable()
    .optional()
    .describe(
      'Id of a plain liability account (chart of accounts; not Accounts Payable, a credit card or payroll liabilities) whose entries the Sales Tax Liability report and Pay Sales Tax also count as sales tax. Nothing is posted to it: payments and adjustments always post to Sales Tax Payable. null clears it; leave out to keep it.',
    ),
  isActive: z
    .boolean({ invalid_type_error: 'isActive must be true or false' })
    .optional()
    .describe(
      'false makes the agency inactive: it leaves the agency pick-lists and Pay Sales Tax (while nothing is owed to it) and keeps its history; refused while an active sales tax item is paid to it. true makes it active again. Leave out to keep it.',
    ),
});
export type TaxAgencyPatchBody = z.infer<typeof taxAgencyPatchSchema>;
