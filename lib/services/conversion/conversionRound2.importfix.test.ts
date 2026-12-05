/**
 * Conversion Assistant: the 1.8.13 import fixes, review round 2 (_vr_tmp/IMPORT-FIX-PLAN.md, item 2
 * inside the assistant's own flow, and the Phase 6 items of the conversion).
 *
 *   - the lists file posts no balance in a conversion: not its items' stock, not the account
 *     balances of a file Ironbooks made itself. The Trial Balance brings every one;
 *   - the card says once that the Trial Balance brings the balances, instead of telling the person,
 *     account by account, to import the file again another way;
 *   - what the stop message for a later opening balance says to do works;
 *   - an opening balance that was reversed does not stop the conversion;
 *   - a card with entries after its date does not say "to the penny" (PDF, list of runs), and a
 *     card saved before that list existed still prints;
 *   - converting the same files again after a conversion that left an amount in QB Conversion
 *     Clearing says so;
 *   - two files of one name are refused.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { and, eq, like, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, customers, items, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import { ServiceError, type ServiceContext } from '../_base';
import { createAccount } from '../accounts';
import { createCompany } from '../company';
import { exportListsIif } from '../iifExport';
import { createInvoice } from '../invoices';
import { reverseEntry, voidEntry } from '../journal';
import { toBookkeeperType } from '../qbGlParse';
import { postSetupOpeningBalances } from '../setupOpeningBalances';
import { SAMPLE_GL, fxEnding, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { SAMPLE_OPEN_INVOICES, conversionSampleFiles, sampleListsIif } from '@/test/fixtures/conversionSample';
import { listConversionRuns, renderReportCardPdf, type ReportCard } from './reportCard';
import { planConversion, runConversion, type ConversionFile } from './run';
import { previewTbOpening, runTbOpening } from './trialBalanceOpening';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-conversion-r2');
const enc = (s: string) => new TextEncoder().encode(s);
const TB = { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) };
const END = fxEnding(SAMPLE_GL);
const AS_OF = '2024-03-31';
/** A day after the Trial Balance date. */
const LATER = '2024-06-01';
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const row = (...cells: string[]) => cells.join('\t');

const FILES: ConversionFile[] = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));

/** A small Trial Balance as of March 31, 2024, as QuickBooks exports it: [line, debit, credit]. */
const smallTb = (lines: Array<[string, string, string]>): ConversionFile => ({
  name: 'Trial Balance.csv',
  bytes: enc(['"Small Co"', '"Trial Balance"', '"As of March 31, 2024"', ',"Mar 31, 24",', ',Debit,Credit', ...lines.map((l) => l.join(',')), 'TOTAL,,'].join('\n')),
});

let db: DB;
let userId: string;
let n = 0;

/** A new company with Ironbooks' starter chart, as the Conversion Assistant meets it. */
async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Import Fix R2 Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

/**
 * A company whose chart is the sample's (`only`: these account numbers). `opening`: accounts
 * created with an opening balance (New Account's own, dated as given), after the rest so Opening
 * Balance Equity is already there.
 */
async function companyWithChart(
  name: string,
  opening: Record<string, { amount: string; date: string }> = {},
  only?: string[],
): Promise<{ ctx: ServiceContext; id: Map<string, string> }> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  const ctx = { db, companyId: company.id, userId };
  const id = new Map<string, string>();
  const chart = SAMPLE_GL.accounts.filter((a) => !only || only.includes(a.number));
  const make = async (number: string) => {
    const a = chart.find((x) => x.number === number)!;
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
  for (const a of chart) if (!opening[a.number]) await make(a.number);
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

async function accountByName(ctx: ServiceContext, name: string) {
  const [found] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name)));
  return found;
}

const entriesLike = async (ctx: ServiceContext, sourceRef: string) =>
  db.select().from(journalEntries).where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, sourceRef)));

/** Every line of text printed in a PDF made by lib/export/reportPdf.ts (standard fonts: hex strings). */
function pdfText(bytes: Uint8Array): string {
  const raw = Buffer.from(bytes).toString('latin1');
  const out: string[] = [];
  for (const m of raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)) {
    let content: string;
    try {
      content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      content = m[1];
    }
    for (const t of content.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out.push(Buffer.from(t[1], 'hex').toString('latin1'));
  }
  return out.join('\n');
}

const notes = (card: ReportCard) => card.skipped.map((s) => `${s.name ? `${s.name}: ` : ''}${s.message}`);
/** Advice that belongs to the import screens: there is no such tick box in the assistant. */
const IMPORT_SCREEN_ADVICE = /Post account balances from this file|were NOT posted|It was not posted|OBAMOUNT|Check that the item values add up/;

