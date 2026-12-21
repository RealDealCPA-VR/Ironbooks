/**
 * The amount at which a 1099-NEC / 1099-MISC (rents, other income) is required, by the calendar
 * year the payments were made in. Pure module (no database, no PDF library): the 1099 worksheet
 * (lib/services/statements.ts threshold1099), the 1099-NEC PDF note and the 1099 data file page
 * all read it, so they cannot disagree.
 *
 * - $600 for payments made through 2025.
 * - $2,000 for payments made in 2026 (Public Law 119-21, sec. 70433, which also indexes the amount
 *   to inflation for each calendar year after 2026).
 * - $2,100 for payments made in 2027: IRS Publication 15 (Circular E) for 2027, "What's New"
 *   ("For 2027, the threshold for the items discussed above is $2,100") and "Information returns"
 *   ("$2,100 or more for payments made in 2027"), https://www.irs.gov/pub/irs-pdf/p15.pdf
 *   (revision dated 2026-12-15), read 2026-12-20.
 *
 * A year after the last one listed has no published amount yet: the latest published amount is
 * used, and thresholdNote1099 says so, so nobody takes it for the IRS figure.
 */

/** Published amounts, newest first: the amount applies from `from` until the next entry. */
const PUBLISHED: ReadonlyArray<{ from: number; amount: string }> = [
  { from: 2027, amount: '2100' },
  { from: 2026, amount: '2000' },
  { from: Number.NEGATIVE_INFINITY, amount: '600' },
];

/** The last calendar year whose amount the IRS has published (and this table holds). */
export const LAST_PUBLISHED_1099_YEAR = 2027;

/** The threshold for payments made in `year`, as a decimal string ("600", "2000", "2100"). */
export function threshold1099Amount(year: number): string {
  return PUBLISHED.find((p) => year >= p.from)!.amount;
}

/** The threshold as people read it: "$600", "$2,000", "$2,100". */
export function threshold1099Label(year: number): string {
  return `$${Number(threshold1099Amount(year)).toLocaleString('en-US')}`;
}

/**
 * For a year whose amount is not published yet: a sentence saying the amount shown is the last
 * published one. Null for every year the table holds.
 */
export function thresholdNote1099(year: number): string | null {
  if (!Number.isFinite(year) || year <= LAST_PUBLISHED_1099_YEAR) return null;
  return (
    `The IRS adjusts this amount for inflation each year and has not yet published it for ${year}; ` +
    `${threshold1099Label(year)} is the amount for ${LAST_PUBLISHED_1099_YEAR}. ` +
    `Check the IRS instructions for Forms 1099-MISC and 1099-NEC before you file.`
  );
}
