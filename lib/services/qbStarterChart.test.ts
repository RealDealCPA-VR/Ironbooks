/**
 * "Replace Ironbooks' starter chart of accounts" on a QuickBooks chart import (qbStarterChart.ts):
 * the client's chart replaces the 25 starter accounts instead of landing next to them.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, accounts } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importIIF, importAccountsCSV } from './qbImport';
import { postJournalEntry } from './posting';
import { iifTypeFor } from './qbStarterChart';
import { resolveSystemAccount, systemAccountIdByCode } from './accountRoles';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createInvoice } from './invoices';
import { createBill } from './bills';
import { invoices, bills, journalEntryLines } from '@/lib/db/schema';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-qbstarterchart');
let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Starter Chart Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

/** The chart as the Chart of Accounts shows it (active accounts). */
async function chart(ctx: ServiceContext) {
  return (await allAccounts(ctx)).filter((r) => r.isActive);
}

async function allAccounts(ctx: ServiceContext) {
  return db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      parentId: accounts.parentId,
      isActive: accounts.isActive,
    })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
}

// A QuickBooks Desktop "Lists to IIF Files" chart, with QuickBooks' own names.
const QB_CHART = [
  '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
  'ACCNT\tFirst National Checking\tBANK\t10100',
  'ACCNT\tAccounts Receivable - Trade\tAR\t11000',
  'ACCNT\tUndeposited Funds\tOCASSET\t12000',
  'ACCNT\tAccounts Payable\tAP\t20000',
  'ACCNT\tOpening Balance Equity\tEQUITY\t30000',
  'ACCNT\tRetained Earnings\tEQUITY\t32000',
  'ACCNT\tConstruction Income\tINC\t40100',
  'ACCNT\tJob Materials\tCOGS\t50100',
  'ACCNT\tOffice Supplies\tEXP\t64900',
  'ACCNT\tOffice Supplies:Printer Ink\tEXP\t64910',
  'ACCNT\tAutomobile Expense\tEXP\t60100',
  '',
].join('\n');

