/**
 * State income tax withholding — a YEAR-KEYED engine (2025 and 2026 tables; 2027 for AZ, CA, CO,
 * IL, IN, KY, MI, NC, NY, PA, UT and VA, read from each state's own 2027 publication on
 * 2026-12-20. GA, MS, NJ and OH had published none by then, and MA only a draft: they use their
 * 2026 figures in 2027, with the note below, until theirs are entered).
 *
 * Every state is one of:
 *   - 'none'      no state income tax on wages (AK, FL, NV, NH, SD, TN, TX, WA, WY);
 *   - 'formula'   the state's own withholding formula for the year — annualize the check's state
 *                 wages, subtract the state W-4 allowances / standard deduction the formula uses,
 *                 apply the state's rate or brackets, de-annualize, add the employee's extra
 *                 withholding. Modelled: AZ, CA, CO, GA, IL, IN, KY, MA, MI, MS, NC, NJ, NY, OH,
 *                 PA, UT, VA;
 *   - 'employee'  every other state: NOT calculated by the app. The employee record carries a
 *                 user-entered percent of state wages or a fixed amount per check; without one the
 *                 paycheck gets no state withholding and a plain note says so — never a guess.
 *
 * A pay date in a year without its own table uses the nearest year's table AND reports it in
 * `notes` (e.g. a 2028 paycheck: "2028 state tables are not in this version; 2027 figures used").
 * Some states change their figures part-way through a year (MID_YEAR_CHANGES: Georgia, Ohio,
 * Utah, Virginia); the caller's pay date (or pay period start, for Utah) picks the right ones.
 * Local taxes (PA EIT/LST, NYC/Yonkers, Ohio municipal, Indiana county, Michigan city) are not
 * part of this module: they are set up per employee and calculated by localPayrollTax.ts; the
 * result's notes remind the user of them for those states.
 *
 * Sources (each state's employer withholding guide for the year): AZ Form A-4; CA EDD DE 44
 * (Method B, exact calculation); CO DR 1098 / DR 0004; GA Employer's Tax Guide + HB 111 (2025);
 * IL-700-T; IN Departmental Notice 1 + HEA 1001 (2023) rate schedule; KY Form 42A003 + HB 1
 * (2025); MA Circular M; MI Form 446; MS Pub 89-700; NC-30 + S.L. 2023-134 rate schedule;
 * NJ-WT rate tables; NYS-50-T-NYS; OH Employer Withholding tables + HB 96 (2025); PA Rev-415;
 * UT Pub 14; VA Employer Withholding Instructions. Verify against the current guide before
 * filing; this module is data — updating a year means editing that year's entry.
 *
 * Checked against the state's own published guide on 2026-12-20 (URL beside each entry below):
 * CA 2025-2027, CO 2026, GA 2025-2026, IL 2025, KY 2025, MI 2025, NY 2026, OH from October 2025,
 * UT 2025-2026, VA 2025-2026; and AZ, CO, IL, IN, KY, MI, NC, NY, PA, UT, VA 2027 (Utah only for
 * pay periods beginning before June 1, 2027: NOT_YET_PUBLISHED). Still unconfirmed: see
 * UNCONFIRMED_TABLES.
 */
import Decimal from 'decimal.js';
import { Money, formatCurrency, toAmountString, type MoneyInput } from '@/lib/money';

// ---------------------------------------------------------------------------
// Employee state W-4 (employees.w4.stateW4)
// ---------------------------------------------------------------------------

export type StateFilingStatus = 'single' | 'married' | 'married_separate' | 'head_of_household';

/**
 * Federal W-4 Step 1(c) filing status, as payrollTax.ts keeps it: 'single' also covers married
 * filing separately, 'married' also covers qualifying surviving spouse.
 */
export type FederalFilingStatus = 'single' | 'married' | 'head_of_household';

export const STATE_FILING_STATUS_LABELS: Record<StateFilingStatus, string> = {
  single: 'Single',
  married: 'Married (filing jointly)',
  married_separate: 'Married filing separately / married, withhold at single rate',
  head_of_household: 'Head of household',
};

/**
 * The employee's state withholding certificate. Which fields matter depends on the state
 * (see STATE_W4_FIELDS); unused fields are ignored.
 */
export interface StateW4 {
  filingStatus?: StateFilingStatus | null;
  /** Allowances / exemptions claimed (IL-W-4 line 1, NC-4, MI-W4, M-4, VA-4, IT-2104, NJ-W4, DE 4, WH-4, IT 4, 42A804, G-4). */
  allowances?: number | null;
  /** Additional allowances (IL-W-4 line 2, CA DE 4 estimated deduction allowances, G-4 additional allowances). */
  additionalAllowances?: number | null;
  /** Dependents (IN WH-4, GA G-4, MS 89-350). */
  dependents?: number | null;
  /** Extra withholding per paycheck. */
  extraWithholding?: string | number | null;
  /** Exempt from state income tax withholding. */
  exempt?: boolean | null;
  /** Arizona A-4 elected percent of gross wages (0.5, 1, 1.5, 2, 2.5, 3, 3.5). */
  rate?: string | number | null;
  /** Colorado DR 0004 line 2 annual withholding allowance. */
  annualAllowance?: string | number | null;
  /** Colorado 2027 DR 0004 line 3 annual tax credit allowance (from 2027 on). */
  taxCreditAllowance?: string | number | null;
  /** New Jersey NJ-W4 rate table letter (A or B). */
  njTable?: 'A' | 'B' | null;
  /** States the app does not calculate: percent of state wages per check (e.g. 4.5). */
  fallbackPercent?: string | number | null;
  /** States the app does not calculate: fixed amount per check. */
  fallbackAmount?: string | number | null;
}

/** Which state W-4 inputs each modelled state uses (drives the employee form). */
export const STATE_W4_FIELDS: Record<string, Array<keyof StateW4>> = {
  AZ: ['rate'],
  CA: ['filingStatus', 'allowances', 'additionalAllowances'],
  CO: ['annualAllowance', 'taxCreditAllowance'],
  GA: ['filingStatus', 'dependents', 'additionalAllowances'],
  IL: ['allowances', 'additionalAllowances'],
  IN: ['allowances', 'dependents'],
  KY: [],
  MA: ['filingStatus', 'allowances'],
  MI: ['allowances'],
  MS: ['filingStatus', 'dependents'],
  NC: ['filingStatus', 'allowances'],
  NJ: ['njTable', 'allowances'],
  NY: ['filingStatus', 'allowances'],
  OH: ['allowances'],
  PA: [],
  UT: ['filingStatus'],
  VA: ['allowances'],
};

// ---------------------------------------------------------------------------
// State list
// ---------------------------------------------------------------------------

export type StateWithholdingModel = 'none' | 'formula' | 'employee';

export interface StateInfo {
  code: string;
  name: string;
  model: StateWithholdingModel;
  /** Plain-language description of how the app handles this state. */
  rateLabel: string;
  /** Local income taxes the app does not calculate (shown as a note). */
  localNote?: string;
}

const NONE = 'No state income tax on wages';
const EMPLOYEE = 'Not calculated - enter a percent or amount on the employee';

