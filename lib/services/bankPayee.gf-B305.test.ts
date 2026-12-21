/**
 * The bank's own payee is kept when a rule renames it (gap audit F30-04 / F38-07, REVIEW-TODO B7;
 * migration 0111 bank_transactions.bank_payee).
 *
 * A bank rule that sets a payee used to write over the payee the bank file gave, for good. A rule
 * whose condition is that payee then no longer found the line, so the next pass over the waiting
 * lines treated its own suggestion as stale: Bank Review stopped showing the rule, "Add all
 * suggested" cleared the suggestion and posted nothing, and an 'auto' rule never posted. The
 * import now keeps the bank's payee in bank_payee, and every rule match against a staged line
 * checks a payee condition against both payees.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, bankAccounts, bankTransactions, companies, users } from '@/lib/db/schema';
import { ruleMatches, type RuleLike } from '@/lib/bankRules/core';
import type { ServiceContext } from './_base';
import { importTransactions } from './import';
import { createBankRule, refreshStaleSuggestions, testBankRule } from './bankRules';
import { bulkApplyRules, categorizeSuggested } from './bankCategorize';
import { runAutoRules, suggestForAccount } from './bankSuggest';
import { suggestBankCategories } from './aiCategorizer';
import { trialBalance } from './reports';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B305-bankpayee');

function rule(over: Partial<RuleLike>): RuleLike {
  return {
    id: 'r',
    name: 'r',
    matchField: 'payee',
    matchOperator: 'contains',
    matchValue: '',
    priority: 1,
    ...over,
  };
}

describe('lib/bankRules/core: a payee condition sees the bank payee too', () => {
  const renamed = { description: 'POS PURCHASE 4411', payee: 'Blue Bottle Coffee', bankPayee: 'SQ *BLUE BOTTLE OAKLAND', amount: '-6.50' };

  it('holds on either payee', () => {
    expect(ruleMatches(rule({ matchValue: 'sq *blue bottle' }), renamed)).toBe(true);
    expect(ruleMatches(rule({ matchValue: 'blue bottle coffee' }), renamed)).toBe(true);
    expect(ruleMatches(rule({ matchField: 'any', matchOperator: 'starts_with', matchValue: 'SQ *BLUE' }), renamed)).toBe(true);
    // Without the bank payee (a line staged before 0111) only the payee shown counts, as before.
    expect(ruleMatches(rule({ matchValue: 'sq *blue bottle' }), { ...renamed, bankPayee: null })).toBe(false);
  });

  it("'doesn't contain' holds only when neither payee contains the text", () => {
    expect(ruleMatches(rule({ matchOperator: 'not_contains', matchValue: 'OAKLAND' }), renamed)).toBe(false);
    expect(ruleMatches(rule({ matchOperator: 'not_contains', matchValue: 'COFFEE' }), renamed)).toBe(false);
    expect(ruleMatches(rule({ matchOperator: 'not_contains', matchValue: 'TEA' }), renamed)).toBe(true);
  });

  it('a description condition does not look at the payees', () => {
    expect(ruleMatches(rule({ matchField: 'description', matchValue: 'SQ *BLUE' }), renamed)).toBe(false);
    expect(ruleMatches(rule({ matchField: 'description', matchValue: 'POS PURCHASE' }), renamed)).toBe(true);
  });
});

describe('a staged line whose payee a rule renamed', () => {
  let db: DB;
  let ctx: ServiceContext;
  let bankAccountId: string;
  let meals: string;
  let office: string;
  let blueRuleId: string;
  let roosterRuleId: string;

  const line = async (bankPayee: string) => {
    const [row] = await db
      .select()
      .from(bankTransactions)
      .where(and(eq(bankTransactions.bankAccountId, bankAccountId), eq(bankTransactions.bankPayee, bankPayee)));
    return row;
  };

  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b305@test.local', name: 'Payee Tester', passwordHash: 'x' }).returning();
    const [co] = await db.insert(companies).values({ name: 'Bank Payee Co', ownerId: user.id }).returning();
    ctx = { db, companyId: co.id, userId: user.id };
    const acct = async (code: string, name: string, type: string, subtype: string) =>
      (await db.insert(accounts).values({ companyId: co.id, code, name, type: type as never, subtype: subtype as never }).returning())[0].id;
    const checking = await acct('1000', 'Checking', 'asset', 'checking');
    await acct('3000', 'Owner Equity', 'equity', 'owners_equity');
    meals = await acct('6200', 'Meals', 'expense', 'operating_expenses');
    office = await acct('6300', 'Office Supplies', 'expense', 'operating_expenses');
    const [ba] = await db
      .insert(bankAccounts)
      .values({ companyId: co.id, accountId: checking, bankName: 'Payee Bank', accountNumber: '****4411' })
      .returning();
    bankAccountId = ba.id;

    // Two rules that match on the bank's payee and rename it.
    blueRuleId = (
      await createBankRule(ctx, {
        name: 'Blue Bottle',
        matchField: 'payee',
        matchOperator: 'contains',
        matchValue: 'SQ *BLUE BOTTLE',
        setPayee: 'Blue Bottle Coffee',
        setAccountId: meals,
        priority: 1,
      })
    ).id;
    roosterRuleId = (
      await createBankRule(ctx, {
        name: 'Red Rooster',
        matchField: 'payee',
        matchOperator: 'starts_with',
        matchValue: 'SQ *RED ROOSTER',
        setPayee: 'Red Rooster Stationers',
        setAccountId: office,
        mode: 'auto',
        priority: 2,
      })
    ).id;

    const csv = [
      'Date,Description,Payee,Amount',
      '2026-03-02,POS PURCHASE 4411,SQ *BLUE BOTTLE OAKLAND,-6.50',
      '2026-03-03,POS PURCHASE 4412,SQ *RED ROOSTER #12,-42.00',
    ].join('\n');
    const summary = await importTransactions(ctx, {
      bankAccountId,
      fileType: 'csv',
      content: csv,
      csvMapping: { dateCol: 'Date', descriptionCol: 'Description', payeeCol: 'Payee', amountCol: 'Amount' },
    });
    expect(summary.imported).toBe(2);
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('the import keeps the bank payee beside the rule\'s name', async () => {
    const blue = await line('SQ *BLUE BOTTLE OAKLAND');
    expect(blue).toMatchObject({ payee: 'Blue Bottle Coffee', bankPayee: 'SQ *BLUE BOTTLE OAKLAND', suggestedAccountId: meals });
    const rooster = await line('SQ *RED ROOSTER #12');
    expect(rooster).toMatchObject({ payee: 'Red Rooster Stationers', bankPayee: 'SQ *RED ROOSTER #12', suggestedAccountId: office });
  });

  it('refreshing stale suggestions keeps the suggestion the rule still gives', async () => {
    // It used to clear it: the rule's condition no longer fitted the renamed payee.
    expect(await refreshStaleSuggestions(ctx, { bankAccountId })).toBe(0);
    expect((await line('SQ *BLUE BOTTLE OAKLAND')).suggestedAccountId).toBe(meals);
  });

  it('Bank Review and the AI suggestions still name the rule', async () => {
    const blue = await line('SQ *BLUE BOTTLE OAKLAND');
    const suggestions = await suggestForAccount(ctx, bankAccountId);
    expect(suggestions.find((s) => s.bankTransactionId === blue.id)).toMatchObject({ ruleId: blueRuleId, accountId: meals });
    const ai = await suggestBankCategories(ctx, bankAccountId);
    expect(ai.suggestions.find((s) => s.bankTransactionId === blue.id)).toMatchObject({ source: 'rule', accountId: meals });
  });

  it("the Rules page's Test finds the line by the bank's payee", async () => {
    const blue = await line('SQ *BLUE BOTTLE OAKLAND');
    const { hits } = await testBankRule(ctx, { name: 'Draft', matchField: 'payee', matchOperator: 'contains', matchValue: 'OAKLAND' });
    expect(hits.map((h) => h.bankTransactionId)).toContain(blue.id);
  });

  it('Apply rules never touches the bank payee', async () => {
    await bulkApplyRules(ctx, bankAccountId);
    expect(await line('SQ *BLUE BOTTLE OAKLAND')).toMatchObject({ payee: 'Blue Bottle Coffee', bankPayee: 'SQ *BLUE BOTTLE OAKLAND' });
  });

  it("an 'auto' rule on the bank payee still posts its line", async () => {
    const rooster = await line('SQ *RED ROOSTER #12');
    const res = await runAutoRules(ctx, bankAccountId);
    expect(res.applied.map((a) => [a.bankTransactionId, a.ruleId])).toEqual([[rooster.id, roosterRuleId]]);
    expect((await line('SQ *RED ROOSTER #12')).matched).toBe(true);
  });

  it('Add all suggested posts the line instead of clearing its suggestion', async () => {
    expect(await categorizeSuggested(ctx, bankAccountId)).toBe(1);
    const blue = await line('SQ *BLUE BOTTLE OAKLAND');
    expect(blue).toMatchObject({ matched: true, suggestedAccountId: meals, payee: 'Blue Bottle Coffee', bankPayee: 'SQ *BLUE BOTTLE OAKLAND' });
    const tb = await trialBalance(ctx);
    expect(tb.totalDebit).toBe(tb.totalCredit);
  });

  it("Apply rules finds a rule written for the bank's payee on a line another rule renamed", async () => {
    // Gap audit F30-04 / F38-07 (B242): lib/services/rules.ts applyRulesToAccount used to match on
    // the payee shown only, so a rule on the bank's text was never picked there once renamed.
    await createBankRule(ctx, {
      name: 'Green Leaf',
      matchField: 'payee',
      matchOperator: 'contains',
      matchValue: 'SQ *GREEN LEAF',
      setPayee: 'Green Leaf Cafe',
      setAccountId: meals,
      priority: 3,
    });
    const summary = await importTransactions(ctx, {
      bankAccountId,
      fileType: 'csv',
      content: ['Date,Description,Payee,Amount', '2026-03-04,POS PURCHASE 4413,SQ *GREEN LEAF CAFE,-9.25'].join('\n'),
      csvMapping: { dateCol: 'Date', descriptionCol: 'Description', payeeCol: 'Payee', amountCol: 'Amount' },
    });
    expect(summary.imported).toBe(1);
    expect(await line('SQ *GREEN LEAF CAFE')).toMatchObject({ payee: 'Green Leaf Cafe', suggestedAccountId: meals });

    // A higher-priority rule on the bank's text, with another account and no payee of its own.
    await createBankRule(ctx, {
      name: 'Green Leaf catering',
      matchField: 'payee',
      matchOperator: 'starts_with',
      matchValue: 'SQ *GREEN',
      setAccountId: office,
      priority: 10,
    });
    expect(await bulkApplyRules(ctx, bankAccountId)).toBe(1);
    expect(await line('SQ *GREEN LEAF CAFE')).toMatchObject({
      matched: false,
      suggestedAccountId: office,
      payee: 'Green Leaf Cafe',
      bankPayee: 'SQ *GREEN LEAF CAFE',
    });
  });
});
