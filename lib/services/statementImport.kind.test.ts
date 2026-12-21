/**
 * Which way a statement's signs read for a bank account (statementImport.statementKindFor). A line
 * of credit or loan is a liability like a card: it used to be read as a checking account, so every
 * advance came in as money received and every payment as money spent.
 */
import { describe, expect, it } from 'vitest';
import { parseStatementText } from '@/lib/statements/parse';
import { statementKindFor } from './statementImport';

describe('statementKindFor', () => {
  it('a card and any other liability account read as a card statement', () => {
    expect(statementKindFor({ type: 'liability', subtype: 'credit_card' })).toBe('card');
    expect(statementKindFor({ type: 'liability', subtype: 'line_of_credit' })).toBe('card');
    expect(statementKindFor({ type: 'liability', subtype: 'long_term_liabilities' })).toBe('card');
    expect(statementKindFor({ type: 'liability', subtype: null })).toBe('card');
  });

  it('checking, savings and other asset accounts read as a bank statement', () => {
    expect(statementKindFor({ type: 'asset', subtype: 'checking' })).toBe('bank');
    expect(statementKindFor({ type: 'asset', subtype: 'savings' })).toBe('bank');
    expect(statementKindFor({ type: 'asset', subtype: null })).toBe('bank');
  });

  it('a line of credit statement: an advance is money out of the account, a payment money in', () => {
    const lines = `Statement Period: 01/01/2026 through 01/31/2026
Previous Balance $1,000.00
Payments and Credits
01/10 PAYMENT THANK YOU -200.00
Purchases and Advances
01/15 ADVANCE TO CHECKING 500.00
New Balance $1,300.00`
      .split('\n')
      .map((text) => ({ text }));
    const p = parseStatementText(lines, { kind: statementKindFor({ type: 'liability', subtype: 'line_of_credit' }) });
    const byText = Object.fromEntries(p.rows.map((r) => [r.description, r.amount]));
    expect(Number(byText['ADVANCE TO CHECKING'])).toBeLessThan(0);
    expect(Number(byText['PAYMENT THANK YOU'])).toBeGreaterThan(0);
  });
});
