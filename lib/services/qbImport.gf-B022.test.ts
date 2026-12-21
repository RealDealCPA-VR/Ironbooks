/**
 * Gap audit F04-01: the tax agency of a sales tax item (TAXVEND) was not read on IIF import, so
 * every imported rate had no agency and its tax showed under no agency until the person set one.
 * Now the rate is paid to the agency its row names (found by name, else added with the item's
 * ACCNT as its liability account, the project owner's choice), a group's parts carry
 * their members' agencies, a rate the books already hold without an agency gets the file's, a row
 * that names none is listed in one note, and Ironbooks' own IIF export writes TAXVEND (and the
 * agency's account in ACCNT) so a round trip keeps both.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, taxAgencies, taxRateComponents, taxRates, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importIIF } from './qbImport';
import { createTaxAgency, createTaxRate, updateTaxAgency } from './salesTax';
import { salesTaxLiabilityAccounts } from './accountant/salesTaxLedger';
import { exportListsIif } from './iifExport';
import { createItem } from './items';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B022-taxvend');
let db: DB;
let userId: string;
let n = 0;

async function newCo(): Promise<ServiceContext> {
  const co = await createCompany(db, { name: `TaxVend Co ${++n}`, ownerId: userId });
  return { db, companyId: co.id, userId };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b022-taxvend@test.local', name: 'TaxVend', passwordHash: 'x' }).returning();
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

const t = (...c: string[]) => c.join('\t');
const HEAD = t('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'ACCNT', 'PRICE', 'TAXVEND');
const ACCOUNTS = [t('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'), t('ACCNT', 'Mock Tax Payable', 'OCLIAB', '92550')];
const item = (name: string, pct: string, vend = '') => t('INVITEM', name, 'COMPTAX', `${name} tax`, 'Mock Tax Payable', pct, vend);
/** QuickBooks' layout: the single items, then the group with its members and ENDTAX. */
const QB_FILE = [
  ...ACCOUNTS,
  HEAD,
  item('Harbor Levy', '6.5%', 'Harbor Revenue Office'),
  item('Harbor Surcharge', '1.25%', 'Harbor Revenue Office'),
  item('County Tax', '2%', 'County Treasurer'),
  t('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC'),
  t('!ENDGRP'),
  t('INVITEM', 'Harbor Combined', 'STAX', 'Sales Tax - Harbor'),
  t('INVITEM', 'Harbor Levy', 'COMPTAX'),
  t('INVITEM', 'Harbor Surcharge', 'COMPTAX'),
  t('ENDTAX'),
].join('\r\n');

const agenciesOf = async (ctx: ServiceContext) =>
  ctx.db.select().from(taxAgencies).where(eq(taxAgencies.companyId, ctx.companyId));
/** Each agency's liability account, by agency name (account name; null = none). */
async function agencyAccounts(ctx: ServiceContext): Promise<Record<string, string | null>> {
  const names = new Map((await ctx.db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId))).map((a) => [a.id, a.name]));
  return Object.fromEntries((await agenciesOf(ctx)).map((a) => [a.name, a.liabilityAccountId ? (names.get(a.liabilityAccountId) ?? '?') : null]));
}
/** Each rate's agency, by name (null = none). */
async function rateAgencies(ctx: ServiceContext): Promise<Record<string, string | null>> {
  const names = new Map((await agenciesOf(ctx)).map((a) => [a.id, a.name]));
  const rows = await ctx.db.select().from(taxRates).where(eq(taxRates.companyId, ctx.companyId));
  return Object.fromEntries(rows.map((r) => [r.name, r.agencyId ? (names.get(r.agencyId) ?? '?') : null]));
}
async function componentAgencies(ctx: ServiceContext, rate: string): Promise<Record<string, string | null>> {
  const names = new Map((await agenciesOf(ctx)).map((a) => [a.id, a.name]));
  const [r] = await ctx.db.select().from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, rate)));
  const rows = await ctx.db.select().from(taxRateComponents).where(eq(taxRateComponents.taxRateId, r.id));
  return Object.fromEntries(rows.map((c) => [c.name, c.agencyId ? (names.get(c.agencyId) ?? '?') : null]));
}
const agencyNotes = (r: Awaited<ReturnType<typeof importIIF>>) => r.issues.filter((i) => /agency/i.test(i.message)).map((i) => [i.entity, i.name, i.message]);

