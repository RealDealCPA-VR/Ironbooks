/**
 * The 1099 threshold by year: $600 through 2025, $2,000 for 2026, $2,100 for 2027 (IRS Publication
 * 15 for 2027, see lib/form1099Threshold.ts). The worksheet, the 1099 data file page and the
 * 1099-NEC PDF said $2,000 for 2027 and every later year, with no word that the IRS adjusts it
 * for inflation each year after 2026.
 */
import { describe, expect, it } from 'vitest';
import { drawnText } from '@/test/helpers/pdfDrawnText';
import { necThresholdNote, render1099NecPdf } from '@/lib/pdf/form1099';
import { threshold1099 } from '@/lib/services/statements';
import { LAST_PUBLISHED_1099_YEAR, threshold1099Amount, threshold1099Label, thresholdNote1099 } from './form1099Threshold';

describe('1099 threshold by year', () => {
  it.each([
    [2020, '600', '$600'],
    [2025, '600', '$600'],
    [2026, '2000', '$2,000'],
    [2027, '2100', '$2,100'],
  ])('%i: %s', (year, amount, label) => {
    expect(threshold1099Amount(year)).toBe(amount);
    expect(threshold1099Label(year)).toBe(label);
    expect(threshold1099(year).toFixed(2)).toBe(Number(amount).toFixed(2));
    // A published year needs no caution.
    expect(thresholdNote1099(year)).toBeNull();
  });

  it('a year the IRS has not published yet uses the latest amount and says so', () => {
    const next = LAST_PUBLISHED_1099_YEAR + 1;
    expect(threshold1099Amount(next)).toBe(threshold1099Amount(LAST_PUBLISHED_1099_YEAR));
    expect(thresholdNote1099(next)).toContain(`has not yet published it for ${next}`);
    expect(thresholdNote1099(next)).toContain(`$2,100 is the amount for ${LAST_PUBLISHED_1099_YEAR}`);
    expect(thresholdNote1099(Number.NaN)).toBeNull();
  });

  it('the 1099-NEC note: $2,100 for 2027; a later year adds the caution, wrapped on the page', async () => {
    expect(necThresholdNote(2027)).toBe('Note: IRS requires 1099-NEC for nonemployee compensation totalling $2,100 or more in calendar year 2027.');
    expect(necThresholdNote(2028)).toContain('$2,100 or more in calendar year 2028.');
    expect(necThresholdNote(2028)).toContain('has not yet published it for 2028');

    const form = (year: number) =>
      render1099NecPdf({
        company: { name: 'Payer Co' },
        vendor: { name: 'Pat Contractor', taxId: '***-**-6789', addressLines: ['1 Main St'] },
        year,
        nonemployeeComp: '2500.00',
      });
    const t2027 = await drawnText(await form(2027));
    expect(t2027.some((i) => i.text.includes('$2,100 or more in calendar year 2027.'))).toBe(true);
    expect(t2027.some((i) => i.text.includes('$2,000'))).toBe(false);

    const t2028 = await drawnText(await form(2028));
    const noteLines = t2028.filter((i) => i.size === 8 && i.x === 48 && i.y > 100).map((i) => i.text);
    expect(noteLines.join(' ')).toContain('has not yet published it for 2028');
    // Every line of the note stays inside the right margin.
    for (const i of t2028.filter((x) => x.size === 8 && x.x === 48)) expect(i.right).toBeLessThanOrEqual(612 - 48 + 0.5);
  });
});
