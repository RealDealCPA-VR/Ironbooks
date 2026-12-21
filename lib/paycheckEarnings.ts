/**
 * Reading an earning line of a saved paycheck back into hours and a rate (Edit Paycheck).
 *
 * A paycheck line stores only its name and amount; hours and rate ride along in the name, as
 * "Regular (40.00 hrs @ 24.04)", with the rate rounded to cents. The amount was worked out from
 * the real rate (a salary's hourly rate, time-and-a-half of 25.13, an item rate with four
 * decimals), so the rounded one does not always give the amount back: 40 x 24.04 is 961.60, and
 * the check paid 961.54. Edit Paycheck used the rounded rate, so changing only the hours moved
 * the pay by the rounding as well.
 */
import Decimal from 'decimal.js';

export interface EarningLineParts {
  /** The line's label without the hours and rate: "Regular". */
  label: string;
  /** '' when the name carries no hours. */
  hours: string;
  rate: string;
}

const HOURS_AT_RATE = /^(.*?)\s*\((\d+(?:\.\d+)?)\s*hrs?\s*@\s*(\d+(?:\.\d+)?)\)\s*$/i;

/** Up to four decimals, without trailing zeros past the cents ("24.0385", "37.695", "25.00"). */
function rateText(rate: Decimal): string {
  const four = rate.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
  const text = four.toFixed(4).replace(/0{1,2}$/, '');
  return text;
}

/**
 * Hours and rate of an earning line. When the rate shown in the name does not give the line's
 * amount back, the rate is taken from the amount (amount / hours, four decimals) so that hours
 * times rate is the amount that was paid.
 */
export function earningLineParts(name: string, amount: string | number | null | undefined): EarningLineParts {
  const m = HOURS_AT_RATE.exec(name);
  if (!m) return { label: name.trim(), hours: '', rate: '' };
  const label = m[1].trim();
  const hours = m[2];
  let rate = m[3];
  try {
    const h = new Decimal(hours);
    const paid = new Decimal(amount ?? '');
    if (h.gt(0) && paid.gt(0)) {
      const fromShown = h.times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      if (!fromShown.eq(paid.toDecimalPlaces(2, Decimal.ROUND_HALF_UP))) {
        const exact = paid.div(h);
        // Only when it is the same rate seen more closely, not a different one: an amount typed
        // over by hand (a flat 500.00 on a line that says 40 hrs @ 25.00) keeps the rate shown.
        if (exact.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).eq(new Decimal(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))) {
          rate = rateText(exact);
        }
      }
    }
  } catch {
    /* an amount that is not a number: keep what the name says */
  }
  return { label, hours, rate };
}
