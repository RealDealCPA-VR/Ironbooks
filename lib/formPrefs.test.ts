import { afterEach, describe, expect, it, vi } from 'vitest';
import { classWarningApplies, confirmClassAssigned } from './formPrefs';
import { DEFAULT_COMPANY_PREFERENCES, DEFAULT_MY_PREFERENCES } from './preferences';
import type { PreferencesState } from './usePreferences';

const prefsWith = (company: Partial<PreferencesState['company']>): PreferencesState => ({
  company: { ...DEFAULT_COMPANY_PREFERENCES, ...company },
  my: DEFAULT_MY_PREFERENCES,
  loaded: true,
  today: '2026-12-20',
});
const warnOn = prefsWith({ classTrackingEnabled: true, warnUnassignedClass: true });

/** Answer window.confirm with `answer`, recording each question. */
function answerConfirm(answer: boolean): string[] {
  const asked: string[] = [];
  vi.stubGlobal('window', { confirm: (message: string) => (asked.push(message), answer) });
  return asked;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('classWarningApplies', () => {
  it('only with class tracking and the warning both on, and no class', () => {
    expect(classWarningApplies(null, warnOn)).toBe(true);
    expect(classWarningApplies('k1', warnOn)).toBe(false);
    expect(classWarningApplies(null, prefsWith({ classTrackingEnabled: true, warnUnassignedClass: false }))).toBe(false);
    expect(classWarningApplies(null, prefsWith({ classTrackingEnabled: false, warnUnassignedClass: true }))).toBe(false);
  });
});

// Gap audit F35-01: sales receipts, credit memos, estimates, vendor credits and purchase orders
// saved with no class and no warning. Their forms now call confirmClassAssigned before saving.
describe('confirmClassAssigned', () => {
  it('asks nothing while the preference is off', () => {
    const asked = answerConfirm(false);
    expect(confirmClassAssigned(null, prefsWith({ classTrackingEnabled: true }), [{ classId: null }])).toBe(true);
    expect(asked).toEqual([]);
  });

  it('a form whose only class is the transaction one: asks when it is empty, and Cancel stops the save', () => {
    const asked = answerConfirm(false);
    expect(confirmClassAssigned('', warnOn)).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('This transaction has no class');
    expect(asked[0]).toContain('Save anyway?');
    expect(confirmClassAssigned('k1', warnOn)).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('OK saves anyway', () => {
    const asked = answerConfirm(true);
    expect(confirmClassAssigned(null, warnOn)).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('lines: each needs a class unless the transaction has one', () => {
    const asked = answerConfirm(false);
    // Every line has its own class: nothing to ask.
    expect(confirmClassAssigned(null, warnOn, [{ classId: 'k1' }, { classId: 'k2' }])).toBe(true);
    expect(asked).toEqual([]);
    // The transaction's class covers the lines left blank (the services fill it in).
    expect(confirmClassAssigned('k1', warnOn, [{ classId: null }, {}])).toBe(true);
    expect(asked).toEqual([]);
    // One of two lines has none.
    expect(confirmClassAssigned(null, warnOn, [{ classId: 'k1' }, { classId: '' }])).toBe(false);
    expect(asked[0]).toContain('One line has no class');
    // Two lines have none.
    expect(confirmClassAssigned(null, warnOn, [{}, { classId: null }])).toBe(false);
    expect(asked[1]).toContain('2 lines have no class');
  });
});
