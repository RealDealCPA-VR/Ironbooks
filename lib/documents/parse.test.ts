/**
 * Bill / invoice document reading (drag and drop on Enter Bills and Create Invoices): the layout
 * heuristics, the checks on the AI's answer, combining the two, and lines that add up.
 */
import { describe, expect, it } from 'vitest';
import {
  finalizeLines,
  findTerms,
  linesReconcile,
  matchTermsChoice,
  mergeReadings,
  normalizeAiDocument,
  normIsoDay,
  normMoney,
  normQuantity,
  parseDocumentText,
  rowFromLine,
  type ParsedDocument,
} from './parse';

const TODAY = new Date('2026-11-30T12:00:00Z');

const BILL = `ACME OFFICE SUPPLY
42 Industrial Way Suite 3
Springfield IL 62701
(217) 555-0100
INVOICE
Invoice No: A-10442
Invoice Date: 10/14/2026
Due Date: 11/13/2026
Terms: Net 30
Bill To:
Riverside Bakery LLC
9 Main St
Description  Qty  Unit Price  Amount
Copy paper, 10 reams  2  45.00  90.00
Toner cartridge  1  120.50  120.50
Delivery  15.00
Subtotal  225.50
Sales Tax 6.25%  14.09
Total Due  $239.59`;

const INVOICE_DOC = `Riverside Bakery LLC
9 Main St, Springfield IL 62701
INVOICE
Invoice #: 2026-118
Date: November 2, 2026
Bill To:  Ship To:
Harbor Cafe  Harbor Cafe
77 Dock Rd
Terms: Due on receipt
3 Sourdough loaves  6.50  19.50
Croissant tray  48.00
Subtotal  67.50
Tax  5.40
Total  72.90`;

describe('parseDocumentText (heuristics, no AI)', () => {
  it('reads a vendor bill: vendor, number, dates, terms, rows and totals', () => {
    const d = parseDocumentText('bill', BILL, { today: TODAY });
    expect(d.partyName).toBe('Acme Office Supply');
    expect(d.number).toBe('A-10442');
    expect(d.date).toBe('2026-10-14');
    expect(d.dueDate).toBe('2026-11-13');
    expect(d.terms).toBe('Net 30');
    expect(d.subtotal).toBe('225.50');
    expect(d.tax).toBe('14.09');
    expect(d.total).toBe('239.59');
    expect(d.lines).toEqual([
      { description: 'Copy paper, 10 reams', quantity: '2', rate: '45', amount: '90.00' },
      { description: 'Toner cartridge', quantity: '1', rate: '120.5', amount: '120.50' },
      { description: 'Delivery', quantity: null, rate: null, amount: '15.00' },
    ]);
    expect(linesReconcile(d)).toBe(true);
  });

  it('on an invoice document the party is the customer billed, not the issuer at the top', () => {
    const d = parseDocumentText('invoice', INVOICE_DOC, { today: TODAY });
    expect(d.partyName).toBe('Harbor Cafe');
    expect(d.number).toBe('2026-118');
    expect(d.date).toBe('2026-11-02');
    expect(d.terms).toBe('Due on receipt');
    expect(d.lines).toEqual([
      { description: 'Sourdough loaves', quantity: '3', rate: '6.5', amount: '19.50' },
      { description: 'Croissant tray', quantity: null, rate: null, amount: '48.00' },
    ]);
    expect(d.total).toBe('72.90');
  });

  it('finds nothing in empty or junk text (no guesses)', () => {
    const d = parseDocumentText('bill', '', { today: TODAY });
    expect(d).toMatchObject({ partyName: null, number: null, date: null, dueDate: null, terms: null, total: null, lines: [] });
  });
});

describe('table rows', () => {
  it('splits description, quantity, rate and amount, keeping part numbers in the description', () => {
    expect(rowFromLine('Hex bolts M8 4 2.25 9.00')).toEqual({ description: 'Hex bolts M8', quantity: '4', rate: '2.25', amount: '9.00' });
    expect(rowFromLine('Widget model 3000 25.00')).toEqual({ description: 'Widget model 3000', quantity: null, rate: null, amount: '25.00' });
    expect(rowFromLine('Consulting hours 10 1,500.00')).toEqual({ description: 'Consulting hours', quantity: '10', rate: '150', amount: '1500.00' });
  });

  it('skips totals, tax, balances, payments and dates', () => {
    for (const l of ['Subtotal 225.50', 'TOTAL 239.59', 'Sales tax 14.09', 'Balance due 10.00', 'Payment received 50.00', 'Invoice date 10/14/2026 0.00']) {
      expect(rowFromLine(l)).toBeNull();
    }
    expect(rowFromLine('Refund -12.00')).toBeNull();
  });
});

describe('terms', () => {
  it('tidies printed terms', () => {
    expect(findTerms(['TERMS: NET 30 DAYS'])).toBe('Net 30');
    expect(findTerms(['Payment terms 2% 10 Net 30'])).toBe('2% 10, Net 30');
    expect(findTerms(['Payable upon receipt', 'Due upon receipt'])).toBe('Due on receipt');
    expect(findTerms(['Net amount 100.00'])).toBeNull();
  });

  it('matches the Terms list by label or value', () => {
    const choices = [
      { value: 'due_on_receipt', label: 'Due on receipt' },
      { value: 'net_30', label: 'Net 30' },
      { value: '2_10_net_30', label: '2% 10, Net 30' },
    ];
    expect(matchTermsChoice('NET 30 days', choices)?.value).toBe('net_30');
    expect(matchTermsChoice('2% 10, Net 30', choices)?.value).toBe('2_10_net_30');
    expect(matchTermsChoice('Due upon receipt', choices)?.value).toBe('due_on_receipt');
    expect(matchTermsChoice('Net 45', choices)).toBeNull();
    expect(matchTermsChoice(null, choices)).toBeNull();
  });
});

