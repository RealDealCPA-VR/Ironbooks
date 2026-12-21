/** Leave lines read back from a paycheck's earning line names (lib/payrollLeave.ts). */
import { describe, expect, it } from 'vitest';
import { earningLineHours, leaveKindOfLine } from './payrollLeave';

describe('paid leave on a paycheck line', () => {
  it('knows a sick or vacation line by its label, with or without the hours', () => {
    expect(leaveKindOfLine('Sick Pay (8.00 hrs @ 25.00)')).toBe('sick');
    expect(leaveKindOfLine('Vacation Pay (16.00 hrs @ 50.00)')).toBe('vacation');
    expect(leaveKindOfLine('Vacation Pay')).toBe('vacation');
    expect(leaveKindOfLine('Regular (80.00 hrs @ 25.00)')).toBeNull();
    expect(leaveKindOfLine('Sick Pay Bonus')).toBeNull();
  });

  it('reads the hours a line carries', () => {
    expect(earningLineHours('Sick Pay (8.00 hrs @ 25.00)')).toBe('8.00');
    expect(earningLineHours('Regular (0.5 hr @ 25.00)')).toBe('0.5');
    expect(earningLineHours('Bonus')).toBeNull();
  });
});
