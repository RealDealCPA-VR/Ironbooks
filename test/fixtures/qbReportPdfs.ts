/**
 * Test fixtures: the QuickBooks reports other than the General Ledger printed to PDF (Trial
 * Balance, Account Listing, Open Invoices, Unpaid Bills Detail), for the readers that take them:
 * the Open Items step (openItemsImport.ts), the General Ledger import's reference files
 * (qbGlImport.ts) and the Conversion Assistant (conversion/identify.ts, trialBalanceOpening.ts).
 *
 * Drawn with pdf-lib the way glPdf (qbGlFixtures.ts) draws the General Ledger: the print time,
 * date and basis at the top left, a centred title block, the column headings repeated on every
 * page, figures right-aligned with their heading right-aligned over them (QuickBooks prints
 * amount headings that way), labels indented by level, and a "Page n of N" footer. They are not
 * real QuickBooks printouts.
 */
import { PDFDocument, StandardFonts, type PDFFont } from 'pdf-lib';
import { Money } from '@/lib/money';
import { type GlFixture, fmtMoney, fxEnding, fxFullName, orderedTree } from './qbGlFixtures';

export interface PdfCell {
  /** Left edge of left-aligned text; right edge of right-aligned text. */
  x: number;
  text: string;
  align?: 'left' | 'right' | 'centre';
}

export interface PdfRow {
  cells: PdfCell[];
  bold?: boolean;
}

export interface PrintedReport {
  company: string;
  title: string;
  /** "As of December 31, 2025". */
  dateLine: string;
  /** Lines between the title block and the column headings (the TB's "Dec 31, 25" over Debit/Credit). */
  aboveHeader?: PdfCell[];
  header: PdfCell[];
  rows: PdfRow[];
  rowsPerPage?: number;
}

const SIZE = 7;

function drawCell(page: ReturnType<PDFDocument['addPage']>, c: PdfCell, y: number, f: PDFFont) {
  const w = f.widthOfTextAtSize(c.text, SIZE);
  const x = c.align === 'right' ? c.x - w : c.align === 'centre' ? c.x - w / 2 : c.x;
  page.drawText(c.text, { x, y, size: SIZE, font: f });
}

/** A report printed to PDF: title block and headings on every page, then the rows. */
export async function printedReportPdf(r: PrintedReport): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const perPage = r.rowsPerPage ?? 30;
  const pages = Math.max(1, Math.ceil(r.rows.length / perPage));
  for (let p = 0; p < pages; p++) {
    const page = doc.addPage([792, 612]);
    const center = (text: string, y: number, f: PDFFont, s: number) =>
      page.drawText(text, { x: (792 - f.widthOfTextAtSize(text, s)) / 2, y, size: s, font: f });
    page.drawText('10:32 AM', { x: 20, y: 580, size: SIZE, font });
    page.drawText('01/05/26', { x: 20, y: 570, size: SIZE, font });
    page.drawText('Accrual Basis', { x: 20, y: 560, size: SIZE, font });
    center(r.company, 580, bold, 11);
    center(r.title, 566, bold, 12);
    center(r.dateLine, 553, font, 8);
    let y = 530;
    if (r.aboveHeader) {
      for (const c of r.aboveHeader) drawCell(page, c, y, bold);
      y -= 11;
    }
    for (const c of r.header) drawCell(page, c, y, bold);
    y -= 14;
    for (const row of r.rows.slice(p * perPage, (p + 1) * perPage)) {
      for (const c of row.cells) drawCell(page, c, y, row.bold ? bold : font);
      y -= 14;
    }
    center(`Page ${p + 1} of ${pages}`, 20, font, 7);
  }
  return doc.save();
}

// ---- Trial Balance ------------------------------------------------------------

const TB_DEBIT_RIGHT = 560;
const TB_CREDIT_RIGHT = 650;

export interface TrialBalancePdfOptions {
  /**
   * 'right' (default): Debit and Credit right-aligned over their figures, as QuickBooks prints
   * them, so a figure wider than its heading starts left of it. 'centre': each heading centred
   * over its column.
   */
  headings?: 'right' | 'centre';
  /** Change one account's balance (debit-positive), to make the report disagree with the ledger. */
  adjust?: { acct: string; by: string };
  rowsPerPage?: number;
}

