/**
 * Gap audit F11-05: Pay Runs called itself QuickBooks "Scheduled Payroll" but had no schedule (no
 * next pay date, nothing said a payroll was due). lib/paySchedule.ts works out the next pay run
 * from the runs already made and the pay frequency.
 */
import { describe, it, expect } from 'vitest';
import { nextPayRun } from './paySchedule';

const run = (payDate: string, periodStart: string | null = null, periodEnd: string | null = null) => ({ payDate, periodStart, periodEnd });

describe('nextPayRun', () => {
  it('weekly and biweekly: one and two weeks after the last run, the period carried on from its end', () => {
    const runs = [run('2026-12-04T00:00:00.000Z', '2026-11-21', '2026-12-04'), run('2026-12-18T00:00:00.000Z', '2026-12-05', '2026-12-18')];
    expect(nextPayRun(runs, 26, '2026-12-20')).toEqual({
      payDate: '2027-01-01',
      periodStart: '2026-12-19',
      periodEnd: '2027-01-01',
      after: '2026-12-18',
      daysUntil: 12,
    });
    expect(nextPayRun([run('2026-12-18', '2026-12-12', '2026-12-18')], 52, '2026-12-28')).toEqual({
      payDate: '2026-12-25',
      periodStart: '2026-12-19',
      periodEnd: '2026-12-25',
      after: '2026-12-18',
      daysUntil: -3,
    });
  });

  it('monthly keeps the day of the month, and a month end stays a month end', () => {
    expect(nextPayRun([run('2026-01-31', '2026-01-01', '2026-01-31')], 12, '2026-02-01')).toMatchObject({
      payDate: '2026-02-28',
      periodStart: '2026-02-01',
      periodEnd: '2026-02-28',
    });
    expect(nextPayRun([run('2026-11-05')], 12, '2026-12-05')).toMatchObject({ payDate: '2026-12-05', periodStart: null, periodEnd: null, daysUntil: 0 });
    expect(nextPayRun([run('2026-12-28')], 12, '2026-12-20')?.payDate).toBe('2027-01-28');
  });

  it('semimonthly follows the pair of the last two runs, or half a month with one run', () => {
    // 15th and last day.
    const pair = [run('2027-01-15', '2027-01-01', '2027-01-15'), run('2027-01-31', '2027-01-16', '2027-01-31')];
    expect(nextPayRun(pair, 24, '2027-02-01')).toMatchObject({ payDate: '2027-02-15', periodStart: '2027-02-01', periodEnd: '2027-02-15' });
    expect(nextPayRun([...pair, run('2027-02-15', '2027-02-01', '2027-02-15')], 24, '2027-02-16')).toMatchObject({
      payDate: '2027-02-28',
      periodStart: '2027-02-16',
      periodEnd: '2027-02-28',
    });
    // 1st and 16th.
    expect(nextPayRun([run('2027-03-01'), run('2027-03-16')], 24, '2027-03-20')?.payDate).toBe('2027-04-01');
    // One run only.
    expect(nextPayRun([run('2027-03-15')], 24, '2027-03-20')?.payDate).toBe('2027-03-31');
    expect(nextPayRun([run('2027-03-31')], 24, '2027-03-20')?.payDate).toBe('2027-04-15');
    expect(nextPayRun([run('2027-03-16')], 24, '2027-03-20')?.payDate).toBe('2027-04-01');
    expect(nextPayRun([run('2027-03-01')], 24, '2027-03-20')?.payDate).toBe('2027-03-16');
  });

  it('a run whose checks were all voided does not set the schedule; no run, no schedule', () => {
    const runs = [
      { ...run('2026-12-04'), paychecks: [{ isVoid: false }] },
      { ...run('2026-12-11'), paychecks: [{ isVoid: true }, { isVoid: true }] },
    ];
    expect(nextPayRun(runs, 52, '2026-12-12')?.after).toBe('2026-12-04');
    expect(nextPayRun(runs, 52, '2026-12-12')?.payDate).toBe('2026-12-11');
    expect(nextPayRun([], 26, '2026-12-12')).toBeNull();
    expect(nextPayRun([{ ...run('2026-12-11'), paychecks: [{ isVoid: true }] }], 26, '2026-12-12')).toBeNull();
    // A frequency the screen does not offer: no guess.
    expect(nextPayRun([run('2026-12-11')], 4, '2026-12-12')).toBeNull();
  });
});
