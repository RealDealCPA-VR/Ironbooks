/**
 * Conversion Assistant: the 1.8.13 import fixes, review round 3.
 *
 *   - an opening balance dated after the Trial Balance date whose reversal is dated on or before
 *     it still stops the conversion (the reversal is then part of the balances the opening entry
 *     makes up, and the opening balance was left standing on top); a reversal dated later does
 *     not stop it, and voiding that reversal brings the stop back;
 *   - the items' value from the lists file is set beside the inventory balance the Trial Balance
 *     brings: one quiet line when they agree, both amounts and what to do when they differ, and
 *     "no line on the Trial Balance" when that is the case. It never stops the conversion and is
 *     not a difference on the card. What the note says to do works;
 *   - a lists file that carries transactions: the step's summary counts them, and a balance the
 *     Trial Balance does not explain names the file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, like, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, customers, items, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import { ServiceError, type ServiceContext } from '../_base';
import { createAccount } from '../accounts';
import { createCompany } from '../company';
import { inventoryValuation } from '../inventory';
import { adjustInventoryValue, physicalCount } from '../inventoryOps';
import { createInvoice } from '../invoices';
import { createManualEntry, reverseEntry, voidEntry } from '../journal';
import { toBookkeeperType } from '../qbGlParse';
import { SAMPLE_GL, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import type { ReportCard } from './reportCard';
import { runConversion, type ConversionFile } from './run';
import { previewTbOpening, runTbOpening } from './trialBalanceOpening';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-conversion-r3');
const enc = (s: string) => new TextEncoder().encode(s);
const TB = { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) };
const AS_OF = '2024-03-31';
/** A day after the Trial Balance date. */
const LATER = '2024-06-01';
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const row = (...cells: string[]) => cells.join('\t');

/** A small Trial Balance as of March 31, 2024, as QuickBooks exports it: [line, debit, credit]. */
const smallTb = (lines: Array<[string, string, string]>): ConversionFile => ({
  name: 'Trial Balance.csv',
  bytes: enc(['"Small Co"', '"Trial Balance"', '"As of March 31, 2024"', ',"Mar 31, 24",', ',Debit,Credit', ...lines.map((l) => l.join(',')), 'TOTAL,,'].join('\n')),
});

/** A lists file: a small chart and one item, Widget, 100 on hand worth 1,000.00. `more`: rows after the lists. */
const listsIif = (more: string[] = []): ConversionFile => ({
  name: 'Lists.IIF',
  bytes: enc(
    [
      row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
      row('ACCNT', 'Checking', 'BANK', '10100'),
      row('ACCNT', 'Inventory Asset', 'OCASSET', '13000'),
      row('ACCNT', 'Opening Balance Equity', 'EQUITY', '30000'),
      row('ACCNT', 'Product Sales', 'INC', '40200'),
      row('ACCNT', 'Cost of Goods Sold', 'COGS', '50000'),
      row('ACCNT', 'Suspense', 'OCLIAB', '29000'),
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT', 'COGSACCNT', 'ASSETACCNT', 'QNTY', 'VALUE'),
      row('INVITEM', 'Widget', 'INVENTORY', 'Widget', '25.00', '10.00', 'Product Sales', 'Cost of Goods Sold', 'Inventory Asset', '100', '1000.00'),
      ...more,
      '',
    ].join('\n'),
  ),
});

let db: DB;
let userId: string;
let n = 0;

/** A new company with Ironbooks' starter chart, as the Conversion Assistant meets it. */
async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Import Fix R3 Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

/** A company whose chart is the sample's, with these accounts opened with a balance (New Account's own). */
async function companyWithChart(name: string, opening: Record<string, { amount: string; date: string }>): Promise<{ ctx: ServiceContext; id: Map<string, string> }> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  const ctx = { db, companyId: company.id, userId };
  const id = new Map<string, string>();
  const make = async (number: string) => {
    const a = SAMPLE_GL.accounts.find((x) => x.number === number)!;
    const t = toBookkeeperType(a.type, a.name);
    const ob = opening[number];
    const made = await createAccount(ctx, {
      code: a.number,
      name: a.name,
      type: t.type,
      subtype: t.subtype,
      parentId: a.parent ? id.get(a.parent) ?? null : null,
      ...(ob ? { openingBalance: ob.amount, openingBalanceDate: day(ob.date) } : {}),
    } as never);
    id.set(a.number, made.id);
  };
  for (const a of SAMPLE_GL.accounts) if (!opening[a.number]) await make(a.number);
  for (const number of Object.keys(opening)) await make(number);
  return { ctx, id };
}