/** QuickBooks' Trial Balance as of the fixture's period end, printed to PDF. */
export async function trialBalancePdf(fx: GlFixture, asOfLine: string, columnDate: string, opts: TrialBalancePdfOptions = {}): Promise<Uint8Array> {
  const end = fxEnding(fx);
  if (opts.adjust) end.set(opts.adjust.acct, end.get(opts.adjust.acct)!.plus(opts.adjust.by));
  const heading = (text: string, right: number): PdfCell =>
    opts.headings === 'centre' ? { x: right - 25, text, align: 'centre' } : { x: right, text, align: 'right' };
  const rows: PdfRow[] = [];
  let dr = Money.zero();
  let cr = Money.zero();
  for (const { acct } of orderedTree(fx)) {
    const b = end.get(acct.number)!;
    if (b.isZero()) continue;
    const cells: PdfCell[] = [{ x: 20, text: fxFullName(fx, acct.number, true) }];
    if (b.isPositive()) {
      cells.push({ x: TB_DEBIT_RIGHT, text: fmtMoney(b), align: 'right' });
      dr = dr.plus(b);
    } else {
      cells.push({ x: TB_CREDIT_RIGHT, text: fmtMoney(b.negated()), align: 'right' });
      cr = cr.plus(b.negated());
    }
    rows.push({ cells });
  }
  rows.push({
    bold: true,
    cells: [
      { x: 20, text: 'TOTAL' },
      { x: TB_DEBIT_RIGHT, text: fmtMoney(dr), align: 'right' },
      { x: TB_CREDIT_RIGHT, text: fmtMoney(cr), align: 'right' },
    ],
  });
  return printedReportPdf({
    company: fx.company,
    title: 'Trial Balance',
    dateLine: asOfLine,
    aboveHeader: [{ x: (TB_DEBIT_RIGHT + TB_CREDIT_RIGHT) / 2 - 25, text: columnDate, align: 'centre' }],
    header: [heading('Debit', TB_DEBIT_RIGHT), heading('Credit', TB_CREDIT_RIGHT)],
    rows,
    rowsPerPage: opts.rowsPerPage,
  });
}

// ---- Account Listing ----------------------------------------------------------

/**
 * QuickBooks' Account Listing (Account, Type, Balance Total, Description, Accnt. #) printed to
 * PDF. `numbersInNames: false` prints the names without their numbers, which then come only from
 * the Accnt. # column.
 */
export async function accountListingPdf(fx: GlFixture, dateLine: string, opts: { numbersInNames?: boolean } = {}): Promise<Uint8Array> {
  const end = fxEnding(fx);
  const balanceSheet = new Set(['Bank', 'Accounts Receivable', 'Other Current Asset', 'Fixed Asset', 'Other Asset', 'Accounts Payable', 'Credit Card', 'Other Current Liability', 'Long Term Liability', 'Equity']);
  const rows: PdfRow[] = orderedTree(fx).map(({ acct }) => {
    const cells: PdfCell[] = [
      { x: 20, text: fxFullName(fx, acct.number, opts.numbersInNames ?? true) },
      { x: 250, text: acct.type },
    ];
    // Balance sheet accounts print their balance (in the account's own sign); the others none.
    if (balanceSheet.has(acct.type)) {
      const b = end.get(acct.number)!;
      const natural = ['Accounts Payable', 'Credit Card', 'Other Current Liability', 'Long Term Liability', 'Equity'].includes(acct.type) ? b.negated() : b;
      cells.push({ x: 440, text: fmtMoney(natural), align: 'right' });
    }
    cells.push({ x: 520, text: acct.number });
    return { cells };
  });
  return printedReportPdf({
    company: fx.company,
    title: 'Account Listing',
    dateLine,
    header: [
      { x: 20, text: 'Account' },
      { x: 250, text: 'Type' },
      { x: 440, text: 'Balance Total', align: 'right' },
      { x: 450, text: 'Description' },
      { x: 520, text: 'Accnt. #' },
    ],
    rows,
  });
}

// ---- Open Invoices / Unpaid Bills Detail ------------------------------------------

export interface OpenDocFx {
  type: string;
  /** MM/DD/YYYY */
  date: string;
  num?: string;
  terms?: string;
  due?: string;
  aging?: string;
  /** The document's original amount, printed only with `amountColumn` (default: the open balance). */
  amount?: string;
  /** Signed: credits are negative ("-200.00"). */
  open: string;
}

