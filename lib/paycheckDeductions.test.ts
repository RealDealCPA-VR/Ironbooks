/**
 * Deduction lines as the paycheck windows edit them (lib/paycheckDeductions.ts): Pay Runs and
 * Edit Paycheck. Pure — no DB.
 */
import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import {
  deductionRowsBlank,
  lastPaycheckCandidates,
  applyDeductionItem,
  deductionChoices,
  deductionLinesForRequest,
  deductionRowsProblem,
  deductionTreatment,
  deductionsFromPaycheckLines,
  refreshPercentDeductions,
  deductionsTotal,
  emptyDeductionRow,
  type DeductionItem,
} from './paycheckDeductions';

const k401: DeductionItem = { id: 'i-401k', name: '401(k)', kind: 'deduction', pretax: true, taxTracking: '401k', calcBasis: 'percent', defaultRate: '5', isActive: true };
const health: DeductionItem = { id: 'i-health', name: 'Health Insurance', kind: 'deduction', pretax: true, taxTracking: 'section125', calcBasis: 'fixed', defaultRate: '120', isActive: true };
const union: DeductionItem = { id: 'i-union', name: 'Union Dues', kind: 'deduction', pretax: false, taxTracking: 'none', isActive: true };
const levy: DeductionItem = { id: 'i-levy', name: 'Child Support', kind: 'garnishment', isActive: true };
const oldPlan: DeductionItem = { id: 'i-old', name: 'Old Dental', kind: 'deduction', pretax: true, taxTracking: 'section125', isActive: false };
const wages: DeductionItem = { id: 'i-wages', name: 'Regular Pay', kind: 'earning', isActive: true };
const items = [k401, health, union, levy, oldPlan, wages];

