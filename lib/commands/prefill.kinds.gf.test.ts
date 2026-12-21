/**
 * The prefill hand-off accepts exactly the kinds that have a page (PREFILL_KINDS, from
 * PREFILL_PATHS): every form the command bar can resolve to is one of them, each round-trips
 * through sessionStorage to its own page, and a kind with no page is refused.
 */
import { describe, expect, it } from 'vitest';
import { FORM_KINDS } from './intent';
import { PREFILL_KINDS, PREFILL_PATHS, formPrefillSchema, stashPrefill, takePrefill, type PrefillKind } from './prefill';

function memStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

describe('prefill kinds', () => {
  it('are the forms with a page, and the schema takes exactly those', () => {
    expect([...PREFILL_KINDS].sort()).toEqual(Object.keys(PREFILL_PATHS).sort());
    expect([...formPrefillSchema.shape.kind.options].sort()).toEqual([...PREFILL_KINDS].sort());
    for (const k of PREFILL_KINDS) expect(PREFILL_PATHS[k]).toMatch(/^\/[a-z-]+$/);
  });

  it('cover every form the command bar can resolve to', () => {
    for (const k of FORM_KINDS) expect(PREFILL_KINDS).toContain(k);
  });

  it('each kind round-trips to its own page; a kind with no page is refused', () => {
    for (const kind of PREFILL_KINDS) {
      const s = memStorage();
      expect(stashPrefill(s, { kind, lines: [] }, 1000)).toBe(true);
      const other = PREFILL_KINDS.find((k) => k !== kind) as PrefillKind;
      expect(takePrefill(s, other, 1000)).toBeNull();
      expect(takePrefill(s, kind, 1000)).toMatchObject({ kind });
    }
    const s = memStorage();
    expect(stashPrefill(s, { kind: 'paycheck' as PrefillKind, lines: [] }, 1000)).toBe(false);
    expect(formPrefillSchema.safeParse({ kind: 'journal', lines: [] }).success).toBe(false);
  });
});
