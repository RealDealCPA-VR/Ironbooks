/**
 * Gap audit F52-09 and F52-10 (lib/services/localPayrollTax.ts):
 *  - a local tax figured on wages in a state whose local wage base is not confirmed from a primary
 *    source (Pennsylvania EIT, Michigan, Indiana, Wilmington, Alabama) carries a check-the-amount
 *    note, as the state engine does for its unconfirmed tables; the amount does not change;
 *  - Covington and Florence stop their tax once the year's wages pass the Social Security wage
 *    base of the pay date's year, when the wages already paid this year are given.
 */
import { describe, expect, it } from 'vitest';
import { OTHER_LOCAL, calculateLocalWithholding, localJurisdiction, type LocalTaxSetup } from './localPayrollTax';
import { LOCAL_JURISDICTIONS, LOCAL_UNCONFIRMED_BY_STATE } from './localPayrollTaxData';
import { ssWageBaseFor } from './payrollTax';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const setup = (jurisdiction: string, resident = true, extra: Partial<LocalTaxSetup> = {}): LocalTaxSetup => {
  const j = localJurisdiction(jurisdiction)!;
  return { state: j.state, jurisdiction, name: j.name, resident, ...extra };
};
/** A biweekly check: $2,000 gross, $1,900 after Section 125, $1,800 after a 401(k) deferral too. */
const check = (s: LocalTaxSetup, payDate = '2026-03-06', extra: Record<string, unknown> = {}) =>
  calculateLocalWithholding({
    setup: s,
    payDate: d(payDate),
    grossPerPeriod: '2000.00',
    ficaWagesPerPeriod: '1900.00',
    incomeTaxWagesPerPeriod: '1800.00',
    periodsPerYear: 26,
    ...extra,
  });
const unconfirmed = (notes: string[]) => notes.filter((n) => /not yet confirmed/.test(n));
const ytd = (gross: string) => ({ ytdWagesBefore: { gross, fica: gross, incomeTax: gross } });