/** Every posted entry, whatever its date: what each account holds today, by account name. */
async function today(ctx: ServiceContext): Promise<Map<string, string>> {
  const rows = await db
    .select({
      name: accounts.name,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
    .groupBy(accounts.name);
  return new Map(rows.map((r) => [r.name, Money.of(r.dr).minus(Money.of(r.cr)).toFixed(2)]));
}
const held = async (ctx: ServiceContext, name: string) => (await today(ctx)).get(name) ?? '0.00';

const entriesLike = async (ctx: ServiceContext, sourceRef: string) =>
  db.select().from(journalEntries).where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, sourceRef)));

/** The card's "Quantities on hand" line, as it is shown under "Left out or worth a look". */
const stockNote = (card: ReportCard) => card.skipped.find((s) => s.name === 'Quantities on hand')?.message ?? '(no such note)';

const HOW =
  ', use Operations > Adjust inventory (Physical Count or Value Adjustment), then reverse what each adjustment posts to the inventory account ' +
  'with a journal entry against the same adjustment account (Accounting > Journal entries).';

const TB_1200 = smallTb([
  ['10100 · Checking', '500.00', ''],
  ['13000 · Inventory Asset', '1200.00', ''],
  ['30000 · Opening Balance Equity', '', '1700.00'],
]);

const widgetOf = async (ctx: ServiceContext) => (await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Widget'))))[0];
const accountNamed = async (ctx: ServiceContext, name: string) =>
  (await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name))))[0];