export const STATES: StateInfo[] = [
  { code: 'AK', name: 'Alaska', model: 'none', rateLabel: NONE },
  { code: 'AL', name: 'Alabama', model: 'employee', rateLabel: EMPLOYEE, localNote: 'Some Alabama cities and counties levy occupational tax: add it on the employee (City / county income tax).' },
  { code: 'AR', name: 'Arkansas', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'AZ', name: 'Arizona', model: 'formula', rateLabel: 'Employee-elected percent of gross wages (Form A-4; 2.0% when no A-4)' },
  { code: 'CA', name: 'California', model: 'formula', rateLabel: 'EDD DE 44 exact calculation (brackets, allowances)' },
  { code: 'CO', name: 'Colorado', model: 'formula', rateLabel: 'DR 1098 worksheet after the DR 0004 allowance (flat 4.4% through 2026, graduated rates from 2027)', localNote: 'Denver and other Colorado occupational privilege taxes are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'CT', name: 'Connecticut', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'DC', name: 'District of Columbia', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'DE', name: 'Delaware', model: 'employee', rateLabel: EMPLOYEE, localNote: 'Wilmington city wage tax is not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'FL', name: 'Florida', model: 'none', rateLabel: NONE },
  { code: 'GA', name: 'Georgia', model: 'formula', rateLabel: 'Flat rate after standard deduction and dependents (G-4)' },
  { code: 'HI', name: 'Hawaii', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'IA', name: 'Iowa', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'ID', name: 'Idaho', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'IL', name: 'Illinois', model: 'formula', rateLabel: 'Flat 4.95% after IL-W-4 allowances' },
  { code: 'IN', name: 'Indiana', model: 'formula', rateLabel: 'Flat state rate after WH-4 exemptions', localNote: 'Indiana county tax is not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'KS', name: 'Kansas', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'KY', name: 'Kentucky', model: 'formula', rateLabel: 'Flat rate after the standard deduction', localNote: 'Kentucky city / county occupational taxes are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'LA', name: 'Louisiana', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'MA', name: 'Massachusetts', model: 'formula', rateLabel: 'Circular M: 5% after exemptions and FICA, plus 4% surtax on very high wages' },
  { code: 'MD', name: 'Maryland', model: 'employee', rateLabel: EMPLOYEE, localNote: 'Maryland county tax is part of state withholding there.' },
  { code: 'ME', name: 'Maine', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'MI', name: 'Michigan', model: 'formula', rateLabel: 'Flat 4.25% after MI-W4 exemptions', localNote: 'Michigan city income taxes (Detroit and others) are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'MN', name: 'Minnesota', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'MO', name: 'Missouri', model: 'employee', rateLabel: EMPLOYEE, localNote: 'Kansas City and St. Louis earnings taxes are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'MS', name: 'Mississippi', model: 'formula', rateLabel: 'Flat rate above $10,000 after exemptions and standard deduction' },
  { code: 'MT', name: 'Montana', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'NC', name: 'North Carolina', model: 'formula', rateLabel: 'Flat rate after standard deduction and NC-4 allowances' },
  { code: 'ND', name: 'North Dakota', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'NE', name: 'Nebraska', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'NH', name: 'New Hampshire', model: 'none', rateLabel: NONE },
  { code: 'NJ', name: 'New Jersey', model: 'formula', rateLabel: 'NJ-WT rate table A or B after allowances' },
  { code: 'NM', name: 'New Mexico', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'NV', name: 'Nevada', model: 'none', rateLabel: NONE },
  { code: 'NY', name: 'New York', model: 'formula', rateLabel: 'NYS-50-T-NYS exact calculation after the deduction and IT-2104 allowances', localNote: 'New York City and Yonkers taxes are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'OH', name: 'Ohio', model: 'formula', rateLabel: 'Ohio withholding formula after IT 4 exemptions', localNote: 'Ohio municipal and school district taxes are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'OK', name: 'Oklahoma', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'OR', name: 'Oregon', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'PA', name: 'Pennsylvania', model: 'formula', rateLabel: 'Flat 3.07% (no allowances)', localNote: 'Pennsylvania local earned income tax (EIT) and local services tax (LST) are not calculated unless you add them on the employee (City / county income tax).' },
  { code: 'RI', name: 'Rhode Island', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'SC', name: 'South Carolina', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'SD', name: 'South Dakota', model: 'none', rateLabel: NONE },
  { code: 'TN', name: 'Tennessee', model: 'none', rateLabel: NONE },
  { code: 'TX', name: 'Texas', model: 'none', rateLabel: NONE },
  { code: 'UT', name: 'Utah', model: 'formula', rateLabel: 'Flat rate less the phased-out withholding allowance (Pub 14)' },
  { code: 'VA', name: 'Virginia', model: 'formula', rateLabel: 'Virginia brackets after the standard deduction and VA-4 exemptions' },
  { code: 'VT', name: 'Vermont', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'WA', name: 'Washington', model: 'none', rateLabel: NONE },
  { code: 'WI', name: 'Wisconsin', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'WV', name: 'West Virginia', model: 'employee', rateLabel: EMPLOYEE },
  { code: 'WY', name: 'Wyoming', model: 'none', rateLabel: NONE },
];

const STATE_MAP = new Map<string, StateInfo>(STATES.map((s) => [s.code, s]));
export const SUPPORTED_STATE_CODES: string[] = STATES.map((s) => s.code);

export function stateInfo(code: string | null | undefined): StateInfo | null {
  return code ? STATE_MAP.get(code.trim().toUpperCase()) ?? null : null;
}

/**
 * Which wage basis a state taxes for withholding, W-2 Box 16 and W-3 state wages:
 *  - 'fica': gross less Section 125 (includes 401(k)/403(b)/457(b)/SIMPLE deferrals — Pennsylvania).
 *  - 'income_tax': federal W-2 Box 1 basis (gross less retirement deferrals and Section 125).
 */
export function stateIncomeTaxWageBasis(code: string | null | undefined): 'fica' | 'income_tax' {
  return code?.trim().toUpperCase() === 'PA' ? 'fica' : 'income_tax';
}

// ---------------------------------------------------------------------------
// Year tables
// ---------------------------------------------------------------------------

/** Marginal brackets: [upper edge (null = no limit), rate]. */
type Brackets = Array<[number | null, string]>;

/** Tax on `income` under marginal brackets. */
export function bracketTax(income: Decimal, brackets: Brackets): Decimal {
  let tax = new Decimal(0);
  let lower = new Decimal(0);
  for (const [edge, rate] of brackets) {
    if (income.lte(lower)) break;
    const top = edge === null ? income : Decimal.min(income, edge);
    tax = tax.plus(top.minus(lower).times(rate));
    if (edge === null) break;
    lower = new Decimal(edge);
  }
  return tax;
}

interface CalcCtx {
  /** Annualized state wages. */
  annual: Decimal;
  /** Pay periods in the year (Utah's per-period schedules). */
  periods: number;
  /** Annualized employee Social Security + Medicare (Massachusetts deduction). */
  annualFica: Decimal;
  w4: StateW4;
  status: StateFilingStatus;
  allowances: number;
  additional: number;
  dependents: number;
  /** Filing status on the federal W-4 (Colorado's allowance when DR 0004 Line 2 is blank); null when not given. */
  federalStatus: FederalFilingStatus | null;
}

type AnnualTaxFn = (c: CalcCtx) => Decimal;

const pos = (d: Decimal) => (d.isNegative() ? new Decimal(0) : d);

/** Flat rate after a fixed annual deduction. */
const flat = (rate: string, deduction: (c: CalcCtx) => number | Decimal = () => 0): AnnualTaxFn => (c) =>
  pos(c.annual.minus(deduction(c))).times(rate);

// ---- California (EDD Method B, exact calculation; annual payroll period figures) ----
const CA_RATES = ['0.011', '0.022', '0.044', '0.066', '0.088', '0.1023', '0.1133', '0.1243', '0.1353', '0.1463'];
const caBrackets = (edges: number[]): Brackets => CA_RATES.map((r, i) => [i < edges.length ? edges[i] : null, r]);
interface CaYear {
  single: Brackets;
  married: Brackets;
  head_of_household: Brackets;
  /** Table 3 standard deduction: single / married with 0-1 allowances, and married 2+ / head of household. */
  stdLow: number;
  stdHigh: number;
  /** Table 4 exemption allowance credit, per regular allowance. */
  exemptionCredit: string;
  /** Table 1 low income exemption, same two columns as the standard deduction. */
  lowIncomeLow: number;
  lowIncomeHigh: number;
}
// https://edd.ca.gov/siteassets/files/pdf_pub_ctr/25methb.pdf (2025 Method B, fetched 2026-12-20).
const CA_2025: CaYear = {
  single: caBrackets([10756, 25499, 40245, 55866, 70606, 360659, 432787, 721314, 1000000]),
  married: caBrackets([21512, 50998, 80490, 111732, 141212, 721318, 865574, 1000000, 1442628]),
  head_of_household: caBrackets([21527, 51000, 65744, 81364, 96107, 490493, 588593, 980987, 1000000]),
  stdLow: 5540,
  stdHigh: 11080,
  exemptionCredit: '163.90',
  lowIncomeLow: 18368,
  lowIncomeHigh: 36736,
};
// https://edd.ca.gov/siteassets/files/pdf_pub_ctr/26methb.pdf (2026 Method B, fetched 2026-12-20).
const CA_2026: CaYear = {
  single: caBrackets([11079, 26264, 41452, 57542, 72724, 371479, 445771, 742953, 1000000]),
  married: caBrackets([22158, 52528, 82904, 115084, 145448, 742958, 891542, 1000000, 1485906]),
  head_of_household: caBrackets([22173, 52530, 67716, 83805, 98990, 505208, 606251, 1000000, 1010417]),
  stdLow: 5706,
  stdHigh: 11412,
  exemptionCredit: '168.30',
  lowIncomeLow: 18896,
  lowIncomeHigh: 37791,
};
// https://edd.ca.gov/siteassets/files/pdf_pub_ctr/27methb.pdf (2027 Method B, fetched 2026-12-20).
const CA_2027: CaYear = {
  single: caBrackets([11456, 27157, 42861, 59498, 75197, 384109, 460927, 768213, 1000000]),
  married: caBrackets([22912, 54314, 85722, 118996, 150394, 768218, 921854, 1000000, 1536426]),
  head_of_household: caBrackets([22927, 54316, 70018, 86654, 102356, 522385, 626864, 1000000, 1034000]),
  stdLow: 5900,
  stdHigh: 11800,
  exemptionCredit: '173.80',
  lowIncomeLow: 19528,
  lowIncomeHigh: 39056,
};
const caTax = (t: CaYear): AnnualTaxFn => (c) => {
  const married = c.status === 'married';
  const high = c.status === 'head_of_household' || (married && c.allowances >= 2);
  // Step 1: wages at or under the low income exemption have nothing withheld. Compared on the
  // annual figures, as EDD's own annual-period example (Example F) does.
  if (c.annual.lte(high ? t.lowIncomeHigh : t.lowIncomeLow)) return new Decimal(0);
  const std = high ? t.stdHigh : t.stdLow;
  const taxable = pos(c.annual.minus(std).minus(c.additional * 1000));
  const brackets = c.status === 'head_of_household' ? t.head_of_household : married ? t.married : t.single;
  return pos(bracketTax(taxable, brackets).minus(new Decimal(t.exemptionCredit).times(c.allowances)));
};