describe('paycheck deduction lines', () => {
  it('offers the active deduction and garnishment items only', () => {
    expect(deductionChoices(items).map((i) => i.name)).toEqual(['401(k)', 'Child Support', 'Health Insurance', 'Union Dues']);
  });

  it('says how each line is treated: only an item makes a deduction come out before tax', () => {
    expect(deductionTreatment(k401)).toBe('before tax');
    expect(deductionTreatment(health)).toBe('before tax');
    expect(deductionTreatment(union)).toBe('after tax');
    expect(deductionTreatment(levy)).toBe('garnishment, after tax');
    expect(deductionTreatment(null)).toBe('after tax');
  });

  it('a Roth deferral is tracked for the W-2 but comes out after tax', () => {
    for (const taxTracking of ['roth_401k', 'roth_403b', 'roth_457b']) {
      expect(deductionTreatment({ id: 'r', name: 'Roth', kind: 'deduction', pretax: false, taxTracking }), taxTracking).toBe('after tax');
    }
    // Tracking wins over a stale pretax flag; with no tracking the flag decides.
    expect(deductionTreatment({ id: 'r', name: 'Roth', kind: 'deduction', pretax: true, taxTracking: 'roth_401k' })).toBe('after tax');
    expect(deductionTreatment({ id: 'h', name: 'Health', kind: 'deduction', pretax: true, taxTracking: null })).toBe('before tax');
    expect(deductionTreatment({ id: 'd', name: 'Dental', kind: 'deduction', pretax: false, taxTracking: 'section125' })).toBe('before tax');
    expect(deductionTreatment({ id: 'u', name: 'Uniform', kind: 'deduction', pretax: false, taxTracking: 'none' })).toBe('after tax');
  });

  it('picking an item names the line and fills in its usual amount', () => {
    expect(applyDeductionItem(emptyDeductionRow(), health)).toEqual({ name: 'Health Insurance', amount: '120.00', payrollItemId: 'i-health' });
    // A percent item needs the check's gross pay: 5% of 2,000.00.
    expect(applyDeductionItem(emptyDeductionRow(), k401, new Decimal('2000'))).toEqual({ name: '401(k)', amount: '100.00', payrollItemId: 'i-401k' });
    expect(applyDeductionItem(emptyDeductionRow(), k401, null).amount).toBe('');
    // An amount already typed is kept.
    expect(applyDeductionItem({ name: '', amount: '75', payrollItemId: null }, health).amount).toBe('75');
    // Back to a custom line: the text stays, the item goes.
    expect(applyDeductionItem({ name: 'Health Insurance', amount: '120.00', payrollItemId: 'i-health' }, null)).toEqual({
      name: 'Health Insurance',
      amount: '120.00',
      payrollItemId: null,
    });
  });

  it('sends each line with its payroll item, and leaves out blank and zero rows', () => {
    expect(
      deductionLinesForRequest([
        { name: '401(k)', amount: '100', payrollItemId: 'i-401k' },
        { name: ' Uniform ', amount: '12.5', payrollItemId: null },
        { name: '', amount: '', payrollItemId: null },
        { name: 'Health Insurance', amount: '0', payrollItemId: 'i-health' },
      ]),
    ).toEqual([
      { kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'i-401k' },
      { kind: 'deduction', name: 'Uniform', amount: '12.50' },
    ]);
  });

  it('refuses a half-typed line instead of dropping it silently', () => {
    expect(deductionRowsProblem([{ name: '', amount: '', payrollItemId: null }])).toBeNull();
    expect(deductionRowsProblem([{ name: '401(k)', amount: '100', payrollItemId: 'i-401k' }])).toBeNull();
    expect(deductionRowsProblem([{ name: '', amount: '50', payrollItemId: null }])).toMatch(/no name/);
    expect(deductionRowsProblem([{ name: '401(k)', amount: '', payrollItemId: 'i-401k' }])).toMatch(/Enter an amount for the deduction "401\(k\)"/);
    expect(deductionRowsProblem([{ name: 'Uniform', amount: 'abc', payrollItemId: null }])).toMatch(/not a number/);
    expect(deductionRowsProblem([{ name: 'Uniform', amount: '-5', payrollItemId: null }])).toMatch(/not a number/);
  });

  it('copies the last paycheck: items kept, a line whose item is gone is left out and named', () => {
    const last = [
      { kind: 'earning', name: 'Regular', amount: '2000.00', payrollItemId: null },
      { kind: 'deduction', name: '401k (renamed since)', amount: '100.00', payrollItemId: 'i-401k' },
      { kind: 'deduction', name: 'Uniform', amount: '12.50', payrollItemId: null },
      { kind: 'deduction', name: 'Old Dental', amount: '30.00', payrollItemId: 'i-old' },
      { kind: 'deduction', name: 'Deleted Plan', amount: '9.00', payrollItemId: 'i-nowhere' },
      { kind: 'tax', name: 'Medicare', amount: '29.00', payrollItemId: null },
    ];
    expect(deductionsFromPaycheckLines(last, items)).toEqual({
      rows: [
        { name: '401(k)', amount: '100.00', payrollItemId: 'i-401k' },
        { name: 'Uniform', amount: '12.50', payrollItemId: null },
      ],
      dropped: ['Old Dental', 'Deleted Plan'],
    });
  });

  it('totals the rows', () => {
    expect(deductionsTotal([{ name: 'a', amount: '100', payrollItemId: null }, { name: 'b', amount: '12.50', payrollItemId: null }, { name: 'c', amount: 'x', payrollItemId: null }]).toFixed(2)).toBe('112.50');
  });

  it('a percent item follows the gross pay: copied from the last check and after the hours change', () => {
    const last = [
      { kind: 'earning', name: 'Regular', amount: '2000.00', payrollItemId: null },
      { kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'i-401k' }, // 5% of 2,000.00
      { kind: 'deduction', name: 'Health Insurance', amount: '120.00', payrollItemId: 'i-health' },
    ];
    // This check's gross is 2,600.00: 5% is 130.00, not last time's 100.00. The fixed item is unchanged.
    expect(deductionsFromPaycheckLines(last, items, new Decimal('2600')).rows.map((r) => r.amount)).toEqual(['130.00', '120.00']);
    // Gross not known yet: last time's dollars.
    expect(deductionsFromPaycheckLines(last, items).rows.map((r) => r.amount)).toEqual(['100.00', '120.00']);
    // An amount typed over the percent last time (75.00 is not 5% of 2,000.00) is copied as it was.
    const typed = [last[0], { ...last[1], amount: '75.00' }];
    expect(deductionsFromPaycheckLines(typed, items, new Decimal('2600')).rows.map((r) => r.amount)).toEqual(['75.00']);

    const rows = [
      { name: '401(k)', amount: '100.00', payrollItemId: 'i-401k' },
      { name: 'Health Insurance', amount: '120.00', payrollItemId: 'i-health' },
      { name: 'Uniform', amount: '100.00', payrollItemId: null },
    ];
    // Hours raised: 2,000.00 -> 2,600.00.
    expect(refreshPercentDeductions(rows, items, new Decimal('2000'), new Decimal('2600')).map((r) => r.amount)).toEqual(['130.00', '120.00', '100.00']);
    // The amount was typed over (not 5% of the old gross): left alone.
    expect(refreshPercentDeductions([{ ...rows[0], amount: '80.00' }], items, new Decimal('2000'), new Decimal('2600'))[0].amount).toBe('80.00');
    // No new gross yet (commission with no amount): left alone.
    expect(refreshPercentDeductions(rows, items, new Decimal('2000'), null)[0].amount).toBe('100.00');
  });
});

