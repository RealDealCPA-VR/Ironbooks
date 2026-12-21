/**
 * Gap audit F43-06 and F43-02: the reports other than the General Ledger, printed to PDF.
 *
 * The import screens and the Conversion Assistant take "Excel, CSV or PDF", but no test fed them
 * a Trial Balance or an Account Listing printed to PDF (test/fixtures/qbReportPdfs.ts draws them
 * now). The first such test found F43-02: QuickBooks prints the Debit heading right-aligned over
 * its figures, so a figure wider than the word "Debit" starts left of it, and the PDF reader put
 * it in the account's label ("10100 · Checking 28,051.75") with the Debit column empty. Every
 * account with a debit balance dropped out of the Trial Balance and "TOTAL" came back as an
 * account. Figures are now placed by their right edge before anything else. The Account Listing
 * showed a second, smaller one: its "Accnt. #" numbers, right of "Balance Total", were read into
 * the balance, so a listing printed without numbers in the names lost every account number.
 *
 * The Open Invoices and Unpaid Bills reports (step 3) are in openItemsImport.pdf.gap.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { loadGrid, readCsv } from './qbGlFiles';
import { parseReferenceGrid, parseReferenceSheets, toBookkeeperType, type ReferenceData } from './qbGlParse';
import { loadGlSources, previewGlImport, runGlImport } from './qbGlImport';
import { identifyFile } from './conversion/identify';
import { previewTbOpening } from './conversion/trialBalanceOpening';
import { SAMPLE_GL, accountListCsv, fmtMoney, fxEnding, glPdf, trialBalanceCsv, upload } from '@/test/fixtures/qbGlFixtures';
import { accountListingPdf, trialBalancePdf } from '@/test/fixtures/qbReportPdfs';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B034-report-pdfs');
let db: DB;
let userId: string;

const TB_AS_OF = 'As of March 31, 2024';
const tbPdf = (opts: Parameters<typeof trialBalancePdf>[3] = {}) => trialBalancePdf(SAMPLE_GL, TB_AS_OF, 'Mar 31, 24', opts);
const listPdf = () => accountListingPdf(SAMPLE_GL, 'March 31, 2024');

/** The reference read the way the GL import reads its reference files. */
async function readReference(name: string, bytes: Uint8Array): Promise<ReferenceData> {
  const { reference } = await loadGlSources({ file: upload('gl.pdf', await glPdf(SAMPLE_GL)), references: [upload(name, bytes)] });
  return reference!;
}

/** What each account of a reference says, comparable across formats. */
const summary = (ref: ReferenceData) =>
  ref.accounts.map((a) => [a.segments.map((s) => `${s.number ?? ''} ${s.name}`.trim()).join(':'), a.qbType, a.balance]);

async function newCompany(name: string): Promise<ServiceContext> {
  const [company] = await db.insert(companies).values({ name, ownerId: userId }).returning();
  return { db, companyId: company.id, userId };
}

