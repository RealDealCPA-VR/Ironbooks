/**
 * Regression suite for Wave 3 QuickBooks IIF / CSV / Excel / Conversion Import & Export hardening.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq, and } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  users,
  companies,
  accounts,
  customers,
  vendors,
  items,
  classes,
  salesReps,
  paymentTerms,
  jobs,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { parseIIF, importIIF, importAccountsCSV, importVendorsCSV } from './qbImport';
import { parsePeriodLabel, parseQbDate, parseReferenceGrid } from './qbGlParse';
import { parseOpenItemsGrid } from './openItemsImport';
import { exportListsIif } from './iifExport';
import { exportList } from './listExport';
import { isJournalScreenEntry } from '@/lib/journalScreen';

describe('Pure Wave 3 parser & helper hardening', () => {
  it('parses IIF quoted fields containing embedded tabs, newlines, and escaped double quotes', () => {
    const iif =
      '!CUST\tNAME\tNOTE\tRESALENUM\r\n' +
      'CUST\t"Acme ""Gold""\tCo"\t"Line 1\r\nLine 2"\t"RS-998"\r\n';
    const parsed = parseIIF(iif);
    expect(parsed.customers).toHaveLength(1);
    expect(parsed.customers[0].name).toBe('Acme "Gold"\tCo');
    expect(parsed.customers[0].notes).toBe('Line 1\r\nLine 2');
    expect(parsed.customers[0].raw?.RESALENUM).toBe('RS-998');
  });

  it('reconstructs indented Trial Balance parent:sub paths and skips Total <Parent> subtotal rows', () => {
    const rows = [
      { cells: ['Trial Balance'] },
      { cells: ['As of 31 December 2025'] },
      { cells: ['', 'Debit', 'Credit'] },
      { cells: ['Automobile', '', ''], indent: 0 },
      { cells: ['Fuel', '400.00', ''], indent: 2 },
      { cells: ['Repairs', '250.00', ''], indent: 2 },
      { cells: ['Total Automobile', '650.00', ''], indent: 0 },
      { cells: ['Checking', '', '650.00'], indent: 0 },
      { cells: ['TOTAL', '650.00', '650.00'], indent: 0 },
    ];
    const ref = parseReferenceGrid(rows);
    expect(ref.kind).toBe('trial-balance');
    expect(ref.asOf).toBe('2025-12-31');
    expect(ref.accounts.map((a) => [a.segments.map((s) => s.label).join(':'), a.balance])).toEqual([
      ['Automobile:Fuel', '400.00'],
      ['Automobile:Repairs', '250.00'],
      ['Checking', '-650.00'],
    ]);
  });

  it('parses DD/MM/YYYY, ISO, and DD Month YYYY periods and strips QBO "Total for" group footers', () => {
    expect(parseQbDate('25/03/2026', 'dmy')).toBe('2026-03-25');
    expect(parsePeriodLabel('1 January 2025 through 31 December 2025')).toEqual({
      start: '2025-01-01',
      end: '2025-12-31',
    });
    expect(parsePeriodLabel('2025-01-01 to 2025-06-30')).toEqual({
      start: '2025-01-01',
      end: '2025-06-30',
    });

    const openRows = [
      { cells: ['Open Invoices'] },
      { cells: ['', 'Type', 'Date', 'Num', 'Open Balance'] },
      { cells: ['Acme Corp', '', '', '', ''], indent: 0 },
      { cells: ['', 'Invoice', '25/03/2026', 'INV-1', '100.00'], indent: 2 },
      { cells: ['Total for Acme Corp', '', '', '', '100.00'], indent: 0 },
      { cells: ['Beta LLC', '', '', '', ''], indent: 0 },
      { cells: ['', 'Invoice', '26/03/2026', 'INV-2', '200.00'], indent: 2 },
      { cells: ['Total for Beta LLC', '', '', '', '200.00'], indent: 0 },
    ];
    const parsed = parseOpenItemsGrid(openRows);
    expect(parsed.items.map((i) => [i.name, i.date, i.openBalance])).toEqual([
      ['Acme Corp', '2026-03-25', '100.00'],
      ['Beta LLC', '2026-03-26', '200.00'],
    ]);
  });

  it('allows voiding iif: and qbtb: entries from the Journal screen', () => {
    expect(isJournalScreenEntry('iif:abc123', 'void')).toBe(true);
    expect(isJournalScreenEntry('qbtb:2025-12-31', 'void')).toBe(true);
  });
});

describe('DB Wave 3: IIF fields, opening stock valueRemainder, CSV topological parents, and exports', () => {
  const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-qb-import-hardening');
  let db: DB;
  let ctx: ServiceContext;

  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);

    const [user] = await db
      .insert(users)
      .values({ email: 'qb-hard@ironbooks.local', name: 'QB Tester', passwordHash: 'x' })
      .returning();
    const [company] = await db
      .insert(companies)
      .values({ name: 'QB Hardening Co', ownerId: user.id })
      .returning();

    // Seed core system accounts needed for opening stock posting
    await db.insert(accounts).values([
      { companyId: company.id, code: '1300', name: 'Inventory Asset', type: 'asset', subtype: 'inventory' },
      { companyId: company.id, code: '3000', name: 'Opening Balance Equity', type: 'equity', subtype: 'owners_equity' },
      { companyId: company.id, code: '4000', name: 'Sales', type: 'revenue', subtype: 'sales' },
      { companyId: company.id, code: '5000', name: 'Cost of Goods Sold', type: 'expense', subtype: 'cost_of_goods_sold' },
    ]);

    ctx = { db, companyId: company.id, userId: user.id };
  }, 30_000);

  afterAll(async () => {
    await closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('imports resaleNumber, printOnCheckAs, accountNumber, preferredVendorId, HIDDEN classes/reps, job status, DISC %, and valueRemainder opening stock', async () => {
    const iif = [
      '!CLASS\tNAME\tHIDDEN',
      'CLASS\tInactiveDept\tY',
      '!SALESREP\tINITIALS\tASSOCIATEDNAME\tHIDDEN',
      'SALESREP\tJD\tJane Doe\tY',
      '!TERMS\tNAME\tDUEDAYS\tHIDDEN',
      'TERMS\tNet 45\t45\tN',
      '!VEND\tNAME\tPRINTAS\tACCNUM\tTERMS',
      'VEND\tSupply Hub\tSupply Hub LLC\tACCT-778\tNet 45',
      'VEND\tsupply hub\tDuplicate Lowercase\tACCT-999\tNet 45',
      '!CUST\tNAME\tRESALENUM\tJOBSTATUS\tHIDDEN',
      'CUST\tGlobal Corp\tRS-5512\t\tN',
      'CUST\tGlobal Corp:Phase 1\t\tClosed\tY',
      '!INVITEM\tNAME\tINVITEMTYPE\tACCNT\tCOGSACCNT\tASSETACCNT\tPRICE\tCOST\tPREFVEND\tQNTY\tVALUE',
      'INVITEM\tPromo10\tDISC\tSales\t\t\t10%\t\t\t\t',
      'INVITEM\tWidget300\tINVENTORY\tSales\tCost of Goods Sold\tInventory Asset\t5.00\t0.33\tSupply Hub\t300\t100.00',
    ].join('\r\n');

    const res = await importIIF(ctx, iif, { skipTransactions: true });
    expect(res.vendors).toBe(1); // case-insensitive duplicate skipped!
    expect(res.customers).toBe(2);
    expect(res.items).toBe(2);
    expect(res.openingStock?.items).toBe(1);
    expect(res.openingStock?.value).toBe('100.00');

    const [cls] = await db.select().from(classes).where(and(eq(classes.companyId, ctx.companyId), eq(classes.name, 'InactiveDept')));
    expect(cls.isActive).toBe(false);

    const [rep] = await db.select().from(salesReps).where(and(eq(salesReps.companyId, ctx.companyId), eq(salesReps.name, 'Jane Doe')));
    expect(rep.isActive).toBe(false);

    const [vend] = await db.select().from(vendors).where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.displayName, 'Supply Hub')));
    expect(vend.printOnCheckAs).toBe('Supply Hub LLC');
    expect(vend.accountNumber).toBe('ACCT-778');

    const [cust] = await db.select().from(customers).where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Global Corp')));
    expect(cust.resaleNumber).toBe('RS-5512');

    const [job] = await db.select().from(jobs).where(and(eq(jobs.companyId, ctx.companyId), eq(jobs.name, 'Phase 1')));
    expect(job.status).toBe('completed');
    expect(job.isActive).toBe(false);

    const [disc] = await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Promo10')));
    expect(disc.type).toBe('discount');
    expect(disc.salesPrice).toBe('10.00');

    const [wid] = await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Widget300')));
    expect(wid.preferredVendorId).toBe(vend.id);
    expect(wid.quantityOnHand).toBe('300.0000');
    expect(wid.averageCost).toBe('0.3333');
    // 300 * 0.3333 = 99.99 -> valueRemainder stores the +0.01 exactness delta!
    expect(wid.valueRemainder).toBe('0.01');
    expect(wid.valueRemainderAvg).toBe('0.3333');

    // IIF export round-trips RESALENUM, PRINTAS, ACCNUM, PREFVEND
    const exportedIif = await exportListsIif(ctx);
    expect(exportedIif).toContain('RS-5512');
    expect(exportedIif).toContain('Supply Hub LLC');
    expect(exportedIif).toContain('ACCT-778');
    expect(exportedIif).toContain('PREFVEND');

    // listExport terms queries real payment_terms table & splits vendor address columns
    const termsExport = await exportList(ctx, 'terms', 'csv');
    expect(String(termsExport.body)).toContain('Net 45');
    const vendExport = await exportList(ctx, 'vendors', 'csv');
    expect(String(vendExport.body)).toContain('Street,City,State,ZIP,Country');
  });

  it('sorts CSV accounts topologically when children appear before parents and preserves country-only vendor addresses', async () => {
    // Child row appears BEFORE Parent row in the CSV!
    const accountsCsv = [
      'Code,Name,Type,Parent',
      '6110,Internet,EXPENSE,6100',
      '6100,Utilities,EXPENSE,',
      '1050,Undeposited Funds,OCASSET,',
    ].join('\n');
    const aRes = await importAccountsCSV(ctx, accountsCsv, {
      code: 'Code',
      name: 'Name',
      type: 'Type',
      parent: 'Parent',
    });
    expect(aRes.accounts).toBe(3);

    const [parent] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '6100')));
    const [child] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '6110')));
    const [uf] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '1050')));
    expect(child.parentId).toBe(parent.id);
    expect(uf.subtype).toBe('undeposited_funds');

    // Vendor with only State/ZIP/Country (no street/city) keeps its address!
    const vendCsv = 'Name,State,Zip,Country\nEuro Vendor,Bavaria,80331,Germany\n';
    const vRes = await importVendorsCSV(ctx, vendCsv, {
      displayName: 'Name',
      address_state: 'State',
      address_zip: 'Zip',
      address_country: 'Country',
    });
    expect(vRes.vendors).toBe(1);
    const [ev] = await db.select().from(vendors).where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.displayName, 'Euro Vendor')));
    expect(ev.address).toMatchObject({ state: 'Bavaria', zip: '80331', country: 'Germany' });

    // Confirm payment_terms exist in DB
    const pts = await db.select().from(paymentTerms).where(eq(paymentTerms.companyId, ctx.companyId));
    expect(pts.some((p) => p.name === 'Net 45')).toBe(true);
  });
});