// ---- New York (NYS-50-T-NYS) ----
// 2025, as first entered: the income tax brackets after the deduction and $1,000 per allowance.
// Not the published withholding method (see UNCONFIRMED_TABLES).
const NY_SINGLE_EDGES = [8500, 11700, 13900, 80650, 215400, 1077550, 5000000, 25000000];
const NY_MARRIED_EDGES = [17150, 23600, 27900, 161550, 323200, 2155350, 5000000, 25000000];
const nyTax = (rates: string[]): AnnualTaxFn => (c) => {
  const married = c.status === 'married';
  const edges = married ? NY_MARRIED_EDGES : NY_SINGLE_EDGES;
  const brackets: Brackets = rates.map((r, i) => [i < edges.length ? edges[i] : null, r]);
  const taxable = pos(c.annual.minus(married ? 7950 : 7400).minus(c.allowances * 1000));
  return bracketTax(taxable, brackets);
};
const NY_RATES_2025 = ['0.04', '0.045', '0.0525', '0.055', '0.06', '0.0685', '0.0965', '0.103', '0.109'];

/** A Method II line: [at least (column 1, which is also column 3), column 4 rate, column 5 amount]. */
type NyLine = [number, string, string];
interface NyStatusTable {
  /** Table B deduction allowance for the payroll period. */
  deduction: string;
  /** Net wages from which the line says "Use Method III". */
  top: number;
  lines: NyLine[];
}
interface NyPeriodTable {
  /** Table C value of one exemption for the payroll period. */
  exemption: string;
  /** IT-2104 "Single or Head of household" and "Married, but withhold at higher single rate". */
  single: NyStatusTable;
  married: NyStatusTable;
}
/** Payroll periods with their own Method II table, in the order a converted period looks for one. */
const NY_PERIODS = [12, 26, 52, 24, 260, 1];
/**
 * New York Method II (exact calculation): net wages = wages less the Table B deduction and the
 * Table C exemptions for the payroll period, then that period's own table. Net wages on the
 * "Use Method III" line are taxed at the top rate for their annualized amount. A pay frequency
 * without a table is converted as the guide's "Conversion of tables" page says (quarterly = 3 ×
 * monthly, 28-day = 2 × biweekly, otherwise the annual schedule): withhold for that period, then
 * scale back by the same factor.
 */