describe('IIF import: the tax agency of a sales tax item (TAXVEND)', () => {
  it('each rate is paid to the agency its row names, added once with the item’s account as its liability account; the group parts carry it', async () => {
    const ctx = await newCo();
    const r = await importIIF(ctx, QB_FILE);
    expect(await rateAgencies(ctx)).toEqual({
      'Harbor Levy': 'Harbor Revenue Office',
      'Harbor Surcharge': 'Harbor Revenue Office',
      'County Tax': 'County Treasurer',
      // A combined rate: its parts carry the agencies.
      'Harbor Combined': null,
    });
    expect(await componentAgencies(ctx, 'Harbor Combined')).toEqual({ 'Harbor Levy': 'Harbor Revenue Office', 'Harbor Surcharge': 'Harbor Revenue Office' });
    const agencies = await agenciesOf(ctx);
    expect(agencies.map((a) => a.name).sort()).toEqual(['County Treasurer', 'Harbor Revenue Office']);
    expect(agencies.every((a) => a.isActive)).toBe(true);
    // The item's ACCNT is the agency's liability account, so the Sales Tax Liability report and
    // Pay Sales Tax count what QuickBooks kept there.
    expect(await agencyAccounts(ctx)).toEqual({ 'Harbor Revenue Office': 'Mock Tax Payable', 'County Treasurer': 'Mock Tax Payable' });
    const scope = (await salesTaxLiabilityAccounts(ctx)).map((a) => a.name);
    expect(scope).toContain('Mock Tax Payable');
    // Every row named its agency and account: nothing to say about agencies.
    expect(agencyNotes(r)).toEqual([]);

    // The same file again adds no second agency and changes no rate.
    const again = await importIIF(ctx, QB_FILE);
    expect((await agenciesOf(ctx)).length).toBe(2);
    expect(await rateAgencies(ctx)).toEqual({
      'Harbor Levy': 'Harbor Revenue Office',
      'Harbor Surcharge': 'Harbor Revenue Office',
      'County Tax': 'County Treasurer',
      'Harbor Combined': null,
    });
    expect(agencyNotes(again)).toEqual([]);
  });

  it('an agency already in the books is found by name, whatever its capitals, and keeps its own liability account', async () => {
    const ctx = await newCo();
    const mine = await createTaxAgency(ctx, { name: 'HARBOR REVENUE OFFICE' });
    const r = await importIIF(ctx, QB_FILE);
    const agencies = await agenciesOf(ctx);
    expect(agencies.map((a) => a.name).sort()).toEqual(['County Treasurer', 'HARBOR REVENUE OFFICE']);
    const [levy] = await ctx.db.select().from(taxRates).where(and(eq(taxRates.companyId, ctx.companyId), eq(taxRates.name, 'Harbor Levy')));
    expect(levy.agencyId).toBe(mine.id);
    // The person's agency is not changed; a note says the item's account is not counted.
    expect(await agencyAccounts(ctx)).toEqual({ 'HARBOR REVENUE OFFICE': null, 'County Treasurer': 'Mock Tax Payable' });
    const left = (name: string) => [
      'item',
      name,
      `Its tax agency "HARBOR REVENUE OFFICE" was already in the books, so this item's account "Mock Tax Payable" is not the agency's liability account, and the Sales Tax Liability report does not count it. If the agency's tax is kept in that account, set it as the agency's liability account under Sales tax items.`,
    ];
    expect(agencyNotes(r)).toEqual([left('Harbor Levy'), left('Harbor Surcharge')]);
  });

  it('two items of one new agency with different accounts: the first account is its, the second is named in a note', async () => {
    const ctx = await newCo();
    const file = [
      ...ACCOUNTS,
      t('ACCNT', 'Old Tax Payable', 'OCLIAB', '92560'),
      HEAD,
      item('Harbor Levy', '6.5%', 'Harbor Revenue Office'),
      t('INVITEM', 'Harbor Old', 'COMPTAX', 'Old levy', 'Old Tax Payable', '1%', 'Harbor Revenue Office'),
    ].join('\r\n');
    const r = await importIIF(ctx, file);
    expect(await agencyAccounts(ctx)).toEqual({ 'Harbor Revenue Office': 'Mock Tax Payable' });
    expect(agencyNotes(r)).toEqual([
      [
        'item',
        'Harbor Old',
        `Its tax agency "Harbor Revenue Office" was given the account of an item above it in this file, so this item's account "Old Tax Payable" is not the agency's liability account, and the Sales Tax Liability report does not count it. If the agency's tax is kept in that account, set it as the agency's liability account under Sales tax items.`,
      ],
    ]);
  });

  it('Sales Tax Payable itself is taken without a note; an account that cannot hold sales tax is not taken, and a note says why', async () => {
    const ctx = await newCo();
    const [stp] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '2200')));
    const [ap] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '2000')));
    const file = [
      HEAD,
      t('INVITEM', 'State Tax', 'COMPTAX', 'State', stp.name, '6%', 'State Revenue'),
      // A second item of the same agency on Sales Tax Payable too, and one on Sales Tax Payable for
      // an agency already given another account: Sales Tax Payable is always counted, so no note.
      t('INVITEM', 'State Extra', 'COMPTAX', 'State', stp.name, '1%', 'State Revenue'),
      t('INVITEM', 'Payables Tax', 'COMPTAX', 'Wrong account', ap.name, '1%', 'Payables Office'),
    ].join('\r\n');
    const r = await importIIF(ctx, file);
    expect(await agencyAccounts(ctx)).toEqual({ 'State Revenue': stp.name, 'Payables Office': null });
    const notes = agencyNotes(r);
    expect(notes).toHaveLength(1);
    expect(notes[0].slice(0, 2)).toEqual(['item', 'Payables Tax']);
    expect(notes[0][2]).toMatch(new RegExp(`^Its account "${ap.name}" was not made the liability account of its tax agency "Payables Office": .*cannot hold sales tax`));
    // Its rate is still paid to the agency.
    expect((await rateAgencies(ctx))['Payables Tax']).toBe('Payables Office');
  });

  it('a row that names no agency: its rate has none, and one note lists every such item', async () => {
    const ctx = await newCo();
    const r = await importIIF(ctx, [...ACCOUNTS, HEAD, item('City Tax', '1.5%'), item('Metro Tax', '0.5%'), item('State Tax', '6%', 'State Revenue')].join('\r\n'));
    expect(await rateAgencies(ctx)).toEqual({ 'City Tax': null, 'Metro Tax': null, 'State Tax': 'State Revenue' });
    expect(agencyNotes(r)).toEqual([
      [
        'list',
        'Sales tax agencies',
        'This file names no tax agency for the sales tax items "City Tax", "Metro Tax", so their rates were added without one. Set the agency each is paid to under Sales tax items.',
      ],
    ]);
  });

  it('a rate the books hold with no agency (as an earlier import left it) gets the file’s; one with an agency keeps it', async () => {
    const ctx = await newCo();
    await createTaxRate(ctx, { name: 'Harbor Levy', rate: '0.065' });
    const other = await createTaxAgency(ctx, { name: 'County Collector' });
    await createTaxRate(ctx, { name: 'County Tax', rate: '0.02', agencyId: other.id });
    const r = await importIIF(ctx, QB_FILE);
    const got = await rateAgencies(ctx);
    expect(got['Harbor Levy']).toBe('Harbor Revenue Office');
    expect(got['County Tax']).toBe('County Collector');
    expect(agencyNotes(r)).toEqual([
      ['item', 'Harbor Levy', 'Its sales tax rate had no tax agency: it is now paid to "Harbor Revenue Office", the agency this file names.'],
    ]);
    // Said once: the next import has nothing left to set.
    expect(agencyNotes(await importIIF(ctx, QB_FILE))).toEqual([]);
  });

  it('an inactive agency of that name is not given to a new rate: the rate has none, and a note says why', async () => {
    const ctx = await newCo();
    const old = await createTaxAgency(ctx, { name: 'County Treasurer' });
    await updateTaxAgency(ctx, old.id, { isActive: false });
    const r = await importIIF(ctx, QB_FILE);
    expect((await rateAgencies(ctx))['County Tax']).toBeNull();
    expect(agencyNotes(r)).toEqual([
      [
        'item',
        'County Tax',
        'Its tax agency "County Treasurer" is inactive, so its sales tax rate was given no agency. Make the agency active again on the Sales tax items list, then set it on this item.',
      ],
    ]);
    // No second agency of the same name was made.
    expect((await agenciesOf(ctx)).filter((a) => a.name === 'County Treasurer')).toHaveLength(1);
  });

  it('the IIF export writes each sales tax item’s agency in TAXVEND and its account in ACCNT, and a round trip keeps both', async () => {
    const source = await newCo();
    await importIIF(source, QB_FILE);
    const text = await exportListsIif(source);
    const lines = text.split('\r\n');
    const head = lines.find((l) => l.startsWith('!INVITEM\t'))!.split('\t');
    const col = head.indexOf('TAXVEND');
    expect(col).toBeGreaterThan(0);
    const cell = (name: string, c = col) => lines.find((l) => l.startsWith(`INVITEM\t${name}\t`))!.split('\t')[c];
    expect(cell('Harbor Levy')).toBe('Harbor Revenue Office');
    expect(cell('County Tax')).toBe('County Treasurer');
    // A group names no agency of its own (its parts do).
    expect(cell('Harbor Combined') ?? '').toBe('');
    // The agency's liability account, where the item links none (as QuickBooks writes the item's).
    expect(cell('Harbor Levy', head.indexOf('ACCNT'))).toBe('Mock Tax Payable');

    const target = await newCo();
    const r = await importIIF(target, text);
    expect(await rateAgencies(target)).toEqual(await rateAgencies(source));
    expect(await agencyAccounts(target)).toEqual(await agencyAccounts(source));
    expect(await componentAgencies(target, 'Harbor Combined')).toEqual({ 'Harbor Levy': 'Harbor Revenue Office', 'Harbor Surcharge': 'Harbor Revenue Office' });
    expect(agencyNotes(r)).toEqual([]);
  });

  it('the IIF export writes the agency’s liability account in ACCNT for a sales tax item that links no account of its own', async () => {
    const ctx = await newCo();
    const [stp] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '2200')));
    const agency = await createTaxAgency(ctx, { name: 'Town Clerk', liabilityAccountId: stp.id });
    await createTaxRate(ctx, { name: 'Town Tax', rate: '0.015', agencyId: agency.id });
    // A sales tax item made in Ironbooks, with no account (the export reads items, not rates).
    await createItem(ctx, { name: 'Town Tax', type: 'sales_tax' });
    const lines = (await exportListsIif(ctx)).split('\r\n');
    const head = lines.find((l) => l.startsWith('!INVITEM\t'))!.split('\t');
    const row = lines.find((l) => l.startsWith('INVITEM\tTown Tax\t'))!.split('\t');
    expect(row[head.indexOf('TAXVEND')]).toBe('Town Clerk');
    expect(row[head.indexOf('ACCNT')]).toBe(stp.name);
  });
});
