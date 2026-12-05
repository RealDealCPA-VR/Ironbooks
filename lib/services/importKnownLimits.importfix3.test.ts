/**
 * Import fix plan, known limits taken up after 1.8.14:
 *
 * 1. Retainage found by number 1250 alone (invoices.ts, retainage.ts, the sales tax ledger, undo).
 *    On a chart converted from QuickBooks, 1250 can be another account; an invoice holding
 *    retainage posted the held amount into it (a bank account), or was refused with advice to
 *    retype the company's Accounts Receivable. Now only an account that holds retainage
 *    (retainageAccount.ts, holdsRetainage) is used, and an invoice with retainage is refused,
 *    naming the account, when 1250 is another one.
 * 2. Account names whose own letters are all non-Latin but that carry a digit or hyphen
 *    ("Касса 1") got the digit as their code ("-1"), so "Касса 1" and "Банк 1" collided. They get
 *    a code made from the name; books imported before keep their account (no second one).
 * 3. Ironbooks' own IIF export wrote every sales tax item as STAX with a percentage taken from the
 *    item's 2-decimal price: a sales tax group lost its members on the way back in, and 7.125%
 *    came back as 7.13%. It now writes COMPTAX items with their exact rate and each group as
 *    QuickBooks does (STAX, its members, ENDTAX).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, items, journalEntries, taxRateComponents, taxRates, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { createManualEntry } from './journal';
import { retainageReport } from './retainage';
import { holdsRetainage, retainageAccountIdOf } from './retainageAccount';
import { importAccountsCSV, importIIF } from './qbImport';
import { exportListsIif } from './iifExport';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix3-known-limits');
let db: DB;
let userId: string;
let seq = 0;

async function newCo(name: string, seedCoa = true): Promise<ServiceContext> {
  const co = await createCompany(db, { name: `${name} ${++seq}`, ownerId: userId, seedCoa });
  return { db, companyId: co.id, userId };
}
const acct = async (ctx: ServiceContext, code: string) =>
  (await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code))))[0];
const accountsNamed = async (ctx: ServiceContext, name: string) =>
  ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name)));

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'importfix3@test.local', name: 'Fix 3', passwordHash: 'x' }).returning();
  userId = user.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

// ---------------------------------------------------------------------------
// 1. Retainage and account 1250
// ---------------------------------------------------------------------------

describe('retainage uses the retainage account, not any account numbered 1250', () => {
  it('holdsRetainage: by name, or an Other Current Asset under any name; nothing else', () => {
    expect(holdsRetainage({ code: '1250', name: 'Retainage Receivable', subtype: 'other_current_asset' })).toBe(true);
    expect(holdsRetainage({ code: '1250', name: 'Contract Holdbacks', subtype: 'other_current_asset' })).toBe(true);
    // Older company files kept it as an A/R account under its own name.
    expect(holdsRetainage({ code: '1250', name: 'Retainage Receivable', subtype: 'accounts_receivable' })).toBe(true);
    expect(holdsRetainage({ code: '1250', name: 'Accounts Receivable', subtype: 'accounts_receivable' })).toBe(false);
    expect(holdsRetainage({ code: '1250', name: 'Mock Petty Cash', subtype: 'checking' })).toBe(false);
    expect(holdsRetainage({ code: '1200', name: 'Retainage Receivable', subtype: 'other_current_asset' })).toBe(false);
    // Long-term retainage moved to Other Asset, under a name of the person's own.
    expect(holdsRetainage({ code: '1250', name: 'Long-term Holdbacks', subtype: 'other_asset' })).toBe(true);
  });

  it('retainage on 1250 retyped to Other Asset and renamed: invoices still hold retainage there', async () => {
    const ctx = await newCo('Retainage Other Asset');
    await ctx.db.execute(
      sql`UPDATE accounts SET subtype = 'other_asset', name = 'Long-term Holdbacks' WHERE company_id = ${ctx.companyId} AND code = '1250'`,
    );
    const holdbacks = await acct(ctx, '1250');
    expect(await retainageAccountIdOf(ctx)).toBe(holdbacks.id);
    const sales = (await acct(ctx, '4000')).id;
    const c = (await createCustomer(ctx, { displayName: 'Retainage Other Asset Customer' })).id;
    await createInvoice(ctx, {
      customerId: c,
      date: new Date('2026-06-01'),
      lines: [{ accountId: sales, quantity: 1, rate: '600.00', taxable: false }],
      retainagePercent: 10,
    } as never);
    expect((await retainageReport(ctx)).accountBalance).toBe('60.00');
  });

  /** A converted chart: the starter Retainage Receivable moved off 1250, and 1250 another account. */
  async function chartWith1250(name: string, subtype: 'checking' | 'accounts_receivable'): Promise<ServiceContext> {
    const ctx = await newCo('Retainage 1250');
    await ctx.db.execute(sql`UPDATE accounts SET code = '12509' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    if (subtype === 'accounts_receivable') {
      await ctx.db.execute(sql`UPDATE accounts SET code = '1250', name = ${name} WHERE company_id = ${ctx.companyId} AND code = '1200'`);
    } else {
      await createAccount(ctx, { code: '1250', name, type: 'asset', subtype } as never);
    }
    expect((await acct(ctx, '1250')).name).toBe(name);
    return ctx;
  }

  it('1250 a bank account: an invoice holding retainage is refused, naming it, and posts nothing', async () => {
    const ctx = await chartWith1250('Mock Petty Cash', 'checking');
    const sales = (await acct(ctx, '4000')).id;
    const c = (await createCustomer(ctx, { displayName: 'Retainage Bank Customer' })).id;
    const entriesBefore = (await ctx.db.select().from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).length;
    await expect(
      createInvoice(ctx, {
        customerId: c,
        date: new Date('2026-06-01'),
        lines: [{ accountId: sales, quantity: 1, rate: '600.00', taxable: false }],
        retainagePercent: 10,
      } as never),
    ).rejects.toThrow(/1250 is "Mock Petty Cash".*not a Retainage Receivable account/);
    expect((await ctx.db.select().from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).length).toBe(entriesBefore);
    // An invoice without retainage is unaffected.
    await createInvoice(ctx, {
      customerId: c,
      date: new Date('2026-06-01'),
      lines: [{ accountId: sales, quantity: 1, rate: '600.00', taxable: false }],
    } as never);
  });

  it('1250 a bank account: its deposits are not retainage on the retainage report', async () => {
    const ctx = await chartWith1250('Mock Petty Cash', 'checking');
    const bank = (await acct(ctx, '1250')).id;
    const sales = (await acct(ctx, '4000')).id;
    await createManualEntry(ctx, {
      date: new Date('2026-06-02'),
      description: 'Cash sale',
      lines: [
        { accountId: bank, debit: '300.00' },
        { accountId: sales, credit: '300.00' },
      ],
    } as never);
    expect(await retainageAccountIdOf(ctx)).toBeNull();
    expect((await retainageReport(ctx)).accountBalance).toBe('0.00');
  });

  it('1250 the Accounts Receivable account: retainage is refused with a message about 1250, not "retype it"', async () => {
    const ctx = await chartWith1250('Accounts Receivable', 'accounts_receivable');
    const sales = (await acct(ctx, '4000')).id;
    const c = (await createCustomer(ctx, { displayName: 'Retainage AR Customer' })).id;
    const err = await createInvoice(ctx, {
      customerId: c,
      date: new Date('2026-06-01'),
      lines: [{ accountId: sales, quantity: 1, rate: '600.00', taxable: false }],
      retainagePercent: 10,
    } as never).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/1250 is "Accounts Receivable"/);
    expect((err as Error).message).not.toMatch(/Change that account's type/);
  });
});

// ---------------------------------------------------------------------------
// 2. Codes for names whose letters are not Latin
// ---------------------------------------------------------------------------

describe('account codes for names in another script with a digit', () => {
  it('CSV: "Касса 1" and "Банк 1" each get a code made from the name, and do not collide', async () => {
    const ctx = await newCo('CSV Kassa 1');
    const csv = ['Account,Type', 'Касса 1,Bank', 'Банк 1,Bank', 'Petty Cash 2,Bank'].join('\r\n');
    const counts = await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type' });
    const kassa = (await accountsNamed(ctx, 'Касса 1'))[0];
    const bank = (await accountsNamed(ctx, 'Банк 1'))[0];
    expect(kassa.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(bank.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(kassa.code).not.toBe(bank.code);
    expect(counts.issues.filter((i) => i.reason === 'code-collision')).toEqual([]);
    // A name with Latin letters keeps the code it always got.
    expect((await accountsNamed(ctx, 'Petty Cash 2'))[0].code).toBe('PETTY-CASH-2');
  });

  it('CSV: books that hold "Касса 1" under its old code "-1" get no second one', async () => {
    const ctx = await newCo('CSV Kassa Legacy');
    await createAccount(ctx, { code: '-1', name: 'Касса 1', type: 'asset', subtype: 'checking' } as never);
    const again = await importAccountsCSV(ctx, ['Account,Type', 'Касса 1,Bank'].join('\r\n'), { name: 'Account', type: 'Type' });
    expect(again.accounts).toBe(0);
    expect(await accountsNamed(ctx, 'Касса 1')).toHaveLength(1);
  });

  it('CSV: books where 1.8.14 gave the second such name the variant "-1-2" get no second one either', async () => {
    const ctx = await newCo('CSV Kassa Legacy Variant');
    await createAccount(ctx, { code: '-1', name: 'Касса 1', type: 'asset', subtype: 'checking' } as never);
    await createAccount(ctx, { code: '-1-2', name: 'Банк 1', type: 'asset', subtype: 'checking' } as never);
    const again = await importAccountsCSV(ctx, ['Account,Type', 'Касса 1,Bank', 'Банк 1,Bank'].join('\r\n'), {
      name: 'Account',
      type: 'Type',
    });
    expect(again.accounts).toBe(0);
    expect(await accountsNamed(ctx, 'Касса 1')).toHaveLength(1);
    expect(await accountsNamed(ctx, 'Банк 1')).toHaveLength(1);
    expect(again.issues.filter((i) => i.reason === 'duplicate').map((i) => i.code).sort()).toEqual(['-1', '-1-2']);
  });

  it('IIF: "Касса 1" gets a code made from the name', async () => {
    const ctx = await newCo('IIF Kassa 1');
    await importIIF(ctx, ['!ACCNT\tNAME\tACCNTTYPE', 'ACCNT\tКасса 1\tBANK', 'ACCNT\tБанк 1\tBANK'].join('\r\n'));
    const kassa = (await accountsNamed(ctx, 'Касса 1'))[0];
    const bank = (await accountsNamed(ctx, 'Банк 1'))[0];
    expect(kassa.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(bank.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(kassa.code).not.toBe(bank.code);
  });
});

// ---------------------------------------------------------------------------
// 3. The IIF export of sales tax items and groups
// ---------------------------------------------------------------------------

describe('IIF export: sales tax items and groups come back as they are', () => {
  const t = (...c: string[]) => c.join('\t');
  /** QuickBooks' own layout: single items in block 1, the group with its members in block 2. */
  const SOURCE = [
    t('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
    t('ACCNT', 'Mock Tax Payable', 'OCLIAB', '92550'),
    t('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'ACCNT', 'PRICE'),
    t('INVITEM', 'Harbor Levy', 'COMPTAX', 'Harbor sales tax', 'Mock Tax Payable', '4.5%'),
    t('INVITEM', 'Harbor Surcharge', 'COMPTAX', 'Harbor surcharge', 'Mock Tax Payable', '0.125%'),
    t('INVITEM', 'County Odd', 'COMPTAX', 'County', 'Mock Tax Payable', '7.125%'),
    t('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC'),
    t('!ENDGRP'),
    t('INVITEM', 'Harbor Combined', 'STAX', 'Sales Tax - Harbor'),
    t('INVITEM', 'Harbor Levy', 'COMPTAX'),
    t('INVITEM', 'Harbor Surcharge', 'COMPTAX'),
    t('ENDTAX'),
  ].join('\r\n');

  const rateOf = async (ctx: ServiceContext, name: string) =>
    (await ctx.db.select().from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, name))))[0];
  const componentsOf = async (ctx: ServiceContext, name: string) => {
    const r = await rateOf(ctx, name);
    const rows = await ctx.db.select().from(taxRateComponents).where(eq(taxRateComponents.taxRateId, r.id));
    return Object.fromEntries(rows.map((c) => [c.name, Number(c.rate).toFixed(6)]));
  };

  let source: ServiceContext;
  let target: ServiceContext;
  let text: string;
  beforeAll(async () => {
    source = await newCo('Tax Export Source');
    await importIIF(source, SOURCE);
    text = await exportListsIif(source);
    target = await newCo('Tax Export Target');
    await importIIF(target, text);
  }, 180_000);

  it('the source holds the group as a combined rate of its two members', async () => {
    expect(await componentsOf(source, 'Harbor Combined')).toEqual({ 'Harbor Levy': '0.045000', 'Harbor Surcharge': '0.001250' });
  });

  it('single items go out as COMPTAX with their exact rate; the group as STAX with its members and ENDTAX', () => {
    const lines = text.split('\r\n');
    const rowOf = (name: string) => lines.filter((l) => l.split('\t')[0] === 'INVITEM' && l.split('\t')[1] === name);
    expect(rowOf('County Odd')[0]).toMatch(/\tCOMPTAX\t/);
    expect(rowOf('County Odd')[0]).toContain('\t7.125%');
    expect(rowOf('Harbor Surcharge')[0]).toContain('\t0.125%');
    // The group: one row in the second block, no percentage, followed by its members and ENDTAX.
    const group = lines.findIndex((l) => l.startsWith('INVITEM\tHarbor Combined\t'));
    expect(lines[group]).toMatch(/\tSTAX\t/);
    // No PRICE of its own (the item's description may name its rate; that is text).
    const head = lines.find((l) => l.startsWith('!INVITEM\t'))!.split('\t');
    expect(lines[group].split('\t')[head.indexOf('PRICE')]).toBe('');
    expect(lines[group + 1].startsWith('INVITEM\tHarbor Levy\tCOMPTAX')).toBe(true);
    expect(lines[group + 2].startsWith('INVITEM\tHarbor Surcharge\tCOMPTAX')).toBe(true);
    expect(lines[group + 3]).toBe('ENDTAX');
    expect(lines.slice(0, group).some((l) => l === '!ENDGRP')).toBe(true);
  });

  it('imported again, the group is the same combined rate and every rate is exact', async () => {
    expect(await componentsOf(target, 'Harbor Combined')).toEqual({ 'Harbor Levy': '0.045000', 'Harbor Surcharge': '0.001250' });
    expect(Number((await rateOf(target, 'Harbor Combined')).rate).toFixed(6)).toBe('0.046250');
    expect(Number((await rateOf(target, 'County Odd')).rate).toFixed(6)).toBe('0.071250');
    const names = (await target.db.select({ name: items.name, type: items.type }).from(items).where(eq(items.companyId, target.companyId)))
      .filter((i) => i.type === 'sales_tax')
      .map((i) => i.name)
      .sort();
    expect(names).toEqual(['County Odd', 'Harbor Combined', 'Harbor Levy', 'Harbor Surcharge']);
  });

  it('the rate note in a description is not repeated by the round trip', async () => {
    const descOf = async (ctx: ServiceContext, name: string) =>
      (await ctx.db.select({ d: items.description }).from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, name))))[0].d;
    expect(await descOf(source, 'County Odd')).toBe('County — Rate: 7.125%');
    expect(await descOf(target, 'County Odd')).toBe('County — Rate: 7.125%');
  });

  it('a combined rate whose components are not sales tax items still goes out as one rate at its total', async () => {
    const ctx = await newCo('Tax Export Plain Combined');
    await importIIF(ctx, [t('!INVITEM', 'NAME', 'INVITEMTYPE', 'PRICE'), t('INVITEM', 'Metro Tax', 'COMPTAX', '8%')].join('\r\n'));
    const { setComponents } = await import('./combinedTax');
    const metro = await rateOf(ctx, 'Metro Tax');
    await setComponents(ctx, metro.id, [
      { name: 'State part', rate: '0.06' },
      { name: 'City part', rate: '0.02' },
    ]);
    const out = await exportListsIif(ctx);
    const row = out.split('\r\n').find((l) => l.startsWith('INVITEM\tMetro Tax\t'))!;
    expect(row).toMatch(/\tCOMPTAX\t/);
    expect(row).toContain('\t8%');
    expect(out).not.toContain('ENDTAX');
  });
});