const nyMethodII = (t: Record<number, NyPeriodTable>): AnnualTaxFn => (c) => {
  const period = NY_PERIODS.includes(c.periods) ? c.periods : NY_PERIODS.find((p) => p % c.periods === 0 || c.periods % p === 0)!;
  const table = t[period];
  const s = c.status === 'married' ? table.married : table.single;
  const net = c.annual.dividedBy(period).minus(s.deduction).minus(new Decimal(table.exemption).times(c.allowances));
  if (net.lte(0)) return new Decimal(0);
  let tax: Decimal;
  if (net.gte(s.top)) {
    // Method III: annualized net wages times one rate, back to the payroll period.
    const annualized = net.times(period);
    const rate = annualized.lt(5000000) ? '0.1045' : annualized.lt(25000000) ? '0.1110' : '0.1170';
    tax = annualized.times(rate).dividedBy(period);
  } else {
    const [from, rate, add] = [...s.lines].reverse().find(([at]) => net.gte(at))!;
    tax = net.minus(from).times(rate).plus(add);
  }
  // The amount to withhold for the table's payroll period, in cents, as a year's worth.
  return Money.round2(tax).times(period);
};
// NYS-50-T-NYS (1/26), effective January 1 - December 31, 2026: Tables B and C (page 14),
// Method II Tables II-A to II-E and the annual tax rate schedule (pages 17 and 19), Method III
// (page 22). https://www.tax.ny.gov/pdf/publications/withholding/nys50_t_nys.pdf (fetched 2026-12-20).
const NY_2026: Record<number, NyPeriodTable> = {
  // Table II-E daily
  260: {
    exemption: '3.85',
    single: { deduction: '28.45', top: 4144, lines: [[0, '0.0390', '0'], [33, '0.0440', '1.28'], [45, '0.0515', '1.82'], [53, '0.0540', '2.25'], [310, '0.0590', '16.12'], [372, '0.0703', '19.78'], [414, '0.0753', '22.72'], [606, '0.0640', '37.20'], [828, '0.1144', '51.42'], [1021, '0.0735', '73.43']] },
    married: { deduction: '30.60', top: 8290, lines: [[0, '0.0390', '0'], [33, '0.0440', '1.28'], [45, '0.0515', '1.82'], [53, '0.0540', '2.25'], [310, '0.0590', '16.12'], [372, '0.0657', '19.78'], [414, '0.0707', '22.52'], [606, '0.0801', '36.11'], [814, '0.0640', '52.72'], [1243, '0.1349', '80.21'], [1435, '0.0735', '106.15'], [4144, '0.0765', '305.27']] },
  },
  // Table II-A weekly
  52: {
    exemption: '19.25',
    single: { deduction: '142.30', top: 20722, lines: [[0, '0.0390', '0'], [163, '0.0440', '6.38'], [225, '0.0515', '9.08'], [267, '0.0540', '11.27'], [1551, '0.0590', '80.58'], [1862, '0.0703', '98.90'], [2070, '0.0753', '113.58'], [3032, '0.0640', '186.02'], [4142, '0.1144', '257.10'], [5104, '0.0735', '367.13']] },
    married: { deduction: '152.90', top: 41449, lines: [[0, '0.0390', '0'], [163, '0.0440', '6.38'], [225, '0.0515', '9.08'], [267, '0.0540', '11.27'], [1551, '0.0590', '80.58'], [1862, '0.0657', '98.90'], [2070, '0.0707', '112.60'], [3032, '0.0801', '180.54'], [4068, '0.0640', '263.62'], [6215, '0.1349', '401.04'], [7177, '0.0735', '530.77'], [20722, '0.0765', '1526.33']] },
  },
  // Table II-B biweekly
  26: {
    exemption: '38.50',
    single: { deduction: '284.60', top: 41444, lines: [[0, '0.0390', '0'], [327, '0.0440', '12.77'], [450, '0.0515', '18.15'], [535, '0.0540', '22.54'], [3102, '0.0590', '161.15'], [3723, '0.0703', '197.81'], [4140, '0.0753', '227.15'], [6063, '0.0640', '372.04'], [8285, '0.1144', '514.19'], [10208, '0.0735', '734.27']] },
    married: { deduction: '305.80', top: 82898, lines: [[0, '0.0390', '0'], [327, '0.0440', '12.77'], [450, '0.0515', '18.15'], [535, '0.0540', '22.54'], [3102, '0.0590', '161.15'], [3723, '0.0657', '197.81'], [4140, '0.0707', '225.19'], [6063, '0.0801', '361.08'], [8137, '0.0640', '527.23'], [12431, '0.1349', '802.08'], [14354, '0.0735', '1061.54'], [41444, '0.0765', '3052.65']] },
  },
  // Table II-C semimonthly
  24: {
    exemption: '41.65',
    single: { deduction: '308.35', top: 44898, lines: [[0, '0.0390', '0'], [354, '0.0440', '13.83'], [488, '0.0515', '19.67'], [579, '0.0540', '24.42'], [3360, '0.0590', '174.58'], [4033, '0.0703', '214.29'], [4485, '0.0753', '246.08'], [6569, '0.0640', '403.04'], [8975, '0.1144', '557.04'], [11058, '0.0735', '795.46']] },
    married: { deduction: '331.25', top: 89806, lines: [[0, '0.0390', '0'], [354, '0.0440', '13.83'], [488, '0.0515', '19.67'], [579, '0.0540', '24.42'], [3360, '0.0590', '174.58'], [4033, '0.0657', '214.29'], [4485, '0.0707', '243.96'], [6569, '0.0801', '391.17'], [8815, '0.0640', '571.17'], [13467, '0.1349', '868.92'], [15550, '0.0735', '1150.00'], [44898, '0.0765', '3307.04']] },
  },
  // Table II-D monthly
  12: {
    exemption: '83.30',
    single: { deduction: '616.70', top: 89796, lines: [[0, '0.0390', '0'], [708, '0.0440', '27.67'], [975, '0.0515', '39.33'], [1158, '0.0540', '48.83'], [6721, '0.0590', '349.17'], [8067, '0.0703', '428.58'], [8971, '0.0753', '492.17'], [13138, '0.0640', '806.08'], [17950, '0.1144', '1114.08'], [22117, '0.0735', '1590.92']] },
    married: { deduction: '662.50', top: 179613, lines: [[0, '0.0390', '0'], [708, '0.0440', '27.67'], [975, '0.0515', '39.33'], [1158, '0.0540', '48.83'], [6721, '0.0590', '349.17'], [8067, '0.0657', '428.58'], [8971, '0.0707', '487.92'], [13138, '0.0801', '782.33'], [17629, '0.0640', '1142.33'], [26933, '0.1349', '1737.83'], [31100, '0.0735', '2300.00'], [89796, '0.0765', '6614.08']] },
  },
  // Annual tax rate schedule
  1: {
    exemption: '1000',
    single: { deduction: '7400', top: 1077550, lines: [[0, '0.0390', '0'], [8500, '0.0440', '332.00'], [11700, '0.0515', '472.00'], [13900, '0.0540', '586.00'], [80650, '0.0590', '4190.00'], [96800, '0.0703', '5143.00'], [107650, '0.0753', '5906.00'], [157650, '0.0640', '9673.00'], [215400, '0.1144', '13369.00'], [265400, '0.0735', '19091.00']] },
    married: { deduction: '7950', top: 2155350, lines: [[0, '0.0390', '0'], [8500, '0.0440', '332.00'], [11700, '0.0515', '472.00'], [13900, '0.0540', '586.00'], [80650, '0.0590', '4190.00'], [96800, '0.0657', '5143.00'], [107650, '0.0707', '5855.00'], [157650, '0.0801', '9388.00'], [211550, '0.0640', '13708.00'], [323200, '0.1349', '20854.00'], [373200, '0.0735', '27600.00'], [1077550, '0.0765', '79369.00']] },
  },
};
// NYS-50-T-NYS (1/27), effective January 1 - December 31, 2027, with the rate schedules revised for
// the rate reductions of Chapter 59 of the Laws of 2025 (Part A): Tables B and C are unchanged from
// 2026, Method 2 Tables 2-A to 2-E and the annual tax rate schedule carry the lower rates, Method 3
// keeps 10.45% / 11.10% / 11.70% from the same $1,077,550 and $2,155,350.
// https://www.tax.ny.gov/forms/publications/wt/nys50-t-nys.htm (fetched 2026-12-20). Every period
// table equals the annual schedule divided by the periods (checked line by line).
const NY_2027: Record<number, NyPeriodTable> = {
  // Table 2-E daily
  260: {
    exemption: '3.85',
    single: { deduction: '28.45', top: 4144, lines: [[0, '0.0380', '0'], [33, '0.0430', '1.24'], [45, '0.0505', '1.77'], [53, '0.0530', '2.20'], [310, '0.0580', '15.80'], [372, '0.0694', '19.41'], [414, '0.0744', '22.30'], [606, '0.0630', '36.60'], [828, '0.1187', '50.60'], [1021, '0.0735', '73.43']] },
    married: { deduction: '30.60', top: 8290, lines: [[0, '0.0380', '0'], [33, '0.0430', '1.24'], [45, '0.0505', '1.77'], [53, '0.0530', '2.20'], [310, '0.0580', '15.80'], [372, '0.0647', '19.41'], [414, '0.0697', '22.11'], [606, '0.0792', '35.50'], [814, '0.0630', '51.91'], [1243, '0.1414', '78.97'], [1435, '0.0735', '106.15'], [4144, '0.0765', '305.27']] },
  },
  // Table 2-A weekly
  52: {
    exemption: '19.25',
    single: { deduction: '142.30', top: 20722, lines: [[0, '0.0380', '0'], [163, '0.0430', '6.21'], [225, '0.0505', '8.87'], [267, '0.0530', '11.00'], [1551, '0.0580', '79.02'], [1862, '0.0694', '97.04'], [2070, '0.0744', '111.52'], [3032, '0.0630', '183.02'], [4142, '0.1187', '252.98'], [5104, '0.0735', '367.13']] },
    married: { deduction: '152.90', top: 41449, lines: [[0, '0.0380', '0'], [163, '0.0430', '6.21'], [225, '0.0505', '8.87'], [267, '0.0530', '11.00'], [1551, '0.0580', '79.02'], [1862, '0.0647', '97.04'], [2070, '0.0697', '110.54'], [3032, '0.0792', '177.52'], [4068, '0.0630', '259.56'], [6215, '0.1414', '394.83'], [7177, '0.0735', '530.75'], [20722, '0.0765', '1526.33']] },
  },
  // Table 2-B biweekly
  26: {
    exemption: '38.50',
    single: { deduction: '284.60', top: 41444, lines: [[0, '0.0380', '0'], [327, '0.0430', '12.42'], [450, '0.0505', '17.73'], [535, '0.0530', '22.00'], [3102, '0.0580', '158.04'], [3723, '0.0694', '194.08'], [4140, '0.0744', '223.04'], [6063, '0.0630', '366.04'], [8285, '0.1187', '505.96'], [10208, '0.0735', '734.27']] },
    married: { deduction: '305.80', top: 82898, lines: [[0, '0.0380', '0'], [327, '0.0430', '12.42'], [450, '0.0505', '17.73'], [535, '0.0530', '22.00'], [3102, '0.0580', '158.04'], [3723, '0.0647', '194.08'], [4140, '0.0697', '221.08'], [6063, '0.0792', '355.04'], [8137, '0.0630', '519.12'], [12431, '0.1414', '789.65'], [14354, '0.0735', '1061.50'], [41444, '0.0765', '3052.65']] },
  },
  // Table 2-C semimonthly
  24: {
    exemption: '41.65',
    single: { deduction: '308.35', top: 44898, lines: [[0, '0.0380', '0'], [354, '0.0430', '13.46'], [488, '0.0505', '19.21'], [579, '0.0530', '23.83'], [3360, '0.0580', '171.21'], [4033, '0.0694', '210.25'], [4485, '0.0744', '241.63'], [6569, '0.0630', '396.54'], [8975, '0.1187', '548.13'], [11058, '0.0735', '795.46']] },
    married: { deduction: '331.25', top: 89806, lines: [[0, '0.0380', '0'], [354, '0.0430', '13.46'], [488, '0.0505', '19.21'], [579, '0.0530', '23.83'], [3360, '0.0580', '171.21'], [4033, '0.0647', '210.25'], [4485, '0.0697', '239.50'], [6569, '0.0792', '384.63'], [8815, '0.0630', '562.38'], [13467, '0.1414', '855.46'], [15550, '0.0735', '1149.96'], [44898, '0.0765', '3307.04']] },
  },
  // Table 2-D monthly
  12: {
    exemption: '83.30',
    single: { deduction: '616.70', top: 89796, lines: [[0, '0.0380', '0'], [708, '0.0430', '26.92'], [975, '0.0505', '38.42'], [1158, '0.0530', '47.67'], [6721, '0.0580', '342.42'], [8067, '0.0694', '420.50'], [8971, '0.0744', '483.25'], [13138, '0.0630', '793.08'], [17950, '0.1187', '1096.25'], [22117, '0.0735', '1590.92']] },
    married: { deduction: '662.50', top: 179613, lines: [[0, '0.0380', '0'], [708, '0.0430', '26.92'], [975, '0.0505', '38.42'], [1158, '0.0530', '47.67'], [6721, '0.0580', '342.42'], [8067, '0.0647', '420.50'], [8971, '0.0697', '479.00'], [13138, '0.0792', '769.25'], [17629, '0.0630', '1124.75'], [26933, '0.1414', '1710.92'], [31100, '0.0735', '2299.92'], [89796, '0.0765', '6614.08']] },
  },
  // Annual tax rate schedule
  1: {
    exemption: '1000',
    single: { deduction: '7400', top: 1077550, lines: [[0, '0.0380', '0'], [8500, '0.0430', '323.00'], [11700, '0.0505', '461.00'], [13900, '0.0530', '572.00'], [80650, '0.0580', '4109.00'], [96800, '0.0694', '5046.00'], [107650, '0.0744', '5799.00'], [157650, '0.0630', '9517.00'], [215400, '0.1187', '13155.00'], [265400, '0.0735', '19091.00']] },
    married: { deduction: '7950', top: 2155350, lines: [[0, '0.0380', '0'], [8500, '0.0430', '323.00'], [11700, '0.0505', '461.00'], [13900, '0.0530', '572.00'], [80650, '0.0580', '4109.00'], [96800, '0.0647', '5046.00'], [107650, '0.0697', '5748.00'], [157650, '0.0792', '9231.00'], [211550, '0.0630', '13497.00'], [323200, '0.1414', '20531.00'], [373200, '0.0735', '27599.00'], [1077550, '0.0765', '79369.00']] },
  },
};

