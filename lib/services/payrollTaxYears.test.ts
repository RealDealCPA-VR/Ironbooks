/**
 * Year-keyed federal payroll tables (E1/E2): Social Security wage base by year, 2025/2026
 * percentage-method withholding incl. head of household, the 2020+ W-4 Steps 2-4, pre-2020
 * allowances, and the nearest-year fallback. Pure — no DB.
 */
import { describe, it, expect } from 'vitest';
import {
  FEDERAL_TAX_YEARS,
  computeEmployerTaxes,
  computeFederalIncomeTax,
  computeWithholding,
  futaCreditReductionFor,
  hasTaxYearTable,
  normalizeFilingStatus,
  ssWageBaseFor,
  taxYearTable,
} from './payrollTax';

describe('Social Security wage base by year', () => {
  it('has the published bases', () => {
    expect(ssWageBaseFor(2022)).toBe(147000);
    expect(ssWageBaseFor(2023)).toBe(160200);
    expect(ssWageBaseFor(2024)).toBe(168600);
    expect(ssWageBaseFor(2025)).toBe(176100);
    expect(ssWageBaseFor(2026)).toBe(184500);
    expect(ssWageBaseFor(2027)).toBe(192300);
  });

  it('uses the nearest year for years without a table', () => {
    const latest = Math.max(...FEDERAL_TAX_YEARS.map((t) => t.year));
    expect(hasTaxYearTable(2031)).toBe(false);
    expect(taxYearTable(2031).year).toBe(latest);
    expect(taxYearTable(2010).year).toBe(2022);
  });

  it('caps employee and employer SS at the pay year\'s base', () => {
    const w26 = computeWithholding({ grossPerPeriod: 1000, periodsPerYear: 26, filingStatus: 'single', ytdGrossBefore: 184000, year: 2026 });
    expect(w26.socialSecurity).toBe('31.00'); // 500 under the 2026 base × 6.2%
    expect(w26.tableYear).toBe(2026);
    const w25 = computeWithholding({ grossPerPeriod: 1000, periodsPerYear: 26, filingStatus: 'single', ytdGrossBefore: 184000, year: 2025 });
    expect(w25.socialSecurity).toBe('0.00'); // already past 176,100
    const er = computeEmployerTaxes({ grossPerPeriod: 1000, ytdGrossBefore: 184000, year: 2026 });
    expect(er.socialSecurity).toBe('31.00');
  });
});

describe('2025 / 2026 withholding and filing statuses', () => {
  it('single 2025, $5,000 monthly', () => {
    // 60,000 − 15,000 std = 45,000 → 1,192.50 + 33,075 × 12% = 5,161.50 / 12
    const r = computeWithholding({ grossPerPeriod: 5000, periodsPerYear: 12, filingStatus: 'single', year: 2025 });
    expect(r.federalIncomeTax).toBe('430.13');
  });

  it('head of household 2025 withholds less than single', () => {
    // 60,000 − 22,500 = 37,500 → 1,700 + 20,500 × 12% = 4,160 / 12
    const r = computeWithholding({ grossPerPeriod: 5000, periodsPerYear: 12, filingStatus: 'head_of_household', year: 2025 });
    expect(r.federalIncomeTax).toBe('346.67');
  });

  it('married filing jointly 2026', () => {
    // 96,000 − 32,200 = 63,800 → 2,480 + 39,000 × 12% = 7,160 / 12
    const r = computeWithholding({ grossPerPeriod: 8000, periodsPerYear: 12, filingStatus: 'married', year: 2026 });
    expect(r.federalIncomeTax).toBe('596.67');
  });

  it('normalizes stored filing statuses', () => {
    expect(normalizeFilingStatus('Head of Household')).toBe('head_of_household');
    expect(normalizeFilingStatus('married')).toBe('married');
    expect(normalizeFilingStatus('married_separately')).toBe('single');
    expect(normalizeFilingStatus(undefined)).toBe('single');
  });
});

