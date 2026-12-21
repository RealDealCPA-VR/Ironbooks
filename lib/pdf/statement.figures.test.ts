/**
 * Printed customer statement: each transaction's amount sits under CHARGES or CREDITS on its own
 * row, the running balance under BALANCE, and Amount Due is the closing balance
 * (test/helpers/pdfDrawnText). Before this, the statement PDF test checked only the bytes.
 */
import { describe, expect, it } from 'vitest';
import { drawnText, onlyText, sameRow, type DrawnText } from '@/test/helpers/pdfDrawnText';
import type { CustomerStatement } from '@/lib/services/statements';
import { renderStatementPdf } from './statement';

const statement: CustomerStatement = {
  customer: { id: 'cust-1', displayName: 'Jane Smith', companyName: 'Smith LLC', email: 'jane@smith.test' },
  from: '2026-01-01',
  to: '2026-06-30',
  openingBalance: '250.01',
  lines: [
    { date: '2026-03-15', type: 'invoice', ref: '1001', amount: '1500.02', runningBalance: '1750.03' },
    { date: '2026-04-01', type: 'payment', ref: 'PMT-7', amount: '750.04', runningBalance: '999.99' },
    { date: '2026-04-20', type: 'credit_memo', ref: 'CM-3', amount: '100.05', runningBalance: '899.94' },
    { date: '2026-05-02', type: 'general_journal', ref: 'GJ-9', amount: '-50.06', runningBalance: '849.88' },
    { date: '2026-05-10', type: 'bounced_check', ref: 'PMT-7', amount: '25.07', runningBalance: '874.95' },
  ],
  closingBalance: '874.95',
};

/** The cells of the row whose Ref # is `ref` (or whose type is `type` when ref repeats). */
function row(t: DrawnText[], type: string, ref?: string): DrawnText[] {
  const typeCell = t.filter((i) => i.text === type);
  const hit = ref ? typeCell.find((i) => sameRow(t, i).some((c) => c.text === ref)) : typeCell[0];
  if (!hit) throw new Error(`no ${type} ${ref ?? ''} row`);
  return sameRow(t, hit);
}

describe('statement figures', () => {
  it('charges, credits and balances sit in their own columns, row by row', async () => {
    const t = await drawnText(await renderStatementPdf(statement, 'Acme Corp'));
    const charges = onlyText(t, 'CHARGES');
    const credits = onlyText(t, 'CREDITS');
    const balance = onlyText(t, 'BALANCE');
    const cellUnder = (cells: DrawnText[], head: DrawnText) => cells.find((c) => Math.abs(c.right - head.right) < 0.5)?.text ?? null;

    const expected: Array<[string, string | undefined, string | null, string | null, string]> = [
      ['Balance forward', undefined, null, null, '$250.01'],
      ['Invoice', '1001', '$1,500.02', null, '$1,750.03'],
      ['Payment', 'PMT-7', null, '$750.04', '$999.99'],
      ['Credit Memo', 'CM-3', null, '$100.05', '$899.94'],
      // A General Journal line is signed: minus is a credit.
      ['General Journal', 'GJ-9', null, '$50.06', '$849.88'],
      ['Returned Check', 'PMT-7', '$25.07', null, '$874.95'],
    ];
    let y = charges.y;
    for (const [type, ref, charge, credit, bal] of expected) {
      const cells = row(t, type, ref);
      expect(cellUnder(cells, charges), `${type} charge`).toBe(charge);
      expect(cellUnder(cells, credits), `${type} credit`).toBe(credit);
      expect(cellUnder(cells, balance), `${type} balance`).toBe(bal);
      // Rows print in date order, top to bottom.
      expect(cells[0].y).toBeLessThan(y);
      y = cells[0].y;
    }

    const due = sameRow(t, onlyText(t, 'Amount Due'));
    expect(due.map((i) => i.text)).toEqual(['Amount Due', '$874.95']);
    expect(due[1].y).toBeLessThan(y);
  });

  it('prints in the home currency it is given', async () => {
    const t = await drawnText(await renderStatementPdf(statement, 'Acme Corp', null, undefined, 'EUR'));
    expect(sameRow(t, onlyText(t, 'Amount Due')).map((i) => i.text)).toEqual(['Amount Due', '€874.95']);
  });
});