describe('Trial Balance and Account Listing printed to PDF', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b034-pdf@test.local', name: 'GF B034', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('F43-02: Debit right-aligned over its figures: every account keeps its debit, and TOTAL is no account', async () => {
    const fromCsv = parseReferenceGrid(readCsv(trialBalanceCsv(SAMPLE_GL)));
    for (const headings of ['right', 'centre'] as const) {
      const ref = await readReference('Trial Balance.pdf', await tbPdf({ headings }));
      expect([headings, ref.kind]).toEqual([headings, 'trial-balance']);
      expect(ref.asOf).toBe('2024-03-31');
      // Account for account, the same as the CSV export of the same report.
      expect(summary(ref)).toEqual(summary(fromCsv));
      expect(ref.accounts.some((a) => /total/i.test(a.segments.map((s) => s.name).join(':')))).toBe(false);
    }
    // Spelled out for one debit and one credit account (the debit one used to read as
    // "10100 · Checking 28,051.75" with no amount).
    const ref = await readReference('Trial Balance.pdf', await tbPdf());
    const end = fxEnding(SAMPLE_GL);
    const checking = ref.accounts.find((a) => a.segments[0].number === '10100')!;
    expect(checking.segments).toHaveLength(1);
    expect(checking.segments[0]).toMatchObject({ number: '10100', name: 'Checking', label: '10100 · Checking' });
    expect(checking.balance).toBe(end.get('10100')!.toFixed(2));
    expect(ref.accounts.find((a) => a.segments[0].number === '20000')!.balance).toBe(end.get('20000')!.toFixed(2));
  });

  it('a Trial Balance that runs onto a second page reads the same', async () => {
    const one = await readReference('tb.pdf', await tbPdf());
    const two = await readReference('tb.pdf', await tbPdf({ rowsPerPage: 8 }));
    expect(summary(two)).toEqual(summary(one));
  });

  it('an Account Listing printed to PDF gives every account its type, as the CSV export does', async () => {
    const ref = await readReference('Account Listing.pdf', await listPdf());
    expect(ref.kind).toBe('account-list');
    expect(summary(ref)).toEqual(summary(parseReferenceGrid(readCsv(accountListCsv(SAMPLE_GL)))));
  });

  it('Account Listing PDF: the Accnt. # column keeps the account number (it was read into Balance Total)', async () => {
    const { sheets } = await loadGrid(await listPdf(), 'list.pdf', (cells) => cells.includes('Account') && cells.includes('Type'));
    const rows = sheets[0].rows.map((r) => r.cells);
    const header = rows.findIndex((c) => c.includes('Accnt. #'));
    expect(rows[header]).toEqual(['', 'Account', 'Type', 'Balance Total', 'Description', 'Accnt. #']);
    const checking = rows.find((c) => c[1] === '10100 · Checking')!;
    expect(checking).toEqual(['', '10100 · Checking', 'Bank', fmtMoney(fxEnding(SAMPLE_GL).get('10100')!), '', '10100']);
    expect(rows.find((c) => c[1] === '62000 · Rent Expense')).toEqual(['', '62000 · Rent Expense', 'Expense', '', '', '62000']);

    // Printed without numbers in the names: every account still gets its number, from that column.
    const ref = await readReference('Account Listing.pdf', await accountListingPdf(SAMPLE_GL, 'March 31, 2024', { numbersInNames: false }));
    expect(ref.kind).toBe('account-list');
    expect(ref.accounts.map((a) => a.segments[a.segments.length - 1].number)).toEqual(
      ref.accounts.map((a) => SAMPLE_GL.accounts.find((x) => x.name === a.segments[a.segments.length - 1].name)!.number),
    );
    expect(ref.accounts).toHaveLength(SAMPLE_GL.accounts.length);
  });

  it('General Ledger import: a Trial Balance PDF as the reference is compared account by account', async () => {
    const ctx = await newCompany('TB PDF Co');
    const gl = upload('gl.pdf', await glPdf(SAMPLE_GL));
    const r = await runGlImport(ctx, { file: gl, references: [upload('tb.pdf', await tbPdf())] });
    expect(r.ok).toBe(true);
    expect(r.proof.trialBalanceCompared).toBe(true);
    expect(r.proof.trialBalanceMatches).toBe(true);
    expect(r.proof.rows.every((row) => row.trialBalanceDifference === '0.00')).toBe(true);

    // One account a dollar off on the PDF: the comparison sees it (so the figures are really read).
    const other = await newCompany('TB PDF Mismatch Co');
    const off = await runGlImport(other, { file: gl, references: [upload('tb.pdf', await tbPdf({ adjust: { acct: '64000', by: '1.00' } }))] });
    expect(off.ok).toBe(false);
    expect(off.rolledBack).toBe(true);
    expect(off.proof.trialBalanceMatches).toBe(false);
    expect(off.proof.rows.filter((row) => row.trialBalanceDifference && row.trialBalanceDifference !== '0.00').map((row) => row.code)).toEqual(['64000']);
  });

  it('General Ledger import: an Account Listing PDF as the reference sets every account type', async () => {
    const ctx = await newCompany('List PDF Co');
    const preview = await previewGlImport(ctx, {
      file: upload('gl.pdf', await glPdf(SAMPLE_GL)),
      references: [upload('accounts.pdf', await listPdf())],
    });
    expect(preview.errors).toEqual([]);
    expect(preview.reference).toMatchObject({ kind: 'account-list' });
    expect(preview.accounts.filter((a) => a.typeSource !== 'reference').map((a) => a.label)).toEqual([]);
    const fuel = preview.accounts.find((a) => a.number === '60100')!;
    expect(fuel.qbType).toBe('Expense');
  });

  it('Conversion Assistant: says what each PDF is and counts what it holds', async () => {
    const csvTb = parseReferenceGrid(readCsv(trialBalanceCsv(SAMPLE_GL)));
    const tb = await identifyFile({ name: 'Trial Balance.pdf', bytes: await tbPdf() });
    expect(tb.problems).toEqual([]);
    expect(tb.kind).toBe('trial-balance');
    expect(tb.dates.asOf).toBe('2024-03-31');
    expect(tb.count).toBe(csvTb.accounts.length);

    const list = await identifyFile({ name: 'Account Listing.pdf', bytes: await listPdf() });
    expect(list.problems).toEqual([]);
    expect(list.kind).toBe('account-list');
    expect(list.count).toBe(SAMPLE_GL.accounts.length);
  });

  it('Conversion Assistant (start fresh): a Trial Balance PDF opens the books exactly as the CSV does', async () => {
    const ctx = await newCompany('TB Opening PDF Co');
    const id = new Map<string, string>();
    for (const a of SAMPLE_GL.accounts) {
      const t = toBookkeeperType(a.type, a.name);
      const row = await createAccount(ctx, { code: a.number, name: a.name, type: t.type, subtype: t.subtype, parentId: a.parent ? id.get(a.parent) ?? null : null } as never);
      id.set(a.number, row.id);
    }
    const fromCsv = await previewTbOpening(ctx, { file: { name: 'Trial Balance.csv', bytes: new TextEncoder().encode(trialBalanceCsv(SAMPLE_GL)) } });
    const fromPdf = await previewTbOpening(ctx, { file: { name: 'Trial Balance.pdf', bytes: await tbPdf() } });
    expect(fromPdf.problems).toEqual([]);
    expect(fromPdf.asOf).toBe('2024-03-31');
    expect(fromPdf.unmatched).toBe(0);
    expect(JSON.stringify(fromPdf.lines)).toBe(JSON.stringify(fromCsv.lines));
  });

  it('the same reader, straight: the grid of a right-aligned Trial Balance has the figures in their columns', async () => {
    const { sheets } = await loadGrid(await tbPdf(), 'tb.pdf', (cells) => cells.map((c) => c.trim().toLowerCase()).includes('debit'));
    const rows = sheets[0].rows.map((r) => r.cells);
    const header = rows.findIndex((c) => c.includes('Debit'));
    expect(rows[header]).toEqual(['', 'Debit', 'Credit']);
    expect(rows[header + 1]).toEqual(['10100 · Checking', fmtMoney(fxEnding(SAMPLE_GL).get('10100')!), '']);
    expect(rows[rows.length - 1][0]).toBe('TOTAL');
    expect(parseReferenceSheets(sheets).accounts.length).toBe(rows.length - header - 2);
  });
});
