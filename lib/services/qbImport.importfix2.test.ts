/**
 * Import fix plan, phase 6, after 1.8.13: the CSV chart of accounts import refused an account
 * whose name has no Latin letter or digit ("Could not derive an account code from the name"),
 * while the IIF import had learned to give it a code made from the name.
 *
 * Item 23, after 1.8.13, against the layout of a real QuickBooks Enterprise "export lists to IIF"
 * file: the item list is written as two blocks, and the second one lists each group's members as
 * INVITEM rows after the group (GRP … ENDGRP, STAX … ENDTAX). The import read every member row as
 * one more item ("already exists" on a first import), left the groups empty and gave the sales
 * tax group no rate.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, assemblyComponents, customers, items, taxRateComponents, taxRates, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importAccountsCSV, importIIF, parseIIF } from './qbImport';
import { setBom } from './assemblies';
import { createTaxAgency, createTaxRate } from './salesTax';
import { exportListsIif } from './iifExport';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix2-qbimport');
let db: DB;
let userId: string;

async function newCo(name: string): Promise<ServiceContext> {
  const co = await createCompany(db, { name, ownerId: userId });
  return { db, companyId: co.id, userId };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'importfix2-csv@test.local', name: 'Fix CSV', passwordHash: 'x' }).returning();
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

const KASSA = 'Касса';
const GENKIN = '現金';

const accountNamed = async (ctx: ServiceContext, name: string) =>
  (await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name))))[0];

describe('CSV chart of accounts: names without Latin letters or digits', () => {
  it('creates the account with a code made from its name', async () => {
    const ctx = await newCo('CSV Non-Latin Co');
    const csv = ['Account,Type', `${KASSA},Bank`, `${GENKIN},Bank`, 'Petty Cash,Bank'].join('\r\n');
    const counts = await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type' });

    expect(counts.issues.filter((i) => /Could not derive/.test(i.message))).toEqual([]);
    const kassa = await accountNamed(ctx, KASSA);
    const genkin = await accountNamed(ctx, GENKIN);
    expect(kassa).toBeTruthy();
    expect(genkin).toBeTruthy();
    expect(kassa.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(genkin.code).toMatch(/^QB-[0-9A-F]{8}$/);
    expect(kassa.code).not.toBe(genkin.code);
    expect(kassa.type).toBe('asset');
    // A name with Latin letters keeps the code it always got.
    expect((await accountNamed(ctx, 'Petty Cash')).code).toBe('PETTY-CASH');
  });

  it('a second import of the same file adds nothing', async () => {
    const ctx = await newCo('CSV Non-Latin Again Co');
    const csv = ['Account,Type', `${KASSA},Bank`].join('\r\n');
    await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type' });
    const again = await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type' });
    expect(again.accounts).toBe(0);
    const rows = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, KASSA)));
    expect(rows).toHaveLength(1);
  });

  it('a number column still decides the code', async () => {
    const ctx = await newCo('CSV Non-Latin Numbered Co');
    const csv = ['Account,Type,Number', `${KASSA},Bank,1015`].join('\r\n');
    await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type', code: 'Number' });
    expect((await accountNamed(ctx, KASSA)).code).toBe('1015');
  });
});

describe('CSV chart of accounts: two sub-accounts with one name under different parents', () => {
  const accountsNamed = async (ctx: ServiceContext, name: string) =>
    ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name)));

  for (const [label, parentA, parentB, leaf, type] of [
    ['names without Latin letters', 'Активы', 'Резервы', KASSA, 'Bank'],
    ['Latin names', 'Mock North Office', 'Mock South Office', 'Mock Phone Line', 'Expense'],
  ] as const) {
    it(`${label}: both are created, each under its own parent, and the file again adds nothing`, async () => {
      const ctx = await newCo(`CSV Same Leaf ${label} Co`);
      const csv = ['Account,Type', `${parentA},${type}`, `${parentB},${type}`, `${parentA}:${leaf},${type}`, `${parentB}:${leaf},${type}`].join('\r\n');
      const first = await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type' });

      expect(first.accounts).toBe(4);
      expect(first.issues.filter((i) => i.reason === 'duplicate')).toEqual([]);
      const a = await accountNamed(ctx, parentA);
      const b = await accountNamed(ctx, parentB);
      const leaves = await accountsNamed(ctx, leaf);
      expect(leaves.map((r) => r.parentId).sort()).toEqual([a.id, b.id].sort());
      // One code made from the name, and a free variant of it for the second.
      const [codeA, codeB] = [leaves.find((r) => r.parentId === a.id)!.code, leaves.find((r) => r.parentId === b.id)!.code];
      expect(codeB).toBe(`${codeA.slice(0, 18)}-2`);
      expect(first.issues.filter((i) => i.reason === 'code-collision').map((i) => [i.name, i.code])).toEqual([[leaf, codeB]]);

      const again = await importAccountsCSV(ctx, csv, { name: 'Account', type: 'Type' });
      expect(again.accounts).toBe(0);
      expect(again.issues.filter((i) => i.reason !== 'duplicate')).toEqual([]);
      expect(await accountsNamed(ctx, leaf)).toHaveLength(2);
    });
  }
});

// ---------------------------------------------------------------------------
// Item 23: the two-block item list of a real QuickBooks export
// ---------------------------------------------------------------------------

const row = (...cells: string[]) => cells.join('\t');
const file = (...parts: Array<string | string[]>) => parts.flat().join('\r\n');
/** A data row written under a header, by column name (columns not named stay blank). */
const under = (head: string[]) => (cells: Record<string, string>) => row(head[0].slice(1), ...head.slice(1).map((h) => cells[h] ?? ''));

