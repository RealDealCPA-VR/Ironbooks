/**
 * Conversion Assistant, phase 5 (reportCard.ts): the report card of a "Start fresh" conversion.
 * A clean conversion ties to the penny and is saved with the run; a rehearsal shows the same card
 * and saves nothing; a QuickBooks file whose Open Invoices do not equal its Trial Balance A/R is
 * reported in plain words; the reviewer signs it off; it prints as a PDF.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { conversionRuns, users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import type { QbAccountType } from '../qbGlParse';
import { SAMPLE_GL, fxByNumber, fxEnding, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { runConversion, type ConversionFile } from './run';
import { conversionReportCardPdf, getConversionRun, listConversionRuns, signOffConversionRun, wrapText } from './reportCard';
import { reportCardChecks, reportCardCountsLine } from './reportCardChecks';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-conversion-card');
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
const AR = END.get('11000')!;
const AP = END.get('20000')!.negated();

const openInvoices = (amount: string) =>
  [
    '"Rock Castle Test Co"',
    '"Open Invoices"',
    '"As of March 31, 2024"',
    ',,Type,Date,Num,Terms,Due Date,Aging,Open Balance',
    'Acme Corp,,,,,,,,',
    `,,Invoice,03/15/2024,5001,Net 30,04/14/2024,,"${amount}"`,
    `Total Acme Corp,,,,,,,,"${amount}"`,
    `TOTAL,,,,,,,,"${amount}"`,
  ].join('\n');

const UNPAID_BILLS = [
  '"Rock Castle Test Co"',
  '"Unpaid Bills Detail"',
  '"As of March 31, 2024"',
  ',Type,Date,Num,Due Date,Aging,Open Balance',
  'Parts Inc,,,,,,',
  `,Bill,03/20/2024,B-77,04/19/2024,,"${AP.toFixed(2)}"`,
  `Total Parts Inc,,,,,,"${AP.toFixed(2)}"`,
  `TOTAL,,,,,,"${AP.toFixed(2)}"`,
].join('\n');

const files = (invoiceAmount = AR.toFixed(2)): ConversionFile[] => [
  { name: 'Lists.IIF', bytes: enc(chartIif()) },
  { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) },
  { name: 'Open Invoices.csv', bytes: enc(openInvoices(invoiceAmount)) },
  { name: 'Unpaid Bills.csv', bytes: enc(UNPAID_BILLS) },
];

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Report Card Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

describe('Conversion report card', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'conv-card@test.local', name: 'Card', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('a rehearsal shows the card and saves nothing', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, files(), { rehearse: true });
    expect(r.runId).toBeNull();
    expect(r.card.matches).toBe(true);
    expect(r.card.trialBalance.differences).toBe(0);
    expect(await db.select().from(conversionRuns).where(eq(conversionRuns.companyId, ctx.companyId))).toHaveLength(0);
  });

  it('a clean conversion ties to the penny and is saved with the run', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, files());
    const card = r.card;
    expect(card.asOf).toBe('2024-03-31');
    expect(card.differences).toEqual([]);
    expect(card.matches).toBe(true);

    // Every QuickBooks Trial Balance line is on the card with the same amount on both sides.
    const nonZero = [...END].filter(([, v]) => !v.isZero());
    expect(card.trialBalance.lines).toHaveLength(nonZero.length);
    for (const l of card.trialBalance.lines) expect([l.label, l.ironbooks]).toEqual([l.label, l.quickbooks]);
    expect(card.trialBalance.quickbooksDebits).toBe(card.trialBalance.quickbooksCredits);
    expect(card.trialBalance.ironbooksDebits).toBe(card.trialBalance.quickbooksDebits);

    // A/R and A/P: Trial Balance = account = the documents = QuickBooks' own report.
    expect(card.receivables).toMatchObject({
      quickbooksTrialBalance: AR.toFixed(2),
      quickbooksReport: AR.toFixed(2),
      ironbooksAccount: AR.toFixed(2),
      ironbooksDocuments: AR.toFixed(2),
      ties: true,
      note: null,
    });
    expect(card.payables).toMatchObject({ quickbooksTrialBalance: AP.toFixed(2), ironbooksDocuments: AP.toFixed(2), ties: true });
    expect(card.banks.length).toBeGreaterThan(0);
    expect(card.counts).toMatchObject({ customers: 1, vendors: 1, openInvoices: 1, openBills: 1 });
    expect(card.counts.accounts).toBeGreaterThanOrEqual(SAMPLE_GL.accounts.length);
    expect(reportCardChecks(card).every((c) => c.ok)).toBe(true);
    expect(reportCardCountsLine(card)).toMatch(/1 customer, 1 vendor, .*1 open invoice, 1 unpaid bill$/);

    // Saved: listed, read back the same, with the files it was made from.
    expect(r.runId).toBeTruthy();
    const runs = await listConversionRuns(ctx);
    expect(runs.map((x) => x.id)).toEqual([r.runId]);
    const saved = await getConversionRun(ctx, r.runId!);
    expect(saved.card).toEqual(card);
    expect(saved.matches).toBe(true);
    expect(saved.files.map((f) => f.kind).sort()).toEqual(['iif-lists', 'open-invoices', 'trial-balance', 'unpaid-bills']);
    expect(saved.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256))).toBe(true);
    expect(saved.steps.map((s) => s.key)).toEqual(['lists', 'opening', 'open-invoices', 'unpaid-bills']);
  });

  it('says so when QuickBooks own Open Invoices do not equal its Trial Balance', async () => {
    const ctx = await newCompany();
    const short = AR.minus(100).toFixed(2);
    const r = await runConversion(ctx, files(short));
    const ar = r.card.receivables;
    expect(r.card.matches).toBe(false);
    expect(ar.ties).toBe(false);
    // The books still equal the Trial Balance; the invoices equal the report; the gap is QuickBooks' own.
    expect(r.card.trialBalance.differences).toBe(0);
    expect(ar).toMatchObject({ quickbooksTrialBalance: AR.toFixed(2), ironbooksAccount: AR.toFixed(2), quickbooksReport: short, ironbooksDocuments: short });
    expect(ar.note).toMatch(/In QuickBooks itself the Open Invoices report/);
    expect(r.card.differences.join(' ')).toMatch(/difference of 100\.00/);
    // The headline checks: both A/R rows match (books = Trial Balance, invoices = report), and
    // QuickBooks disagreeing with itself is a row of its own.
    const arChecks = reportCardChecks(r.card).filter((c) => c.label.startsWith('Accounts receivable'));
    expect(arChecks.map((c) => c.ok)).toEqual([true, true, false]);
    expect(arChecks[2].label).toMatch(/in QuickBooks itself/);
    expect(reportCardChecks(r.card).filter((c) => c.label.startsWith('Accounts payable')).map((c) => c.ok)).toEqual([true, true]);
    expect((await getConversionRun(ctx, r.runId!)).matches).toBe(false);
  });

  it('without an Open Invoices report the A/R balance has no invoices behind it, and the card says it', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, files().filter((f) => f.name !== 'Open Invoices.csv'));
    expect(r.card.trialBalance.differences).toBe(0);
    expect(r.card.receivables).toMatchObject({ quickbooksReport: null, ironbooksDocuments: '0.00', ties: false });
    expect(r.card.receivables.note).toMatch(/No Open Invoices report was converted/);
    expect(r.card.payables.ties).toBe(true);
  });

  it('the reviewer signs it off, and it prints as a PDF', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, files());
    await expect(signOffConversionRun(ctx, r.runId!, '   ')).rejects.toThrow(/Type the name/);
    const signed = await signOffConversionRun(ctx, r.runId!, '  Dana   Reyes ');
    expect(signed.signedOffName).toBe('Dana Reyes');
    expect(signed.signedOffAt).toBeTruthy();
    const pdf = await conversionReportCardPdf(ctx, r.runId!);
    expect(pdf.filename).toBe('conversion-report-card-2024-03-31.pdf');
    expect(Buffer.from(pdf.bytes.slice(0, 5)).toString('latin1')).toBe('%PDF-');
    // Long sentences are wrapped for the PDF, never cut.
    const words = 'the difference of 100.00 came across as it is and nothing is lost on the way to paper';
    expect(wrapText(words, 30).every((l) => l.length <= 30)).toBe(true);
    expect(wrapText(words, 30).join(' ')).toBe(words);

    // Another company cannot read it.
    const other = await newCompany();
    await expect(getConversionRun(other, r.runId!)).rejects.toThrow();
  });
});
