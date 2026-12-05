/**
 * Conversion Assistant (identify.ts), 1.8.13 import fixes: a General Ledger for one whole month is
 * titled "January 2024". The General Ledger import reads that title row by row and finds the
 * month; the assistant read the title block as one text ("Review Co General Ledger January 2024"),
 * where the month is not found, and turned the file down with "The report's dates were not found".
 *
 * Every other title is read as it was: the whole block first, then row by row.
 */
import { describe, it, expect } from 'vitest';
import { SAMPLE_GL, glCsv, glGrid } from '@/test/fixtures/qbGlFixtures';
import { parseGlGrid } from '../qbGlParse';
import { identifyFile } from './identify';

const enc = (s: string) => new TextEncoder().encode(s);
const gl = (periodLabel: string, company = 'Review Co') => ({ ...SAMPLE_GL, company, periodLabel });
const identify = (periodLabel: string, company?: string) => identifyFile({ name: 'GL.csv', bytes: enc(glCsv(gl(periodLabel, company))) });

describe('a General Ledger titled with one month', () => {
  it('is given its dates, the same ones the General Ledger import reads', async () => {
    const f = await identify('January 2024');
    expect(f.kind).toBe('general-ledger');
    expect(f.dates).toEqual({ start: '2024-01-01', end: '2024-01-31' });
    expect(f.problems).toEqual([]);
    expect(f.label).toBe('General Ledger, Jan 1, 2024 to Jan 31, 2024');
    // What the import itself reads from the same rows.
    const report = parseGlGrid(glGrid(gl('January 2024')).map((cells) => ({ cells })));
    expect(report.period).toMatchObject({ start: f.dates.start, end: f.dates.end });
  });

  it('a short month name and a leap February are read too', async () => {
    expect((await identify('Feb 2024')).dates).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect((await identify('Sept. 2025')).dates).toEqual({ start: '2025-09-01', end: '2025-09-30' });
  });

  it('a title that only looks like a month is still turned down, with the way to export it again', async () => {
    // "Review 2024" is not a month; nothing else in the block is a period.
    const f = await identify('Review 2024');
    expect(f.kind).toBe('general-ledger');
    expect(f.dates).toEqual({});
    expect(f.problems.join(' ')).toMatch(/The report's dates were not found/);
  });
});

describe('titles read before are read the same', () => {
  const cases: Array<[string, { start?: string; end?: string }]> = [
    ['January 1 through March 31, 2024', { start: '2024-01-01', end: '2024-03-31' }],
    ['January 1, 2023 through June 30, 2024', { start: '2023-01-01', end: '2024-06-30' }],
    ['January through December 2024', { start: '2024-01-01', end: '2024-12-31' }],
    ['07/01/2024 - 12/31/2024', { start: '2024-07-01', end: '2024-12-31' }],
  ];
  for (const [label, dates] of cases) {
    it(label, async () => {
      const f = await identify(label);
      expect(f.kind).toBe('general-ledger');
      expect(f.dates).toEqual(dates);
      expect(f.problems).toEqual([]);
    });
  }

  it('"As of" gives the end and the as-of date', async () => {
    const f = await identify('As of December 31, 2025');
    expect(f.dates).toEqual({ end: '2025-12-31', asOf: '2025-12-31' });
    expect(f.problems).toEqual([]);
  });

  it("a period the whole block gives is kept, even when one row alone would read as a month", async () => {
    // The company is named like a month; the report's own period is on the next rows.
    const f = await identify('January 1 through March 31, 2024', 'March 2020');
    expect(f.dates).toEqual({ start: '2024-01-01', end: '2024-03-31' });
  });
});