// ---- New Jersey (NJ-WT) ----
const NJ_A: Brackets = [[20000, '0.015'], [35000, '0.02'], [40000, '0.035'], [75000, '0.05525'], [500000, '0.0637'], [1000000, '0.0897'], [null, '0.1075']];
const NJ_B: Brackets = [[20000, '0.015'], [50000, '0.02'], [70000, '0.0245'], [80000, '0.035'], [150000, '0.05525'], [500000, '0.0637'], [1000000, '0.0897'], [null, '0.1075']];
const njTax: AnnualTaxFn = (c) => {
  const table = c.w4.njTable === 'B' || (!c.w4.njTable && c.status === 'married') ? NJ_B : NJ_A;
  return bracketTax(pos(c.annual.minus(c.allowances * 1000)), table);
};

// ---- Virginia ----
// https://www.tax.virginia.gov/sites/default/files/vatax-pdf/employer-withholding-tables.pdf
// (formula for wages paid after April 1, 2024: $8,500) and
// https://www.tax.virginia.gov/sites/default/files/vatax-pdf/employer-withholding-instructions.pdf
// (Rev. 10/26, formula for wages paid after July 1, 2025: $8,750), both fetched 2026-12-20.
const VA_BRACKETS: Brackets = [[3000, '0.02'], [5000, '0.03'], [17000, '0.05'], [null, '0.0575']];
const vaTax = (std: number): AnnualTaxFn => (c) => bracketTax(pos(c.annual.minus(std).minus(c.allowances * 930)), VA_BRACKETS);

// ---- Ohio ----
/** Ohio's 2025 figures before October 2025, as first entered (the income tax brackets); unconfirmed. */
const ohTax = (brackets: Brackets): AnnualTaxFn => (c) => bracketTax(pos(c.annual.minus(c.allowances * 650)), brackets);
/**
 * Ohio's Optional Computer Formula: taxable wage = annual wages − $650 per exemption, then the
 * published three-line formula (its own rates and constants, not the income tax brackets).
 */
const ohFormula = (f: { low: string; mid: string; midPlus: string; top: string; topPlus: string }): AnnualTaxFn => (c) => {
  const tw = pos(c.annual.minus(c.allowances * 650));
  if (tw.lte(26050)) return tw.times(f.low);
  if (tw.lte(100000)) return tw.minus(26050).times(f.mid).plus(f.midPlus);
  return tw.minus(100000).times(f.top).plus(f.topPlus);
};
// https://dam.assets.ohio.gov/image/upload/tax.ohio.gov/employer_withholding/2025%20Withholding%20Tables/WHT_OptionalComputerFormula_2025.pdf
// (Rev. 09/25, effective October 1, 2025; fetched 2026-12-20).
const OH_OCT_2025 = ohFormula({ low: '0.01775', mid: '0.0299', midPlus: '462.39', top: '0.0364', topPlus: '2673.50' });
// https://dam.assets.ohio.gov/image/upload/tax.ohio.gov/employer_withholding/2026%20Withholding%20Tables/WHT_OptionalComputerFormula_2026.pdf
// (Rev. 07/26, effective August 1, 2026; fetched 2026-12-20).
const OH_AUG_2026 = ohFormula({ low: '0.016', mid: '0.0299', midPlus: '416.80', top: '0.034', topPlus: '2627.91' });

// ---- North Carolina (NC-30 Annualized Method) ----
// NC-30 sets the withholding rate to the state income tax rate plus 0.1%:
//   - 2025: 4.25% + 0.1% = 4.35% (S.L. 2023-134)
//   - 2026: 3.99% + 0.1% = 4.09% (S.L. 2023-134)
//   - 2027: 3.49% + 0.1% = 3.59% (S.L. 2026-41; NC-30 Web 12-26 fetched 2026-12-20,
//     https://www.ncdor.gov/income-tax-withholding-tables-and-instructions-employers/open)
// The "Single Person, Married Person, or Surviving Spouse" worksheet takes $12,750,
// the head of household one $19,125; $2,500 per NC-4 allowance; the amount for the payroll period
// is rounded to the nearest whole dollar.
const NC_STD: Record<StateFilingStatus, number> = {
  single: 12750,
  married_separate: 12750,
  married: 12750,
  head_of_household: 19125,
};
const ncTax = (rate: string): AnnualTaxFn => (c) =>
  pos(c.annual.minus(NC_STD[c.status]).minus(c.allowances * 2500))
    .times(rate)
    .dividedBy(c.periods)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .times(c.periods);

// ---- Georgia (Employer's Tax Guide, percentage method, Table E) ----
// Every allowance on the G-4 (line 4 dependents + line 5 Georgia adjustments, totalled on line 7)
// is worth the Table E dependent allowance: the guide's tax tables have one "allowances" column.
// 2025: https://dor.georgia.gov/document/document-document/2025-employers-tax-guide-updated-june-2025/download
// 2026: https://dor.georgia.gov/document/document/2026-employers-tax-guide-updated-september-2026/download
// and the G-4 (Rev. 06/03/26) https://dor.georgia.gov/document/form/tsdemployeeswithholdingallowancecertificateg-4pdf/download
// (all fetched 2026-12-20).
const GA_STD_2024: Record<StateFilingStatus, number> = { single: 12000, married_separate: 12000, married: 24000, head_of_household: 12000 };
const GA_STD_2026: Record<StateFilingStatus, number> = { single: 15000, married_separate: 15000, married: 30000, head_of_household: 15000 };
const gaTax = (rate: string, std: Record<StateFilingStatus, number>, perAllowance: number): AnnualTaxFn => (c) =>
  pos(c.annual.minus(std[c.status]).minus((c.dependents + c.additional) * perAllowance)).times(rate);

// ---- Massachusetts (Circular M) ----
const maTax = (surtaxThreshold: number): AnnualTaxFn => (c) => {
  const exemptions = c.allowances > 0 ? 4400 + 1000 * (c.allowances - 1) : 0;
  const hoh = c.status === 'head_of_household' ? 2400 : 0;
  const fica = Decimal.min(c.annualFica, 2000);
  const taxable = pos(c.annual.minus(exemptions).minus(hoh).minus(fica));
  const surtax = pos(taxable.minus(surtaxThreshold)).times('0.04');
  return taxable.times('0.05').plus(surtax);
};

// ---- Mississippi ----
const MS_EXEMPT: Record<StateFilingStatus, number> = { single: 6000, married_separate: 6000, married: 12000, head_of_household: 9500 };
const MS_STD: Record<StateFilingStatus, number> = { single: 2300, married_separate: 2300, married: 4600, head_of_household: 3400 };
const msTax = (rate: string): AnnualTaxFn => (c) =>
  bracketTax(pos(c.annual.minus(MS_EXEMPT[c.status]).minus(MS_STD[c.status]).minus(c.dependents * 1500)), [[10000, '0'], [null, rate]]);

// ---- Utah (Pub 14, Schedule 7: annual payroll period) ----
// Pub 14 has Single and Married schedules only; its tables say head-of-household filers use the
// Single column, and the federal W-4 puts married filing separately with Single.
interface UtRevision { rate: string; allowSingle: number; allowMarried: number; phaseSingle: number; phaseMarried: number }
const utTax = (r: UtRevision): AnnualTaxFn => (c) => {
  const married = c.status === 'married';
  // Each pay period's schedule (1 to 8) uses the annual base allowance and wage amount divided
  // by the pay periods and rounded to whole dollars: that reproduces every schedule in Rev. 4/24,
  // 4/25 and 4/26 (daily = 260). So the check is figured on its own schedule, then annualized.
  const perPeriod = (annual: number) => new Decimal(annual).dividedBy(c.periods).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const wages = c.annual.dividedBy(c.periods);
  const gross = wages.times(r.rate);
  const phase = perPeriod(married ? r.phaseMarried : r.phaseSingle);
  const reduced = pos(perPeriod(married ? r.allowMarried : r.allowSingle).minus(pos(wages.minus(phase)).times('0.013')));
  return pos(gross.minus(reduced)).times(c.periods);
};
// Rev. 4/24, pay periods beginning on or after June 1, 2024:
// https://files.tax.utah.gov/tax/forms/2024/pub-14.pdf (fetched 2026-12-20).
const UT_REV_2024 = utTax({ rate: '0.0455', allowSingle: 440, allowMarried: 880, phaseSingle: 8826, phaseMarried: 17652 });
// Rev. 4/25, pay periods beginning on or after June 1, 2025:
// https://files.tax.utah.gov/tax/forms/2025/pub-14.pdf (fetched 2026-12-20).
const UT_REV_2025 = utTax({ rate: '0.045', allowSingle: 450, allowMarried: 900, phaseSingle: 9107, phaseMarried: 18213 });
// Rev. 4/26, pay periods beginning on or after June 1, 2026:
// https://files.tax.utah.gov/tax/forms/pubs/pub-14.pdf (fetched 2026-12-20).
const UT_REV_2026 = utTax({ rate: '0.0445', allowSingle: 485, allowMarried: 970, phaseSingle: 9348, phaseMarried: 18696 });

