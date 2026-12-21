/**
 * Gap audit F52-04 (batch B232): local taxes for pay dates in 2027. Two states' places were checked
 * for 2027 on 2026-12-20 from the government's own publication:
 *  - Indiana: Departmental Notice #1 (R48 / 01-27), every county's rate from January 1, 2027
 *    (LaPorte, Miami, Monroe and Tippecanoe changed); the list below is the notice's table;
 *  - New York: NYS-50-T-NYC (1/27) and NYS-50-T-Y (1/27), New York City and Yonkers unchanged.
 * A 2027 check there now uses the place's 2027 rate with no "not in this version" note; every
 * other state's places still carry the note until they are checked (localPayrollTax.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { calculateLocalWithholding, describeLocalTax, localJurisdiction, localRateOn, localRatesThroughYear, type LocalTaxSetup } from './localPayrollTax';
import { LOCAL_JURISDICTIONS } from './localPayrollTaxData';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const setup = (jurisdiction: string, resident = true): LocalTaxSetup => {
  const j = localJurisdiction(jurisdiction)!;
  return { state: j.state, jurisdiction, name: j.name, resident };
};
/** A biweekly check: $2,000 gross, $1,900 after Section 125, $1,800 after a 401(k) deferral too. */
const check = (s: LocalTaxSetup, payDate: string, extra: Record<string, unknown> = {}) =>
  calculateLocalWithholding({
    setup: s,
    payDate: d(payDate),
    grossPerPeriod: '2000.00',
    ficaWagesPerPeriod: '1900.00',
    incomeTaxWagesPerPeriod: '1800.00',
    periodsPerYear: 26,
    ...extra,
  });
const versionNote = (notes: string[]) => notes.some((n) => /not in this version/.test(n));

// "Indiana County Tax Rates: Effective Jan. 1, 2027", https://www.in.gov/dor/files/dn01.pdf (fetched 2026-12-20).
const IN_2027: Array<[string, string]> = [
  ['Adams', '0.016'], ['Allen', '0.0159'], ['Bartholomew', '0.0175'], ['Benton', '0.0179'],
  ['Blackford', '0.025'], ['Boone', '0.0171'], ['Brown', '0.025234'], ['Carroll', '0.024733'],
  ['Cass', '0.0295'], ['Clark', '0.02'], ['Clay', '0.0235'], ['Clinton', '0.0265'], ['Crawford', '0.0165'],
  ['Daviess', '0.015'], ['Dearborn', '0.014'], ['Decatur', '0.0245'], ['DeKalb', '0.0213'],
  ['Delaware', '0.015'], ['Dubois', '0.012'], ['Elkhart', '0.02'], ['Fayette', '0.0282'],
  ['Floyd', '0.0189'], ['Fountain', '0.021'], ['Franklin', '0.017'], ['Fulton', '0.0288'],
  ['Gibson', '0.013'], ['Grant', '0.0275'], ['Greene', '0.0235'], ['Hamilton', '0.011'],
  ['Hancock', '0.0194'], ['Harrison', '0.01'], ['Hendricks', '0.017'], ['Henry', '0.0202'],
  ['Howard', '0.0235'], ['Huntington', '0.0195'], ['Jackson', '0.021'], ['Jasper', '0.02864'],
  ['Jay', '0.025'], ['Jefferson', '0.0103'], ['Jennings', '0.025'], ['Johnson', '0.014'], ['Knox', '0.017'],
  ['Kosciusko', '0.01'], ['LaGrange', '0.0165'], ['Lake', '0.015'], ['LaPorte', '0.0165'],
  ['Lawrence', '0.0175'], ['Madison', '0.0225'], ['Marion', '0.0202'], ['Marshall', '0.0125'],
  ['Martin', '0.025'], ['Miami', '0.024'], ['Monroe', '0.02205'], ['Montgomery', '0.0265'],
  ['Morgan', '0.0272'], ['Newton', '0.01'], ['Noble', '0.0175'], ['Ohio', '0.02'], ['Orange', '0.0175'],
  ['Owen', '0.025'], ['Parke', '0.0265'], ['Perry', '0.014'], ['Pike', '0.012'], ['Porter', '0.005'],
  ['Posey', '0.0145'], ['Pulaski', '0.0285'], ['Putnam', '0.023'], ['Randolph', '0.03'],
  ['Ripley', '0.0238'], ['Rush', '0.0215'], ['St. Joseph', '0.0175'], ['Scott', '0.0216'],
  ['Shelby', '0.017'], ['Spencer', '0.008'], ['Starke', '0.0171'], ['Steuben', '0.0199'],
  ['Sullivan', '0.017'], ['Switzerland', '0.0145'], ['Tippecanoe', '0.0138'], ['Tipton', '0.026'],
  ['Union', '0.0275'], ['Vanderburgh', '0.0125'], ['Vermillion', '0.015'], ['Vigo', '0.02'],
  ['Wabash', '0.029'], ['Warren', '0.0212'], ['Warrick', '0.01'], ['Washington', '0.02'],
  ['Wayne', '0.0125'], ['Wells', '0.021'], ['White', '0.0232'], ['Whitley', '0.016829'],
];
const pct = (decimal: string) => String(Number((Number(decimal) * 100).toFixed(6)));