describe('replace the starter chart on a QuickBooks chart import', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);
    const [user] = await db
      .insert(users)
      .values({ email: 'starterchart@test.local', name: 'Starter Chart', passwordHash: 'x' })
      .returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('IIF: the QuickBooks chart replaces the starter chart, numbers and all', async () => {
    const ctx = await newCompany();
    const counts = await importIIF(ctx, QB_CHART, { replaceStarterChart: true });
    const rows = await chart(ctx);
    const names = rows.map((r) => r.name);
    const byCode = new Map(rows.map((r) => [r.code, r]));

    // The client's accounts are all there.
    for (const qb of [
      'First National Checking',
      'Accounts Receivable - Trade',
      'Opening Balance Equity',
      'Construction Income',
      'Job Materials',
      'Automobile Expense',
      'Printer Ink',
    ]) {
      expect(names).toContain(qb);
    }
    // System starters merged with their QuickBooks counterpart: QuickBooks' name AND number, no duplicate.
    expect(byCode.get('11000')?.name).toBe('Accounts Receivable - Trade');
    expect(byCode.get('50100')?.name).toBe('Job Materials');
    expect(byCode.get('12000')?.name).toBe('Undeposited Funds');
    expect(byCode.get('20000')?.name).toBe('Accounts Payable');
    expect(byCode.get('32000')?.name).toBe('Retained Earnings');
    expect(byCode.get('64900')?.name).toBe('Office Supplies');
    expect(names.filter((x) => x === 'Accounts Receivable - Trade')).toHaveLength(1);
    expect(names).not.toContain('Accounts Receivable');
    expect(names).not.toContain('Cost of Goods Sold');
    // Same name: the starter account is used as is (one Office Supplies, the sub-account under it).
    expect(names.filter((x) => x === 'Office Supplies')).toHaveLength(1);
    expect(names.filter((x) => x === 'Undeposited Funds')).toHaveLength(1);
    expect(names.filter((x) => x === 'Accounts Payable')).toHaveLength(1);
    expect(names.filter((x) => x === 'Retained Earnings')).toHaveLength(1);
    // Starter accounts the client doesn't have are gone…
    for (const gone of ['Checking', 'Savings', "Owner's Equity", 'Advertising & Marketing', 'Service Income', 'Rent', 'Credit Card']) {
      expect(names).not.toContain(gone);
    }
    // Nothing of the starter chart is left in the chart: every number is the client's.
    for (const r of rows) expect(r.code).toMatch(/^[0-9]{5}$/);
    // The system accounts the client has no counterpart for stay in the file, inactive.
    const all = await allAccounts(ctx);
    for (const name of ['Inventory Asset', 'Sales Tax Payable', 'Payroll Liabilities', 'Sales Income', 'Payroll Expense']) {
      expect(all.find((r) => r.name === name)?.isActive).toBe(false);
    }
    expect(counts.issues.some((i) => /that your imported chart doesn't have were removed/.test(i.message ?? ''))).toBe(true);
  });

  it('IIF: QuickBooks alias type codes (ARACCNT, EXPENSE) merge the same way', async () => {
    const ctx = await newCompany();
    await importIIF(
      ctx,
      ['!ACCNT\tNAME\tACCNTTYPE', 'ACCNT\tA/R Clients\tARACCNT', 'ACCNT\tCar & Truck\tEXPENSE', ''].join('\n'),
      { replaceStarterChart: true },
    );
    const rows = await chart(ctx);
    expect(rows.find((r) => r.code === '1200')?.name).toBe('A/R Clients'); // no number in the file: keeps 1200
    expect(rows.filter((r) => r.name === 'A/R Clients')).toHaveLength(1);
    // No bank account in the file: 1000 Checking stays (the company still needs one to start).
    expect(rows.some((r) => r.code === '1000' && r.name === 'Checking')).toBe(true);
  });

  it('IIF without the option: the starter chart stays (previous behaviour)', async () => {
    const ctx = await newCompany();
    await importIIF(ctx, QB_CHART);
    const names = (await chart(ctx)).map((r) => r.name);
    expect(names).toContain('Advertising & Marketing');
    expect(names).toContain('Accounts Receivable');
    expect(names).toContain('Accounts Receivable - Trade');
  });

  it('never deletes a starter account that was already used; reports it instead', async () => {
    const ctx = await newCompany();
    const before = await chart(ctx);
    const id = (code: string) => before.find((r) => r.code === code)!.id;
    await postJournalEntry(ctx, {
      date: new Date('2025-01-15'),
      description: 'used before the import',
      lines: [
        { accountId: id('6000'), debit: '50.00' },
        { accountId: id('1000'), credit: '50.00' },
      ],
    });
    const counts = await importIIF(ctx, QB_CHART, { replaceStarterChart: true });
    const names = (await chart(ctx)).map((r) => r.name);
    expect(names).toContain('Advertising & Marketing');
    expect(names).toContain('Checking');
    expect(names).not.toContain('Rent');
    const kept = counts.issues.find((i) => /Kept because they are already in use/.test(i.message ?? ''));
    expect(kept?.message).toContain('6000 Advertising & Marketing');
    expect(kept?.message).toContain('1000 Checking');
  });

  it('CSV chart of accounts: replaces the starter chart the same way', async () => {
    const ctx = await newCompany();
    const csv = [
      'Account,Type,Number',
      'Operating Account,Bank,10100',
      'Accounts Receivable,Accounts Receivable,11000',
      'Trade Payables,Accounts Payable,20000',
      'Consulting Revenue,Income,40000',
      'Rent Expense,Expense,62000',
      '',
    ].join('\n');
    await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type', code: 'Number' }, { replaceStarterChart: true });
    const rows = await chart(ctx);
    const names = rows.map((r) => r.name);
    expect(names).toContain('Operating Account');
    expect(names).toContain('Consulting Revenue');
    expect(rows.find((r) => r.code === '20000')?.name).toBe('Trade Payables');
    expect(rows.find((r) => r.code === '11000')?.name).toBe('Accounts Receivable');
    expect(names.filter((x) => x === 'Accounts Receivable')).toHaveLength(1);
    for (const gone of ['Checking', 'Rent', 'Advertising & Marketing', "Owner's Equity"]) {
      expect(names).not.toContain(gone);
    }
  });

  it('a chart that reuses Ironbooks’ numbers keeps them; A/R and A/P still post to the right accounts', async () => {
    const ctx = await newCompany();
    const csv = [
      'Account,Type,Number',
      'Operating,Bank,1000',
      'Prepaid Insurance,Other Current Asset,1200',
      'Loan from Owner,Long Term Liability,2000',
      'Accrued Wages,Other Current Liability,2200',
      'Consulting Income,Income,4000',
      'Rent,Expense,6500',
      '',
    ].join('\n');
    await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type', code: 'Number' }, { replaceStarterChart: true });
    const rows = await chart(ctx);
    const byCode = new Map(rows.map((r) => [r.code, r]));
    // The client's numbers are the client's accounts.
    expect(byCode.get('1000')?.name).toBe('Operating');
    expect(byCode.get('1200')?.name).toBe('Prepaid Insurance');
    expect(byCode.get('2000')?.name).toBe('Loan from Owner');
    expect(byCode.get('2200')?.name).toBe('Accrued Wages');
    expect(byCode.get('4000')?.name).toBe('Consulting Income');
    expect(byCode.get('6500')?.name).toBe('Rent');
    expect(rows.filter((r) => r.name === 'Rent')).toHaveLength(1);
    expect(rows.map((r) => r.name)).not.toContain('Checking');

    // The system accounts the chart has no counterpart for: found by kind / pinned, never the
    // client's account that took their old number.
    const all = await allAccounts(ctx);
    const named = (n: string) => all.find((r) => r.name === n)!;
    expect(await systemAccountIdByCode(ctx, '1200')).toBe(named('Accounts Receivable').id);
    expect(await systemAccountIdByCode(ctx, '1050')).toBe(named('Undeposited Funds').id);
    expect(await systemAccountIdByCode(ctx, '6500')).toBe(named('Payroll Expense').id);
    expect((await resolveSystemAccount(ctx, 'accounts_payable')).account?.id).toBe(named('Accounts Payable').id);
    expect((await resolveSystemAccount(ctx, 'sales_tax_payable')).account?.id).toBe(named('Sales Tax Payable').id);

    const customerId = (await createCustomer(ctx, { displayName: 'Replace Co Customer' })).id;
    const inv = await createInvoice(ctx, {
      customerId,
      date: new Date('2026-05-04'),
      lines: [{ accountId: byCode.get('4000')!.id, description: 'Work', quantity: 1, rate: '100.00', taxable: false }],
    });
    const [invRow] = await db.select().from(invoices).where(eq(invoices.id, inv.id));
    const invLines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, invRow.postedEntryId!));
    expect(invLines.find((l) => Number(l.debit ?? 0) > 0)?.accountId).toBe(named('Accounts Receivable').id);

    const vendorId = (await createVendor(ctx, { displayName: 'Replace Co Landlord' })).id;
    const bill = await createBill(ctx, {
      vendorId,
      date: new Date('2026-05-04'),
      lines: [{ accountId: byCode.get('6500')!.id, description: 'May rent', amount: '900.00' }],
    } as never);
    const [billRow] = await db.select().from(bills).where(eq(bills.id, (bill as { id: string }).id));
    const billLines = await db.select().from(journalEntryLines).where(eq(journalEntryLines.journalEntryId, billRow.postedEntryId!));
    expect(billLines.find((l) => Number(l.credit ?? 0) > 0)?.accountId).toBe(named('Accounts Payable').id);
    expect(billLines.some((l) => l.accountId === byCode.get('2000')!.id)).toBe(false);
  });

  it('iifTypeFor maps Ironbooks types back to QuickBooks type codes', () => {
    expect(iifTypeFor('asset', 'checking')).toBe('BANK');
    expect(iifTypeFor('asset', 'accounts_receivable')).toBe('AR');
    expect(iifTypeFor('asset', 'inventory')).toBe('OCASSET');
    expect(iifTypeFor('asset', 'non_posting')).toBe('NONPOSTING');
    expect(iifTypeFor('liability', 'accounts_payable')).toBe('AP');
    expect(iifTypeFor('liability', 'credit_card')).toBe('CCARD');
    expect(iifTypeFor('equity', 'retained_earnings')).toBe('EQUITY');
    expect(iifTypeFor('revenue', 'other_income')).toBe('EXINC');
    expect(iifTypeFor('expense', 'cost_of_goods_sold')).toBe('COGS');
    expect(iifTypeFor('expense', 'operating_expenses')).toBe('EXP');
  });

  // G1-1 regressions: matching an existing account by name must compare account type (and COGS/control detail).
  it('G1-1: IIF replaceStarterChart retypes unused starter accounts whose type conflicts (Fixed Asset vs Expense, Asset vs COGS)', async () => {
    const ctx = await newCompany();
    // Simulate Services / Manufacturing starter accounts: Tools & Equipment (Expense) and Raw Materials (COGS).
    await createAccount(ctx, { code: '6820', name: 'Tools & Equipment', type: 'expense', subtype: 'operating_expenses' });
    await createAccount(ctx, { code: '5100', name: 'Raw Materials', type: 'expense', subtype: 'cost_of_goods_sold' });

    const iif = [
      '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
      'ACCNT\tTools & Equipment\tFIXASSET\t15000',
      'ACCNT\tRaw Materials\tOCASSET\t13500',
      '',
    ].join('\n');
    const counts = await importIIF(ctx, iif, { replaceStarterChart: true });
    const rows = await chart(ctx);
    const tools = rows.filter((r) => r.name === 'Tools & Equipment');
    const raw = rows.filter((r) => r.name === 'Raw Materials');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ code: '15000', type: 'asset', subtype: 'fixed_assets' });
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ code: '13500', type: 'asset', subtype: 'other_current_asset' });
    // Explicit non-duplicate notes recorded for both retypes.
    expect(counts.issues.some((i) => i.reason === 'note' && /Tools & Equipment/.test(i.message) && /Fixed Asset/.test(i.message))).toBe(true);
    expect(counts.issues.some((i) => i.reason === 'note' && /Raw Materials/.test(i.message) && /Other Current Asset/.test(i.message))).toBe(true);
  });

  it('G1-1: IIF never folds a Fixed Asset onto a posted Expense account — creates a separate Fixed Asset account and reports a non-duplicate conflict note', async () => {
    const ctx = await newCompany();
    const starterTools = await createAccount(ctx, {
      code: '6820',
      name: 'Tools & Equipment',
      type: 'expense',
      subtype: 'operating_expenses',
    });
    const checking = (await chart(ctx)).find((r) => r.code === '1000')!;
    await postJournalEntry(ctx, {
      date: new Date('2025-02-01'),
      description: 'existing expense posting',
      lines: [
        { accountId: starterTools.id, debit: '125.00' },
        { accountId: checking.id, credit: '125.00' },
      ],
    });

    const iif = [
      '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
      'ACCNT\tTools & Equipment\tFIXASSET\t15000',
      '',
    ].join('\n');
    const counts = await importIIF(ctx, iif, { replaceStarterChart: true });
    const rows = await chart(ctx);
    const tools = rows.filter((r) => r.name === 'Tools & Equipment');
    expect(tools).toHaveLength(2);
    expect(tools.find((r) => r.code === '6820')).toMatchObject({ type: 'expense', subtype: 'operating_expenses' });
    expect(tools.find((r) => r.code === '15000')).toMatchObject({ type: 'asset', subtype: 'fixed_assets' });
    // Reported as a non-duplicate issue so Conversion Report Card never hides it.
    expect(counts.issues.some((i) => i.reason !== 'duplicate' && /Tools & Equipment/.test(i.message) && /different type/.test(i.message))).toBe(true);
    expect(counts.issues.some((i) => i.reason === 'duplicate' && i.name === 'Tools & Equipment')).toBe(false);

    // Re-importing the exact same IIF matches the Fixed Asset cleanly without creating a 3rd account.
    const second = await importIIF(ctx, iif, { replaceStarterChart: false });
    expect((await chart(ctx)).filter((r) => r.name === 'Tools & Equipment')).toHaveLength(2);
    expect(second.accounts).toBe(0);
  });

  it('G1-1: COGS vs Operating Expense conflict (same primary type) is detected and handled cleanly', async () => {
    const ctx = await newCompany();
    const expSub = await createAccount(ctx, {
      code: '6799',
      name: 'Subcontractors',
      type: 'expense',
      subtype: 'operating_expenses',
    });
    const checking = (await chart(ctx)).find((r) => r.code === '1000')!;
    await postJournalEntry(ctx, {
      date: new Date('2025-03-01'),
      description: 'existing subcontractor expense',
      lines: [
        { accountId: expSub.id, debit: '200.00' },
        { accountId: checking.id, credit: '200.00' },
      ],
    });
    const iif = ['!ACCNT\tNAME\tACCNTTYPE\tACCNUM', 'ACCNT\tSubcontractors\tCOGS\t5200', ''].join('\n');
    const counts = await importIIF(ctx, iif);
    const subs = (await chart(ctx)).filter((r) => r.name === 'Subcontractors');
    expect(subs).toHaveLength(2);
    expect(subs.find((r) => r.code === '6799')?.subtype).toBe('operating_expenses');
    expect(subs.find((r) => r.code === '5200')?.subtype).toBe('cost_of_goods_sold');
    expect(counts.issues.some((i) => i.reason !== 'duplicate' && /Subcontractors/.test(i.message))).toBe(true);
  });

  it('G1-1: CSV chart import retypes unused conflicting accounts and separates posted conflicting accounts', async () => {
    const ctx = await newCompany();
    await createAccount(ctx, { code: '6820', name: 'Tools & Equipment', type: 'expense', subtype: 'operating_expenses' });
    const postedVeh = await createAccount(ctx, { code: '6830', name: 'Vehicles', type: 'expense', subtype: 'operating_expenses' });
    const checking = (await chart(ctx)).find((r) => r.code === '1000')!;
    await postJournalEntry(ctx, {
      date: new Date('2025-03-01'),
      description: 'posted vehicle expense',
      lines: [
        { accountId: postedVeh.id, debit: '75.00' },
        { accountId: checking.id, credit: '75.00' },
      ],
    });
    const csv = [
      'Account,Type,Number',
      'Tools & Equipment,Fixed Asset,15000',
      'Vehicles,Fixed Asset,15100',
      '',
    ].join('\n');
    const counts = await importAccountsCSV(
      ctx,
      csv,
      { name: 'Account', type: 'Type', code: 'Number' },
      { replaceStarterChart: true },
    );
    const rows = await chart(ctx);
    const tools = rows.filter((r) => r.name === 'Tools & Equipment');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ code: '15000', type: 'asset', subtype: 'fixed_assets' });

    const vehicles = rows.filter((r) => r.name === 'Vehicles');
    expect(vehicles).toHaveLength(2);
    expect(vehicles.find((r) => r.code === '6830')).toMatchObject({ type: 'expense', subtype: 'operating_expenses' });
    expect(vehicles.find((r) => r.code === '15100')).toMatchObject({ type: 'asset', subtype: 'fixed_assets' });
    expect(counts.issues.some((i) => i.reason !== 'duplicate' && /Vehicles/.test(i.message) && /different type/.test(i.message))).toBe(true);
  });
});