// ---- Colorado (DR 1098, Colorado Withholding Worksheet for Employers) ----
// When DR 0004 Line 2 is blank (or there is no DR 0004), the worksheet subtracts an amount by the
// filing status on the federal W-4, Step 1(c):
// 2026: DR 1098 (10/21/25), line 2a, "$11,000 if married filing jointly or qualifying surviving
// spouse; or $5,500 otherwise",
// https://tax.colorado.gov/sites/default/files/documents/DR_1098_Colorado_Withholding_Worksheet_for_Employees.pdf
// 2027: DR 1098 (11/17/26), line 1d: $11,000 married filing jointly or qualifying surviving spouse,
// $5,500 single or married filing separately, $8,500 head of household,
// https://tax.colorado.gov/sites/default/files/2026-11/DR_1098_2027.pdf (both fetched 2026-12-20).
// 2025 is not entered: without the 2025 worksheet nothing is subtracted, with a note.
const CO_W4_ALLOWANCE: Record<number, Record<FederalFilingStatus, number>> = {
  2026: { single: 5500, married: 11000, head_of_household: 5500 },
  2027: { single: 5500, married: 11000, head_of_household: 8500 },
};
/** DR 0004 Line 2 when the employee filled it in (zero counts), else the worksheet's W-4 amount. */
const coAllowance = (c: CalcCtx, year: number): number => {
  const own = c.w4.annualAllowance;
  if (own != null && own !== '') return Number(own) || 0;
  return c.federalStatus ? CO_W4_ALLOWANCE[year]?.[c.federalStatus] ?? 0 : 0;
};
const coFlat = (year: number): AnnualTaxFn => flat('0.044', (c) => coAllowance(c, year));
/**
 * 2027 Withholding Table (DR 1098 (11/17/26) page 2): [taxable wages at least (Column B), lower
 * bracket withholding (Column D), marginal rate (Column E)]. Step 2 subtracts the row above's "not
 * more than" amount, as the department's own DR 1098 Withholding Calculator (November 2026
 * revision for 2027) does: https://tax.colorado.gov/sites/default/files/2026-11/DR_1098_Withholding_Calculator_Nov_2026_Revision_for_2027.xlsx
 */
const CO_2027_ROWS: Array<[number, number, string]> = [
  [0, 0, '0.037'], [25001, 925, '0.042'], [100001, 4075, '0.044'], [500001, 21675, '0.074'], [750001, 40175, '0.079'], [1000001, 59925, '0.084'],
];
const CO_2027: AnnualTaxFn = (c) => {
  // Step 1: adjusted annual wages.
  const wages = pos(c.annual.minus(coAllowance(c, 2027)));
  // Step 2: tentative withholding from the row for those wages.
  const [from, lower, rate] = [...CO_2027_ROWS].reverse().find(([at]) => wages.gte(at))!;
  const tentative = wages.minus(from === 0 ? 0 : from - 1).times(rate).plus(lower);
  // Step 3a-3b: less the 2027 DR 0004 Line 3 tax credit allowance (a yearly amount).
  const credit = c.w4.taxCreditAllowance;
  return pos(tentative.minus(credit != null && credit !== '' ? Money.of(credit) : 0));
};

// ---- Arizona (A-4) ----
const AZ_RATES = ['0', '0.5', '1', '1.5', '2', '2.5', '3', '3.5'];
const azTax: AnnualTaxFn = (c) => {
  const pct = c.w4.rate != null && c.w4.rate !== '' ? String(Number(c.w4.rate)) : '2';
  if (!AZ_RATES.includes(pct)) throw new Error(`Arizona withholding must be one of ${AZ_RATES.join(', ')} percent.`);
  return c.annual.times(pct).dividedBy(100);
};

/**
 * Per state, per year: the annual-tax function. A year missing from a state's entry uses the
 * nearest year (with a note). Only modelled states appear here. Where a state changed its figures
 * part-way through the year, this is the later set; MID_YEAR_CHANGES holds the earlier one.
 */
const TABLES: Record<string, Record<number, AnnualTaxFn>> = {
  // The A-4 percentages are those of "2023 and Beyond": https://azdor.gov/individuals/withholding-calculations
  // (fetched 2026-12-20).
  AZ: { 2025: azTax, 2026: azTax, 2027: azTax },
  CA: { 2025: caTax(CA_2025), 2026: caTax(CA_2026), 2027: caTax(CA_2027) },
  // 4.4% after the allowance through 2026 (DR 1098 (10/21/25) line 2c); graduated from 2027.
  CO: { 2025: coFlat(2025), 2026: coFlat(2026), 2027: CO_2027 },
  // Checks paid from July 1, 2025 (5.19%) and from May 11, 2026 (4.99%, HB 463 deductions).
  GA: { 2025: gaTax('0.0519', GA_STD_2024, 4000), 2026: gaTax('0.0499', GA_STD_2026, 5000) },
  // IL-700-T 2025, https://tax.illinois.gov/content/dam/soi/en/web/tax/forms/withholding/documents/2025/il-700-t.pdf
  // (automated payroll method, fetched 2026-12-20). IL-700-T 2027 (R-12/26), effective January 1,
  // 2027: $3,025 per Line 1 allowance, $1,000 per Line 2 allowance,
  // https://tax.illinois.gov/content/dam/soi/en/web/tax/forms/withholding/documents/2027/il-700-t.pdf (fetched 2026-12-20).
  IL: {
    2025: flat('0.0495', (c) => c.allowances * 2850 + c.additional * 1000),
    2026: flat('0.0495', (c) => c.allowances * 2925 + c.additional * 1000),
    2027: flat('0.0495', (c) => c.allowances * 3025 + c.additional * 1000),
  },
  // IN 2027: Departmental Notice #1 (R48 / 01-27), 2.90% for 2027, $1,000 per exemption and $1,500
  // per dependent, https://www.in.gov/dor/files/dn01.pdf (fetched 2026-12-20).
  IN: {
    2025: flat('0.03', (c) => c.allowances * 1000 + c.dependents * 1500),
    2026: flat('0.0295', (c) => c.allowances * 1000 + c.dependents * 1500),
    2027: flat('0.029', (c) => c.allowances * 1000 + c.dependents * 1500),
  },
  // KY 2025: 42A003 (TCF)(12-2024), https://revenue.ky.gov/Forms/Withholding%20Computer%20Formula.pdf (fetched 2026-12-20).
  // KY 2027: Form K-4 (42A804) for 2027, "a flat 3.5% rate with a standard deduction allowance of
  // $3,470", https://revenue.ky.gov/Forms/2027%2042A804%20(K-4).pdf (fetched 2026-12-20).
  KY: { 2025: flat('0.04', () => 3270), 2026: flat('0.035', () => 3360), 2027: flat('0.035', () => 3470) },
  MA: { 2025: maTax(1083150), 2026: maTax(1107750) },
  // MI 2025: Form 446 (Rev. 01-25), https://www.michigan.gov/taxes/-/media/Project/Websites/taxes/Forms/SUW/TY2025/446_Withholding-Guide_2025.pdf (fetched 2026-12-20).
  // MI 2027: "Withholding Rate: 4.25%, Personal Exemption: $6,100" (Form 446 is discontinued for
  // 2027), https://www.michigan.gov/taxes/business-taxes/withholding/calendar-year-tax-information (fetched 2026-12-20).
  MI: {
    2025: flat('0.0425', (c) => c.allowances * 5800),
    2026: flat('0.0425', (c) => c.allowances * 5900),
    2027: flat('0.0425', (c) => c.allowances * 6100),
  },
  MS: { 2025: msTax('0.044'), 2026: msTax('0.04') },
  NC: { 2025: ncTax('0.0435'), 2026: ncTax('0.0409'), 2027: ncTax('0.0359') },
  NJ: { 2025: njTax, 2026: njTax },
  NY: { 2025: nyTax(NY_RATES_2025), 2026: nyMethodII(NY_2026), 2027: nyMethodII(NY_2027) },
  // Checks paid from October 1, 2025 and from August 1, 2026.
  OH: { 2025: OH_OCT_2025, 2026: OH_AUG_2026 },
  // "a flat rate of 3.07 percent of compensation", with no end date:
  // https://www.pa.gov/agencies/revenue/resources/tax-types-and-information/employer-withholding (fetched 2026-12-20).
  PA: { 2025: flat('0.0307'), 2026: flat('0.0307'), 2027: flat('0.0307') },
  // Pay periods beginning on or after June 1 of each year (Pub 14 Rev. 4/25 and 4/26). Rev. 4/26
  // has no end date, so it stays in force in 2027 until Utah's next revision (NOT_YET_PUBLISHED).
  UT: { 2025: UT_REV_2025, 2026: UT_REV_2026, 2027: UT_REV_2026 },
  // Wages paid after July 1, 2025: $8,750 standard deduction (through Taxable Year 2026). Wages
  // paid in 2027: $9,200, "Withholding Table for Wages Paid January 1, 2027, to December 31, 2027",
  // https://www.tax.virginia.gov/sites/default/files/taxforms/withholding/any/employer-withholding-tables-january-2027-and-later-any.pdf
  // (fetched 2026-12-20).
  VA: { 2025: vaTax(8750), 2026: vaTax(8750), 2027: vaTax(9200) },
};

