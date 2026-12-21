/**
 * Gap audit F39-06 / F26-10: Form 941 and Form 940 line 13 count only Pay Liabilities payments
 * that name a payroll item. A lump-sum payment names none, so it is left out; the forms used to
 * say nothing about it once any itemized deposit existed. They now name the payments they left
 * out. The 940 also says that lines 9 and 10 are not filled in, and both PDFs print their notes
 * whole (wrapped) instead of running them off the page or cutting them at 150 characters.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { updateCompany } from './company';
import { createEmployee, runPaycheck } from './payroll';
import { payPayrollLiabilities } from './liabilityPayments';
import { form940Data, form941Data } from './payrollReports';
import { render940Pdf, render941Pdf } from '@/lib/pdf/payrollForms';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B013-lumpsum');
let db: DB;
let ctx: ServiceContext;
let bank: string;
const d = (s: string) => new Date(`${s}T00:00:00Z`);

/** Every text string drawn on a PDF (pdf-lib writes `<hex> Tj` into flate content streams). */
function pdfTexts(bytes: Uint8Array): string[] {
  const s = Buffer.from(bytes).toString('latin1');
  const out: string[] = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    let content: string;
    try {
      content = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
    } catch {
      continue;
    }
    for (const t of content.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) out.push(Buffer.from(t[1], 'hex').toString('latin1'));
  }
  return out;
}

const LUMP_NOTE = /Line 13 leaves out/;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'gf-b013@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Lump Sum Co', ownerId: u.id }).returning();
  ctx = { db, companyId: company.id, userId: u.id };
  await updateCompany(ctx, { settings: { legalName: 'Lump Sum Co LLC', ein: '12-3456789', addressLine1: '1 Main', city: 'Austin', state: 'TX', zip: '78701' } });
  const acct: Record<string, string> = {};
  for (const [code, name, type, subtype] of [
    ['1000', 'Checking', 'asset', 'checking'],
    ['2300', 'Payroll Liabilities', 'liability', 'other_current_liability'],
    ['6500', 'Payroll Expense', 'expense', 'payroll'],
  ] as const) {
    acct[code] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  }
  bank = acct['1000'];
  const e = await createEmployee(ctx, { firstName: 'Pat', lastName: 'Lump', payType: 'salary', payRate: '50000' });
  // $10,000 check: 941 tax = 1000 + 620 × 2 + 145 × 2 = 2,530; FUTA 42.
  await runPaycheck(ctx, {
    employeeId: e.id, payDate: d('2025-01-10'), periodStart: d('2025-01-01'), periodEnd: d('2025-01-10'), grossPay: '10000.00',
    taxes: [
      { kind: 'tax', name: 'Federal Income Tax', amount: '1000.00' },
      { kind: 'tax', name: 'Social Security', amount: '620.00' },
      { kind: 'tax', name: 'Medicare', amount: '145.00' },
    ],
    employerTaxes: [
      { kind: 'employer_contribution', name: 'Employer Social Security', amount: '620.00' },
      { kind: 'employer_contribution', name: 'Employer Medicare', amount: '145.00' },
      { kind: 'employer_contribution', name: 'Federal Unemployment (FUTA)', amount: '42.00' },
    ],
  });
  // Jan 5: a lump sum before the Q1 monthly window (Jan 16 to Apr 15), inside the semiweekly one.
  await payPayrollLiabilities(ctx, { date: d('2025-01-05'), paymentAccountId: bank, amount: '100.00' });
  // Feb 12: an itemized deposit, counted. Feb 14: the rest as a lump sum, not counted.
  await payPayrollLiabilities(ctx, { date: d('2025-02-12'), paymentAccountId: bank, items: [{ name: 'Federal Income Tax', amount: '1000.00' }] });
  await payPayrollLiabilities(ctx, { date: d('2025-02-14'), paymentAccountId: bank, amount: '1572.00' });
}, 300_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('Form 941 line 13 and lump-sum liability payments', () => {
  it('names the lump-sum payment it left out, even when an itemized deposit was counted', async () => {
    const f = await form941Data(ctx, { quarter: 1, year: 2025 });
    expect(f.lines.line12).toBe('2530.00');
    expect(f.deposits.map((x) => [x.date, x.item, x.amount])).toEqual([['2025-02-12', 'Federal Income Tax', '1000.00']]);
    expect(f.lines.line13).toBe('1000.00');
    const note = f.notes.find((n) => LUMP_NOTE.test(n));
    expect(note).toBe(
      'Line 13 leaves out 1 payroll liability payment totalling 1572.00, dated Jan 16, 2025 to Apr 15, 2025: it names no payroll item ' +
        '(a lump-sum payment on Pay Liabilities, or a journal entry line with no memo), so the app cannot tell which tax it paid. ' +
        'If any of it paid federal income tax, Social Security or Medicare, type the quarter\'s total deposits into the deposits box on ' +
        'Payroll Tax Forms; that amount replaces line 13.',
    );
    // The itemized deposit was found, so the "no payments" note is not the one that tells.
    expect(f.notes.some((n) => /No 941 tax payments were found/.test(n))).toBe(false);
  });

  it('a semiweekly depositor\'s window starts on the quarter\'s first day', async () => {
    const f = await form941Data(ctx, { quarter: 1, year: 2025, depositSchedule: 'semiweekly' });
    expect(f.notes.find((n) => LUMP_NOTE.test(n))).toMatch(
      /^Line 13 leaves out 2 payroll liability payments totalling 1672\.00, dated Jan 1, 2025 to Apr 15, 2025: they name no payroll item .* which tax they paid\./,
    );
  });

  it('no note for a quarter without such payments, nor when line 13 is typed in', async () => {
    const q2 = await form941Data(ctx, { quarter: 2, year: 2025 });
    expect(q2.notes.some((n) => LUMP_NOTE.test(n))).toBe(false);
    const typed = await form941Data(ctx, { quarter: 1, year: 2025, depositsOverride: '2530.00' });
    expect(typed.lines.line13).toBe('2530.00');
    expect(typed.notes.some((n) => LUMP_NOTE.test(n))).toBe(false);
    // The Jan 5 payment falls in Q4 2024's monthly window (Oct 16 to Jan 15).
    const q4 = await form941Data(ctx, { quarter: 4, year: 2024 });
    expect(q4.notes.find((n) => LUMP_NOTE.test(n))).toMatch(/1 payroll liability payment totalling 100\.00, dated Oct 16, 2024 to Jan 15, 2025/);
  });

  it('the 941 PDF prints every note whole, inside the page margins', async () => {
    const f = await form941Data(ctx, { quarter: 1, year: 2025 });
    const texts = pdfTexts(await render941Pdf(f));
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (const n of f.notes) {
      const first = n.split(' ').slice(0, 4).join(' ');
      const at = texts.findIndex((t) => t.startsWith(first));
      expect(at, `note drawn: ${first}`).toBeGreaterThanOrEqual(0);
      // Its lines, joined back, are the note; none is wider than the 516-point text width.
      let joined = '';
      let i = at;
      while (joined.length < n.length && i < texts.length) {
        expect(font.widthOfTextAtSize(texts[i], 7.5)).toBeLessThanOrEqual(612 - 96);
        joined = joined ? `${joined} ${texts[i]}` : texts[i];
        i += 1;
      }
      expect(joined).toBe(n);
    }
  });
});

