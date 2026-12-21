import { describe, expect, it } from 'vitest';
import { stripLineDetail } from './payrollLineNames';

describe('stripLineDetail', () => {
  it("drops the detail the app adds after a line's name", () => {
    expect(stripLineDetail('Regular Pay (40 hrs @ 25.00)')).toBe('Regular Pay');
    expect(stripLineDetail('State Withholding (CA)')).toBe('State Withholding');
    expect(stripLineDetail('Workers Compensation (8810)')).toBe('Workers Compensation');
    expect(stripLineDetail('Federal Income Tax')).toBe('Federal Income Tax');
  });

  it('keeps a bracket that is part of the name', () => {
    expect(stripLineDetail('401(k)')).toBe('401(k)');
    expect(stripLineDetail('Roth 401(k)')).toBe('Roth 401(k)');
    expect(stripLineDetail('403(b)')).not.toBe(stripLineDetail('401(k)'));
    // Detail after such a name still goes, and only the detail.
    expect(stripLineDetail('401(k) (5% of gross)')).toBe('401(k)');
    expect(stripLineDetail('Simple IRA(Employee)')).toBe('Simple IRA(Employee)');
  });
});