/** The figures a state used earlier in a year, before it changed them (see TABLES). */
interface MidYearChange {
  /** First day the year's TABLES entry applies (YYYY-MM-DD). */
  from: string;
  /** The date that decides: the pay date, or the first day of the pay period. */
  by: 'payDate' | 'periodStart';
  /** The figures before `from`. */
  before: AnnualTaxFn;
  /** The earlier figures have not been checked against the state's published guide. */
  beforeUnconfirmed?: boolean;
}

const MID_YEAR_CHANGES: Record<string, Record<number, MidYearChange>> = {
  GA: {
    // 2025 guide: "continue to withhold at the rate of 5.39% before ... starting July 1, 2025".
    2025: { from: '2025-07-01', by: 'payDate', before: gaTax('0.0539', GA_STD_2024, 4000) },
    // 2026 guide (Sept. 2026): 5.19% before May 11, 2026, when HB 463 was signed.
    2026: { from: '2026-05-11', by: 'payDate', before: gaTax('0.0519', GA_STD_2024, 4000) },
  },
  OH: {
    // The formula in effect from July 2024 to September 2025 could not be fetched from the state.
    2025: { from: '2025-10-01', by: 'payDate', before: ohTax([[26050, '0'], [100000, '0.0275'], [null, '0.035']]), beforeUnconfirmed: true },
    2026: { from: '2026-08-01', by: 'payDate', before: OH_OCT_2025 },
  },
  UT: {
    2025: { from: '2025-06-01', by: 'periodStart', before: UT_REV_2024 },
    2026: { from: '2026-06-01', by: 'periodStart', before: UT_REV_2025 },
  },
  // "Effective for wages paid after July 1, 2025".
  VA: { 2025: { from: '2025-07-02', by: 'payDate', before: vaTax(8500) } },
};

/**
 * A year's figures that are known to hold only up to a date: the state publishes the next ones
 * for checks (or pay periods) from that date, and they are not in this version yet. Before the
 * date the year's TABLES entry is the published one and carries no note; from it on (or when the
 * deciding date is not known) it is still used, with a note to check the amount.
 */
interface NotYetPublished {
  /** First day the next figures are expected to apply (YYYY-MM-DD). */
  from: string;
  /** The date that decides: the pay date, or the first day of the pay period. */
  by: 'payDate' | 'periodStart';
  /** When the state usually publishes them, in words for the note. */
  when: string;
}

const NOT_YET_PUBLISHED: Record<string, Record<number, NotYetPublished>> = {
  // Pub 14 Rev. 4/26: "effective for pay periods beginning on or after June 1, 2026", with no end
  // date (https://files.tax.utah.gov/tax/forms/pubs/pub-14.pdf, fetched 2026-12-20). Each revision
  // comes out in April for pay periods beginning on or after June 1.
  UT: { 2027: { from: '2027-06-01', by: 'periodStart', when: 'Utah publishes them in April' } },
};

/**
 * State/year tables whose figures have not yet been checked against that year's published
 * employer withholding guide. A paycheck using one gets a note asking the user to check the
 * amount; remove the entry once confirmed.
 * MA 2025: Circular M could not be fetched from mass.gov on 2026-12-20.
 * NJ 2025-2026: uses the NJ income tax brackets rather than the NJ-WT withholding rate tables;
 * flagged until verified against the published NJ-WT employer guide.
 * NY 2025: the engine uses the income tax brackets, not the Method II withholding tables of
 * NYS-50-T-NYS (1/23), which applied to 2025 payrolls; tax.ny.gov no longer serves that edition
 * (checked 2026-12-20). New York 2026 follows NYS-50-T-NYS (1/26) Method II and III (see NY_2026).
 */
export const UNCONFIRMED_TABLES: Record<string, number[]> = {
  MA: [2025], NJ: [2025, 2026], NY: [2025],
};

/** Years with any state table. */
export const STATE_TABLE_YEARS = [2025, 2026, 2027];

/** The states the engine calculates (others need an employee-entered rate or amount). */
export const MODELLED_STATES = Object.keys(TABLES).sort();

// ---------------------------------------------------------------------------
// Calculation
// ---------------------------------------------------------------------------

export interface StateWithholdingCalcInput {
  /** Two-letter work state. */
  state: string;
  /** Tax year (the pay date's year). */
  year: number;
  /** This check's state wages (income-tax wages: gross less pre-tax retirement / Section 125). */
  wagesPerPeriod: MoneyInput;
  /**
   * This check's Social Security / Medicare wages (gross less Section 125). Pennsylvania taxes
   * 401(k) deferrals, so its base is these wages.
   */
  ficaWagesPerPeriod?: MoneyInput;
  /** Employee Social Security + Medicare withheld on this check (Massachusetts FICA deduction). */
  ficaTaxPerPeriod?: MoneyInput;
  periodsPerYear: number;
  stateW4?: StateW4 | null;
  /**
   * The check's pay date (YYYY-MM-DD or a UTC Date). Picks the right figures in a year when the
   * state changed them part-way through; without it the later figures are used, with a note.
   */
  payDate?: string | Date | null;
  /** First day of the pay period (Utah's mid-year change goes by it; the pay date stands in). */
  periodStart?: string | Date | null;
  /**
   * Filing status on the employee's federal W-4 (Step 1(c)). Colorado subtracts an amount by it
   * when DR 0004 Line 2 is blank (DR 1098); without it nothing is subtracted, with a note.
   */
  federalFilingStatus?: FederalFilingStatus | null;
}

export type StateWithholdingMethod = 'none' | 'formula' | 'employee_percent' | 'employee_amount' | 'exempt' | 'not_set_up';

export interface StateWithholdingCalc {
  state: string;
  /** Amount to withhold on this check (2-dp, includes extra withholding). */
  amount: string;
  method: StateWithholdingMethod;
  /** The table year used (null when nothing is calculated). */
  tableYear: number | null;
  /** Plain-language notes (missing setup, nearest-year table, local taxes not calculated). */
  notes: string[];
}

const intOf = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

