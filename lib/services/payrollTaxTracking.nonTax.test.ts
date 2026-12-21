/** Which payroll item names can never be a tax deposit (nonTaxItemNames). */
import { describe, expect, it } from 'vitest';
import { nonTaxItemNames } from './payrollTaxTracking';

describe('nonTaxItemNames', () => {
  it('deductions, garnishments, earnings and typed company contributions are not taxes', () => {
    const names = nonTaxItemNames([
      { name: 'Medicare Supplement Plan', kind: 'deduction' },
      { name: 'Federal Tax Levy', kind: 'garnishment' },
      { name: 'Social Security Bonus', kind: 'earning' },
      { name: 'Medicare Advantage (company paid)', kind: 'employer_contribution', taxTracking: 'employer_health' },
    ]);
    expect([...names].sort()).toEqual(['federal tax levy', 'medicare advantage', 'medicare supplement plan', 'social security bonus']);
  });

  it('tax items, and company contributions that may be a tax, stay judged by their name', () => {
    const names = nonTaxItemNames([
      { name: 'Medicare', kind: 'tax', taxTracking: 'medicare' },
      { name: 'Employer Medicare', kind: 'employer_contribution', taxTracking: 'employer_medicare' },
      { name: 'Employer Social Security', kind: 'employer_contribution', taxTracking: null },
    ]);
    expect(names.size).toBe(0);
  });

  it('a name shared by a tax item and a deduction is left to the name check', () => {
    const names = nonTaxItemNames([
      { name: 'Medicare', kind: 'tax' },
      { name: 'medicare', kind: 'deduction' },
      { name: 'Union Dues', kind: 'deduction' },
    ]);
    expect([...names]).toEqual(['union dues']);
  });
});
