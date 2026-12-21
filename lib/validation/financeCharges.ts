/**
 * Zod schema for POST /api/finance-charges — assess finance charges (QB "Assess Finance Charges";
 * lib/services/financeCharges.ts assessFinanceCharges).
 *
 * The route reads this body by hand, and its own checks answer first with the messages they always
 * gave (asOf is required and must be a real day). The schema is checked after them: it says what
 * each field is, for agents (describe_operation, plan §6.3), and refuses nothing the route took:
 * customerIds and settings go on to the service as they always did (the service checks the
 * settings with its own messages), so they are zLenient.
 */
import { z } from 'zod';
import { zLenient, zUuid } from './helpers';

const decimalText = z.union([z.string(), z.number()]);

/** One run's settings in place of the saved ones (lib/services/financeCharges.ts withOverrides). */
const financeChargeSettingsOverride = z.object({
  annualRate: decimalText.optional().describe('Annual interest rate in percent, 0 to 100, as decimal text such as "18"; leave out for the saved rate.'),
  minCharge: decimalText.optional().describe('Least charge per customer, as decimal text such as "1.00"; leave out for the saved minimum.'),
  graceDays: decimalText.optional().describe('Days past the due date before an invoice is charged, 0 to 365; leave out for the saved number.'),
  accountId: zUuid
    .nullable()
    .optional()
    .describe('Id of the income account (chart of accounts) the charges post to; null for Finance Charge Income; leave out for the saved account.'),
  assessOnFinanceCharges: z.boolean().optional().describe('true also charges unpaid finance charges; leave out for the saved choice.'),
  calculateFrom: z
    .enum(['due_date', 'invoice_date'])
    .optional()
    .describe('Count the days from the due date or from the invoice date; leave out for the saved choice.'),
  markToBePrinted: z.boolean().optional().describe('true marks the finance charge invoices To be printed; leave out for the saved choice.'),
});

/** POST /api/finance-charges — one finance charge invoice per customer with an overdue balance. */
export const assessFinanceChargesSchema = z.object({
  asOf: z
    .string()
    .describe(
      'Day the charges are assessed as of, YYYY-MM-DD. A customer already charged in the same month is left out (GET /api/finance-charges/preview?asOf=… shows who would be charged and how much).',
    ),
  customerIds: zLenient(z.array(zUuid)).describe(
    'Ids of the customers (customer list) to charge, out of those the preview lists; leave out to charge every one of them.',
  ),
  settings: zLenient(financeChargeSettingsOverride).describe(
    "This run's settings in place of the saved ones (Preferences > Finance Charge), each field left out keeping the saved one. Used only when the caller may change the company's preferences; leave out for the saved settings.",
  ),
});