/** YYYY-MM-DD of a date input, or null when it is missing or not a date. */
const dayOf = (v: string | Date | null | undefined): string | null => {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  return null;
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const longDate = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}, ${day.slice(0, 4)}`;

/**
 * Which of a year's two sets of figures applies. `before` when the deciding date falls before the
 * change (or the check belongs to an earlier year than the table); otherwise the year's own
 * figures, with a note when the date that decides is not known.
 */
function pickMidYear(
  change: MidYearChange,
  input: StateWithholdingCalcInput,
  tableYear: number,
  stateName: string,
): { before: boolean; note: string | null } {
  if (input.year < tableYear) return { before: true, note: null };
  if (input.year > tableYear) return { before: false, note: null };
  const what = change.by === 'periodStart' ? 'pay periods beginning' : 'checks paid';
  const missing = `${stateName} changed its ${tableYear} withholding figures for ${what} on or after ${longDate(change.from)}; the newer figures were used. For ${what} before then the earlier figures apply: check the amount.`;
  const start = change.by === 'periodStart' ? dayOf(input.periodStart) : null;
  if (start) return { before: start < change.from, note: null };
  const paid = dayOf(input.payDate);
  if (!paid) return { before: false, note: missing };
  if (paid < change.from) return { before: true, note: null };
  if (change.by === 'periodStart') {
    // Only the pay date is known: a check paid soon after the change may still be for a period
    // that began before it.
    const days = (Date.parse(paid) - Date.parse(change.from)) / 86_400_000;
    if (days < Math.ceil(366 / input.periodsPerYear)) return { before: false, note: missing };
  }
  return { before: false, note: null };
}

/**
 * Per-check state income tax withholding for the employee's work state and the pay date's year.
 * Never guesses: a state the app doesn't model uses the employee's own percent / amount, or
 * withholds nothing with a note asking for one.
 */
export function calculateStateWithholding(input: StateWithholdingCalcInput): StateWithholdingCalc {
  const code = input.state.trim().toUpperCase();
  const info = STATE_MAP.get(code);
  if (!info) throw new Error(`"${input.state}" is not a US state code.`);
  if (!Number.isInteger(input.periodsPerYear) || input.periodsPerYear <= 0) {
    throw new Error('periodsPerYear must be a positive whole number.');
  }
  const w4 = input.stateW4 ?? {};
  const notes: string[] = [];
  const result = (amount: Decimal, method: StateWithholdingMethod, tableYear: number | null): StateWithholdingCalc => ({
    state: code,
    amount: toAmountString(Money.round2(pos(amount))),
    method,
    tableYear,
    notes,
  });

  if (info.model === 'none') return result(new Decimal(0), 'none', null);
  if (w4.exempt) {
    notes.push(`The employee is exempt from ${info.name} withholding.`);
    return result(new Decimal(0), 'exempt', null);
  }
  if (info.localNote) notes.push(info.localNote);
  const extra = w4.extraWithholding != null && w4.extraWithholding !== '' ? Money.of(w4.extraWithholding) : new Decimal(0);
  const wages = Money.of(input.wagesPerPeriod);

  const table = TABLES[code];
  if (!table) {
    if (w4.fallbackPercent != null && w4.fallbackPercent !== '' && Money.gt(w4.fallbackPercent, 0)) {
      notes.push(`${info.name} withholding is not calculated by the app; the employee's ${Money.of(w4.fallbackPercent).toString()}% was used.`);
      return result(wages.times(Money.of(w4.fallbackPercent)).dividedBy(100).plus(extra), 'employee_percent', null);
    }
    if (w4.fallbackAmount != null && w4.fallbackAmount !== '' && Money.gt(w4.fallbackAmount, 0)) {
      notes.push(`${info.name} withholding is not calculated by the app; the employee's fixed amount was used.`);
      return result(Money.of(w4.fallbackAmount).plus(extra), 'employee_amount', null);
    }
    if (extra.greaterThan(0)) return result(extra, 'employee_amount', null);
    notes.push(
      `${info.name} income tax is not calculated by the app. Enter the employee's ${info.name} withholding as a percent or an amount per paycheck on the employee record (State tax section).`,
    );
    return result(new Decimal(0), 'not_set_up', null);
  }

  const years = Object.keys(table).map(Number).sort((a, b) => a - b);
  let tableYear = input.year;
  if (!table[tableYear]) {
    tableYear = input.year > years[years.length - 1] ? years[years.length - 1] : years.find((y) => y >= input.year) ?? years[0];
    notes.push(
      `${info.name} withholding tables for ${input.year} are not in this version; the ${tableYear} figures were used. Check the amount against the state's ${input.year} guide.`,
    );
  }
  let annualTaxFn = table[tableYear];
  let unconfirmed = UNCONFIRMED_TABLES[code]?.includes(tableYear) ?? false;
  const change = MID_YEAR_CHANGES[code]?.[tableYear];
  if (change) {
    const pick = pickMidYear(change, input, tableYear, info.name);
    if (pick.note) notes.push(pick.note);
    if (pick.before) {
      annualTaxFn = change.before;
      unconfirmed = change.beforeUnconfirmed ?? false;
    }
  }
  if (unconfirmed) {
    const detail =
      code === 'NJ'
        ? ' (uses NJ income tax brackets instead of NJ-WT withholding rate tables)'
        : '';
    notes.push(
      `The ${info.name} ${tableYear} withholding figures in this version are not yet confirmed against the state's published ${tableYear} employer guide${detail}. Check the amount before filing.`,
    );
  }
  // A table that holds only up to a date the state has not yet published figures for (a year that
  // fell back to another year's table already says so above).
  const pending = input.year === tableYear ? NOT_YET_PUBLISHED[code]?.[tableYear] : undefined;
  if (pending) {
    const decides = (pending.by === 'periodStart' ? dayOf(input.periodStart) : null) ?? dayOf(input.payDate);
    if (!decides || decides >= pending.from) {
      const what = pending.by === 'periodStart' ? 'pay periods beginning' : 'checks paid';
      notes.push(
        `${info.name} withholding figures for ${what} on or after ${longDate(pending.from)} are not in this version (${pending.when}); the figures in force before then were used. Check the amount against the state's current guide.`,
      );
    }
  }
  const base = stateIncomeTaxWageBasis(code) === 'fica' && input.ficaWagesPerPeriod != null ? Money.of(input.ficaWagesPerPeriod) : wages;
  const periods = input.periodsPerYear;
  const federal = input.federalFilingStatus;
  const c: CalcCtx = {
    annual: base.times(periods),
    periods,
    annualFica: Money.of(input.ficaTaxPerPeriod ?? 0).times(periods),
    w4,
    status: (w4.filingStatus as StateFilingStatus) || 'single',
    allowances: intOf(w4.allowances),
    additional: intOf(w4.additionalAllowances),
    dependents: intOf(w4.dependents),
    federalStatus: federal === 'single' || federal === 'married' || federal === 'head_of_household' ? federal : null,
  };
  if (code === 'CO' && (w4.annualAllowance == null || w4.annualAllowance === '')) {
    const byStatus = c.federalStatus ? CO_W4_ALLOWANCE[tableYear]?.[c.federalStatus] : undefined;
    notes.push(
      byStatus != null
        ? `No Colorado DR 0004 Line 2 amount is entered for this employee, so the worksheet's ${formatCurrency(byStatus)} for their federal W-4 filing status was subtracted.`
        : 'No Colorado DR 0004 allowance is entered for this employee, so none was subtracted.',
    );
  }
  const annualTax = annualTaxFn(c);
  const perPeriod = Money.round2(annualTax.dividedBy(periods));
  return result(perPeriod.plus(extra), 'formula', tableYear);
}

// ---------------------------------------------------------------------------
// Legacy helpers (Payroll Tax calculator page)
// ---------------------------------------------------------------------------

export interface StatePerPeriodInput {
  grossPerPeriod: number | string;
  periodsPerYear: number;
  state: string;
  /** Tax year (default: the current year). */
  year?: number;
  stateW4?: StateW4 | null;
  /** Filing status on the federal W-4 (Colorado's DR 1098 amount when DR 0004 Line 2 is blank). */
  federalFilingStatus?: FederalFilingStatus | null;
}

export interface StatePerPeriodResult {
  stateTax: string;
  annualStateTax: string;
  stateInfo: StateInfo;
  notes: string[];
  method: StateWithholdingMethod;
}

/** Per-period state withholding for the calculator page (same engine as paychecks). */
export function statePerPeriod({ grossPerPeriod, periodsPerYear, state, year, stateW4, federalFilingStatus }: StatePerPeriodInput): StatePerPeriodResult {
  const info = STATE_MAP.get(state.toUpperCase());
  if (!info) throw new Error(`State '${state}' is not supported. Supported states: ${SUPPORTED_STATE_CODES.join(', ')}`);
  const calc = calculateStateWithholding({
    state,
    year: year ?? new Date().getUTCFullYear(),
    wagesPerPeriod: grossPerPeriod,
    ficaWagesPerPeriod: grossPerPeriod,
    periodsPerYear,
    stateW4,
    federalFilingStatus,
  });
  return {
    stateTax: calc.amount,
    annualStateTax: toAmountString(Money.of(calc.amount).times(periodsPerYear)),
    stateInfo: info,
    notes: calc.notes,
    method: calc.method,
  };
}

// ---------------------------------------------------------------------------
// Validation of the employee's state W-4
// ---------------------------------------------------------------------------

/**
 * Validate + normalize a state W-4 from the employee form. Throws an Error with a plain message
 * (the service turns it into a validation error). Blank fields are dropped.
 */
export function normalizeStateW4(raw: unknown): StateW4 | null {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The state tax settings are not valid.');
  const r = raw as Record<string, unknown>;
  const out: StateW4 = {};
  const blank = (v: unknown) => v === undefined || v === null || v === '';
  if (!blank(r.filingStatus)) {
    if (!['single', 'married', 'married_separate', 'head_of_household'].includes(String(r.filingStatus))) {
      throw new Error('State filing status must be single, married, married filing separately or head of household.');
    }
    out.filingStatus = r.filingStatus as StateFilingStatus;
  }
  for (const k of ['allowances', 'additionalAllowances', 'dependents'] as const) {
    if (blank(r[k])) continue;
    const n = Number(r[k]);
    if (!Number.isInteger(n) || n < 0 || n > 99) throw new Error('State allowances and dependents must be whole numbers from 0 to 99.');
    out[k] = n;
  }
  for (const k of ['extraWithholding', 'annualAllowance', 'taxCreditAllowance', 'fallbackAmount'] as const) {
    if (blank(r[k])) continue;
    const s = String(r[k]).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('State tax amounts must be positive amounts like 25.00.');
    out[k] = s;
  }
  if (!blank(r.fallbackPercent)) {
    const s = String(r.fallbackPercent).trim();
    const n = Number(s);
    if (!/^\d+(\.\d{1,4})?$/.test(s) || n > 100) throw new Error('The state withholding percent must be between 0 and 100.');
    out.fallbackPercent = s;
  }
  if (!blank(r.rate)) {
    const s = String(Number(r.rate));
    if (!AZ_RATES.includes(s)) throw new Error(`Arizona withholding must be one of ${AZ_RATES.join(', ')} percent.`);
    out.rate = s;
  }
  if (!blank(r.njTable)) {
    if (r.njTable !== 'A' && r.njTable !== 'B') throw new Error('The New Jersey rate table must be A or B.');
    out.njTable = r.njTable;
  }
  if (r.exempt === true) out.exempt = true;
  return Object.keys(out).length ? out : null;
}
