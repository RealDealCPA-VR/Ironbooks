/**
 * IRS standard mileage rate for BUSINESS use, by the date of the trip (pure module: the Mileage
 * page shows the same default the service stores).
 *
 * Source: the IRS standard mileage rate announcement for each year — 2019 58¢, 2020 57.5¢, 2021
 * 56¢, 2022 58.5¢ (Jan–Jun) and 62.5¢ (Jul–Dec, mid-year increase), 2023 65.5¢, 2024 67¢, 2025
 * 70¢, 2026 72.5¢ (Jan–Jun) and 76¢ (Jul–Dec, mid-year increase), 2027 76.5¢. A trip after the
 * last period listed uses the latest rate, and irsMileageRateInfo says so (the Mileage page tells
 * the user); add each new year when the IRS announces it (usually in December).
 *
 * 2026 mid-year increase: IRS Announcement 2026-11 (Internal Revenue Bulletin 2026-29, July 13,
 * 2026) sets the business rate at 76 cents a mile for expenses paid or incurred on or after July
 * 1, 2026; Notice 2026-10 (72.5 cents) applies before then. Checked on 2026-12-20 at
 * https://www.irs.gov/irb/2026-29_irb.
 *
 * 2027: IRS news release IR-2026-155 (December 28, 2026) sets the business rate at 76.5 cents a
 * mile beginning January 1, 2027 (the release points to Notice 2027-2). Checked on 2026-12-31 at
 * https://www.irs.gov/newsroom/irs-sets-an-increase-in-the-business-standard-mileage-rate-to-76-point-5-cents-per-mile-for-2027
 * (https://www.irs.gov/tax-professionals/standard-mileage-rates had not added 2027 on that day).
 */

interface RatePeriod {
  /** First day the rate applies (YYYY-MM-DD). */
  from: string;
  /** Dollars per mile. */
  rate: string;
}

/** Oldest first. */
const IRS_BUSINESS_MILEAGE_RATES: RatePeriod[] = [
  { from: '2019-01-01', rate: '0.58' },
  { from: '2020-01-01', rate: '0.575' },
  { from: '2021-01-01', rate: '0.56' },
  { from: '2022-01-01', rate: '0.585' },
  { from: '2022-07-01', rate: '0.625' },
  { from: '2023-01-01', rate: '0.655' },
  { from: '2024-01-01', rate: '0.67' },
  { from: '2025-01-01', rate: '0.70' },
  { from: '2026-01-01', rate: '0.725' },
  { from: '2026-07-01', rate: '0.76' },
  { from: '2027-01-01', rate: '0.765' },
];

/** The last calendar year the table has a rate for. */
const LAST_YEAR = Number(IRS_BUSINESS_MILEAGE_RATES[IRS_BUSINESS_MILEAGE_RATES.length - 1].from.slice(0, 4));
/** The first calendar year the table has a rate for. */
const FIRST_YEAR = Number(IRS_BUSINESS_MILEAGE_RATES[0].from.slice(0, 4));

export interface IrsMileageRate {
  /** Dollars per mile, decimal string. */
  rate: string;
  /** First day (YYYY-MM-DD) of the rate period used. */
  from: string;
  /** The trip's calendar year. */
  tripYear: number;
  /**
   * The table has no rate for the trip's year, so a neighbouring year's rate was used: 'after'
   * the last year listed (the IRS has not announced it, or this version predates the
   * announcement) or 'before' the first. Null when the rate is the trip year's own.
   */
  outsideTable: 'after' | 'before' | null;
}

/**
 * The IRS business mileage rate for a trip on `date` ('YYYY-MM-DD' or a Date at UTC midnight),
 * and whether it really is that year's rate. Dates before the table use its oldest rate, dates
 * after it the latest; `outsideTable` says which.
 */
export function irsMileageRateInfo(date: Date | string | null | undefined): IrsMileageRate {
  const day =
    date instanceof Date && !Number.isNaN(date.getTime())
      ? date.toISOString().slice(0, 10)
      : typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date)
        ? date.slice(0, 10)
        : new Date().toISOString().slice(0, 10);
  let period = IRS_BUSINESS_MILEAGE_RATES[0];
  for (const p of IRS_BUSINESS_MILEAGE_RATES) {
    if (p.from <= day) period = p;
  }
  const tripYear = Number(day.slice(0, 4));
  return {
    rate: period.rate,
    from: period.from,
    tripYear,
    outsideTable: tripYear > LAST_YEAR ? 'after' : tripYear < FIRST_YEAR ? 'before' : null,
  };
}

/**
 * The IRS business mileage rate (dollars per mile, decimal string) for a trip on `date`
 * ('YYYY-MM-DD' or a Date at UTC midnight). Dates before the table use its oldest rate, dates
 * after it the latest (irsMileageRateInfo says when that happened).
 */
export function irsMileageRateFor(date: Date | string | null | undefined): string {
  return irsMileageRateInfo(date).rate;
}