describe('checks on values', () => {
  it('money, quantities and days', () => {
    expect(normMoney('$1,234.5')).toBe('1234.50');
    expect(normMoney('(12.00)')).toBe('-12.00');
    expect(normMoney(19.999)).toBeNull(); // more than 2 decimals is not a printed amount
    expect(normMoney('twelve')).toBeNull();
    expect(normMoney('99999999999999.00')).toBeNull(); // beyond what the books hold
    expect(normQuantity('2.5000')).toBe('2.5');
    expect(normQuantity('0')).toBeNull();
    expect(normIsoDay('2026-02-30')).toBeNull();
    expect(normIsoDay('2026-02-28')).toBe('2026-02-28');
    expect(normIsoDay('03/14/2026')).toBeNull();
  });
});

describe("the AI's answer", () => {
  it('drops values that fail the checks and qty × rate that does not make the amount', () => {
    const d = normalizeAiDocument({
      partyName: '  Acme   Office Supply ',
      number: '#A-10442',
      date: '2026-10-14',
      dueDate: 'next month',
      terms: 'Net 30',
      subtotal: '225.50',
      tax: '-3.00',
      total: 239.59,
      lines: [
        { description: 'Copy paper', quantity: '2', rate: '45.00', amount: '90.00' },
        { description: 'Toner', quantity: '3', rate: '10.00', amount: '120.50' },
        { description: '', amount: '5.00' },
        { description: 'Delivery', amount: 'fifteen' },
        { description: 'Labels', quantity: 4, rate: 2.5 },
        'not a line',
      ],
    });
    expect(d).toMatchObject({ partyName: 'Acme Office Supply', number: 'A-10442', date: '2026-10-14', dueDate: null, tax: null, total: '239.59' });
    expect(d.lines).toEqual([
      { description: 'Copy paper', quantity: '2', rate: '45', amount: '90.00' },
      { description: 'Toner', quantity: null, rate: null, amount: '120.50' },
      { description: 'Labels', quantity: '4', rate: '2.5', amount: '10.00' },
    ]);
  });
});

const doc = (over: Partial<ParsedDocument>): ParsedDocument => ({
  partyName: null,
  number: null,
  date: null,
  dueDate: null,
  terms: null,
  subtotal: null,
  tax: null,
  total: null,
  lines: [],
  ...over,
});
const line = (description: string, amount: string) => ({ description, quantity: null, rate: null, amount });

describe('combining the readings', () => {
  it("prefers the AI's values, the heuristics fill its gaps", () => {
    const heur = doc({ partyName: 'ACME', date: '2026-10-14', total: '100.00', lines: [line('A', '100.00')] });
    const ai = doc({ partyName: 'Acme Office Supply', number: 'A-1', total: '100.00', lines: [line('Paper', '60.00'), line('Toner', '40.00')] });
    const m = mergeReadings(heur, ai);
    expect(m).toMatchObject({ partyName: 'Acme Office Supply', number: 'A-1', date: '2026-10-14', total: '100.00' });
    expect(m.lines.map((l) => l.description)).toEqual(['Paper', 'Toner']);
  });

  it("keeps the heuristics' lines when only they add up to the document", () => {
    const heur = doc({ total: '100.00', lines: [line('A', '100.00')] });
    const ai = doc({ total: '100.00', lines: [line('Made up', '75.00')] });
    expect(mergeReadings(heur, ai).lines).toEqual([line('A', '100.00')]);
    expect(mergeReadings(heur, null)).toBe(heur);
  });
});

describe('finalizeLines', () => {
  it('a bill with sales tax gets a "Sales tax" line so it totals what the vendor billed', () => {
    const r = finalizeLines('bill', doc({ subtotal: '200.00', tax: '12.50', total: '212.50', lines: [line('A', '150.00'), line('B', '50.00')] }), '');
    expect(r.lines.map((l) => [l.description, l.amount])).toEqual([['A', '150.00'], ['B', '50.00'], ['Sales tax', '12.50']]);
    expect(r.notes).toEqual([]);
  });

  it('an invoice leaves the tax to its tax item', () => {
    const r = finalizeLines('invoice', doc({ subtotal: '200.00', tax: '12.50', total: '212.50', lines: [line('A', '200.00')] }), 'Per document');
    expect(r.lines).toEqual([line('A', '200.00')]);
  });

  it('lines that do not add up become one line for the amount, with a note', () => {
    const r = finalizeLines('bill', doc({ total: '300.00', lines: [line('A', '100.00')] }), '');
    expect(r.lines).toEqual([line('', '300.00')]);
    expect(r.notes[0]).toMatch(/came to 100\.00, not the document's 300\.00/);
  });

  it('no lines: one line for the amount (an invoice: before tax)', () => {
    expect(finalizeLines('bill', doc({ total: '42.00' }), '').lines).toEqual([line('', '42.00')]);
    expect(finalizeLines('invoice', doc({ total: '107.00', tax: '7.00' }), 'Per document 9').lines).toEqual([line('Per document 9', '100.00')]);
    expect(finalizeLines('bill', doc({}), '').lines).toEqual([]);
  });
});