export interface OpenGroupFx {
  name: string;
  docs?: OpenDocFx[];
  /** Jobs under a customer, printed indented below it. */
  jobs?: OpenGroupFx[];
}

export interface OpenItemsPdfOptions {
  /** How negative amounts print: "-200.00" (QuickBooks' default) or "(200.00)". */
  negatives?: 'minus' | 'parens';
  /** The report customised with an Amount column (the original amount) before Open Balance. */
  amountColumn?: boolean;
  rowsPerPage?: number;
}

/** Column positions of the open-items reports (text left-aligned, figures right-aligned). */
const OPEN_COLS = { type: 120, date: 190, num: 245, terms: 300, due: 360, aging: 470, amount: 510, open: 560 };

function openItemsReport(company: string, title: string, dateLine: string, groups: OpenGroupFx[], withTerms: boolean, opts: OpenItemsPdfOptions): Promise<Uint8Array> {
  const money = (s: string) => {
    const d = Money.of(s);
    return opts.negatives === 'parens' || !d.isNegative() ? fmtMoney(d) : `-${fmtMoney(d.negated())}`;
  };
  const rows: PdfRow[] = [];
  let grand = Money.zero();
  const walk = (g: OpenGroupFx, depth: number): ReturnType<typeof Money.zero> => {
    const labelX = 20 + depth * 8;
    rows.push({ bold: true, cells: [{ x: labelX, text: g.name }] });
    let sum = Money.zero();
    for (const d of g.docs ?? []) {
      const cells: PdfCell[] = [
        { x: OPEN_COLS.type, text: d.type },
        { x: OPEN_COLS.date, text: d.date },
      ];
      if (d.num) cells.push({ x: OPEN_COLS.num, text: d.num });
      if (withTerms && d.terms) cells.push({ x: OPEN_COLS.terms, text: d.terms });
      if (d.due) cells.push({ x: OPEN_COLS.due, text: d.due });
      if (d.aging) cells.push({ x: OPEN_COLS.aging, text: d.aging, align: 'right' });
      if (opts.amountColumn) cells.push({ x: OPEN_COLS.amount, text: money(d.amount ?? d.open), align: 'right' });
      cells.push({ x: OPEN_COLS.open, text: money(d.open), align: 'right' });
      rows.push({ cells });
      sum = sum.plus(d.open);
    }
    for (const j of g.jobs ?? []) sum = sum.plus(walk(j, depth + 1));
    rows.push({ bold: true, cells: [{ x: labelX, text: `Total ${g.name}` }, { x: OPEN_COLS.open, text: money(sum.toFixed(2)), align: 'right' }] });
    return sum;
  };
  for (const g of groups) grand = grand.plus(walk(g, 0));
  rows.push({ bold: true, cells: [{ x: 20, text: 'TOTAL' }, { x: OPEN_COLS.open, text: money(grand.toFixed(2)), align: 'right' }] });
  const header: PdfCell[] = [
    { x: OPEN_COLS.type, text: 'Type' },
    { x: OPEN_COLS.date, text: 'Date' },
    { x: OPEN_COLS.num, text: 'Num' },
    ...(withTerms ? [{ x: OPEN_COLS.terms, text: 'Terms' }] : []),
    { x: OPEN_COLS.due, text: 'Due Date' },
    { x: OPEN_COLS.aging, text: 'Aging', align: 'right' as const },
    ...(opts.amountColumn ? [{ x: OPEN_COLS.amount, text: 'Amount', align: 'right' as const }] : []),
    { x: OPEN_COLS.open, text: 'Open Balance', align: 'right' as const },
  ];
  return printedReportPdf({ company, title, dateLine, header, rows, rowsPerPage: opts.rowsPerPage });
}

/** QuickBooks' Open Invoices report printed to PDF (customers, their jobs indented below them). */
export function openInvoicesPdf(company: string, dateLine: string, groups: OpenGroupFx[], opts: OpenItemsPdfOptions = {}): Promise<Uint8Array> {
  return openItemsReport(company, 'Open Invoices', dateLine, groups, true, opts);
}

/** QuickBooks' Unpaid Bills Detail report printed to PDF. */
export function unpaidBillsPdf(company: string, dateLine: string, groups: OpenGroupFx[], opts: OpenItemsPdfOptions = {}): Promise<Uint8Array> {
  return openItemsReport(company, 'Unpaid Bills Detail', dateLine, groups, false, opts);
}