describe('Indiana counties in 2027 (Departmental Notice #1, R48)', () => {
  it("every county's rate on January 1, 2027 is the notice's", () => {
    const counties = LOCAL_JURISDICTIONS.filter((j) => j.state === 'IN');
    expect(counties).toHaveLength(IN_2027.length);
    for (const [name, rate] of IN_2027) {
      const j = counties.find((c) => c.name === `${name} County`);
      expect(j, name).toBeDefined();
      const r = localRateOn(j!, d('2027-01-01'))!;
      expect(Number(r.resident), name).toBeCloseTo(Number(pct(rate)), 6);
      expect(Number(r.nonresident), name).toBeCloseTo(Number(pct(rate)), 6);
    }
  });

  it('the four changed counties use the new rate from January 1, 2027, the old one before', () => {
    // $1,800 income-tax wages a check, no WH-4 exemptions.
    const tipp = setup('IN-TIPPECANOE-COUNTY');
    expect(check(tipp, '2026-12-18').amount).toBe('23.04'); // 1.28%
    const r = check(tipp, '2027-01-08');
    expect(r.amount).toBe('24.84'); // 1.38%
    expect(versionNote(r.notes)).toBe(false);
    expect(check(setup('IN-LAPORTE-COUNTY'), '2027-01-08').amount).toBe('29.70'); // 1.65%
    expect(check(setup('IN-MIAMI-COUNTY'), '2027-01-08').amount).toBe('43.20'); // 2.40%
    expect(check(setup('IN-MONROE-COUNTY'), '2027-01-08').amount).toBe('39.69'); // 2.205%
    expect(describeLocalTax(tipp, d('2027-01-15'))).toBe('1.38% of wages after the state exemptions (built-in rate for people who live there)');
  });

  it('an unchanged county keeps its rate in 2027 with no note; 2028 says the 2027 rate was used', () => {
    const marion = setup('IN-MARION-COUNTY');
    const r = check(marion, '2027-06-04');
    expect(r.amount).toBe('36.36'); // 2.02%
    expect(versionNote(r.notes)).toBe(false);
    expect(check(setup('IN-BOONE-COUNTY'), '2027-02-05').amount).toBe('30.78'); // 1.71%
    expect(check(marion, '2028-01-07').notes.join(' ')).toMatch(/Marion County local tax rates for 2028 are not in this version; the 2027 rate was used/);
  });
});

describe('New York City and Yonkers in 2027 (NYS-50-T-NYC and NYS-50-T-Y, 1/27)', () => {
  it('New York City: the same schedule, with no note', () => {
    const nyc = setup('NY-NEW-YORK-CITY');
    const w4 = { stateW4: { filingStatus: 'single' as const } };
    const r27 = check(nyc, '2027-03-05', w4);
    expect(r27.amount).toBe(check(nyc, '2026-03-06', w4).amount);
    expect(r27.method).toBe('formula');
    expect(versionNote(r27.notes)).toBe(false);
  });

  it('Yonkers: nonresidents 0.50% and residents 16.75% of the state tax, with no note', () => {
    const non = check(setup('NY-YONKERS', false), '2027-03-05');
    expect(non.amount).toBe('9.00'); // $1,800 x 0.50%
    expect(versionNote(non.notes)).toBe(false);
    const res = check(setup('NY-YONKERS'), '2027-03-05', { stateTaxPerPeriod: '80.00' });
    expect(res.amount).toBe('13.40');
    expect(versionNote(res.notes)).toBe(false);
  });
});

describe('states not yet checked for 2027', () => {
  it('keep the 2026 rate with the note', () => {
    expect(localRatesThroughYear('OH')).toBe(2026);
    expect(localRatesThroughYear('IN')).toBe(2027);
    expect(localRatesThroughYear('ny')).toBe(2027);
    const r = check(setup('PA-PHILADELPHIA'), '2027-02-05');
    expect(r.notes.join(' ')).toMatch(/Philadelphia local tax rates for 2027 are not in this version; the 2026 rate was used/);
  });
});
