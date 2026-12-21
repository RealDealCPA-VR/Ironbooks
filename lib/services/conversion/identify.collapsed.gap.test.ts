/**
 * Gap audit F03-04: a Trial Balance exported with its sub-accounts collapsed posts each parent's
 * rolled-up total to the parent, and the report card still says it matches (it compares with the
 * same file). With the lists IIF beside it, the plan now says so in a note (identify.ts
 * collapsedTrialBalanceParents), and the export checklist asks for every sub-account showing.
 */
import { describe, expect, it } from 'vitest';
import Papa from 'papaparse';
import { Money } from '@/lib/money';
import { parseAccountPath, type RefAccount } from '../qbGlParse';
import { SAMPLE_GL } from '@/test/fixtures/qbGlFixtures';
import { SAMPLE_ENDING, conversionSampleFiles } from '@/test/fixtures/conversionSample';
import { collapsedTrialBalanceNote, collapsedTrialBalanceParents, identifyFiles } from './identify';
import { planConversion } from './run';

const acct = (path: string): RefAccount => ({ segments: parseAccountPath(path), qbType: null, balance: '1.00' });
const enc = (s: string) => new TextEncoder().encode(s);

/** The sample's Trial Balance as QuickBooks prints it with its rows collapsed: parents only, each with its sub-accounts' balances. */
function collapsedTrialBalanceCsv(): string {
  const rows: string[][] = [[SAMPLE_GL.company], ['Trial Balance'], ['As of March 31, 2024'], ['', 'Mar 31, 24', ''], ['', 'Debit', 'Credit']];
  for (const a of SAMPLE_GL.accounts.filter((x) => !x.parent)) {
    const kids = SAMPLE_GL.accounts.filter((x) => x.parent === a.number);
    const b = [a, ...kids].reduce((sum, x) => sum.plus(SAMPLE_ENDING.get(x.number)!), Money.of(0));
    if (b.isZero()) continue;
    rows.push([`${a.number} · ${a.name}`, b.isPositive() ? b.toFixed(2) : '', b.isNegative() ? b.negated().toFixed(2) : '']);
  }
  rows.push(['TOTAL', '', '']);
  return Papa.unparse(rows);
}

describe('a Trial Balance with its sub-accounts collapsed', () => {
  it('is found from the chart of accounts: parents on the report, none of their sub-accounts', () => {
    const chart = ['Checking', 'Utilities', 'Utilities:Electric', 'Utilities:Gas', 'Auto', 'Auto:Fuel'].map(acct);
    expect(collapsedTrialBalanceParents(['Checking', 'Utilities', 'Auto'].map(acct), chart)).toEqual(['Utilities', 'Auto']);
    // Expanded, by full name or laid out with indents (the sub-account's own name): nothing to say.
    expect(collapsedTrialBalanceParents(['Checking', 'Utilities', 'Utilities:Electric'].map(acct), chart)).toEqual([]);
    expect(collapsedTrialBalanceParents(['Checking', 'Utilities', 'Electric'].map(acct), chart)).toEqual([]);
    // A chart with no sub-accounts, or a report without the parents: nothing to say.
    expect(collapsedTrialBalanceParents(['Checking'].map(acct), ['Checking', 'Rent'].map(acct))).toEqual([]);
    expect(collapsedTrialBalanceParents(['Checking'].map(acct), chart)).toEqual([]);
  });

  it('the note names the parents, says how to export again, and that all-zero sub-accounts are fine', () => {
    const note = collapsedTrialBalanceNote(['Utilities', 'Auto', 'Sales', 'Payroll Expenses'])!;
    expect(note).toContain('"Utilities", "Auto", "Sales" and 1 more');
    expect(note).toContain('Reports → Accountant & Taxes → Trial Balance');
    expect(note).toMatch(/collapsed/);
    expect(note).toMatch(/all zero on that day, there is nothing to do/);
    expect(collapsedTrialBalanceNote([])).toBeNull();
  });

  it('the plan says so in a note, and the conversion is not stopped', async () => {
    const files = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.name === 'Trial Balance.csv' ? collapsedTrialBalanceCsv() : f.text) }));
    const tb = (await identifyFiles(files)).find((f) => f.kind === 'trial-balance')!;
    expect(tb.notes?.[0]).toMatch(/sub-accounts under "Sales", "Automobile"/);
    const plan = await planConversion(files);
    expect(plan.problems).toEqual([]);
    expect(plan.notes.some((n) => n.startsWith('Trial Balance.csv: ') && /collapsed/.test(n))).toBe(true);
  });

  it('the sample, exported with every sub-account, has no such note', async () => {
    const files = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));
    expect((await identifyFiles(files)).every((f) => !f.notes)).toBe(true);
    const plan = await planConversion(files);
    expect(plan.notes.some((n) => /collapsed/.test(n))).toBe(false);
  });

  it('without a lists IIF there is no chart to compare with, so nothing is said', async () => {
    const files = conversionSampleFiles()
      .filter((f) => f.name !== 'Lists.IIF')
      .map((f) => ({ name: f.name, bytes: enc(f.name === 'Trial Balance.csv' ? collapsedTrialBalanceCsv() : f.text) }));
    expect((await identifyFiles(files)).every((f) => !f.notes)).toBe(true);
  });
});