describe('Form 940: lump sums, and lines 9 and 10', () => {
  it('warns about the lump sum in its deposit window and notes that lines 9 and 10 are not filled in', async () => {
    const f = await form940Data(ctx, { year: 2025 });
    expect(f.line13).toBe('0.00');
    expect(f.warnings.find((w) => LUMP_NOTE.test(w))).toMatch(
      /^Line 13 leaves out 1 payroll liability payment totalling 1572\.00, dated Feb 1, 2025 to Jan 31, 2026: .* If any of it paid FUTA tax, type the year's total FUTA deposits into the deposits box/,
    );
    expect(f.line9).toBe('0.00');
    expect(f.line10).toBe('0.00');
    expect(f.notes).toEqual([
      'Lines 9 and 10 are zero: wages excluded from state unemployment tax and state unemployment tax paid late are not tracked. If either applies, work out those lines on the IRS form.',
    ]);
    const typed = await form940Data(ctx, { year: 2025, depositsOverride: '42.00' });
    expect(typed.warnings.some((w) => LUMP_NOTE.test(w))).toBe(false);
  });

  it('the 940 PDF prints warnings and notes whole (a warning was cut at 150 characters)', async () => {
    const f = await form940Data(ctx, { year: 2025 });
    expect(f.warnings.some((w) => w.length > 150)).toBe(true);
    const texts = pdfTexts(await render940Pdf(f));
    const all = texts.join(' ');
    for (const w of [...f.warnings, ...f.notes]) expect(all).toContain(w);
    expect(texts.some((t) => t.endsWith('...'))).toBe(false);
  });
});
