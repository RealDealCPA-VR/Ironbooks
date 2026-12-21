import { describe, expect, it } from 'vitest';
import { exportNotes, withNoteRows } from './exportNotes';

describe('report notes in exports', () => {
  it('keeps real notes once each', () => {
    expect(exportNotes([' Only the first 50,000 lines were included. ', '', null, undefined, 'Only the first 50,000 lines were included.'])).toEqual([
      'Only the first 50,000 lines were included.',
    ]);
    expect(exportNotes(undefined)).toEqual([]);
  });

  it('a CSV ends with a blank row and the notes; without notes it is unchanged', () => {
    const rows = [
      ['Rent', '400.00'],
      ['Total', '400.00'],
    ];
    expect(withNoteRows(rows, ['Cut short.'])).toEqual([['Rent', '400.00'], ['Total', '400.00'], [], ['Cut short.']]);
    expect(withNoteRows(rows, [])).toEqual(rows);
    expect(withNoteRows(rows, undefined)).toEqual(rows);
  });
});
