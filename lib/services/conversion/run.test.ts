/**
 * Conversion Assistant, phase 3 (run.ts): a whole "Start fresh" conversion from dropped files on
 * a new company (Ironbooks' starter chart): the plan orders the steps, a rehearsal saves nothing,
 * the real run matches the QuickBooks Trial Balance to the penny with the open invoices and bills
 * behind A/R and A/P, and running it again changes nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, bills, invoices, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import { ServiceError, type ServiceContext } from '../_base';
import { createCompany } from '../company';
import type { QbAccountType } from '../qbGlParse';
import { SAMPLE_GL, fxByNumber, fxEnding, glCsv, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { conversionQuestions, planConversion, runConversion, type ConversionFile } from './run';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-conversion-run');
const enc = (s: string) => new TextEncoder().encode(s);

const IIF_TYPE: Record<QbAccountType, string> = {
  Bank: 'BANK',
  'Accounts Receivable': 'AR',
  'Other Current Asset': 'OCASSET',
  'Fixed Asset': 'FIXASSET',
  'Other Asset': 'OASSET',
  'Accounts Payable': 'AP',
  'Credit Card': 'CCARD',
  'Other Current Liability': 'OCLIAB',
  'Long Term Liability': 'LTLIAB',
  Equity: 'EQUITY',
  Income: 'INC',
  'Cost of Goods Sold': 'COGS',
  Expense: 'EXP',
  'Other Income': 'EXINC',
  'Other Expense': 'EXEXP',
};

/** The sample's chart of accounts as QuickBooks' "Lists to IIF Files" writes it. */
function chartIif(): string {
  const by = fxByNumber(SAMPLE_GL);
  const full = (num: string): string => {
    const a = by.get(num)!;
    return a.parent ? `${full(a.parent)}:${a.name}` : a.name;
  };
  return [
    '!ACCNT\tNAME\tACCNTTYPE\tACCNUM',
    ...SAMPLE_GL.accounts.map((a) => `ACCNT\t${full(a.number)}\t${IIF_TYPE[a.type]}\t${a.number}`),
    '!CUST\tNAME',
    'CUST\tAcme Corp',
    '!VEND\tNAME',
    'VEND\tParts Inc',
    '',
  ].join('\n');
}

const END = fxEnding(SAMPLE_GL);
const AR = END.get('11000')!.toFixed(2);
const AP = END.get('20000')!.negated().toFixed(2);

const OPEN_INVOICES = [
  '"Rock Castle Test Co"',
  '"Open Invoices"',
  '"As of March 31, 2024"',
  ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance',
  'Acme Corp,,,,,,,,',
  `,,Invoice,03/15/2024,5001,Net 30,04/14/2024,,"${AR}"`,
  `Total Acme Corp,,,,,,,,"${AR}"`,
  `TOTAL,,,,,,,,"${AR}"`,
].join('\n');

const UNPAID_BILLS = [
  '"Rock Castle Test Co"',
  '"Unpaid Bills Detail"',
  '"As of March 31, 2024"',
  ',Type,Date,Num,Due Date,Aging,Open Balance',
  'Parts Inc,,,,,,',
  `,Bill,03/20/2024,B-77,04/19/2024,,"${AP}"`,
  `Total Parts Inc,,,,,,"${AP}"`,
  `TOTAL,,,,,,"${AP}"`,
].join('\n');

const FILES: ConversionFile[] = [
  // Dropped in any order: the plan sorts them.
  { name: 'Unpaid Bills.csv', bytes: enc(UNPAID_BILLS) },
  { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) },
  { name: 'Open Invoices.csv', bytes: enc(OPEN_INVOICES) },
  { name: 'Lists.IIF', bytes: enc(chartIif()) },
];

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Conversion Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

async function balanceByCode(ctx: ServiceContext): Promise<Map<string, string>> {
  const rows = await db
    .select({
      code: accounts.code,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
    .groupBy(accounts.code);
  return new Map(rows.map((r) => [r.code, Money.of(r.dr).minus(Money.of(r.cr)).toFixed(2)]));
}

const count = async (table: typeof accounts | typeof invoices | typeof bills | typeof journalEntries, companyId: string) =>
  (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.companyId, companyId)))[0].n;