describe('which paycheck "Same as last paycheck" copies', () => {
  const checks = [
    { id: 'future', payDate: '2026-12-31T00:00:00.000Z', entryType: 'paycheck' },
    { id: 'bonus', payDate: '2026-12-15T00:00:00.000Z', entryType: 'paycheck' },
    { id: 'regular-b', payDate: '2026-12-15T00:00:00.000Z', entryType: 'paycheck' },
    { id: 'ytd', payDate: '2026-12-10T00:00:00.000Z', entryType: 'ytd_adjustment' },
    { id: 'void', payDate: '2026-12-08T00:00:00.000Z', entryType: 'paycheck', isVoid: true },
    { id: 'regular-a', payDate: '2026-12-01T00:00:00.000Z', entryType: 'paycheck' },
    { id: 'older', payDate: '2026-11-15T00:00:00.000Z', entryType: 'paycheck' },
  ];

  it('real paychecks on or before the run date, newest first, same-day order kept', () => {
    expect(lastPaycheckCandidates(checks, '2026-12-18')).toEqual(['bonus', 'regular-b', 'regular-a']);
    expect(lastPaycheckCandidates(checks, '2026-12-18', 5)).toEqual(['bonus', 'regular-b', 'regular-a', 'older']);
  });

  it('a check dated after the run is not the last paycheck', () => {
    expect(lastPaycheckCandidates(checks, '2026-12-05')).toEqual(['regular-a', 'older']);
    expect(lastPaycheckCandidates(checks, '2026-11-01')).toEqual([]);
  });

  it('a list without dates or types (an older server answer) is taken as it comes', () => {
    expect(lastPaycheckCandidates([{ id: 'pc-9' }, { id: 'pc-8' }], '2026-12-18')).toEqual(['pc-9', 'pc-8']);
  });

  it('only blank lines count as no deductions typed', () => {
    expect(deductionRowsBlank([])).toBe(true);
    expect(deductionRowsBlank([{ name: ' ', amount: '', payrollItemId: null }])).toBe(true);
    expect(deductionRowsBlank([{ name: '', amount: '5', payrollItemId: null }])).toBe(false);
    expect(deductionRowsBlank([{ name: '', amount: '', payrollItemId: 'pi-401k' }])).toBe(false);
  });
});