describe('2027 (Rev. Proc. 2026-35, Pub 15-T 2027)', () => {
  it('has its own table: a January 2027 paycheck is not figured on 2026 numbers', () => {
    expect(hasTaxYearTable(2027)).toBe(true);
    expect(taxYearTable(2027).year).toBe(2027);
    const w = computeWithholding({ grossPerPeriod: 1000, periodsPerYear: 26, filingStatus: 'single', ytdGrossBefore: 191800, year: 2027 });
    expect(w.tableYear).toBe(2027);
    expect(w.socialSecurity).toBe('31.00'); // 500 left under the 192,300 base × 6.2%
  });

  it('the tax at the top of each bracket is the figure printed in the Revenue Procedure', () => {
    const top = (filingStatus: 'single' | 'married' | 'head_of_household', annualTaxable: number) =>
      computeFederalIncomeTax({ annualTaxable, filingStatus, year: 2027 }).toFixed(2);
    // Table 1 (married filing jointly): "$213,290.50 plus 37% of the excess over $793,650".
    expect(top('married', 25600)).toBe('2560.00');
    expect(top('married', 529100)).toBe('120698.00');
    expect(top('married', 793650)).toBe('213290.50');
    // Table 2 (heads of households): "$197,360.00 plus 37% of the excess over $661,350".
    expect(top('head_of_household', 69650)).toBe('7993.00');
    expect(top('head_of_household', 661350)).toBe('197360.00');
    // Table 3 (single): "$199,237.75 plus 37% of the excess over $661,375".
    expect(top('single', 52025)).toBe('5987.00');
    expect(top('single', 661375)).toBe('199237.75');
  });

  it('withholding starts where the 2027 Pub 15-T annual table starts', () => {
    const annual = (filingStatus: 'single' | 'married' | 'head_of_household', wages: number) =>
      computeWithholding({ grossPerPeriod: wages, periodsPerYear: 1, filingStatus, year: 2027 }).federalIncomeTax;
    // Standard deduction: married 33,200, single 16,600, head of household 24,925.
    expect(annual('married', 33200)).toBe('0.00');
    expect(annual('married', 34200)).toBe('100.00');
    expect(annual('single', 16600)).toBe('0.00');
    expect(annual('single', 17600)).toBe('100.00');
    expect(annual('head_of_household', 24925)).toBe('0.00');
    expect(annual('head_of_household', 25925)).toBe('100.00');
  });
});

describe('FUTA credit reduction states (Schedule A, Form 940)', () => {
  it('has each year as the IRS printed it', () => {
    expect(futaCreditReductionFor(2022)).toEqual({ CA: '0.003', CT: '0.003', IL: '0.003', NY: '0.003', VI: '0.036' });
    expect(futaCreditReductionFor(2023)).toEqual({ CA: '0.006', NY: '0.006', VI: '0.039' });
    expect(futaCreditReductionFor(2024)).toEqual({ CA: '0.009', NY: '0.009', VI: '0.042' });
    expect(futaCreditReductionFor(2025)).toEqual({ CA: '0.012', VI: '0.045' });
    expect(futaCreditReductionFor(2026)).toEqual({ CA: '0.015' });
  });

  it('a year not announced yet is unknown, not "none"', () => {
    expect(futaCreditReductionFor(2027)).toBeNull();
  });
});

describe('2020+ W-4 Steps 2-4', () => {
  const base = { grossPerPeriod: 5000, periodsPerYear: 12, filingStatus: 'single' as const, year: 2025 };

  it('Step 2 checkbox halves the standard deduction and bracket widths', () => {
    // 60,000 − 7,500 = 52,500 on half-width brackets → 9,023.50 / 12
    const r = computeWithholding({ ...base, w4: { step2Checkbox: true } });
    expect(r.federalIncomeTax).toBe('751.96');
  });

  it('Step 3 credits reduce the annual tax; Step 4(c) adds per period', () => {
    // (5,161.50 − 2,000) / 12 = 263.46, + 50 extra
    const r = computeWithholding({ ...base, w4: { dependentsAmount: '2000', extraWithholding: '50' } });
    expect(r.federalIncomeTax).toBe('313.46');
  });

  it('Step 4(a) other income raises and 4(b) deductions lower the taxable wages', () => {
    const more = computeWithholding({ ...base, w4: { otherIncome: '12000' } });
    expect(more.federalIncomeTax).toBe('621.17'); // 7,454 / 12
    const less = computeWithholding({ ...base, w4: { deductions: '10000' } });
    expect(less.federalIncomeTax).toBe('330.13'); // 3,961.50 / 12
  });

  it('exempt employees have no income tax withheld but still pay FICA', () => {
    const r = computeWithholding({ ...base, w4: { exempt: true, extraWithholding: '50' } });
    expect(r.federalIncomeTax).toBe('0.00');
    expect(r.socialSecurity).toBe('310.00');
  });
});

describe('pre-2020 W-4 (allowances)', () => {
  it('uses the computational bridge: allowances × $4,300', () => {
    // 2024 single, 60,000 − 2 × 4,300 − (14,600 − 8,600) = 45,400 → 5,216 / 12
    const r = computeWithholding({
      grossPerPeriod: 5000,
      periodsPerYear: 12,
      filingStatus: 'single',
      year: 2024,
      w4: { formYear: 2019, allowances: 2 },
    });
    expect(r.federalIncomeTax).toBe('434.67');
  });
});