describe('local wage bases not confirmed from a primary source (F52-09)', () => {
  it('every listed state has built-in places, and every place named as confirmed exists', () => {
    for (const [state, entry] of Object.entries(LOCAL_UNCONFIRMED_BY_STATE)) {
      expect(LOCAL_JURISDICTIONS.some((j) => j.state === state), state).toBe(true);
      for (const id of entry.confirmedPlaces ?? []) expect(localJurisdiction(id)?.state, id).toBe(state);
    }
  });

  it('a built-in rate in those states says so, naming the wages used; the amount is unchanged', () => {
    const pitt = check(setup('PA-PITTSBURGH'));
    expect(pitt.amount).toBe('57.00'); // 3% of the $1,900 Social Security / Medicare wages
    expect(unconfirmed(pitt.notes)).toHaveLength(1);
    expect(unconfirmed(pitt.notes)[0]).toMatch(/^Pittsburgh local tax: the wages it is figured on \(Social Security and Medicare wages\)/);
    expect(unconfirmed(pitt.notes)[0]).toMatch(/Check the amount before filing\.$/);

    expect(unconfirmed(check(setup('AL-BIRMINGHAM')).notes)[0]).toMatch(/\(gross pay\)/);
    expect(unconfirmed(check(setup('IN-MARION-COUNTY')).notes)[0]).toMatch(/\(wages after pre-tax retirement and cafeteria-plan deductions\)/);
    // Michigan and Wilmington: the rates are not confirmed either, and the note says why.
    expect(unconfirmed(check(setup('MI-DETROIT')).notes)[0]).toMatch(/Michigan's 2025 list/);
    expect(unconfirmed(check(setup('DE-WILMINGTON')).notes)[0]).toMatch(/1\.25% limit in state law/);
  });

  it('confirmed places and states carry no such note', () => {
    for (const id of ['PA-PHILADELPHIA', 'OH-COLUMBUS', 'KY-LOUISVILLE-METRO', 'MO-KANSAS-CITY', 'NY-NEW-YORK-CITY', 'NY-YONKERS']) {
      expect(unconfirmed(check(setup(id), '2026-03-06', { stateTaxPerPeriod: '80.00' }).notes), id).toEqual([]);
    }
  });

  it("the user's own percent still uses the app's wage base, so it gets the note (without the rate part); a fixed amount does not", () => {
    const own = check({ state: 'PA', jurisdiction: OTHER_LOCAL, name: 'Smalltown', resident: true, percent: '1' });
    expect(own.amount).toBe('19.00');
    expect(unconfirmed(own.notes)[0]).toMatch(/^Smalltown local tax: the wages it is figured on \(Social Security and Medicare wages\)/);
    const mi = check(setup('MI-DETROIT', true, { percent: '2' }));
    expect(unconfirmed(mi.notes)).toHaveLength(1);
    expect(unconfirmed(mi.notes)[0]).not.toMatch(/2025 list/);
    expect(unconfirmed(check({ state: 'PA', jurisdiction: OTHER_LOCAL, name: 'Smalltown', resident: true, amountPerCheck: '5.00' }).notes)).toEqual([]);
    expect(unconfirmed(check({ state: 'TX', jurisdiction: OTHER_LOCAL, name: 'Smallville', resident: true, percent: '1' }).notes)).toEqual([]);
  });

  it('no note when nothing is withheld', () => {
    expect(unconfirmed(check(setup('PA-PITTSBURGH'), '2026-03-06', { ficaWagesPerPeriod: '0' }).notes)).toEqual([]);
  });
});

describe('Kentucky cities that stop at the Social Security wage base (F52-10)', () => {
  const limitNote = (notes: string[]) => notes.filter((n) => /Social Security wage limit/.test(n));

  it('Covington and Florence carry the limit; other Kentucky places do not', () => {
    expect(localJurisdiction('KY-COVINGTON')?.wageLimit).toBe('social_security');
    expect(localJurisdiction('KY-FLORENCE')?.wageLimit).toBe('social_security');
    expect(localJurisdiction('KY-LOUISVILLE-METRO')?.wageLimit).toBeUndefined();
  });

  it('taxes the whole check under the limit, only the part under it on the check that crosses it, nothing after', () => {
    expect(ssWageBaseFor(2026)).toBe(184500);
    const under = check(setup('KY-COVINGTON'), '2026-03-06', ytd('100000.00'));
    expect(under.amount).toBe('49.00'); // 2.45% of $2,000 gross
    expect(limitNote(under.notes)).toEqual([]);

    const crossing = check(setup('KY-COVINGTON'), '2026-11-20', ytd('183500.00'));
    expect(crossing.amount).toBe('24.50'); // 2.45% of the $1,000 left under $184,500
    expect(limitNote(crossing.notes)).toEqual([
      "Covington local tax stops once the year's wages pass the Social Security wage limit ($184,500.00 for 2026): only $1,000.00 of this check's wages is taxed.",
    ]);

    const past = check(setup('KY-FLORENCE'), '2026-12-04', ytd('190000.00'));
    expect(past.amount).toBe('0.00');
    expect(limitNote(past.notes)[0]).toMatch(/nothing on this check is taxed/);
  });

  it("uses the pay date's year: 2027's limit is $192,300", () => {
    const r = check(setup('KY-COVINGTON'), '2027-12-03', ytd('192000.00'));
    expect(r.amount).toBe('7.35'); // 2.45% of $300
    expect(limitNote(r.notes)[0]).toMatch(/\$192,300\.00 for 2027/);
  });

  it("applies to the user's own percent too, and not when the year's wages are not given", () => {
    const own = check(setup('KY-COVINGTON', true, { percent: '3' }), '2026-12-04', ytd('184000.00'));
    expect(own.amount).toBe('15.00'); // 3% of the $500 left
    expect(check(setup('KY-COVINGTON'), '2026-12-04').amount).toBe('49.00');
    expect(check(setup('KY-LOUISVILLE-METRO'), '2026-12-04', ytd('190000.00')).amount).toBe('44.00');
  });
});
