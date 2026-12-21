/**
 * Conversion Assistant: regression tests of the 1.8.13 import fixes (_vr_tmp/IMPORT-FIX-PLAN.md,
 * items 2, 12, 13, 14 and 15). Each one fails on 1.8.12.
 *
 *   2   a balance dated after the Trial Balance date is not counted twice: an account's own
 *       opening balance stops the conversion, other later activity is warned about and shown on
 *       the report card;
 *   12  a choice that points at an account that is gone is asked again, not an error;
 *   13  Open Invoices that total more than the Trial Balance's A/R go on, and the card shows it;
 *   14  the card's A/R and A/P checks are as of the Trial Balance date;
 *   15  a lists IIF in the Windows code page keeps its accented names.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { and, eq, like, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, customers, invoices, journalEntries, journalEntryLines, users, vendors } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import { ServiceError, type ServiceContext } from '../_base';
import { createAccount } from '../accounts';
import { createCompany } from '../company';
import { createInvoice } from '../invoices';
import { postJournalEntry } from '../posting';
import { importIIF } from '../qbImport';
import { toBookkeeperType } from '../qbGlParse';
import { postSetupOpeningBalances } from '../setupOpeningBalances';
import { SAMPLE_GL, fxEnding, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { SAMPLE_OPEN_INVOICES, conversionSampleFiles, sampleListsIif } from '@/test/fixtures/conversionSample';
import { renderReportCardPdf } from './reportCard';
import { runConversion, type ConversionFile, type ConversionQuestions } from './run';
import { previewTbOpening, runTbOpening } from './trialBalanceOpening';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-conversion');
const enc = (s: string) => new TextEncoder().encode(s);
const TB = { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) };
const END = fxEnding(SAMPLE_GL);
const AS_OF = '2024-03-31';
/** A day after the Trial Balance date. */
const LATER = '2024-06-01';
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
/** The questions a stopped conversion carries in its error's details (as the screen reads them). */
const conversionQuestions = (details: unknown) => (details as { questions?: ConversionQuestions } | null | undefined)?.questions ?? null;

const FILES: ConversionFile[] = conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.text) }));

let db: DB;
let userId: string;
let n = 0;

/** A new company with Ironbooks' starter chart, as the Conversion Assistant meets it. */
async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Import Fix Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

/**
 * A company whose chart is the sample's. `opening`: accounts created with an opening balance (New
 * Account's own, dated as given), after the rest so Opening Balance Equity is already there.
 */
async function companyWithChart(
  name: string,
  opening: Record<string, { amount: string; date: string }> = {},
): Promise<{ ctx: ServiceContext; id: Map<string, string> }> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  const ctx = { db, companyId: company.id, userId };
  const id = new Map<string, string>();
  const make = async (number: string) => {
    const a = SAMPLE_GL.accounts.find((x) => x.number === number)!;
    const t = toBookkeeperType(a.type, a.name);
    const ob = opening[number];
    const row = await createAccount(ctx, {
      code: a.number,
      name: a.name,
      type: t.type,
      subtype: t.subtype,
      parentId: a.parent ? id.get(a.parent) ?? null : null,
      ...(ob ? { openingBalance: ob.amount, openingBalanceDate: day(ob.date) } : {}),
    } as never);
    id.set(a.number, row.id);
  };
  for (const a of SAMPLE_GL.accounts) if (!opening[a.number]) await make(a.number);
  for (const number of Object.keys(opening)) await make(number);
  return { ctx, id };
}

/** Every posted entry, whatever its date: what the account holds today. */
async function balanceToday(ctx: ServiceContext, accountId: string): Promise<string> {
  const [row] = await db
    .select({
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), eq(journalEntryLines.accountId, accountId)));
  return Money.of(row.dr).minus(Money.of(row.cr)).toFixed(2);
}

async function accountByName(ctx: ServiceContext, name: string) {
  const [row] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.name, name)));
  return row;
}

const openingEntries = async (ctx: ServiceContext) =>
  db.select().from(journalEntries).where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, 'qbtb:open:%')));

