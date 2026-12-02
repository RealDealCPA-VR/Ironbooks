/**
 * Bank rules: several conditions per rule (0099) and rules as a file (export / import), on a
 * throwaway PGlite DB:
 *   - a rule with more conditions: saved, checked, kept on a partial edit, tested on bank lines
 *   - export: one row per rule in checked order, names instead of ids, conditions across columns
 *   - import: an unchanged file changes nothing; edits, new rows and the file's order are applied;
 *     a dry run saves nothing; rows that cannot be read are reported and the rest imported
 *   - same-name handling (update / skip / add), columns left out, Excel files, company scoping
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, auditLogs, bankAccounts, bankTransactions, classes, companies, transactionRules, users } from '@/lib/db/schema';
import { csvUnsafeText } from '@/lib/csv';
import type { ServiceContext } from './_base';
import { ServiceError } from './_base';
import { createBankRule, getBankRule, listBankRules, testBankRule, updateBankRule } from './bankRules';
import { RULE_FILE_HEADER, exportBankRules, importBankRules } from './bankRulesTransfer';
import { matchRule } from './rules';
import { ruleBodySchema, ruleImportSchema } from '@/lib/bankRules/schemas';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Papa = require('papaparse') as { parse(input: string, config?: object): { data: string[][] } };

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-bankrules-transfer');

let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let bankAccountId: string;
let fuel: string;
let meals: string;
let office: string;
let classEast: string;

/** The exported CSV as rows of { header: cell }. */
async function exportedRows(c: ServiceContext = ctx): Promise<Record<string, string>[]> {
  const file = await exportBankRules(c, 'csv');
  const table = Papa.parse(String(file.body).replace(/^﻿/, ''), { skipEmptyLines: true }).data;
  const [head, ...rows] = table;
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, csvUnsafeText(r[i] ?? '')])));
}

/** A CSV with the given header names and rows. */
function csvOf(rows: Record<string, string>[], header: string[] = RULE_FILE_HEADER): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [header, ...rows.map((r) => header.map((h) => r[h] ?? ''))].map((r) => r.map(cell).join(',')).join('\r\n');
}

const names = async (c: ServiceContext = ctx) => (await listBankRules(c)).map((r) => r.name);

async function wipeRules() {
  await db.delete(transactionRules).where(eq(transactionRules.companyId, ctx.companyId));
}

