/**
 * Conversion Assistant, phase 1 (identify.ts): each QuickBooks export is recognised by what it
 * is, with its dates, and a bad file gets a plain reason and the way to export it again.
 */
import { describe, it, expect } from 'vitest';
import { SAMPLE_GL, accountListCsv, glCsv, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { identifyFile, identifyFiles } from './identify';

const enc = (s: string) => new TextEncoder().encode(s);

const OPEN_INVOICES_CSV = [
  '"Acme Test Co"',
  '"Open Invoices"',
  '"As of December 31, 2025"',
  ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance',
  'Acme,,,,,,,,',
  ',,Invoice,11/15/2025,1001,Net 30,12/15/2025,16,"1,000.00"',
  ',,Invoice,12/01/2025,1002,Net 30,12/31/2025,,700.00',
  'Total Acme,,,,,,,,"1,700.00"',
  'TOTAL,,,,,,,,"1,700.00"',
].join('\n');

const UNPAID_BILLS_CSV = [
  '"Acme Test Co"',
  '"Unpaid Bills Detail"',
  '"As of December 31, 2025"',
  ',Type,Date,Num,Due Date,Aging,Open Balance',
  'Office Depot,,,,,,',
  ',Bill,12/05/2025,INV-77,01/04/2026,,250.00',
  'Total Office Depot,,,,,,250.00',
  'TOTAL,,,,,,250.00',
].join('\n');

const IIF_LISTS = [
  '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
  'ACCNT\tChecking\tBANK\t10100',
  '!CUST\tNAME',
  'CUST\tAcme',
  '!VEND\tNAME',
  'VEND\tOffice Depot',
  '',
].join('\n');

describe('identify QuickBooks exports', () => {
  it('Trial Balance: kind, as-of date and accounts', async () => {
    const f = await identifyFile({ name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) });
    expect(f.kind).toBe('trial-balance');
    expect(f.dates.asOf).toBe('2024-03-31');
    expect(f.label).toBe('Trial Balance as of Mar 31, 2024');
    expect(f.count).toBeGreaterThan(5);
    expect(f.problems).toEqual([]);
  });

  it('a cash-basis Trial Balance says how to run it on accrual', async () => {
    const csv = trialBalanceCsv(SAMPLE_GL).replace('As of March 31, 2024', 'Cash Basis As of March 31, 2024');
    const f = await identifyFile({ name: 'tb.csv', bytes: enc(csv) });
    expect(f.kind).toBe('trial-balance');
    expect(f.basis).toBe('cash');
    expect(f.problems.join(' ')).toMatch(/accrual basis/i);
  });

  it('General Ledger: kind and period', async () => {
    const f = await identifyFile({ name: 'GL.csv', bytes: enc(glCsv(SAMPLE_GL)) });
    expect(f.kind).toBe('general-ledger');
    expect(f.dates.start).toBe('2024-01-01');
    expect(f.dates.end).toBe('2024-03-31');
    expect(f.problems).toEqual([]);
  });

  it('Account Listing', async () => {
    const f = await identifyFile({ name: 'accounts.csv', bytes: enc(accountListCsv(SAMPLE_GL)) });
    expect(f.kind).toBe('account-list');
    expect(f.count).toBe(SAMPLE_GL.accounts.length);
  });

  it('Open Invoices and Unpaid Bills are told apart', async () => {
    const [inv, bills] = await identifyFiles([
      { name: 'open invoices.csv', bytes: enc(OPEN_INVOICES_CSV) },
      { name: 'unpaid bills.csv', bytes: enc(UNPAID_BILLS_CSV) },
    ]);
    expect(inv.kind).toBe('open-invoices');
    expect(inv.count).toBe(2);
    expect(inv.dates.asOf).toBe('2025-12-31');
    expect(bills.kind).toBe('unpaid-bills');
    expect(bills.count).toBe(1);
  });

  it('IIF lists: the lists inside are named', async () => {
    const f = await identifyFile({ name: 'lists.IIF', bytes: enc(IIF_LISTS) });
    expect(f.kind).toBe('iif-lists');
    expect(f.label).toBe('QuickBooks lists: chart of accounts, customers, vendors');
  });

  it("QuickBooks' own company file, an old .xls and a random CSV get a reason, never an error", async () => {
    const qbw = await identifyFile({ name: 'Acme.QBW', bytes: enc('x') });
    expect(qbw.kind).toBe('unknown');
    expect(qbw.problems[0]).toMatch(/only QuickBooks can open/);
    const xls = await identifyFile({ name: 'old.xls', bytes: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0]) });
    expect(xls.kind).toBe('unknown');
    expect(xls.problems[0]).toMatch(/\.xlsx/);
    const junk = await identifyFile({ name: 'notes.csv', bytes: enc('a,b\n1,2\n') });
    expect(junk.kind).toBe('unknown');
    expect(junk.problems[0]).toMatch(/Trial Balance/);
  });
});
