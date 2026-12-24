import { describe, it, expect } from 'vitest';
import { calculateStateWithholding, UNCONFIRMED_TABLES } from './statePayrollTax';

const base = { wagesPerPeriod: '2000', periodsPerYear: 26, stateW4: { filingStatus: 'single' } } as const;

describe('state withholding figures not yet confirmed against the published guide', () => {
  it('a paycheck using an unconfirmed table gets a check-the-amount note', () => {
    const ny = calculateStateWithholding({ ...base, state: 'NY', year: 2025 } as never);
    expect(ny.notes.some((n) => /not yet confirmed/.test(n) && /New York 2025/.test(n))).toBe(true);
    expect(Number(ny.amount)).toBeGreaterThan(0);
  });
  it('confirmed tables carry no such note', () => {
    const nc = calculateStateWithholding({ ...base, state: 'NC', year: 2026 } as never);
    expect(nc.notes.some((n) => /not yet confirmed/.test(n))).toBe(false);
    const ny = calculateStateWithholding({ ...base, state: 'NY', year: 2026 } as never);
    expect(ny.notes.some((n) => /not yet confirmed/.test(n))).toBe(false);
  });
  it('New Jersey 2025 and 2026 carry an unconfirmed NJ-WT warning note (E1-4)', () => {
    for (const year of [2025, 2026] as const) {
      const nj = calculateStateWithholding({ ...base, state: 'NJ', year } as never);
      expect(nj.notes.some((n) => /not yet confirmed/.test(n) && /NJ-WT/.test(n))).toBe(true);
      expect(Number(nj.amount)).toBeGreaterThan(0);
    }
  });
  it('lists only the figures still unchecked', () => {
    expect(UNCONFIRMED_TABLES.MA).toContain(2025);
    expect(UNCONFIRMED_TABLES.NJ).toEqual([2025, 2026]);
    expect(UNCONFIRMED_TABLES.NY).toEqual([2025]);
    for (const s of ['CA', 'GA', 'IL', 'KY', 'MI', 'OH', 'UT', 'VA']) expect(UNCONFIRMED_TABLES[s], s).toBeUndefined();
  });
});