const HDR = [
  row('!HDR', 'PROD', 'VER', 'REL', 'IIFVER', 'DATE', 'TIME', 'ACCNTNT', 'ACCNTNTSPLITTIME'),
  row('HDR', 'QuickBooks Enterprise Solutions', 'Version 34.0D', 'Release R15P', '1', '2026-12-15', '1797385073', 'N', '0'),
];
const QB_ACCOUNTS = [
  row('!ACCNT', 'NAME', 'REFNUM', 'TIMESTAMP', 'ACCNTTYPE', 'OBAMOUNT', 'DESC', 'ACCNUM'),
  row('ACCNT', 'Mock Sales', '11', '1700000011', 'INC', '', '', '94010'),
  row('ACCNT', 'Mock Cost of Goods', '12', '1700000012', 'COGS', '', '', '95010'),
  row('ACCNT', 'Mock Stock', '13', '1700000013', 'OCASSET', '', '', '91210'),
  row('ACCNT', 'Mock Tax Payable', '14', '1700000014', 'OCLIAB', '', '', '92550'),
];

/** Block 1: every item except the groups. */
const BLOCK1_HEAD = [
  '!INVITEM', 'NAME', 'REFNUM', 'TIMESTAMP', 'INVITEMTYPE', 'DESC', 'PURCHASEDESC', 'ACCNT', 'ASSETACCNT', 'COGSACCNT', 'QNTY', 'VALUE',
  'PRICE', 'COST', 'TAXABLE', 'SALESTAXCODE', 'PAYMETH', 'TAXVEND', 'PREFVEND', 'REORDERPOINT', 'EXTRA',
  'CUSTFLD1', 'CUSTFLD2', 'CUSTFLD3', 'CUSTFLD4', 'CUSTFLD5', 'DEP_TYPE', 'ISPASSEDTHRU', 'HIDDEN', 'DELCOUNT', 'USEID',
];
const b1 = under(BLOCK1_HEAD);
const tail1 = { HIDDEN: 'N', DELCOUNT: '0', USEID: 'N' };
const levy = (price: string) =>
  b1({ NAME: 'Harbor Levy', REFNUM: '24', TIMESTAMP: '1700000024', INVITEMTYPE: 'COMPTAX', DESC: 'Harbor sales tax', ACCNT: 'Mock Tax Payable', PRICE: price, TAXABLE: 'N', TAXVEND: 'Harbor Revenue Office', ...tail1 });
const SURCHARGE = b1({ NAME: 'Harbor Surcharge', REFNUM: '23', TIMESTAMP: '1700000023', INVITEMTYPE: 'COMPTAX', DESC: 'Harbor surcharge', ACCNT: 'Mock Tax Payable', PRICE: '1.25%', TAXABLE: 'N', TAXVEND: 'Harbor Revenue Office', ...tail1 });
const block1 = (...taxItems: string[]) => [
  row(...BLOCK1_HEAD),
  b1({ NAME: 'Basin Setup', REFNUM: '3', TIMESTAMP: '1700000003', INVITEMTYPE: 'SERV', DESC: 'Setting a basin', ACCNT: 'Mock Sales', PRICE: '35', COST: '0', TAXABLE: 'N', SALESTAXCODE: 'Non', ...tail1 }),
  b1({ NAME: 'Basin Pump', REFNUM: '7', TIMESTAMP: '1700000007', INVITEMTYPE: 'INVENTORY', DESC: 'Pump for a basin', PURCHASEDESC: 'Pump', ACCNT: 'Mock Sales', ASSETACCNT: 'Mock Stock', COGSACCNT: 'Mock Cost of Goods', QNTY: '0', VALUE: '0', PRICE: '85', COST: '40', TAXABLE: 'Y', SALESTAXCODE: 'Tax', REORDERPOINT: '2', ...tail1 }),
  b1({ NAME: 'Granite Basin', REFNUM: '13', TIMESTAMP: '1700000013', INVITEMTYPE: 'PART', DESC: 'Basin cut from granite', ACCNT: 'Mock Sales', PRICE: '275', COST: '0', TAXABLE: 'Y', SALESTAXCODE: 'Tax', ...tail1 }),
  ...taxItems,
];

/** Block 2: the groups, each followed by its members and its closing row. */
const BLOCK2_HEAD = [
  '!INVITEM', 'NAME', 'REFNUM', 'TIMESTAMP', 'INVITEMTYPE', 'DESC', 'TOPRINT', 'EXTRA', 'QNTY',
  'CUSTFLD1', 'CUSTFLD2', 'CUSTFLD3', 'CUSTFLD4', 'CUSTFLD5', 'HIDDEN', 'DELCOUNT', 'USEID',
];
const b2 = under(BLOCK2_HEAD);
const tail2 = { HIDDEN: 'N', DELCOUNT: '0', USEID: 'N' };
const member = (name: string, refnum: string, type: string, extra: Record<string, string> = {}) =>
  b2({ NAME: name, REFNUM: refnum, TIMESTAMP: `17000000${refnum.padStart(2, '0')}`, INVITEMTYPE: type, ...tail2, ...extra });