describe('bank rules: several conditions, export and import', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'transfer@test.local', name: 'Transfer', passwordHash: 'x' }).returning();
    const [co] = await db.insert(companies).values({ name: 'Rules File Co', ownerId: user.id }).returning();
    const [co2] = await db.insert(companies).values({ name: 'Other Co', ownerId: user.id }).returning();
    ctx = { db, companyId: co.id, userId: user.id };
    other = { db, companyId: co2.id, userId: user.id };

    const acct = async (companyId: string, code: string, name: string, type: string, subtype: string) =>
      (await db.insert(accounts).values({ companyId, code, name, type: type as never, subtype: subtype as never }).returning())[0].id;
    const checking = await acct(co.id, '1000', 'Checking', 'asset', 'checking');
    fuel = await acct(co.id, '6100', 'Fuel', 'expense', 'operating_expenses');
    meals = await acct(co.id, '6200', 'Meals', 'expense', 'operating_expenses');
    office = await acct(co.id, '6300', 'Office Supplies', 'expense', 'operating_expenses');
    const otherChecking = await acct(co2.id, '1000', 'Checking', 'asset', 'checking');
    // The other company numbers its accounts differently and has one this company lacks.
    await acct(co2.id, '7100', 'Fuel', 'expense', 'operating_expenses');
    await acct(co2.id, '7900', 'Software', 'expense', 'operating_expenses');

    [classEast] = (await db.insert(classes).values({ companyId: co.id, name: 'East' }).returning()).map((r) => r.id);
    bankAccountId = (
      await db.insert(bankAccounts).values({ companyId: co.id, accountId: checking, bankName: 'Test Bank', accountNumber: '000123451111' }).returning()
    )[0].id;
    await db.insert(bankAccounts).values({ companyId: co2.id, accountId: otherChecking, bankName: 'Other Bank', accountNumber: '2222' });
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Several conditions per rule
  // -------------------------------------------------------------------------

  describe('a rule with more than one text condition', () => {
    it('saves the further conditions and uses them when matching', async () => {
      const rule = await createBankRule(ctx, {
        name: 'Amazon, not Prime',
        matchField: 'any',
        matchOperator: 'contains',
        matchValue: 'AMAZON',
        moreConditions: [{ field: 'any', operator: 'not_contains', value: 'PRIME' }],
        setAccountId: office,
      });
      expect(rule.moreConditions).toEqual([{ field: 'any', operator: 'not_contains', value: 'PRIME' }]);
      expect(rule.conditionJoin).toBe('all');
      expect((await matchRule(ctx, { description: 'AMAZON MKTPL*2K4AB1', amount: '-20.00' }))?.setAccountId).toBe(office);
      expect(await matchRule(ctx, { description: 'AMAZON PRIME*1A2B3', amount: '-14.99' })).toBeNull();
    });

    it('an edit that leaves the conditions out keeps them; null removes them', async () => {
      const [rule] = await listBankRules(ctx);
      const renamed = await updateBankRule(ctx, rule.id, { name: 'Amazon (no Prime)' });
      expect(renamed.moreConditions).toHaveLength(1);
      const any = await updateBankRule(ctx, rule.id, { conditionJoin: 'any' });
      expect(any.conditionJoin).toBe('any');
      const single = await updateBankRule(ctx, rule.id, { moreConditions: null });
      expect(single.moreConditions).toBeNull();
      // Nothing left to combine: the join goes back to its default.
      expect(single.conditionJoin).toBe('all');
    });

    it('refuses more than five conditions, an empty one, and extras without a first condition', async () => {
      const cond = (value: string) => ({ field: 'any' as const, operator: 'contains' as const, value });
      const base = { name: 'Bad', matchValue: 'X', setAccountId: office };
      await expect(createBankRule(ctx, { ...base, moreConditions: ['a', 'b', 'c', 'd', 'e'].map(cond) })).rejects.toThrow(/at most 5/);
      await expect(createBankRule(ctx, { ...base, moreConditions: [cond('  ')] })).rejects.toThrow(/needs its text/);
      await expect(createBankRule(ctx, { ...base, matchValue: '', moreConditions: [cond('a')] })).rejects.toThrow(/first text condition/);
      await expect(createBankRule(ctx, { ...base, moreConditions: [{ ...cond('***'), operator: 'pattern' }] })).rejects.toThrow(/pattern needs/);
      await expect(createBankRule(ctx, { ...base, conditionJoin: 'maybe' as never, moreConditions: [cond('a')] })).rejects.toBeInstanceOf(ServiceError);
      // The request schema knows the new operators and caps the list at four further conditions.
      expect(ruleBodySchema.safeParse({ name: 'n', matchOperator: 'ends_with', matchValue: 'x', moreConditions: [{ value: 'y' }] }).success).toBe(true);
      expect(ruleBodySchema.safeParse({ name: 'n', matchValue: 'x', moreConditions: ['a', 'b', 'c', 'd', 'e'].map((value) => ({ value })) }).success).toBe(false);
    });

    it('"Test on recent lines" checks every condition', async () => {
      await wipeRules();
      const line = (description: string) =>
        db.insert(bankTransactions).values({
          companyId: ctx.companyId, bankAccountId, date: new Date(), description, amount: '-10.00', fitId: `t-${description}`,
        });
      await line('SHELL OIL 111 AUSTIN');
      await line('CHEVRON 222 AUSTIN');
      await line('AMAZON MKTPL 333');
      const res = await testBankRule(ctx, {
        name: 'Fuel stations',
        matchValue: 'SHELL',
        conditionJoin: 'any',
        moreConditions: [{ field: 'any', operator: 'contains', value: 'CHEVRON' }],
      });
      expect(res.hits.map((h) => h.description).sort()).toEqual(['CHEVRON 222 AUSTIN', 'SHELL OIL 111 AUSTIN']);
    });
  });

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  describe('export', () => {
    beforeAll(async () => {
      await wipeRules();
      await createBankRule(ctx, { name: 'Fuel', matchValue: 'SHELL', conditionJoin: 'any', moreConditions: [{ field: 'description', operator: 'contains', value: 'CHEVRON' }], direction: 'out', setAccountId: fuel, setPayee: 'Gas station' });
      await createBankRule(ctx, { name: 'Lunch split', matchField: 'payee', matchOperator: 'starts_with', matchValue: 'CAFE', bankAccountId, amountMin: '10', amountMax: '50.5', splits: [{ accountId: meals, classId: classEast, percent: '60' }, { accountId: office, percent: '40' }], mode: 'auto', enabled: false });
      await createBankRule(ctx, { name: '=Formula', matchValue: '-ACME', setAccountId: office, setClassId: classEast, setMemo: 'memo, with "quotes"' });
    });

    it('writes one row per rule in the order they are checked, with names instead of ids', async () => {
      const file = await exportBankRules(ctx, 'csv');
      expect(file.filename).toMatch(/^bank-rules-\d{4}-\d{2}-\d{2}\.csv$/);
      expect(file.count).toBe(3);
      expect(String(file.body).startsWith('﻿' + RULE_FILE_HEADER.join(','))).toBe(true);

      const rows = await exportedRows();
      // The newest rule is checked first.
      expect(rows.map((r) => r['Rule name'])).toEqual(['=Formula', 'Lunch split', 'Fuel']);
      expect(rows.map((r) => r.Order)).toEqual(['1', '2', '3']);

      const fuelRow = rows[2];
      expect(fuelRow).toMatchObject({
        On: 'Y', How: 'Suggest', Money: 'Money out', Match: 'Any',
        'Look at 1': 'Bank description', 'Condition 1': 'contains', 'Text 1': 'SHELL',
        'Look at 2': 'Bank description', 'Condition 2': 'contains', 'Text 2': 'CHEVRON',
        'Text 3': '', Account: '6100 Fuel', Payee: 'Gas station', Split: '', Learned: 'N', 'Times used': '0',
      });
      expect(rows[1]).toMatchObject({
        On: 'N', How: 'Add automatically', Money: 'In or out', 'Bank account': 'Test Bank (...1111)',
        'Amount from': '10.00', 'Amount to': '50.50', Match: '',
        'Look at 1': 'Payee', 'Condition 1': 'starts with', 'Text 1': 'CAFE',
        Account: '', Split: '60% 6200 Meals [East]; 40% 6300 Office Supplies',
      });
      // Only the last four digits of the bank account number are in the file.
      expect(String(file.body)).not.toContain('00012345');
    });

    it('a cell that would start a formula is written as text', async () => {
      const body = String((await exportBankRules(ctx, 'csv')).body);
      expect(body).toContain("'=Formula");
      expect(body).toContain("'-ACME");
      expect(body).toContain('"memo, with ""quotes"""');
    });

    it('Excel export is a workbook the import reads back unchanged', async () => {
      const file = await exportBankRules(ctx, 'xlsx');
      expect(file.filename).toMatch(/\.xlsx$/);
      const res = await importBankRules(ctx, { xlsxBase64: Buffer.from(file.body as Buffer).toString('base64'), dryRun: true });
      expect(res.counts).toEqual({ create: 0, update: 0, unchanged: 3, skip: 0, error: 0 });
      expect(res.reordered).toBe(false);
    });

    it('refuses an unknown format and only lists this company', async () => {
      await expect(exportBankRules(ctx, 'pdf' as never)).rejects.toBeInstanceOf(ServiceError);
      expect((await exportBankRules(other, 'csv')).count).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  describe('import', () => {
    it('the exported file, brought straight back, changes nothing', async () => {
      const before = await listBankRules(ctx);
      const csv = String((await exportBankRules(ctx, 'csv')).body);
      const res = await importBankRules(ctx, { csv });
      expect(res.counts).toEqual({ create: 0, update: 0, unchanged: 3, skip: 0, error: 0 });
      expect(res.reordered).toBe(false);
      const after = await listBankRules(ctx);
      expect(after.map((r) => [r.id, r.priority, r.updatedAt.getTime()])).toEqual(before.map((r) => [r.id, r.priority, r.updatedAt.getTime()]));
    });

    it('a dry run says what would happen and saves nothing', async () => {
      const rows = await exportedRows();
      rows[2].Account = 'Meals';
      rows.push({ 'Rule name': 'Coffee', 'Text 1': 'STARBUCKS', Account: '6200 Meals', Order: '4' });
      const res = await importBankRules(ctx, { csv: csvOf(rows), dryRun: true });
      expect(res.dryRun).toBe(true);
      expect(res.counts).toMatchObject({ create: 1, update: 1, unchanged: 2, error: 0 });
      const coffee = res.rows.find((r) => r.name === 'Coffee')!;
      expect(coffee).toMatchObject({ action: 'create', when: 'Description or payee contains "STARBUCKS"', then: '6200 Meals', mode: 'suggest' });
      expect(res.rows.find((r) => r.name === 'Fuel')).toMatchObject({
        action: 'update',
        when: 'Bank description contains "SHELL" or Bank description contains "CHEVRON" · Money out',
        then: '6200 Meals · Payee Gas station',
      });
      expect(await names()).toEqual(['=Formula', 'Lunch split', 'Fuel']);
      expect((await listBankRules(ctx))[2].setAccountId).toBe(fuel);
    });

    it('applies edits, adds new rows, follows the file order and writes the audit trail', async () => {
      const rows = await exportedRows();
      const [formula, lunch, fuelRow] = rows;
      fuelRow.Account = 'Meals';
      fuelRow['Condition 2'] = "doesn't contain";
      fuelRow.Match = 'All';
      const coffee = { 'Rule name': 'Coffee', 'Look at 1': 'payee', 'Condition 1': 'IS EXACTLY', 'Text 1': 'Starbucks', Account: '6200', How: 'auto', Class: 'east' };
      // New order: Coffee, Fuel, Lunch split, =Formula (no Order numbers: the rows' own order).
      const file = [coffee, fuelRow, lunch, formula].map((r) => ({ ...r, Order: '' }));
      const res = await importBankRules(ctx, { csv: csvOf(file) });
      expect(res.counts).toMatchObject({ create: 1, update: 1, unchanged: 2, error: 0 });
      expect(res.autoCount).toBe(1);
      expect(res.reordered).toBe(true);
      expect(await names()).toEqual(['Coffee', 'Fuel', 'Lunch split', '=Formula']);

      const [savedCoffee, savedFuel] = await listBankRules(ctx);
      expect(savedCoffee).toMatchObject({ matchField: 'payee', matchOperator: 'equals', matchValue: 'Starbucks', setAccountId: meals, setClassId: classEast, mode: 'auto', enabled: true, learned: false });
      expect(savedFuel).toMatchObject({ setAccountId: meals, conditionJoin: 'all', setPayee: 'Gas station', direction: 'out' });
      expect(savedFuel.moreConditions).toEqual([{ field: 'description', operator: 'not_contains', value: 'CHEVRON' }]);

      const audit = await db.select().from(auditLogs).where(eq(auditLogs.entityId, savedCoffee.id));
      // Its own "create", and the new order (recorded on the rule now checked first, as a manual reorder is).
      expect(audit.map((a) => a.action).sort()).toEqual(['create', 'update']);
      expect(audit.find((a) => a.action === 'update')!.newValues).toMatchObject({ source: 'rule file import' });
      const fuelAudit = await db.select().from(auditLogs).where(eq(auditLogs.entityId, savedFuel.id));
      expect(fuelAudit.some((a) => a.action === 'update' && (a.newValues as { source?: string }).source === 'rule file import')).toBe(true);
    });

    it('Order numbers, when every row has one, decide the order', async () => {
      const rows = await exportedRows();
      const order: Record<string, string> = { Coffee: '4', Fuel: '1', 'Lunch split': '3', '=Formula': '2' };
      const res = await importBankRules(ctx, { csv: csvOf(rows.map((r) => ({ ...r, Order: order[r['Rule name']] }))) });
      expect(res.counts.unchanged).toBe(4);
      expect(res.reordered).toBe(true);
      expect(await names()).toEqual(['Fuel', '=Formula', 'Lunch split', 'Coffee']);
      // Without the file's order nothing moves.
      const again = await importBankRules(ctx, { csv: csvOf(rows), useFileOrder: false });
      expect(again.reordered).toBe(false);
      expect(await names()).toEqual(['Fuel', '=Formula', 'Lunch split', 'Coffee']);
    });

    it('rows that cannot be read are reported with the reason; the rest are imported', async () => {
      const rows: Record<string, string>[] = [
        { 'Rule name': 'Bad account', 'Text 1': 'ZZZ', Account: '9999 No Such Account' },
        { 'Rule name': 'Bad words', 'Text 1': 'ZZZ', 'Condition 1': 'sounds like', Account: 'Fuel', Money: 'sideways' },
        { 'Rule name': 'No account', 'Text 1': 'ZZZ' },
        { 'Rule name': '', 'Text 1': 'ZZZ', Account: 'Fuel' },
        { 'Rule name': 'Bad bank', 'Text 1': 'ZZZ', Account: 'Fuel', 'Bank account': 'Nowhere Bank' },
        { 'Rule name': 'Bad split', 'Text 1': 'ZZZ', Split: '60% Meals; 30% Fuel' },
        { 'Rule name': 'No text', 'Look at 2': 'Payee', Account: 'Fuel' },
        { 'Rule name': 'Twice', 'Text 1': 'AAA', Account: 'Fuel' },
        { 'Rule name': 'twice', 'Text 1': 'BBB', Account: 'Fuel' },
        { 'Rule name': 'Good one', 'Text 1': 'HOME DEPOT', 'Text 2': 'LOWES', Match: 'or', Account: 'office supplies', 'Bank account': 'test bank', 'Amount to': '$1,000.00' },
      ];
      const res = await importBankRules(ctx, { csv: csvOf(rows), useFileOrder: false });
      const problem = (name: string) => res.rows.find((r) => r.name === name)!.problems.join(' ');
      expect(res.counts).toMatchObject({ create: 2, error: 8 });
      expect(problem('Bad account')).toMatch(/Account "9999 No Such Account" is not in this company's chart of accounts/);
      expect(problem('Bad words')).toMatch(/Condition 1 "sounds like" is not understood/);
      expect(problem('Bad words')).toMatch(/Money "sideways"/);
      expect(problem('No account')).toMatch(/Choose the account/);
      expect(problem('')).toMatch(/no name/);
      expect(problem('Bad bank')).toMatch(/Bank account "Nowhere Bank" is not set up/);
      expect(problem('Bad split')).toMatch(/add up to 100/);
      expect(problem('No text')).toMatch(/Condition 2 has no text/);
      expect(problem('twice')).toMatch(/also on line 9/);

      // New rules go on top in file order when the file's order is not used.
      expect((await names()).slice(0, 2)).toEqual(['Twice', 'Good one']);
      const good = (await listBankRules(ctx))[1];
      expect(good).toMatchObject({ matchValue: 'HOME DEPOT', conditionJoin: 'any', setAccountId: office, bankAccountId, amountMax: '1000.00' });
      expect(good.moreConditions).toEqual([{ field: 'any', operator: 'contains', value: 'LOWES' }]);
    });

    it('same name: update (default), skip, or add as new', async () => {
      const row = { 'Rule name': 'COFFEE', 'Text 1': 'PEETS', Account: 'Meals' };
      const skipped = await importBankRules(ctx, { csv: csvOf([row]), onSameName: 'skip' });
      expect(skipped.counts).toMatchObject({ skip: 1, create: 0, update: 0 });
      expect((await listBankRules(ctx)).find((r) => r.name === 'Coffee')!.matchValue).toBe('Starbucks');

      const updated = await importBankRules(ctx, { csv: csvOf([row]), useFileOrder: false });
      expect(updated.counts).toMatchObject({ update: 1 });
      const coffee = (await listBankRules(ctx)).find((r) => r.matchValue === 'PEETS')!;
      // The name is the file's; columns the row left empty are cleared (the Class column is in the file).
      expect(coffee).toMatchObject({ name: 'COFFEE', setClassId: null, mode: 'suggest' });

      const added = await importBankRules(ctx, { csv: csvOf([row]), onSameName: 'add', useFileOrder: false });
      expect(added.counts).toMatchObject({ create: 1 });
      expect((await names()).filter((n) => n === 'COFFEE')).toHaveLength(2);
      // Two rules now share the name: an update cannot tell which one the row means.
      const unclear = await importBankRules(ctx, { csv: csvOf([row]), dryRun: true });
      expect(unclear.rows[0].problems.join(' ')).toMatch(/2 rules here are already called "COFFEE"/);
    });

    it('a column the file leaves out keeps what the rule has', async () => {
      const fuelBefore = (await listBankRules(ctx)).find((r) => r.name === 'Fuel')!;
      const res = await importBankRules(ctx, {
        csv: csvOf([{ 'Rule name': 'Fuel', How: 'Add automatically' }], ['Rule name', 'How']),
        useFileOrder: false,
      });
      expect(res.counts).toMatchObject({ update: 1 });
      const fuelAfter = await getBankRule(ctx, fuelBefore.id);
      expect(fuelAfter.mode).toBe('auto');
      expect(fuelAfter).toMatchObject({ matchValue: 'SHELL', setAccountId: meals, setPayee: 'Gas station', direction: 'out' });
      expect(fuelAfter.moreConditions).toEqual(fuelBefore.moreConditions);
    });

    it("moves rules to another company by name, even when the account numbers differ", async () => {
      const csv = String((await exportBankRules(ctx, 'csv')).body);
      const res = await importBankRules(other, { csv, dryRun: true });
      // "6100 Fuel" is "7100 Fuel" there; Meals, Office Supplies, the class and the bank are not there.
      const fuelRule = await createBankRule(ctx, { name: 'Diesel', matchValue: 'DIESEL', setAccountId: fuel });
      const one = await importBankRules(other, { csv: csvOf([{ 'Rule name': 'Diesel', 'Text 1': 'DIESEL', Account: '6100 Fuel' }]) });
      expect(one.counts).toMatchObject({ create: 1, error: 0 });
      const [saved] = await listBankRules(other);
      const [acct] = await db.select().from(accounts).where(eq(accounts.id, saved.setAccountId!));
      expect(acct).toMatchObject({ companyId: other.companyId, code: '7100', name: 'Fuel' });
      // Rules that go to Fuel carry over; the ones for Meals or Office Supplies say what is missing.
      const there = Object.fromEntries(res.rows.map((r) => [r.name, r]));
      expect(there['Twice']).toMatchObject({ action: 'create', then: '7100 Fuel' });
      expect(there['Good one'].action).toBe('error');
      expect(there['Good one'].problems.join(' ')).toMatch(/Account "6300 Office Supplies" is not in this company's chart of accounts/);
      expect(there['Good one'].problems.join(' ')).toMatch(/Bank account "Test Bank \(\.\.\.1111\)" is not set up/);
      expect(there['Lunch split'].action).toBe('error');
      // Nothing of the other company's import touched this company.
      expect((await getBankRule(ctx, fuelRule.id)).companyId).toBe(ctx.companyId);
      expect(await names(other)).toEqual(['Diesel']);
    });

    it('refuses a file that is not a rules file, an empty one and an unknown option', async () => {
      await expect(importBankRules(ctx, { csv: 'Date,Description,Amount\r\n2025-01-01,SHELL,-10' })).rejects.toThrow(/no "Rule name" column/);
      await expect(importBankRules(ctx, { csv: '   ' })).rejects.toThrow(/Choose a \.csv or \.xlsx/);
      await expect(importBankRules(ctx, { csv: RULE_FILE_HEADER.join(',') })).rejects.toThrow(/no rules/);
      await expect(importBankRules(ctx, { csv: csvOf([{ 'Rule name': 'x' }]), onSameName: 'merge' as never })).rejects.toBeInstanceOf(ServiceError);
      await expect(importBankRules(ctx, { xlsxBase64: Buffer.from('not a workbook').toString('base64') })).rejects.toBeInstanceOf(ServiceError);
      expect(ruleImportSchema.safeParse({ csv: 'a', onSameName: 'merge' }).success).toBe(false);
      expect(ruleImportSchema.safeParse({ csv: 'a', dryRun: true, onSameName: 'add', useFileOrder: false }).success).toBe(true);
    });

    it('after an import, waiting bank lines follow the rules as they are now', async () => {
      await wipeRules();
      const rule = await createBankRule(ctx, { name: 'Shell', matchValue: 'SHELL', setAccountId: fuel });
      const [line] = await db
        .insert(bankTransactions)
        .values({ companyId: ctx.companyId, bankAccountId, date: new Date(), description: 'SHELL OIL 999', amount: '-22.00', fitId: 'stale-1', suggestedAccountId: fuel })
        .returning();
      await importBankRules(ctx, { csv: csvOf([{ 'Rule name': 'Shell', 'Text 1': 'SHELL', Account: 'Meals' }]) });
      expect((await getBankRule(ctx, rule.id)).setAccountId).toBe(meals);
      const [after] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, line.id));
      expect(after.suggestedAccountId).toBe(meals);
    });
  });
});