describe('Start fresh: one conversion from the dropped files', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'conv-run@test.local', name: 'Conv', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('plans the steps in order from files dropped in any order', async () => {
    const plan = await planConversion([...FILES, { name: 'GL.csv', bytes: enc(glCsv(SAMPLE_GL)) }]);
    expect(plan.problems).toEqual([]);
    expect(plan.steps.map((s) => s.key)).toEqual(['lists', 'opening', 'open-invoices', 'unpaid-bills']);
    expect(plan.balancesAsOf).toBe('2024-03-31');
    expect(plan.notes.join(' ')).toMatch(/General Ledger is not needed/);
  });

  it('says what is missing or does not fit', async () => {
    const noTb = await planConversion(FILES.filter((f) => !f.name.startsWith('Trial')));
    expect(noTb.problems.join(' ')).toMatch(/Add the Trial Balance/);
    const lateInvoices = OPEN_INVOICES.replace('As of March 31, 2024', 'As of April 30, 2024');
    const mismatch = await planConversion(FILES.map((f) => (f.name.startsWith('Open') ? { ...f, bytes: enc(lateInvoices) } : f)));
    expect(mismatch.problems.join(' ')).toMatch(/same day/);
  });

  it('a rehearsal does the whole conversion and saves nothing', async () => {
    const ctx = await newCompany();
    const accountsBefore = await count(accounts, ctx.companyId);
    const r = await runConversion(ctx, FILES, { rehearse: true });
    expect(r.rehearsal).toBe(true);
    expect(r.steps.map((s) => s.key)).toEqual(['lists', 'opening', 'open-invoices', 'unpaid-bills']);
    expect(r.steps[1].opening?.posted).toBe(true);
    expect(await count(accounts, ctx.companyId)).toBe(accountsBefore);
    expect(await count(journalEntries, ctx.companyId)).toBe(0);
    expect(await count(invoices, ctx.companyId)).toBe(0);
  });

  it('the real run matches the Trial Balance to the penny, with the invoices and bills behind A/R and A/P; again changes nothing', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, FILES);
    expect(r.rehearsal).toBe(false);
    const bal = await balanceByCode(ctx);
    for (const [num, end] of END) {
      expect([num, bal.get(num) ?? '0.00']).toEqual([num, end.toFixed(2)]);
    }
    // The open documents are there, and the clearing account nets to zero.
    expect(await count(invoices, ctx.companyId)).toBe(1);
    expect(await count(bills, ctx.companyId)).toBe(1);
    expect(bal.get('QB-CONV') ?? '0.00').toBe('0.00');

    await runConversion(ctx, FILES);
    expect(await balanceByCode(ctx)).toEqual(bal);
    expect(await count(invoices, ctx.companyId)).toBe(1);
  });

  it('a Trial Balance line the lists file has no account for is asked, and the answer holds for the real run', async () => {
    const ctx = await newCompany();
    const accountsBefore = await count(accounts, ctx.companyId);
    // The lists file lacks the Savings account the Trial Balance has.
    const withoutSavings = chartIif()
      .split('\n')
      .filter((l) => !l.endsWith('\t10200'))
      .join('\n');
    const files = FILES.map((f) => (f.name === 'Lists.IIF' ? { ...f, bytes: enc(withoutSavings) } : f));

    const asked = await runConversion(ctx, files, { rehearse: true }).catch((e: unknown) => e);
    expect(asked).toBeInstanceOf(ServiceError);
    expect((asked as ServiceError).code).toBe('VALIDATION');
    expect((asked as ServiceError).message).toMatch(/1 Trial Balance line has no matching account/);
    const q = conversionQuestions((asked as ServiceError).details)!;
    expect(q.unmatched.map((l) => [l.label, l.balance])).toEqual([[expect.stringMatching(/Savings/), END.get('10200')!.toFixed(2)]]);
    // The chart to choose from is the one the lists file brings, named by code: the ids are gone with the rehearsal.
    expect(q.accounts.find((a) => a.code === '10100')).toEqual({ ref: 'code:10100', code: '10100', name: 'Checking' });
    expect(q.accounts.some((a) => a.code === '10200')).toBe(false);
    expect(await count(accounts, ctx.companyId)).toBe(accountsBefore);
    expect(await count(journalEntries, ctx.companyId)).toBe(0);

    // A code that is not in the chart (answered for other files) is asked again, not an error with no way on.
    const key = q.unmatched[0].key;
    const stale = await runConversion(ctx, files, { rehearse: true, accounts: { [key]: 'code:99999' } }).catch((e: unknown) => e);
    expect(conversionQuestions((stale as ServiceError).details)?.unmatched).toHaveLength(1);

    const choice = { [key]: 'code:10100' };
    const rehearsed = await runConversion(ctx, files, { rehearse: true, accounts: choice });
    expect(rehearsed.rehearsal).toBe(true);
    expect(rehearsed.card.trialBalance.differences).toBe(0);
    expect(await count(journalEntries, ctx.companyId)).toBe(0);

    const done = await runConversion(ctx, files, { accounts: choice });
    expect(done.card.matches).toBe(true);
    const bal = await balanceByCode(ctx);
    expect(bal.get('10100')).toBe(END.get('10100')!.plus(END.get('10200')!).toFixed(2));
    // Without the answer, the real run stops the same way and saves nothing more.
    const other = await newCompany();
    const refused = await runConversion(other, files).catch((e: unknown) => e);
    expect(conversionQuestions((refused as ServiceError).details)?.unmatched).toHaveLength(1);
    expect(await count(journalEntries, other.companyId)).toBe(0);
  });
});