const block2 = (pumpQuantity = '') => [
  row(...BLOCK2_HEAD),
  row('!ENDGRP'),
  b2({ NAME: 'Idle Bundle', REFNUM: '27', TIMESTAMP: '1700000027', INVITEMTYPE: 'GRP', DESC: 'Total reimbursable costs', TOPRINT: 'Y', EXTRA: 'REXPGROUP', ...tail2 }),
  row('ENDGRP'),
  b2({ NAME: 'Basin Bundle', REFNUM: '28', TIMESTAMP: '1700000028', INVITEMTYPE: 'GRP', DESC: 'Custom granite basin', TOPRINT: 'Y', ...tail2 }),
  member('Granite Basin', '13', 'PART', { TOPRINT: 'Y' }),
  member('Basin Pump', '7', 'INVENTORY', { QNTY: pumpQuantity }),
  member('Basin Setup', '3', 'SERV'),
  row('ENDGRP'),
  b2({ NAME: 'Harbor Combined', REFNUM: '31', TIMESTAMP: '1700000031', INVITEMTYPE: 'STAX', DESC: 'Sales Tax - Harbor', TOPRINT: 'N', ...tail2 }),
  // Name and number only: the rate and the account are on the member's own row in block 1.
  row('INVITEM', 'Harbor Levy', '24', '1700000024', 'COMPTAX'),
  member('Harbor Surcharge', '23', 'COMPTAX', { QNTY: '0' }),
  row('ENDTAX'),
];
const QB_NAMES = [
  row('!VEND', 'NAME', 'REFNUM', 'TIMESTAMP', 'PRINTAS'),
  row('VEND', 'Harbor Revenue Office', '41', '1700000041', 'Harbor Revenue Office'),
  row('!CUST', 'NAME', 'REFNUM', 'TIMESTAMP', 'TAXABLE', 'TAXITEM'),
  row('CUST', 'Quarry Lane Gardens', '51', '1700000051', 'Y', 'Harbor Combined'),
];
/** The whole export: 6.5% + 1.25% in the sales tax group. */
const QB_EXPORT = file(HDR, QB_ACCOUNTS, block1(levy('6.5%'), SURCHARGE), block2(), QB_NAMES);
const ITEM_NAMES = ['Basin Bundle', 'Basin Pump', 'Basin Setup', 'Granite Basin', 'Harbor Combined', 'Harbor Levy', 'Harbor Surcharge', 'Idle Bundle'];

async function bomOf(ctx: ServiceContext, parent: string): Promise<Record<string, number>> {
  const rows = await db.select({ id: items.id, name: items.name }).from(items).where(eq(items.companyId, ctx.companyId));
  const p = rows.find((r) => r.name === parent);
  if (!p) throw new Error(`No item ${parent}`);
  const comps = await db
    .select()
    .from(assemblyComponents)
    .where(and(eq(assemblyComponents.companyId, ctx.companyId), eq(assemblyComponents.assemblyItemId, p.id)));
  return Object.fromEntries(comps.map((c) => [rows.find((r) => r.id === c.componentItemId)!.name, Number(c.quantity)]));
}
const itemNames = async (ctx: ServiceContext) =>
  (await db.select({ name: items.name }).from(items).where(eq(items.companyId, ctx.companyId))).map((r) => r.name).sort();
const ratesOf = async (ctx: ServiceContext) =>
  Object.fromEntries(
    (await db.select({ name: taxRates.name, rate: taxRates.rate }).from(taxRates).where(eq(taxRates.companyId, ctx.companyId))).map((r) => [r.name, r.rate]),
  );
const rateNamed = async (ctx: ServiceContext, name: string) =>
  (await db.select().from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, name))))[0];
/** The components of a combined rate: { name: rate }. */
async function taxComponentsOf(ctx: ServiceContext, name: string): Promise<Record<string, string>> {
  const rate = await rateNamed(ctx, name);
  if (!rate) return {};
  const comps = await db
    .select()
    .from(taxRateComponents)
    .where(and(eq(taxRateComponents.companyId, ctx.companyId), eq(taxRateComponents.taxRateId, rate.id)));
  return Object.fromEntries(comps.map((c) => [c.name, c.rate]));
}
const customerNamed = async (ctx: ServiceContext, name: string) =>
  (await db.select().from(customers).where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, name))))[0];
const itemIssues = (r: { issues: Array<{ entity: string; name: string; reason: string; message: string }> }, name?: string) =>
  r.issues.filter((i) => i.entity === 'item' && (name === undefined || i.name === name));

