/**
 * Gap audit B087 (F11-08, F14-05, F35-04, F46-09, F50-04): My Preferences > Spelling offered
 * three "Ignore words ..." switches that were saved and never read. The computer's own spell
 * checker decides those words, so the tab now explains that in a note instead of offering them.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_MY_PREFERENCES, PREFERENCE_CATEGORIES, resolveMyPreferences } from './preferences';
import { FIELD_META } from './preferenceFields';
import { myPreferencesSchema } from './validation/prefs';

const INERT = ['spellIgnoreUppercase', 'spellIgnoreWithNumbers', 'spellIgnoreInternetAddresses', 'keepQuickBooksRunning'];

describe('Spelling preferences offer only what works', () => {
  const spelling = PREFERENCE_CATEGORIES.find((c) => c.id === 'spelling')!;

  it('the Spelling tab offers only the spell-check switch', () => {
    expect(spelling.company).toEqual([]);
    expect(spelling.my).toEqual(['spellCheckEnabled']);
  });

  it('no tab offers a preference that nothing reads', () => {
    for (const c of PREFERENCE_CATEGORIES) {
      for (const k of [...c.company, ...c.my] as string[]) expect(INERT, `${c.label} offers ${k}`).not.toContain(k);
    }
    for (const k of INERT) expect(FIELD_META[k], `FIELD_META.${k}`).toBeUndefined();
  });

  it('the note names the three QuickBooks choices and says who decides them', () => {
    const note = spelling.notes?.my ?? '';
    expect(note).toContain('Ignore words in UPPERCASE');
    expect(note).toContain('Ignore words with numbers');
    expect(note).toContain('Ignore internet addresses');
    expect(note).toContain('spell checker built into your computer');
    expect(note).toContain('Add to Dictionary');
  });

  it('saved values and callers that still send the keys keep working', () => {
    expect(myPreferencesSchema.safeParse({ spellIgnoreUppercase: false, keepQuickBooksRunning: true }).success).toBe(true);
    const m = resolveMyPreferences({ spellIgnoreWithNumbers: false });
    expect(m.spellIgnoreWithNumbers).toBe(false);
    expect(m.spellCheckEnabled).toBe(DEFAULT_MY_PREFERENCES.spellCheckEnabled);
  });
});
