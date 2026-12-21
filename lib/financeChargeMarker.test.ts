/** The finance-charge marker of an invoice memo (lib/financeChargeMarker.ts). */
import { describe, expect, it } from 'vitest';
import { fcMarkersOf, memoKeepingFcMarkers } from './financeChargeMarker';

describe('finance-charge marker', () => {
  it('reads the markers of a memo', () => {
    expect(fcMarkersOf('Finance charge assessed 2026-03-02 [FC:2026-03]')).toEqual(['[FC:2026-03]']);
    expect(fcMarkersOf('[FC:2026-03] and [FC:2026-03] and [FC:2026-04]')).toEqual(['[FC:2026-03]', '[FC:2026-04]']);
    expect(fcMarkersOf('Thank you')).toEqual([]);
    expect(fcMarkersOf(null)).toEqual([]);
  });

  it('an ordinary invoice keeps its memo as typed', () => {
    expect(memoKeepingFcMarkers(null, 'Thank you for your business')).toBe('Thank you for your business');
    expect(memoKeepingFcMarkers('Old memo', 'New memo')).toBe('New memo');
    expect(memoKeepingFcMarkers('Old memo', '')).toBeNull();
    expect(memoKeepingFcMarkers(null, null)).toBeNull();
  });

  it('a marker typed on an ordinary invoice is dropped', () => {
    expect(memoKeepingFcMarkers(null, 'Net 30 [FC:2026-03]')).toBe('Net 30');
    expect(memoKeepingFcMarkers('Net 30', '[FC:2026-03]')).toBeNull();
  });

  it('a finance-charge invoice keeps its marker whatever is typed', () => {
    const stored = 'Finance charge assessed 2026-03-02 [FC:2026-03]';
    expect(memoKeepingFcMarkers(stored, 'Late fee for February')).toBe('Late fee for February [FC:2026-03]');
    expect(memoKeepingFcMarkers(stored, '')).toBe('[FC:2026-03]');
    expect(memoKeepingFcMarkers(stored, null)).toBe('[FC:2026-03]');
    // Saved again unchanged, or with another month typed in: still its own marker, once.
    expect(memoKeepingFcMarkers(stored, stored)).toBe(stored);
    expect(memoKeepingFcMarkers(stored, 'Late fee [FC:2026-07]')).toBe('Late fee [FC:2026-03]');
  });
});