describe('item 23: the item list of a real QuickBooks export (groups with their member rows)', () => {
  it('the parser reads member rows as members, not as items', () => {
    const parsed = parseIIF(QB_EXPORT);
    expect(parsed.producer).toBe('QuickBooks Enterprise Solutions');
    expect(parsed.items.map((i) => i.name).sort()).toEqual(ITEM_NAMES);
    expect(parsed.itemComponents).toEqual([
      { parent: 'Basin Bundle', component: 'Granite Basin', quantity: '1' },
      { parent: 'Basin Bundle', component: 'Basin Pump', quantity: '1' },
      { parent: 'Basin Bundle', component: 'Basin Setup', quantity: '1' },
    ]);
    expect(parsed.taxGroupMembers).toEqual([
      { group: 'Harbor Combined', member: 'Harbor Levy' },
      { group: 'Harbor Combined', member: 'Harbor Surcharge' },
    ]);
    // The closing rows are not a list of their own.
    expect(Object.keys(parsed.lists)).toEqual([]);
    // The lists after the item blocks are still read.
    expect(parsed.customers.map((c) => [c.name, c.taxItem])).toEqual([['Quarry Lane Gardens', 'Harbor Combined']]);
    expect(parsed.vendors.map((v) => v.name)).toEqual(['Harbor Revenue Office']);
  });

  describe('a first import, and the same file again', () => {
    let ctx: ServiceContext;
    let first: Awaited<ReturnType<typeof importIIF>>;
    beforeAll(async () => {
      ctx = await newCo('Fix23 Real Export Co');
      first = await importIIF(ctx, QB_EXPORT);
    }, 120_000);

    it('a: every item comes in once, and nothing is reported as already there', async () => {
      expect(first.items).toBe(8);
      expect(await itemNames(ctx)).toEqual(ITEM_NAMES);
      expect(first.issues.filter((i) => i.reason === 'duplicate')).toEqual([]);
      expect(itemIssues(first)).toEqual([]);
    });

    it('a: the ENDGRP and ENDTAX rows are not reported as a section that is not supported', () => {
      expect(first.deferred.map((d) => [d.list, d.note])).toEqual([]);
    });

    it('b: the group has its members as components, each at quantity 1, and the empty group has none', async () => {
      expect(await bomOf(ctx, 'Basin Bundle')).toEqual({ 'Granite Basin': 1, 'Basin Pump': 1, 'Basin Setup': 1 });
      expect(await bomOf(ctx, 'Idle Bundle')).toEqual({});
      // Sales tax group members are not item components.
      expect(await bomOf(ctx, 'Harbor Combined')).toEqual({});
    });

    it('c: the sales tax group is a combined rate, the sum of its members, and the customer that names it is linked', async () => {
      expect(await ratesOf(ctx)).toEqual({ 'Harbor Levy': '0.065000', 'Harbor Surcharge': '0.012500', 'Harbor Combined': '0.077500' });
      expect(await taxComponentsOf(ctx, 'Harbor Combined')).toEqual({ 'Harbor Levy': '0.065000', 'Harbor Surcharge': '0.012500' });
      // The single items stay plain rates.
      expect(await taxComponentsOf(ctx, 'Harbor Levy')).toEqual({});
      const group = await rateNamed(ctx, 'Harbor Combined');
      expect((await customerNamed(ctx, 'Quarry Lane Gardens')).taxRateId).toBe(group.id);
    });

    it('d: the same file again changes nothing', async () => {
      const before = {
        rates: await db.select().from(taxRates).where(eq(taxRates.companyId, ctx.companyId)),
        taxComponents: await db.select().from(taxRateComponents).where(eq(taxRateComponents.companyId, ctx.companyId)),
        components: await db.select().from(assemblyComponents).where(eq(assemblyComponents.companyId, ctx.companyId)),
      };
      const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
      const again = await importIIF(ctx, QB_EXPORT);
      expect(again.items).toBe(0);
      expect(await itemNames(ctx)).toEqual(ITEM_NAMES);
      // One "already exists" line per item of the file, and nothing else about the items.
      expect(itemIssues(again).map((i) => [i.name, i.reason]).sort()).toEqual(ITEM_NAMES.map((n) => [n, 'duplicate']));
      expect((await db.select().from(taxRates).where(eq(taxRates.companyId, ctx.companyId))).sort(byId)).toEqual(before.rates.sort(byId));
      expect((await db.select().from(taxRateComponents).where(eq(taxRateComponents.companyId, ctx.companyId))).sort(byId)).toEqual(
        before.taxComponents.sort(byId),
      );
      expect((await db.select().from(assemblyComponents).where(eq(assemblyComponents.companyId, ctx.companyId))).sort(byId)).toEqual(
        before.components.sort(byId),
      );
      expect((await customerNamed(ctx, 'Quarry Lane Gardens')).taxRateId).toBe((await rateNamed(ctx, 'Harbor Combined')).id);
      expect(again.issues.filter((i) => i.entity === 'customer').map((i) => i.reason)).toEqual(['duplicate']);
    });
  });

  it('e: books that imported the file with 1.8.13 (items there, group empty, no group rate) are completed by importing it again', async () => {
    const ctx = await newCo('Fix23 Old Books Group Co');
    await importIIF(ctx, QB_EXPORT);
    // As 1.8.13 left them: the items and the single tax rates are there, the group has no
    // components, the sales tax group has no rate, so its customer has none.
    const group = await rateNamed(ctx, 'Harbor Combined');
    const custWhere = and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Quarry Lane Gardens'));
    await db.update(customers).set({ taxRateId: null }).where(custWhere);
    await db.delete(taxRateComponents).where(eq(taxRateComponents.taxRateId, group.id));
    await db.delete(taxRates).where(eq(taxRates.id, group.id));
    await db.delete(assemblyComponents).where(eq(assemblyComponents.companyId, ctx.companyId));
    expect(await bomOf(ctx, 'Basin Bundle')).toEqual({});
    // And the group's item has no rate on it.
    const groupItem = and(eq(items.companyId, ctx.companyId), eq(items.name, 'Harbor Combined'));
    await db.update(items).set({ salesPrice: null, description: 'Sales Tax - Harbor' }).where(groupItem);

    const again = await importIIF(ctx, QB_EXPORT);
    expect((await db.select({ salesPrice: items.salesPrice, description: items.description }).from(items).where(groupItem))[0]).toEqual({
      salesPrice: '7.75',
      description: 'Sales Tax - Harbor — Rate: 7.75%',
    });
    expect(again.items).toBe(0);
    expect(await itemNames(ctx)).toEqual(ITEM_NAMES);
    expect(await bomOf(ctx, 'Basin Bundle')).toEqual({ 'Granite Basin': 1, 'Basin Pump': 1, 'Basin Setup': 1 });
    expect(await ratesOf(ctx)).toEqual({ 'Harbor Levy': '0.065000', 'Harbor Surcharge': '0.012500', 'Harbor Combined': '0.077500' });
    expect(await taxComponentsOf(ctx, 'Harbor Combined')).toEqual({ 'Harbor Levy': '0.065000', 'Harbor Surcharge': '0.012500' });
    expect((await customerNamed(ctx, 'Quarry Lane Gardens')).taxRateId).toBe((await rateNamed(ctx, 'Harbor Combined')).id);
    expect(again.issues.filter((i) => i.entity === 'customer').map((i) => [i.reason, i.message])).toEqual([
      ['duplicate', 'Customer "Quarry Lane Gardens" already exists.'],
      ['note', 'It had no sales tax rate: it now has "Harbor Combined", the tax item this file gives it.'],
    ]);

    // And once more: nothing is added a second time.
    await importIIF(ctx, QB_EXPORT);
    expect(await db.select().from(taxRates).where(eq(taxRates.companyId, ctx.companyId))).toHaveLength(3);
    expect(Object.keys(await taxComponentsOf(ctx, 'Harbor Combined'))).toHaveLength(2);
    expect(await db.select().from(assemblyComponents).where(eq(assemblyComponents.companyId, ctx.companyId))).toHaveLength(3);
  });

  it('a group that is already in the books with components keeps them (item 22)', async () => {
    const ctx = await newCo('Fix23 Edited Group Co');
    await importIIF(ctx, QB_EXPORT);
    const rows = await db.select({ id: items.id, name: items.name }).from(items).where(eq(items.companyId, ctx.companyId));
    const id = (n: string) => rows.find((r) => r.name === n)!.id;
    await setBom(ctx, id('Basin Bundle'), [{ componentItemId: id('Basin Pump'), quantity: '2' }]);

    const again = await importIIF(ctx, QB_EXPORT);
    expect(await bomOf(ctx, 'Basin Bundle')).toEqual({ 'Basin Pump': 2 });
    expect(itemIssues(again, 'Basin Bundle').map((i) => [i.reason, i.message])).toEqual([
      ['duplicate', 'Item "Basin Bundle" already exists.'],
      ['note', 'Components of "Basin Bundle" were not changed: it already has components, and they differ from this file\'s.'],
    ]);
  });

  it('a member that is already in the books takes its rate from the books', async () => {
    const ctx = await newCo('Fix23 Member In Books Co');
    // An earlier import (or the person) made the member's rate: 5%, not the file's 6.5%.
    await createTaxRate(ctx, { name: 'Harbor Levy', rate: '0.05' });
    await importIIF(ctx, QB_EXPORT);
    expect(await ratesOf(ctx)).toEqual({ 'Harbor Levy': '0.050000', 'Harbor Surcharge': '0.012500', 'Harbor Combined': '0.062500' });
    expect(await taxComponentsOf(ctx, 'Harbor Combined')).toEqual({ 'Harbor Levy': '0.050000', 'Harbor Surcharge': '0.012500' });
  });

  it('a member with no rate anywhere: the group gets no rate, and one note names the member', async () => {
    const ctx = await newCo('Fix23 Member Missing Co');
    // "Harbor Levy" has no percentage on its own row.
    const r = await importIIF(ctx, file(HDR, QB_ACCOUNTS, block1(levy(''), SURCHARGE), block2(), QB_NAMES));
    expect(r.items).toBe(8);
    expect(await ratesOf(ctx)).toEqual({ 'Harbor Surcharge': '0.012500' });
    expect(itemIssues(r, 'Harbor Combined').map((i) => [i.reason, i.message])).toEqual([
      [
        'note',
        'No sales tax rate was created for this group: its member "Harbor Levy" has no sales tax rate in this file or in the books. Give "Harbor Levy" its rate under Sales tax items and import this file again, or add the group there yourself.',
      ],
    ]);
    expect((await customerNamed(ctx, 'Quarry Lane Gardens')).taxRateId).toBeNull();

    // What the note says to do works: the member gets its rate, and the file again makes the group.
    await createTaxRate(ctx, { name: 'Harbor Levy', rate: '0.065' });
    const again = await importIIF(ctx, file(HDR, QB_ACCOUNTS, block1(levy(''), SURCHARGE), block2(), QB_NAMES));
    expect(itemIssues(again, 'Harbor Combined').map((i) => i.reason)).toEqual(['duplicate']);
    expect((await ratesOf(ctx))['Harbor Combined']).toBe('0.077500');
    expect((await customerNamed(ctx, 'Quarry Lane Gardens')).taxRateId).toBe((await rateNamed(ctx, 'Harbor Combined')).id);
  });

  it('two members with no rate: the note names both', async () => {
    const ctx = await newCo('Fix23 Members Missing Co');
    const noRate = b1({ NAME: 'Harbor Surcharge', REFNUM: '23', TIMESTAMP: '1700000023', INVITEMTYPE: 'COMPTAX', DESC: 'Harbor surcharge', ACCNT: 'Mock Tax Payable', ...tail1 });
    const r = await importIIF(ctx, file(HDR, QB_ACCOUNTS, block1(levy(''), noRate), block2(), QB_NAMES));
    expect(await ratesOf(ctx)).toEqual({});
    expect(itemIssues(r, 'Harbor Combined').map((i) => i.message)).toEqual([
      'No sales tax rate was created for this group: its members "Harbor Levy", "Harbor Surcharge" have no sales tax rate in this file or in the books. Give them their rates under Sales tax items and import this file again, or add the group there yourself.',
    ]);
  });

  it('a member that has an agency in the books keeps it as a component of the group', async () => {
    const ctx = await newCo('Fix23 Member Agency Co');
    const agency = await createTaxAgency(ctx, { name: 'Harbor Revenue Office' });
    await createTaxRate(ctx, { name: 'Harbor Levy', rate: '0.065', agencyId: agency.id });
    await importIIF(ctx, QB_EXPORT);
    const group = await rateNamed(ctx, 'Harbor Combined');
    const comps = await db.select().from(taxRateComponents).where(eq(taxRateComponents.taxRateId, group.id));
    // The surcharge's own row names the same agency (TAXVEND, gap F04-01): found by name, so it is
    // that agency too, not a second one of the same name.
    expect(Object.fromEntries(comps.map((c) => [c.name, c.agencyId]))).toEqual({ 'Harbor Levy': agency.id, 'Harbor Surcharge': agency.id });
  });

  it('a group written without its closing row does not take the next group and its members', async () => {
    const iif = file(
      HDR,
      QB_ACCOUNTS,
      block1(),
      row(...BLOCK2_HEAD),
      row('!ENDGRP'),
      b2({ NAME: 'Idle Bundle', REFNUM: '27', TIMESTAMP: '1700000027', INVITEMTYPE: 'GRP', DESC: 'Total reimbursable costs', TOPRINT: 'Y', ...tail2 }),
      b2({ NAME: 'Basin Bundle', REFNUM: '28', TIMESTAMP: '1700000028', INVITEMTYPE: 'GRP', DESC: 'Custom granite basin', TOPRINT: 'Y', ...tail2 }),
      member('Granite Basin', '13', 'PART'),
      row('ENDGRP'),
    );
    const parsed = parseIIF(iif);
    expect(parsed.items.map((i) => i.name)).toEqual(['Basin Setup', 'Basin Pump', 'Granite Basin', 'Idle Bundle', 'Basin Bundle']);
    expect(parsed.itemComponents).toEqual([{ parent: 'Basin Bundle', component: 'Granite Basin', quantity: '1' }]);

    const ctx = await newCo('Fix23 Unclosed Group Co');
    const r = await importIIF(ctx, iif);
    expect(r.items).toBe(5);
    expect(itemIssues(r)).toEqual([]);
    expect(await bomOf(ctx, 'Idle Bundle')).toEqual({});
    expect(await bomOf(ctx, 'Basin Bundle')).toEqual({ 'Granite Basin': 1 });
  });

  it('an item written only between a group and its closing row is still an item, and a component of the group', async () => {
    const iif = file(
      QB_ACCOUNTS,
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
      row('INVITEM', 'Mock Kit', 'GRP', 'Starter kit'),
      row('INVITEM', 'Mock Widget', 'SERV', 'Widget fitting', '10.00', 'Mock Sales'),
      row('INVITEM', 'Mock Gadget', 'SERV', 'Gadget fitting', '12.00', 'Mock Sales'),
      row('ENDGRP'),
      // A second group lists one of them again, and one that has its own row further down.
      row('INVITEM', 'Mock Big Kit', 'GRP', 'Bigger kit'),
      row('INVITEM', 'Mock Widget', 'SERV'),
      row('INVITEM', 'Mock Gizmo', 'SERV'),
      row('ENDGRP'),
      row('INVITEM', 'Mock Gizmo', 'SERV', 'Gizmo fitting', '15.00', 'Mock Sales'),
    );
    const parsed = parseIIF(iif);
    expect(parsed.items.map((i) => [i.name, i.price])).toEqual([
      ['Mock Kit', undefined],
      ['Mock Widget', '10.00'],
      ['Mock Gadget', '12.00'],
      ['Mock Big Kit', undefined],
      ['Mock Gizmo', '15.00'],
    ]);

    const ctx = await newCo('Fix23 Items Inside Group Co');
    const r = await importIIF(ctx, iif);
    expect(r.items).toBe(5);
    expect(itemIssues(r)).toEqual([]);
    expect(await bomOf(ctx, 'Mock Kit')).toEqual({ 'Mock Widget': 1, 'Mock Gadget': 1 });
    expect(await bomOf(ctx, 'Mock Big Kit')).toEqual({ 'Mock Widget': 1, 'Mock Gizmo': 1 });
    const prices = await db.select({ name: items.name, salesPrice: items.salesPrice }).from(items).where(eq(items.companyId, ctx.companyId));
    expect(Object.fromEntries(prices.map((p) => [p.name, p.salesPrice]))).toEqual({
      'Mock Kit': null,
      'Mock Widget': '10.00',
      'Mock Gadget': '12.00',
      'Mock Big Kit': null,
      'Mock Gizmo': '15.00',
    });
  });

  it('the group carries its rate on its item, so our own IIF export and import keep it', async () => {
    const a = await newCo('Fix23 Round Trip Out Co');
    await importIIF(a, QB_EXPORT);
    const itemNamed = async (ctx: ServiceContext, name: string) =>
      (await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, name))))[0];
    // As a single sales tax item carries its own percentage.
    expect((await itemNamed(a, 'Harbor Levy')).salesPrice).toBe('6.50');
    expect((await itemNamed(a, 'Harbor Levy')).description).toBe('Harbor sales tax — Rate: 6.5%');
    expect((await itemNamed(a, 'Harbor Combined')).salesPrice).toBe('7.75');
    expect((await itemNamed(a, 'Harbor Combined')).description).toBe('Sales Tax - Harbor — Rate: 7.75%');

    const exported = await exportListsIif(a);
    const b = await newCo('Fix23 Round Trip In Co');
    await importIIF(b, exported);
    expect(await ratesOf(b)).toEqual({ 'Harbor Levy': '0.065000', 'Harbor Surcharge': '0.012500', 'Harbor Combined': '0.077500' });
    expect((await customerNamed(b, 'Quarry Lane Gardens')).taxRateId).toBe((await rateNamed(b, 'Harbor Combined')).id);
    // Since 1.8.15 our export writes a sales tax group with its member rows (as QuickBooks does),
    // so it comes back as the same combined rate (it came back as one plain rate in 1.8.14).
    expect(await taxComponentsOf(b, 'Harbor Combined')).toEqual({ 'Harbor Levy': '0.065000', 'Harbor Surcharge': '0.012500' });
    // An item group's components are written (INVITEMCOMP) and come back.
    expect(await bomOf(b, 'Basin Bundle')).toEqual({ 'Granite Basin': 1, 'Basin Pump': 1, 'Basin Setup': 1 });
  });

  it('type codes in lower case and a closing row with a trailing tab are read the same way', () => {
    const lower = (line: string) => line.replace(/\tGRP\t/, '\tgrp\t').replace(/\tSTAX\t/, '\tstax\t');
    const text = QB_EXPORT.split('\r\n')
      .map((line) => (line === 'ENDGRP' || line === 'ENDTAX' ? `${line}\t` : lower(line)))
      .join('\r\n');
    expect(text).not.toBe(QB_EXPORT);
    expect(text).toMatch(/\tgrp\t/);
    expect(text).toMatch(/\tstax\t/);
    expect(text).toMatch(/ENDTAX\t/);
    const parsed = parseIIF(text);
    const expected = parseIIF(QB_EXPORT);
    expect(parsed.items.map((i) => i.name)).toEqual(expected.items.map((i) => i.name));
    expect(parsed.itemComponents).toEqual(expected.itemComponents);
    expect(parsed.taxGroupMembers).toEqual(expected.taxGroupMembers);
    expect(Object.keys(parsed.lists)).toEqual([]);
  });

  it('member quantities: a number is kept, 0 leaves that member out with a note, one that is not a number saves nothing', async () => {
    const two = await newCo('Fix23 Member Quantity Co');
    await importIIF(two, file(HDR, QB_ACCOUNTS, block1(levy('6.5%'), SURCHARGE), block2('2.5'), QB_NAMES));
    expect(await bomOf(two, 'Basin Bundle')).toEqual({ 'Granite Basin': 1, 'Basin Pump': 2.5, 'Basin Setup': 1 });

    const zero = await newCo('Fix23 Member Zero Co');
    const z = await importIIF(zero, file(HDR, QB_ACCOUNTS, block1(levy('6.5%'), SURCHARGE), block2('0'), QB_NAMES));
    expect(await bomOf(zero, 'Basin Bundle')).toEqual({ 'Granite Basin': 1, 'Basin Setup': 1 });
    expect(itemIssues(z, 'Basin Bundle').map((i) => [i.reason, i.message])).toEqual([
      ['note', 'Component "Basin Pump" was left out: its quantity in the file is 0, and a component needs a quantity above zero.'],
    ]);
    // The same file again: the books hold what the file gives, and nothing is said.
    const zAgain = await importIIF(zero, file(HDR, QB_ACCOUNTS, block1(levy('6.5%'), SURCHARGE), block2('0'), QB_NAMES));
    expect(itemIssues(zAgain, 'Basin Bundle').map((i) => i.reason)).toEqual(['duplicate']);

    const bad = await newCo('Fix23 Member Bad Quantity Co');
    const b = await importIIF(bad, file(HDR, QB_ACCOUNTS, block1(levy('6.5%'), SURCHARGE), block2('1,5'), QB_NAMES));
    expect(await bomOf(bad, 'Basin Bundle')).toEqual({});
    expect(itemIssues(b, 'Basin Bundle').map((i) => i.message)).toEqual([
      'Components not saved: the quantity "1,5" of component "Basin Pump" is not a number.',
    ]);
  });

  // ---- f: files without the closing rows are read as before ----

  it('f: a one-block file with a group and INVITEMCOMP rows (our own export) is read as before', async () => {
    const ctx = await newCo('Fix23 One Block Group Co');
    const iif = file(
      QB_ACCOUNTS,
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT'),
      // The group first, so the rows after it are INVITEM rows, as after a real export's group.
      row('INVITEM', 'Mock Kit', 'GRP', 'Starter kit', '', '', ''),
      row('INVITEM', 'Mock Widget', 'PART', 'Widget', '10.00', '4.00', 'Mock Sales'),
      row('INVITEM', 'Mock Gadget', 'PART', 'Gadget', '12.00', '5.00', 'Mock Sales'),
      row('!INVITEMCOMP', 'PARENT', 'COMPONENT', 'QNTY'),
      row('INVITEMCOMP', 'Mock Kit', 'Mock Widget', '2'),
    );
    const parsed = parseIIF(iif);
    expect(parsed.items.map((i) => i.name)).toEqual(['Mock Kit', 'Mock Widget', 'Mock Gadget']);
    expect(parsed.itemComponents).toEqual([{ parent: 'Mock Kit', component: 'Mock Widget', quantity: '2' }]);

    const r = await importIIF(ctx, iif);
    expect(r.items).toBe(3);
    expect(itemIssues(r)).toEqual([]);
    expect(await bomOf(ctx, 'Mock Kit')).toEqual({ 'Mock Widget': 2 });
  });

  it('an INVITEMCOMP row with the quantity 0 follows the same rule: that component is left out, the others are saved', async () => {
    const ctx = await newCo('Fix23 Component Zero Co');
    const r = await importIIF(
      ctx,
      file(
        QB_ACCOUNTS,
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT'),
        row('INVITEM', 'Mock Widget', 'PART', 'Widget', '10.00', '4.00', 'Mock Sales'),
        row('INVITEM', 'Mock Gadget', 'PART', 'Gadget', '12.00', '5.00', 'Mock Sales'),
        row('INVITEM', 'Mock Kit', 'GRP', 'Starter kit', '', '', ''),
        row('!INVITEMCOMP', 'PARENT', 'COMPONENT', 'QNTY'),
        row('INVITEMCOMP', 'Mock Kit', 'Mock Widget', '2'),
        row('INVITEMCOMP', 'Mock Kit', 'Mock Gadget', '0'),
      ),
    );
    expect(await bomOf(ctx, 'Mock Kit')).toEqual({ 'Mock Widget': 2 });
    expect(itemIssues(r, 'Mock Kit').map((i) => [i.reason, i.message])).toEqual([
      ['note', 'Component "Mock Gadget" was left out: its quantity in the file is 0, and a component needs a quantity above zero.'],
    ]);
  });

  it('f: a group or sales tax group with items after it and no closing row has no members', () => {
    const parsed = parseIIF(
      file(
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE'),
        row('INVITEM', 'Mock Kit', 'GRP', 'Starter kit', ''),
        row('INVITEM', 'Mock Widget', 'PART', 'Widget', '10.00'),
        row('INVITEM', 'Mock Metro', 'STAX', 'Metro tax', ''),
        row('INVITEM', 'Mock City Tax', 'COMPTAX', 'City tax', '1.5%'),
        row('!CUST', 'NAME'),
        row('CUST', 'Mock Customer'),
        // A closing row that belongs to no group is not a member list and not a section.
        row('ENDGRP'),
        row('ENDTAX'),
      ),
    );
    expect(parsed.items.map((i) => i.name)).toEqual(['Mock Kit', 'Mock Widget', 'Mock Metro', 'Mock City Tax']);
    expect(parsed.itemComponents).toEqual([]);
    expect(Object.keys(parsed.lists)).toEqual([]);
  });

  it('f: a STAX row that carries its own percentage is one plain rate at that percentage, as before', async () => {
    const ctx = await newCo('Fix23 Own Percentage Co');
    const r = await importIIF(
      ctx,
      file(
        QB_ACCOUNTS,
        row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'ACCNT'),
        row('INVITEM', 'Mock Metro', 'STAX', 'Metro tax', '3.5%', 'Mock Tax Payable'),
        row('INVITEM', 'Mock City Tax', 'COMPTAX', 'City tax', '1.5%', 'Mock Tax Payable'),
        row('INVITEM', 'Mock County Tax', 'COMPTAX', 'County tax', '2%', 'Mock Tax Payable'),
      ),
    );
    expect(r.items).toBe(3);
    expect(itemIssues(r)).toEqual([]);
    expect(await ratesOf(ctx)).toEqual({ 'Mock Metro': '0.035000', 'Mock City Tax': '0.015000', 'Mock County Tax': '0.020000' });
    expect(await taxComponentsOf(ctx, 'Mock Metro')).toEqual({});
  });
});