describe('Conversion Assistant: import fixes, round 3', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'importfix-conv-r3@test.local', name: 'Fix', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // ---- A later opening balance and its reversal ----

  it('an opening balance reversed with a date on the Trial Balance date still stops: the reversal is part of the balances the entry makes up', async () => {
    const { ctx, id } = await companyWithChart('Reversed On The Date Co', { '10100': { amount: '5000.00', date: LATER } });
    const [opening] = await entriesLike(ctx, `account:${id.get('10100')}`);
    // Reverse takes any date: here the Trial Balance date itself, before the entry it reverses.
    await reverseEntry(ctx, opening.id, day(AS_OF));
    expect(await held(ctx, 'Checking')).toBe('0.00');

    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.problems).toHaveLength(1);
    expect(preview.problems[0]).toMatch(/^10100 Checking has an opening balance of 5000\.00 dated 2024-06-01, after the Trial Balance date \(2024-03-31\)\./);
    await expect(runTbOpening(ctx, { file: TB })).rejects.toThrow(/10100 Checking has an opening balance of 5000\.00/);
    // Nothing was posted. (Posting it left Checking 5,000.00 over the Trial Balance today.)
    expect(await entriesLike(ctx, 'qbtb:open:%')).toHaveLength(0);
    expect(await held(ctx, 'Checking')).toBe('0.00');
  });

  it('a reversal dated after the Trial Balance date does not stop; once that reversal is voided the stop is back', async () => {
    const { ctx, id } = await companyWithChart('Reversal Voided Co', { '10100': { amount: '5000.00', date: LATER } });
    const [opening] = await entriesLike(ctx, `account:${id.get('10100')}`);
    await reverseEntry(ctx, opening.id, day('2024-06-02'));
    expect((await previewTbOpening(ctx, { file: TB })).problems).toEqual([]);

    const [reversal] = await entriesLike(ctx, `reversal:${opening.id}`);
    await voidEntry(ctx, reversal.id);
    expect(await held(ctx, 'Checking')).toBe('5000.00');
    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.problems).toHaveLength(1);
    expect(preview.problems[0]).toMatch(/^10100 Checking has an opening balance of 5000\.00 dated 2024-06-01/);
    await expect(runTbOpening(ctx, { file: TB })).rejects.toThrow(/Delete that opening balance/);
  });

  // ---- The items' value beside the Trial Balance ----

  it('items worth what the Trial Balance brings for their inventory account: one quiet line', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, [
      listsIif(),
      smallTb([
        ['10100 · Checking', '500.00', ''],
        ['13000 · Inventory Asset', '1000.00', ''],
        ['30000 · Opening Balance Equity', '', '1500.00'],
      ]),
    ]);
    expect(r.card.matches).toBe(true);
    expect(stockNote(r.card)).toBe(
      '1 item came in with its quantity on hand and value, 1000.00 in all. No journal entry was posted for it: the Trial Balance brings the same 1000.00 in 13000 Inventory Asset.',
    );
    // The step's own result says the same.
    expect(r.steps[0].lists?.issues.find((i) => i.name === 'Quantities on hand')?.message).toBe(stockNote(r.card));
  });

  it('items worth less than the Trial Balance brings: both amounts, the difference and what to do; the card still matches, and doing it works', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, [listsIif(), TB_1200]);
    // Not a difference from QuickBooks: the account equals the Trial Balance.
    expect(r.card.matches).toBe(true);
    expect(r.card.differences).toEqual([]);
    expect(await held(ctx, 'Inventory Asset')).toBe('1200.00');
    expect(stockNote(r.card)).toBe(
      '1 item came in with its quantity on hand and value, 1000.00 in all. No journal entry was posted for it. ' +
        'The Trial Balance brings 1200.00 in 13000 Inventory Asset as of 2024-03-31: the item list is 200.00 lower. ' +
        'That is usual when the lists were exported on another day; the account is right. ' +
        `To bring the item list to 1200.00${HOW}`,
    );

    // What the note says to do: a Value Adjustment to 1,200.00, which also adds 200.00 to the
    // inventory account, then a journal entry that takes the 200.00 back out against the same
    // adjustment account.
    const widget = await widgetOf(ctx);
    const adjusted = await adjustInventoryValue(ctx, { itemId: widget.id, newTotalValue: '1200.00', date: day(AS_OF) });
    expect(adjusted.delta).toBe('200.00');
    expect(await held(ctx, 'Inventory Asset')).toBe('1400.00');
    const inventory = await accountNamed(ctx, 'Inventory Asset');
    await createManualEntry(ctx, {
      date: day(AS_OF),
      description: 'Item list brought to the Trial Balance date',
      lines: [
        { accountId: adjusted.adjustmentAccountId, debit: '200.00', credit: null },
        { accountId: inventory.id, debit: null, credit: '200.00' },
      ],
    });
    // The item list and the account agree, at the Trial Balance amount; nothing is left in the adjustment account.
    expect((await inventoryValuation(ctx)).grandTotal).toBe('1200.00');
    const now = await today(ctx);
    expect(now.get('Inventory Asset')).toBe('1200.00');
    expect(now.get('Inventory Adjustments') ?? '0.00').toBe('0.00');
    expect(now.get('Opening Balance Equity')).toBe('-1700.00');
  });

  it('the Trial Balance has no line for the inventory account: the note says so instead of claiming it brings the balance', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, [
      listsIif(),
      smallTb([
        ['10100 · Checking', '500.00', ''],
        ['30000 · Opening Balance Equity', '', '500.00'],
      ]),
    ]);
    expect(r.card.matches).toBe(true);
    expect(await held(ctx, 'Inventory Asset')).toBe('0.00');
    expect(stockNote(r.card)).toBe(
      '1 item came in with its quantity on hand and value, 1000.00 in all. No journal entry was posted for it. ' +
        'The Trial Balance has no line for 13000 Inventory Asset: it brings none of that 1000.00. ' +
        `Check in QuickBooks which is right as of 2024-03-31. To change the item list${HOW}`,
    );
  });

  it('two inventory accounts, one of them on the Trial Balance: only that one is named as bringing a balance', async () => {
    const ctx = await newCompany();
    // Widget 1,000.00 in 13000, Steel 500.00 in 13100; the Trial Balance lists 13000 only.
    const lists = listsIif([
      row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
      row('ACCNT', 'Raw Materials', 'OCASSET', '13100'),
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT', 'COGSACCNT', 'ASSETACCNT', 'QNTY', 'VALUE'),
      row('INVITEM', 'Steel', 'INVENTORY', 'Steel', '20.00', '10.00', 'Product Sales', 'Cost of Goods Sold', 'Raw Materials', '50', '500.00'),
    ]);
    const r = await runConversion(ctx, [lists, TB_SMALL], { rehearse: true });
    expect(r.card.matches).toBe(true);
    expect(stockNote(r.card)).toBe(
      '2 items came in with their quantity on hand and value, 1500.00 in all. No journal entry was posted for them. ' +
        'The Trial Balance brings 1000.00 in 13000 Inventory Asset as of 2024-03-31 and has no line for 13100 Raw Materials: the item list is 500.00 higher. ' +
        'That is usual when the lists were exported on another day; the account is right. ' +
        `To bring the item list to 1000.00${HOW}`,
    );
  });

  // ---- The items' stock is dated the Trial Balance date ----

  it('the Physical Count half of the note, dated the Trial Balance date: the count starts from the quantity the file brought', async () => {
    const ctx = await newCompany();
    await runConversion(ctx, [listsIif(), TB_1200]);
    const widget = await widgetOf(ctx);
    // 120 counted as of the Trial Balance date. (With the stock dated the day of the conversion,
    // the count took the quantity on that date for 0: it posted 1,200.00 and left 220 on hand.)
    const counted = await physicalCount(ctx, { itemId: widget.id, countedQty: '120', date: day(AS_OF) });
    expect(Number(counted.previousQty)).toBe(100);
    expect(Number(counted.delta)).toBe(20);
    expect(counted.glAmount).toBe('200.00');
    expect(Number((await widgetOf(ctx)).quantityOnHand)).toBe(120);
    expect(await held(ctx, 'Inventory Asset')).toBe('1400.00');
    // Then the journal entry that reverses what the count posted to the inventory account.
    const inventory = await accountNamed(ctx, 'Inventory Asset');
    await createManualEntry(ctx, {
      date: day(AS_OF),
      description: 'Item list brought to the Trial Balance date',
      lines: [
        { accountId: counted.adjustmentAccountId!, debit: '200.00', credit: null },
        { accountId: inventory.id, debit: null, credit: '200.00' },
      ],
    });
    expect((await inventoryValuation(ctx)).grandTotal).toBe('1200.00');
    const now = await today(ctx);
    expect(now.get('Inventory Asset')).toBe('1200.00');
    expect(now.get('Inventory Adjustments') ?? '0.00').toBe('0.00');
  });

  it('a sale in April, then a count of what is left: nothing to adjust; a count dated today still works', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, [listsIif([row('!CUST', 'NAME'), row('CUST', 'Acme')]), TB_SMALL]);
    // The lists step still posts nothing: the only entry is the Trial Balance's, dated its date.
    const posted = await db.select().from(journalEntries).where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')));
    expect(posted.map((e) => [e.sourceRef?.slice(0, 10), e.date.toISOString().slice(0, 10)])).toEqual([['qbtb:open:', AS_OF]]);
    expect(r.card.later).toEqual([]);

    const widget = await widgetOf(ctx);
    const [acme] = await db.select().from(customers).where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Acme')));
    await createInvoice(ctx, {
      customerId: acme.id,
      date: day('2024-04-15'),
      dueDate: day('2024-05-15'),
      lines: [{ itemId: widget.id, description: 'Widget', quantity: 10, rate: '25.00', taxable: false }],
    } as never);
    expect(Number((await widgetOf(ctx)).quantityOnHand)).toBe(90);
    expect(await held(ctx, 'Inventory Asset')).toBe('900.00');

    // The true 90, counted on April 30. (It read the quantity on that date as -10 and added 100.)
    const april = await physicalCount(ctx, { itemId: widget.id, countedQty: '90', date: day('2024-04-30') });
    expect(Number(april.previousQty)).toBe(90);
    expect(Number(april.delta)).toBe(0);
    expect(april.journalEntryId).toBeNull();
    expect(Number((await widgetOf(ctx)).quantityOnHand)).toBe(90);
    expect(await held(ctx, 'Inventory Asset')).toBe('900.00');

    // A count dated today: 85 on the shelf, 5 short.
    const now = await physicalCount(ctx, { itemId: widget.id, countedQty: '85', date: new Date() });
    expect(Number(now.previousQty)).toBe(90);
    expect(Number(now.delta)).toBe(-5);
    expect(Number((await widgetOf(ctx)).quantityOnHand)).toBe(85);
    expect(await held(ctx, 'Inventory Asset')).toBe('850.00');
  });

  it("an item with its own as-of date in the file keeps it, and a company converted again is left as it is", async () => {
    const ctx = await newCompany();
    // Gadget carries its own date, after the Trial Balance date.
    const lists = listsIif([
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT', 'COGSACCNT', 'ASSETACCNT', 'QNTY', 'VALUE', 'ASOFDATE'),
      row('INVITEM', 'Gadget', 'INVENTORY', 'Gadget', '9.00', '4.00', 'Product Sales', 'Cost of Goods Sold', 'Inventory Asset', '10', '40.00', '5/1/2024'),
    ]);
    const tb = smallTb([
      ['10100 · Checking', '500.00', ''],
      ['13000 · Inventory Asset', '1040.00', ''],
      ['30000 · Opening Balance Equity', '', '1540.00'],
    ]);
    await runConversion(ctx, [lists, tb]);
    const [gadget] = await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Gadget')));
    // Counted as of the Trial Balance date, before its own date: it had none yet, so all 10 are new.
    const early = await physicalCount(ctx, { itemId: gadget.id, countedQty: '10', date: day(AS_OF) });
    expect(Number(early.previousQty)).toBe(0);
    // Widget, without a date of its own, is dated the Trial Balance date: nothing to adjust.
    const widget = await widgetOf(ctx);
    expect(Number((await physicalCount(ctx, { itemId: widget.id, countedQty: '100', date: day(AS_OF) })).delta)).toBe(0);

    // The same files again on another company that is already converted: nothing is posted again.
    const other = await newCompany();
    await runConversion(other, [listsIif(), TB_SMALL]);
    const before = await today(other);
    const again = await runConversion(other, [listsIif(), TB_SMALL]);
    expect(again.steps.find((s) => s.key === 'opening')?.opening?.posted).toBe(false);
    expect(await today(other)).toEqual(before);
    expect(Number((await widgetOf(other)).quantityOnHand)).toBe(100);
  });

  // ---- A lists file that carries transactions ----

  const trns = (date: string, debit: string, credit: string, amount: string, num: string) => [
    row('TRNS', 'GENERAL JOURNAL', date, debit, '', amount, num),
    row('SPL', 'GENERAL JOURNAL', date, credit, '', `-${amount}`, num),
    'ENDTRNS',
  ];
  const TRNS_HEAD = [row('!TRNS', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM'), row('!SPL', 'TRNSTYPE', 'DATE', 'ACCNT', 'NAME', 'AMOUNT', 'DOCNUM'), '!ENDTRNS'];
  const TB_SMALL = smallTb([
    ['10100 · Checking', '500.00', ''],
    ['13000 · Inventory Asset', '1000.00', ''],
    ['30000 · Opening Balance Equity', '', '1500.00'],
  ]);

  it("the lists step's summary counts the transactions the file posted", async () => {
    const ctx = await newCompany();
    // Dated after the Trial Balance date: work since the cut-over, which stays as it is.
    const lists = listsIif([...TRNS_HEAD, ...trns('4/10/2024', 'Checking', 'Product Sales', '75.00', '901'), ...trns('4/11/2024', 'Checking', 'Product Sales', '25.00', '902')]);
    const r = await runConversion(ctx, [lists, TB_SMALL], { rehearse: true });
    expect(r.steps[0].lists?.transactions).toBe(2);
    expect(r.steps[0].summary).toMatch(/, 1 item, 2 transactions posted$/);
    // Without transactions the summary ends as it always did.
    const plain = await runConversion(await newCompany(), [listsIif(), TB_SMALL], { rehearse: true });
    expect(plain.steps[0].summary).toMatch(/, 1 item$/);
  });

  it('a balance the Trial Balance does not explain, from a transaction in the lists file, names that file', async () => {
    const ctx = await newCompany();
    // Dated before the Trial Balance date, on an account the Trial Balance does not list (Suspense).
    const lists = listsIif([...TRNS_HEAD, ...trns('3/15/2024', 'Checking', 'Suspense', '50.00', '903')]);
    const refused = await runConversion(ctx, [lists, TB_SMALL], { rehearse: true }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ServiceError);
    expect((refused as ServiceError).message).toBe(
      'The books already hold 50.00 on these accounts as of 2024-03-31 that the Trial Balance does not explain. ' +
        'Lists.IIF, the lists file of this conversion, has a transaction of its own, which was posted: ' +
        'check the ones in that file dated on or before that date, then any entered in Ironbooks.',
    );
  });

  it('without a lists file that posted transactions, that message is as it was', async () => {
    const { ctx, id } = await companyWithChart('Unexplained Balance Co', {});
    // An entry of the person's own on an account the Trial Balance does not list... every sample
    // account is on it, so use one more account.
    const extra = await createAccount(ctx, { code: '29000', name: 'Suspense', type: 'liability', subtype: 'other_current_liability' } as never);
    await createManualEntry(ctx, {
      date: day('2024-03-15'),
      description: 'Entered by hand',
      lines: [
        { accountId: id.get('10100')!, debit: '50.00', credit: null },
        { accountId: extra.id, debit: null, credit: '50.00' },
      ],
    });
    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.problems).toEqual([
      'The books already hold 50.00 on these accounts as of 2024-03-31 that the Trial Balance does not explain. Check for transactions entered on or before that date.',
    ]);
  });
});
