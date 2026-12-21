/**
 * Zod schemas for POST /api/currencies/fx-adjustment — record an exchange gain or loss as one
 * balanced journal entry (lib/services/currencies.ts recordFxAdjustment) — and POST
 * /api/currencies/home-currency-adjustment (lib/services/homeCurrencyAdjustment.ts).
 *
 * Both routes read their body by hand, and their own checks answer first with the messages they
 * always gave. The schemas are checked after them and say what each field is, for agents
 * (describe_operation, plan §6.3), so what the routes accept is unchanged.
 */
import { z } from 'zod';
import { zLenient } from './helpers';

export const fxAdjustmentSchema = z.object({
  accountId: z
    .string()
    .min(1)
    .describe(
      'Id of the account (chart of accounts) being revalued; not Exchange Gain/Loss itself, which takes the other side. On a foreign-currency bank or card account only its home-currency value changes.',
    ),
  amount: z
    .union([z.string(), z.number()])
    .describe('Size of the gain or loss in home currency, above zero, as decimal text such as "37.50" (a minus sign is ignored: gain says which way it goes).'),
  gain: z
    .boolean()
    .describe('true for an exchange gain (Dr the account, Cr Exchange Gain/Loss); false for a loss (Dr Exchange Gain/Loss, Cr the account).'),
  date: z.string().min(1).describe('Date of the entry, YYYY-MM-DD.'),
  memo: z.string().nullish().describe('Description of the entry; leave out for "FX gain adjustment" or "FX loss adjustment".'),
});

/**
 * POST /api/currencies/home-currency-adjustment — revalue every foreign-currency balance to home
 * currency as of a date (QB Company > Manage Currency > Home Currency Adjustment). The route
 * refuses a date that is not a real day, a memo that is not text and rates that are not an object
 * first. preview and updateCurrencyList are read as true or not, and each rate goes on to the
 * service, which checks it with its own message (lib/services/exchangeRates.ts parseRate) and
 * ignores one for the home currency: so those are zLenient.
 */
export const homeCurrencyAdjustmentSchema = z.object({
  date: z
    .string()
    .describe(
      'Day the balances are revalued as of, YYYY-MM-DD (the whole day: a document dated later that day is revalued too). The adjustment is dated that day; its A/R, A/P and loan part is reversed the next day.',
    ),
  rates: z
    .record(
      z.string(),
      zLenient(z.union([z.string(), z.number()])).describe(
        'Home-currency units per one unit of that currency, above zero and at most 1,000,000, as decimal text such as "1.12".',
      ),
    )
    .nullable()
    .optional()
    .describe(
      'Exchange rates as of the date, by currency code, such as { "EUR": "1.12" }. A foreign currency left out (or given a blank rate) uses the rate on the currency list; a rate for the home currency is ignored.',
    ),
  memo: z
    .string()
    .nullable()
    .optional()
    .describe('Description of the adjustment and of its journal entry; leave out (or blank) for "Home currency adjustment YYYY-MM-DD".'),
  preview: zLenient(z.boolean()).describe(
    'true returns what would be posted, line by line, and writes nothing; leave out (or false) to post the adjustment.',
  ),
  updateCurrencyList: zLenient(z.boolean()).describe(
    "false leaves the currency list's rates as they are; leave out (or true) to save the rates used to the currency list, except a rate set there after the adjustment's date.",
  ),
});
