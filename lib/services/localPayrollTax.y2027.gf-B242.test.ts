/**
 * Gap fix B242 (F52-04): Missouri's two earnings taxes were checked for 2027 on 2026-12-20. Kansas
 * City's and St. Louis's own pages state the 1% tax, renewed by each city's voters on April 7, 2026
 * for five more years. A 2027 check there now uses the 1% with no "not in this version" note; the
 * states still to be checked keep the note.
 */
import { describe, expect, it } from 'vitest';
import { calculateLocalWithholding, localJurisdiction, localRatesThroughYear, type LocalTaxSetup } from './localPayrollTax';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const setup = (jurisdiction: string, resident = true): LocalTaxSetup => {
  const j = localJurisdiction(jurisdiction)!;
  return { state: j.state, jurisdiction, name: j.name, resident };
};
/** A biweekly check: $2,000 gross, $1,900 after Section 125, $1,800 after a 401(k) deferral too. */
const check = (s: LocalTaxSetup, payDate: string) =>
  calculateLocalWithholding({
    setup: s,
    payDate: d(payDate),
    grossPerPeriod: '2000.00',
    ficaWagesPerPeriod: '1900.00',
    incomeTaxWagesPerPeriod: '1800.00',
    periodsPerYear: 26,
  });
const versionNote = (notes: string[]) => notes.some((n) => /not in this version/.test(n));

describe('Missouri earnings taxes in 2027', () => {
  it('Kansas City and St. Louis keep 1% with no note, for residents and nonresidents', () => {
    expect(localRatesThroughYear('MO')).toBe(2027);
    for (const id of ['MO-KANSAS-CITY', 'MO-ST-LOUIS']) {
      for (const resident of [true, false]) {
        const r = check(setup(id, resident), '2027-01-08');
        expect(r.amount, id).toBe(check(setup(id, resident), '2026-12-18').amount);
        expect(versionNote(r.notes), id).toBe(false);
      }
    }
  });

  it('2028 still says the 2027 rate was used', () => {
    expect(check(setup('MO-KANSAS-CITY'), '2028-01-07').notes.join(' ')).toMatch(
      /Kansas City local tax rates for 2028 are not in this version; the 2027 rate was used/,
    );
  });

  it('the states not yet checked keep the note', () => {
    for (const state of ['AL', 'DE', 'KY', 'MI', 'OH', 'PA']) expect(localRatesThroughYear(state), state).toBe(2026);
    expect(versionNote(check(setup('OH-COLUMBUS'), '2027-01-08').notes)).toBe(true);
  });
});
