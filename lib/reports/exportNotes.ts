/**
 * A report's notes in its exports.
 *
 * The notes under a report say what the numbers leave out: "Only the first 50,000 lines were
 * included", a cash-basis caveat. They were on the screen only, so an exported file of a report
 * that had been cut short looked complete. Every export (CSV, Excel, PDF) now ends with them.
 */

/** The notes worth printing: trimmed, no blanks, no repeats. */
export function exportNotes(notes: readonly (string | null | undefined)[] | null | undefined): string[] {
  const out: string[] = [];
  for (const n of notes ?? []) {
    const t = (n ?? '').trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Rows for a CSV: the given rows, then a blank row and one row per note (none: rows unchanged). */
export function withNoteRows<T>(rows: readonly T[][], notes: readonly (string | null | undefined)[] | null | undefined): Array<Array<T | string>> {
  const kept = exportNotes(notes);
  if (kept.length === 0) return rows.map((r) => [...r]);
  return [...rows.map((r) => [...r]), [], ...kept.map((n) => [n])];
}