describe('Conversion Assistant: import fixes, round 2', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'importfix-conv-r2@test.local', name: 'Fix', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // ---- The lists file posts no balance ----

  it("items' stock in the lists file is not posted on top of the Trial Balance: Inventory today equals the Trial Balance", async () => {
    const ctx = await newCompany();
    // No OBAMOUNT on any account, one item with 100 on hand worth 1,000.00.
    const lists = [
      row('!ACCNT', 'NAME', 'ACCNTTYPE', 'ACCNUM'),
      row('ACCNT', 'Checking', 'BANK', '10100'),
      row('ACCNT', 'Inventory Asset', 'OCASSET', '13000'),
      row('ACCNT', 'Opening Balance Equity', 'EQUITY', '30000'),
      row('ACCNT', 'Product Sales', 'INC', '40200'),
      row('ACCNT', 'Cost of Goods Sold', 'COGS', '50000'),
      row('!INVITEM', 'NAME', 'INVITEMTYPE', 'DESC', 'PRICE', 'COST', 'ACCNT', 'COGSACCNT', 'ASSETACCNT', 'QNTY', 'VALUE'),
      row('INVITEM', 'Widget', 'INVENTORY', 'Widget', '25.00', '10.00', 'Product Sales', 'Cost of Goods Sold', 'Inventory Asset', '100', '1000.00'),
      '',
    ].join('\n');
    const files: ConversionFile[] = [
      { name: 'Lists.IIF', bytes: enc(lists) },
      smallTb([
        ['10100 · Checking', '500.00', ''],
        ['13000 · Inventory Asset', '1000.00', ''],
        ['30000 · Opening Balance Equity', '', '1500.00'],
      ]),
    ];

    const r = await runConversion(ctx, files);
    // The money: 1.8.12 ended with Inventory 2,000.00 and Opening Balance Equity -2,500.00 today.
    const now = await today(ctx);
    expect(now.get('Inventory Asset')).toBe('1000.00');
    expect(now.get('Opening Balance Equity')).toBe('-1500.00');
    expect(now.get('Checking')).toBe('500.00');
    expect(await entriesLike(ctx, 'item:%')).toHaveLength(0);
    // The card matches, and has nothing dated after it to point at.
    expect(r.card.matches).toBe(true);
    expect(r.card.later).toEqual([]);
    // The item still has its stock.
    const [widget] = await db.select().from(items).where(and(eq(items.companyId, ctx.companyId), eq(items.name, 'Widget')));
    expect(Number(widget.quantityOnHand)).toBe(100);
    expect(Number(widget.averageCost)).toBe(10);
    expect(r.steps[0].lists?.openingStock).toMatchObject({ items: 1, value: '1000.00' });
    // Said once, in the conversion's own words.
    expect(notes(r.card)).toContain(
      'Quantities on hand: 1 item came in with its quantity on hand and value, 1000.00 in all. No journal entry was posted for it: the Trial Balance brings the same 1000.00 in 13000 Inventory Asset.',
    );
    expect(notes(r.card).filter((m) => IMPORT_SCREEN_ADVICE.test(m))).toEqual([]);
  });

  it('a lists file Ironbooks made itself converts: its account balances are not posted on top of the Trial Balance', async () => {
    // Ironbooks' own export of a company whose Checking was opened with 500.00.
    const src = await companyWithChart('Own Export Source', { '10100': { amount: '500.00', date: '2024-01-01' } }, ['10100', '30000', '32000']);
    const iif = await exportListsIif(src.ctx);
    expect(iif).toMatch(/^!HDR\b/m);
    expect(iif).toMatch(/Ironbooks/);
    expect(iif).toMatch(/^ACCNT\t.*Checking.*500(\.00)?/m);

    const ctx = await newCompany();
    const files: ConversionFile[] = [
      { name: 'Lists.IIF', bytes: enc(iif) },
      smallTb([
        ['10100 · Checking', '500.00', ''],
        ['32000 · Retained Earnings', '', '500.00'],
      ]),
    ];
    // 1.8.12 posted the file's 500.00 dated today and the Trial Balance's 500.00 on top of it.
    const r = await runConversion(ctx, files);
    const now = await today(ctx);
    expect(now.get('Checking')).toBe('500.00');
    expect(now.get('Retained Earnings')).toBe('-500.00');
    expect(now.get('Opening Balance Equity') ?? '0.00').toBe('0.00');
    expect(await entriesLike(ctx, 'account:%')).toHaveLength(0);
    expect(r.card.matches).toBe(true);
    expect(r.card.later).toEqual([]);
    expect(r.card.differences).toEqual([]);
  });

  it('a QuickBooks lists file with balances: the card says once that the Trial Balance brings them, not account by account to import the file again', async () => {
    const ctx = await newCompany();
    // The sample chart with QuickBooks' current balance on two accounts, as "Lists to IIF" writes it.
    const iif = sampleListsIif()
      .replace('!ACCNT\tNAME\tACCNTTYPE\tACCNUM', '!ACCNT\tNAME\tACCNTTYPE\tACCNUM\tOBAMOUNT')
      .replace(/^(ACCNT\tChecking\tBANK\t10100)$/m, `$1\t${END.get('10100')!.toFixed(2)}`)
      .replace(/^(ACCNT\tSavings\tBANK\t10200)$/m, `$1\t${END.get('10200')!.toFixed(2)}`);
    expect(iif.match(/\tBANK\t\d+\t\d+\.\d\d$/gm)).toHaveLength(2);
    const files = FILES.map((f) => (f.name === 'Lists.IIF' ? { ...f, bytes: enc(iif) } : f));

    const r = await runConversion(ctx, files, { rehearse: true });
    expect(r.card.matches).toBe(true);
    const said = notes(r.card);
    expect(said.filter((m) => IMPORT_SCREEN_ADVICE.test(m))).toEqual([]);
    expect(said.filter((m) => /Trial Balance brings every account balance/.test(m))).toEqual([
      'Account balances: The account balances in this file are not used: the Trial Balance brings every account balance.',
    ]);
    // The step's own result carries the same notes.
    expect((r.steps[0].lists?.issues ?? []).filter((i) => IMPORT_SCREEN_ADVICE.test(`${i.name} ${i.message}`))).toEqual([]);
  });

  // ---- A later opening balance ----

  it('what the stop message says to do works: the setup interview balance set to 0, or the opening balance entry voided', async () => {
    // The setup interview, as of a day after the Trial Balance date.
    const ctx = await newCompany();
    const checking = await accountByName(ctx, 'Checking');
    await postSetupOpeningBalances(ctx, { asOf: LATER, accounts: [{ accountId: checking.id, kind: 'bank', amount: '5000.00' }] }, null);
    const refused = await runConversion(ctx, FILES, { rehearse: true }).catch((e: unknown) => e);
    expect(await held(ctx, 'Checking')).toBe('5000.00');
    expect(refused).toBeInstanceOf(ServiceError);
    expect((refused as ServiceError).message).toMatch(/Delete that opening balance \(one entered in the setup interview: set it to 0 there\), then try again\./);
    // Moving its date back is not offered: that leaves the amount in Opening Balance Equity as of
    // the Trial Balance date, which the Trial Balance does not explain, and is refused again.
    expect((refused as ServiceError).message).not.toMatch(/Change the opening balance's date/);
    await postSetupOpeningBalances(ctx, { asOf: LATER, accounts: [{ accountId: checking.id, kind: 'bank', amount: '0.00' }] }, null);
    const r = await runConversion(ctx, FILES);
    expect(r.card.matches).toBe(true);
    expect(r.card.later).toEqual([]);
    expect(await held(ctx, 'Checking')).toBe(END.get('10100')!.toFixed(2));

    // New Account's own opening balance: void its entry (Delete on the journal screen).
    const { ctx: plain, id } = await companyWithChart('Void Opening Co', { '10100': { amount: '5000.00', date: LATER } });
    expect((await previewTbOpening(plain, { file: TB })).problems).toHaveLength(1);
    const [opening] = await entriesLike(plain, `account:${id.get('10100')}`);
    await voidEntry(plain, opening.id);
    expect((await previewTbOpening(plain, { file: TB })).problems).toEqual([]);
    expect((await runTbOpening(plain, { file: TB })).posted).toBe(true);
    expect(await held(plain, 'Checking')).toBe(END.get('10100')!.toFixed(2));
  });

  it('an opening balance that was reversed (not voided) does not stop the conversion', async () => {
    const { ctx, id } = await companyWithChart('Reversed Opening Co', { '10100': { amount: '5000.00', date: LATER } });
    const [opening] = await entriesLike(ctx, `account:${id.get('10100')}`);
    await reverseEntry(ctx, opening.id, day('2024-06-02'));
    expect(await held(ctx, 'Checking')).toBe('0.00');

    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.problems).toEqual([]);
    // The entry and its reversal cancel out: nothing to warn about either.
    // (1.8.12 never stopped on a later opening balance, so this test passes there: it guards the
    // stop that item 2 added. `?? []`: 1.8.12 has no such list.)
    expect(preview.later ?? []).toEqual([]);
    expect((await runTbOpening(ctx, { file: TB })).posted).toBe(true);
    expect(await held(ctx, 'Checking')).toBe(END.get('10100')!.toFixed(2));
  });

  // ---- The verdict when entries are dated after the card ----

  it('a card with later entries does not say "to the penny": the PDF and the list of runs say what was not compared; an older card still prints', async () => {
    const ctx = await newCompany();
    const first = await runConversion(ctx, FILES);
    expect(first.card.matches).toBe(true);
    const run = { id: first.runId!, path: 'start-fresh', balancesAsOf: AS_OF, matches: true, laterAccounts: 0, createdAt: '2024-04-20T12:00:00.000Z', signedOffName: null, signedOffAt: null, files: [], steps: [] };
    const print = async (card: ReportCard) => pdfText((await renderReportCardPdf({ ...run, card }, { companyName: 'Import Fix Co' })).bytes);

    // A clean card keeps its words; so does one saved before the list of later entries existed.
    expect(await print(first.card)).toContain('Ironbooks matches QuickBooks to the penny.');
    const { later: _none, ...old } = first.card;
    expect(await print(old as ReportCard)).toContain('Ironbooks matches QuickBooks to the penny.');
    // The same card with an account that has a later entry.
    const later = [{ account: '11000 Accounts Receivable', entries: 1, firstDate: '2024-04-15', amount: '250.00', message: '11000 Accounts Receivable has 1 entry dated after the Trial Balance date (2024-03-31).' }];
    const printed = await print({ ...first.card, later });
    expect(printed).not.toMatch(/to the penny/);
    expect(printed).toContain('Ironbooks matches QuickBooks as of 2024-03-31.');
    expect(printed).toContain('Not compared: 1 account has entries dated after 2024-03-31. See the last page.');

    // Work goes on, and the same files are converted again: nothing new is posted, a second run is saved.
    const [acme] = await db.select().from(customers).where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Acme Corp')));
    const income = await accountByName(ctx, 'Consulting Income');
    await createInvoice(ctx, {
      customerId: acme.id,
      date: day('2024-04-15'),
      dueDate: day('2024-05-15'),
      lines: [{ accountId: income.id, description: 'April consulting', quantity: 1, rate: '250.00', taxable: false }],
    } as never);
    const again = await runConversion(ctx, FILES);
    expect(again.card.matches).toBe(true);
    expect(await print(again.card)).toContain('Not compared: 2 accounts have entries dated after 2024-03-31. See the last page.');

    // The list of runs (Reports > Conversion Report Card) marks the run with later entries.
    const runs = await listConversionRuns(ctx);
    expect(runs.map((x) => [x.id, x.matches, x.laterAccounts])).toEqual([
      [again.runId, true, 2],
      [first.runId, true, 0],
    ]);
  });

  // ---- The same files again after a conversion that went on over the Trial Balance ----

  it('converting the same files again after open invoices that totalled more than A/R says what holds the amount', async () => {
    const ctx = await newCompany();
    const AR = END.get('11000')!;
    const more = AR.plus('400.00').toFixed(2);
    const files = FILES.map((f) => (f.name === 'Open Invoices.csv' ? { ...f, bytes: enc(SAMPLE_OPEN_INVOICES.split(AR.toFixed(2)).join(more)) } : f));
    const r = await runConversion(ctx, files);
    expect(r.steps.find((s) => s.key === 'open-invoices')?.openItems?.overGl).toBe('400.00');

    const again = await runConversion(ctx, files, { rehearse: true }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(ServiceError);
    expect((again as ServiceError).message).toBe(
      'The QB Conversion Clearing account already holds 400.00 as of 2024-03-31, left by an earlier conversion whose open invoices or unpaid bills totalled more than the Trial Balance. ' +
        'The Trial Balance does not explain that amount, so the same files cannot be converted again on top of it. ' +
        'If this company is already converted, there is nothing more to do here: see Reports > Conversion Report Card.',
    );
  });

  // ---- Two files of one name ----

  it('two files with the same name are refused, instead of the first being used for both', async () => {
    const twice = [...FILES, { name: 'Trial Balance.csv', bytes: enc(SAMPLE_OPEN_INVOICES) }];
    await expect(planConversion(twice)).rejects.toThrow('Two of the files are named "Trial Balance.csv". Rename one of them, or leave it out, then try again.');
    const ctx = await newCompany();
    await expect(runConversion(ctx, twice, { rehearse: true })).rejects.toThrow(/Two of the files are named "Trial Balance\.csv"/);
  });
});