describe('Conversion Assistant: import fixes', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'importfix-conv@test.local', name: 'Fix', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // ---- Item 2 ----

  it("item 2: an account's own opening balance dated after the Trial Balance date stops the opening entry instead of being doubled", async () => {
    // Checking was created with a 5,000.00 opening balance dated after the Trial Balance date.
    const { ctx, id } = await companyWithChart('Later Opening Co', { '10100': { amount: '5000.00', date: LATER } });
    const checking = id.get('10100')!;
    expect(await balanceToday(ctx, checking)).toBe('5000.00');

    const refused = await runTbOpening(ctx, { file: TB }).catch((e: unknown) => e);
    // The money: Checking still holds its 5,000.00, not 5,000.00 plus the Trial Balance's amount.
    expect(await balanceToday(ctx, checking)).toBe('5000.00');
    expect(await openingEntries(ctx)).toHaveLength(0);
    expect(refused).toBeInstanceOf(ServiceError);
    expect((refused as ServiceError).code).toBe('VALIDATION');
    expect((refused as ServiceError).message).toMatch(
      /10100 Checking has an opening balance of 5000\.00 dated 2024-06-01, after the Trial Balance date \(2024-03-31\)\. The Trial Balance already brings that balance/,
    );

    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.problems).toHaveLength(1);
    // Only the advice that always works (round 2, finding 3): moving the date back is not offered.
    expect(preview.problems[0]).toMatch(/Delete that opening balance \(one entered in the setup interview: set it to 0 there\), then try again\.$/);
    expect(preview.problems[0]).not.toMatch(/Change the opening balance's date/);
    expect(preview.later).toEqual([
      { account: { id: checking, code: '10100', name: 'Checking' }, entries: 1, firstDate: LATER, amount: '5000.00', openingBalance: true },
    ]);
    // Its other side (Opening Balance Equity) is the same entry: not a second message.
    expect(preview.warnings).toEqual([]);
  });

  it('item 2: an IIF OBAMOUNT posted with a later date stops it the same way', async () => {
    const ctx = await newCompany();
    // The sample chart, with QuickBooks' balance on Checking, posted as an opening balance dated later.
    const iif = sampleListsIif()
      .replace('!ACCNT\tNAME\tACCNTTYPE\tACCNUM', '!ACCNT\tNAME\tACCNTTYPE\tACCNUM\tOBAMOUNT')
      .replace(/^(ACCNT\tChecking\tBANK\t10100)$/m, '$1\t4200.00');
    expect(iif).toMatch(/10100\t4200\.00/);
    await importIIF(ctx, iif, { replaceStarterChart: true, postOpeningBalances: true, openingBalanceDate: LATER });
    const checking = await accountByName(ctx, 'Checking');
    expect(await balanceToday(ctx, checking.id)).toBe('4200.00');

    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.unmatched).toBe(0);
    const refused = await runTbOpening(ctx, { file: TB }).catch((e: unknown) => e);
    // The money: still QuickBooks' 4,200.00, not that plus the Trial Balance's amount.
    expect(await balanceToday(ctx, checking.id)).toBe('4200.00');
    expect(refused).toBeInstanceOf(ServiceError);
    expect((refused as ServiceError).message).toMatch(/opening balance of 4200\.00/);
    expect(preview.problems.join(' ')).toMatch(/10100 Checking has an opening balance of 4200\.00 dated 2024-06-01/);
  });

  it('item 2: the whole conversion stops on an opening balance the setup interview dated after the Trial Balance date; nothing is saved', async () => {
    const ctx = await newCompany();
    // The starter chart's Checking, given a balance in the setup interview as of a later day.
    const checking = await accountByName(ctx, 'Checking');
    await postSetupOpeningBalances(ctx, { asOf: LATER, accounts: [{ accountId: checking.id, kind: 'bank', amount: '5000.00' }] }, null);
    expect(await balanceToday(ctx, checking.id)).toBe('5000.00');

    // Convert, then Rehearse: both are refused.
    for (const rehearse of [false, true]) {
      const refused = await runConversion(ctx, FILES, { rehearse }).catch((e: unknown) => e);
      // The money: not 5,000.00 plus the Trial Balance's Checking balance.
      expect(await balanceToday(ctx, checking.id)).toBe('5000.00');
      expect(refused).toBeInstanceOf(ServiceError);
      expect((refused as ServiceError).message).toMatch(/Checking has an opening balance of 5000\.00 dated 2024-06-01, after the Trial Balance date \(2024-03-31\)/);
    }
    expect(await openingEntries(ctx)).toHaveLength(0);
    expect(await db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).toHaveLength(0);
  });

  it('item 2: other entries dated after the Trial Balance date are kept, warned about by account, amount and date, and do not stop it', async () => {
    const { ctx, id } = await companyWithChart('Later Activity Co');
    // Work entered since the cut-over: two entries on Checking, one of them against Savings.
    await postJournalEntry(ctx, {
      date: day('2024-04-10'),
      description: 'transfer after the cut-over',
      lines: [
        { accountId: id.get('10100')!, debit: '750.00' },
        { accountId: id.get('10200')!, credit: '750.00' },
      ],
    });
    await postJournalEntry(ctx, {
      date: day('2024-04-02'),
      description: 'bank fee after the cut-over',
      lines: [
        { accountId: id.get('64000')!, debit: '20.00' },
        { accountId: id.get('10100')!, credit: '20.00' },
      ],
    });
    // An account opened after the cut-over, which the Trial Balance does not have: its opening
    // balance is ordinary later activity (only its Opening Balance Equity side is on the Trial Balance).
    await createAccount(ctx, { code: '10300', name: 'Money Market', type: 'asset', subtype: 'savings', openingBalance: '900.00', openingBalanceDate: day(LATER) } as never);

    const preview = await previewTbOpening(ctx, { file: TB });
    expect(preview.problems).toEqual([]);
    // (`?? []`: on 1.8.12 there is no such list, and the test fails here for that reason.)
    expect((preview.later ?? []).map((l) => [l.account.code, l.entries, l.firstDate, l.amount, l.openingBalance])).toEqual([
      ['10100', 2, '2024-04-02', '730.00', false],
      ['10200', 1, '2024-04-10', '-750.00', false],
      ['30000', 1, LATER, '-900.00', false],
      ['64000', 1, '2024-04-02', '20.00', false],
    ]);
    expect(preview.warnings).toHaveLength(4);
    expect(preview.warnings[0]).toBe(
      '10100 Checking has 2 entries dated after the Trial Balance date (2024-03-31), the first on 2024-04-02: a net debit of 730.00. ' +
        'They are left as they are. If any of them repeats a balance the Trial Balance already includes, that balance is counted twice.',
    );
    expect(preview.warnings[1]).toMatch(/^10200 Savings has 1 entry dated after the Trial Balance date \(2024-03-31\), the first on 2024-04-10: a net credit of 750\.00\. It is left as it is\./);

    // It goes on: the books equal the Trial Balance on its date, and the later entries are untouched.
    const r = await runTbOpening(ctx, { file: TB });
    expect(r.posted).toBe(true);
    expect(r.preview.warnings).toHaveLength(4);
    expect(await balanceToday(ctx, id.get('10100')!)).toBe(END.get('10100')!.plus('730.00').toFixed(2));
    expect(await balanceToday(ctx, id.get('10200')!)).toBe(END.get('10200')!.minus('750.00').toFixed(2));
  });

  /**
   * A company converted from the sample files, where work then went on: an invoice dated after the
   * Trial Balance date. Returns the report card of the same files made again (a conversion run
   * twice posts nothing new).
   */
  async function cardAfterLaterInvoice() {
    const ctx = await newCompany();
    const first = await runConversion(ctx, FILES);
    expect(first.card.matches).toBe(true);
    const [acme] = await db.select().from(customers).where(and(eq(customers.companyId, ctx.companyId), eq(customers.displayName, 'Acme Corp')));
    const income = await accountByName(ctx, 'Consulting Income');
    await createInvoice(ctx, {
      customerId: acme.id,
      date: day('2024-04-15'),
      dueDate: day('2024-05-15'),
      lines: [{ accountId: income.id, description: 'April consulting', quantity: 1, rate: '250.00', taxable: false }],
    } as never);
    return { first, again: await runConversion(ctx, FILES, { rehearse: true }) };
  }

  it('item 2: entries dated after the conversion date are listed on the report card, by account, amount and date', async () => {
    const { first, again } = await cardAfterLaterInvoice();
    expect(first.card.later ?? null).toEqual([]);
    expect((again.card.later ?? []).map((l) => [l.account, l.entries, l.firstDate, l.amount])).toEqual([
      ['11000 Accounts Receivable', 1, '2024-04-15', '250.00'],
      ['40100 Consulting Income', 1, '2024-04-15', '-250.00'],
    ]);
    expect(again.card.later![0].message).toMatch(/11000 Accounts Receivable has 1 entry dated after the Trial Balance date \(2024-03-31\), the first on 2024-04-15: a net debit of 250\.00/);
    expect(again.steps.find((s) => s.key === 'opening')?.opening?.preview.warnings).toHaveLength(2);
    // Later work is not a difference from QuickBooks: the books still equal it on the conversion date.
    expect(again.card.trialBalance.differences).toBe(0);
    // The printed card still renders with the list on it.
    const run = { id: randomUUID(), path: 'start-fresh', balancesAsOf: AS_OF, matches: true, laterAccounts: 2, createdAt: '2024-04-20T12:00:00.000Z', signedOffName: null, signedOffAt: null, files: [], steps: [] };
    const pdf = await renderReportCardPdf({ ...run, card: again.card }, { companyName: 'Import Fix Co' });
    expect(Buffer.from(pdf.bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
  });

  // ---- Item 14 ----

  it('item 14: an invoice dated after the Trial Balance date does not make the A/R check differ', async () => {
    const { again } = await cardAfterLaterInvoice();
    const AR = END.get('11000')!.toFixed(2);
    // Both sides of the check are as of the Trial Balance date, so the April invoice is in neither.
    expect(again.card.receivables).toMatchObject({
      quickbooksTrialBalance: AR,
      quickbooksReport: AR,
      ironbooksAccount: AR,
      ironbooksDocuments: AR,
      ties: true,
      note: null,
    });
    expect(again.card.payables.ties).toBe(true);
    expect(again.card.differences).toEqual([]);
    expect(again.card.matches).toBe(true);
  });

  // ---- Item 12 ----

  it('item 12: a choice that points at a starter account the lists file replaces is asked again, not an error', async () => {
    // The lists file lacks the Savings account the Trial Balance has, so that line needs a choice.
    const files = FILES.map((f) => (f.name === 'Lists.IIF' ? { ...f, bytes: enc(sampleListsIif(['10200'])) } : f));

    // Which starter accounts the chart replace removes: convert one company and see what is gone.
    const probe = await newCompany();
    const before = await db.select().from(accounts).where(eq(accounts.companyId, probe.companyId));
    const asked = await runConversion(probe, files, { rehearse: true }).catch((e: unknown) => e);
    const key = conversionQuestions((asked as ServiceError).details)!.unmatched[0].key;
    await runConversion(probe, files, { accounts: { [key]: 'code:10100' } });
    const after = new Set((await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.companyId, probe.companyId))).map((a) => a.id));
    const removed = before.filter((a) => !after.has(a.id));
    expect(removed.length).toBeGreaterThan(0);

    // In a new company the person chose that starter account (by id, before adding the lists file).
    const ctx = await newCompany();
    const [stale] = await db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, removed[0].code)));
    expect(stale).toBeTruthy();
    for (const rehearse of [true, false]) {
      const again = await runConversion(ctx, files, { rehearse, accounts: { [key]: stale.id } }).catch((e: unknown) => e);
      expect(again).toBeInstanceOf(ServiceError);
      // The line is asked again, with the chart to choose from: a way on, where 1.8.12 only said
      // the line "is mapped to an account that doesn't exist".
      const q = conversionQuestions((again as ServiceError).details);
      expect((again as ServiceError).message).toMatch(/1 Trial Balance line has no matching account/);
      expect(q?.unmatched.map((l) => l.key)).toEqual([key]);
      expect(q?.accounts.some((a) => a.ref === 'code:10100')).toBe(true);
    }
    expect(await openingEntries(ctx)).toHaveLength(0);

    // Outside a conversion too: the line is simply unmatched again.
    const { ctx: plain } = await companyWithChart('Stale Choice Co');
    const line = (await previewTbOpening(plain, { file: TB })).lines.find((l) => l.account?.code === '10200')!;
    const preview = await previewTbOpening(plain, { file: TB, accounts: { [line.key]: randomUUID() } });
    // The id is gone, so the choice is dropped and the matcher places the line as it would have.
    expect(preview.lines.find((l) => l.key === line.key)).toMatchObject({ account: { code: '10200' }, reason: 'same number and name' });
  });

  // ---- Item 15 ----

  it('item 15: a lists IIF in the Windows code page keeps its accented names', async () => {
    const ctx = await newCompany();
    const iif = sampleListsIif()
      .replace('CUST\tAcme Corp', 'CUST\tAcme Corp\nCUST\tSociété Générale')
      .replace('VEND\tParts Inc', 'VEND\tParts Inc\nVEND\tMüller & Söhne');
    // As QuickBooks Desktop writes it: one byte per character (é is 0xE9), not UTF-8.
    const bytes = new Uint8Array(Buffer.from(iif, 'latin1'));
    expect(Buffer.from(bytes).includes(Buffer.from([0x53, 0x6f, 0x63, 0x69, 0xe9, 0x74, 0xe9]))).toBe(true);
    const files = FILES.map((f) => (f.name === 'Lists.IIF' ? { ...f, bytes } : f));

    const r = await runConversion(ctx, files);
    expect(r.card.matches).toBe(true);
    const names = (await db.select({ name: customers.displayName }).from(customers).where(eq(customers.companyId, ctx.companyId))).map((c) => c.name).sort();
    expect(names).toEqual(['Acme Corp', 'Société Générale']);
    const vendorNames = (await db.select({ name: vendors.displayName }).from(vendors).where(eq(vendors.companyId, ctx.companyId))).map((v) => v.name).sort();
    expect(vendorNames).toEqual(['Müller & Söhne', 'Parts Inc']);
  });

  // ---- Item 13 ----

  it("item 13: Open Invoices that total more than the Trial Balance's A/R go on, and the report card shows the difference", async () => {
    const ctx = await newCompany();
    const AR = END.get('11000')!;
    const more = AR.plus('400.00').toFixed(2);
    // QuickBooks' own Open Invoices report is 400.00 more than A/R on its Trial Balance.
    const files = FILES.map((f) => (f.name === 'Open Invoices.csv' ? { ...f, bytes: enc(SAMPLE_OPEN_INVOICES.split(AR.toFixed(2)).join(more)) } : f));
    expect(new TextDecoder().decode(files.find((f) => f.name === 'Open Invoices.csv')!.bytes)).toContain(more);

    // 1.8.12 refused here ("Your books show … without invoice or bill detail …").
    const r = await runConversion(ctx, files, { rehearse: true });
    expect(r.rehearsal).toBe(true);
    const step = r.steps.find((s) => s.key === 'open-invoices')!;
    expect(step.summary).toMatch(/^1 invoice/);
    expect(step.summary).toMatch(/400\.00 more than/);
    expect((step.openItems as { overGl?: string | null }).overGl).toBe('400.00');

    // The card does not match, and says by how much.
    const ar = r.card.receivables;
    expect(r.card.matches).toBe(false);
    expect(ar.ties).toBe(false);
    expect(ar).toMatchObject({ quickbooksTrialBalance: AR.toFixed(2), quickbooksReport: more, ironbooksDocuments: more });
    expect(r.card.differences.join(' ')).toMatch(/400\.00/);
    expect(r.card.skipped.map((s) => s.message).join(' ')).toMatch(/400\.00 more than/);
    // A rehearsal saves nothing.
    expect(await db.select().from(invoices).where(eq(invoices.companyId, ctx.companyId))).toHaveLength(0);
  });
});
