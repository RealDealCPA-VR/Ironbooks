/**
 * One-Click Executive Month-End PDF Pack (Pillar 6).
 *
 * Generates a single unified, clean, multi-page branded PDF using `pdf-lib` combining:
 *  1. Executive Cover Page (Company logo/brand, Company name, Month/Period ending date,
 *     Prepared date, Closing status badge, Table of Contents)
 *  2. Executive Summary Highlights Page (Total Revenue, Total Expenses, Net Income,
 *     Cash on Hand, A/R, A/P, and Month-End Close Checklist Status)
 *  3. Profit & Loss (for the month)
 *  4. Balance Sheet (as of period end)
 *  5. Statement of Cash Flows (for the month)
 *  6. A/R Aging Summary (as of period end)
 *  7. A/P Aging Summary (as of period end)
 *  8. Bank & Credit Card Reconciliation Summaries (for statements ending in the period)
 *  9. Consistent unified footer on EVERY page ("Company Name · Executive Month-End Pack" + "Page X of Y")
 *
 * Also supports optional direct email delivery via the company's configured email service.
 */
import { and, eq, lte, sql } from 'drizzle-orm';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFImage, type RGB } from 'pdf-lib';
import { accounts, bankAccounts, reconciliations } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { isCashAccount } from '@/lib/accountTypes';
import { reportToTable, type StdReport } from '@/lib/reports/types';
import type { ReportParams } from '@/lib/validation/reports';
import { buildReportPdf, fitText, pdfSafeText, wrapText, type PdfCell } from '@/lib/export/reportPdf';
import { stampSandbox } from '@/lib/pdf/sandboxStamp';
import { type ServiceContext, ServiceError, notFound } from './_base';
import { requireEffectivePermission } from './access';
import { getClosingDateSettings, getCompany } from './company';
import { loadBrand, type Brand } from './branding';
import { sendMail } from './email';
import { companyReportBasis } from './reportRegistry';
import { balanceSheetReport, profitAndLossReport, statementOfCashFlows } from './reportsStandard';
import { agingSummary } from './reportsAging';
import { getReconciliationReport } from './reconcile';
import {
  RECON_NO_ACCESS,
  fmtMoney,
  getMonthEndChecklist,
  parsePeriodEnd,
  periodStartFor,
  prettyDay,
} from './monthEndClose';

const LETTER_W = 612;
const LETTER_H = 792;
const MARGIN = 44;

const NAVY = rgb(0.08, 0.14, 0.28);
const SLATE = rgb(0.35, 0.4, 0.48);
const LIGHT_BG = rgb(0.96, 0.97, 0.99);
const BORDER = rgb(0.84, 0.87, 0.92);
const EMERALD_BG = rgb(0.9, 0.98, 0.94);
const EMERALD_TEXT = rgb(0.04, 0.47, 0.29);
const AMBER_BG = rgb(0.99, 0.95, 0.88);
const AMBER_TEXT = rgb(0.65, 0.36, 0.04);
const WHITE = rgb(1, 1, 1);

function hexToRgb(hex: string | null | undefined): RGB | null {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

async function canAccess(
  ctx: ServiceContext,
  area: Parameters<typeof requireEffectivePermission>[1],
  level: Parameters<typeof requireEffectivePermission>[2],
): Promise<boolean> {
  try {
    await requireEffectivePermission(ctx, area, level);
    return true;
  } catch (err) {
    if (err instanceof ServiceError && err.code === 'FORBIDDEN') return false;
    throw err;
  }
}

function moneyStr(val: string | number | null | undefined): string {
  if (val === null || val === undefined || val === '') return '$0.00';
  const s = fmtMoney(String(val));
  return s.startsWith('-') ? `-$${s.slice(1)}` : `$${s}`;
}

function monthTitle(periodEnd: string): string {
  const d = new Date(`${periodEnd}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function stdToPdfRows(report: StdReport): { columns: { header: string; numeric?: boolean }[]; rows: PdfCell[][] } {
  const table = reportToTable(report);
  const moneyIdx = new Set(report.columns.map((c, i) => (c.type === 'money' ? i : -1)).filter((i) => i >= 0));
  return {
    columns: table.columns,
    rows: table.rows.map((r) =>
      r.map((v, i) => (moneyIdx.has(i) && v !== null && v !== '' && !Number.isNaN(Number(v)) ? fmtMoney(String(v)) : v)),
    ),
  };
}

function rowMoney(report: StdReport, rowId: string, colKey = 'total'): string {
  const row = report.rows.find((r) => r.id === rowId);
  const raw = row?.cells[colKey];
  if (raw === null || raw === undefined || raw === '') return '0.00';
  return toAmountString(String(raw));
}

async function cashOnHandAsOf(ctx: ServiceContext, periodEnd: string, bs: StdReport): Promise<string> {
  // Prefer the Balance Sheet's Bank section total + any Undeposited Funds account row so the KPI
  // matches the Balance Sheet printed in the very same pack (including cash basis).
  const bankTotalRow = bs.rows.find((r) => r.id === 'bs:bank:total');
  let total = bankTotalRow?.cells.total ? Money.of(String(bankTotalRow.cells.total)) : Money.zero();

  const accts = await ctx.db
    .select({ id: accounts.id, type: accounts.type, subtype: accounts.subtype, code: accounts.code })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  for (const a of accts) {
    // Undeposited Funds is a cash account that sits under Other Current Assets on the Balance Sheet.
    if (isCashAccount(a) && a.subtype === 'undeposited_funds') {
      const r = bs.rows.find((row) => row.id === `bs:a:${a.id}` || row.id === `bs:a:${a.id}:total`);
      const v = r?.cells.total ?? r?.collapsedCells?.total;
      if (v !== null && v !== undefined && v !== '') total = total.plus(Money.of(String(v)));
    }
  }
  return toAmountString(total);
}

async function reconciliationSummaryRows(
  ctx: ServiceContext,
  periodStart: string,
  periodEnd: string,
): Promise<PdfCell[][]> {
  const startOfDay = new Date(`${periodStart}T00:00:00.000Z`);
  const endOfDay = new Date(`${periodEnd}T23:59:59.999Z`);
  const banks = await ctx.db
    .select({
      id: bankAccounts.id,
      code: accounts.code,
      name: accounts.name,
      last: bankAccounts.lastReconciledDate,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(eq(bankAccounts.companyId, ctx.companyId))
    .orderBy(accounts.code);

  const rows: PdfCell[][] = [];
  for (const b of banks) {
    const recs = await ctx.db
      .select({ id: reconciliations.id })
      .from(reconciliations)
      .where(
        and(
          eq(reconciliations.bankAccountId, b.id),
          eq(reconciliations.status, 'completed'),
          sql`${reconciliations.statementDate} >= ${startOfDay}`,
          lte(reconciliations.statementDate, endOfDay),
        ),
      )
      .orderBy(reconciliations.statementDate);
    const label = `${b.code} ${b.name}`;
    if (!recs.length) {
      const last = b.last ? b.last.toISOString().slice(0, 10) : null;
      rows.push([
        label,
        '',
        '',
        '',
        '',
        '',
        '',
        last ? `Not reconciled this period (last: ${prettyDay(last)})` : 'Never reconciled',
      ]);
      continue;
    }
    for (const r of recs) {
      const rep = await getReconciliationReport(ctx, r.id);
      rows.push([
        label,
        prettyDay(rep.statementDate.toISOString().slice(0, 10)),
        fmtMoney(rep.beginningBalance),
        `${fmtMoney(rep.depositsTotal)} (${rep.depositsCount})`,
        `${fmtMoney(rep.paymentsTotal)} (${rep.paymentsCount})`,
        fmtMoney(rep.statementBalance),
        fmtMoney(rep.difference),
        rep.discrepancies.length ? `Reconciled; ${rep.discrepancies.length} changed since` : 'Reconciled',
      ]);
    }
  }
  if (!rows.length) {
    rows.push(['No bank or credit card accounts are set up for reconciling.', '', '', '', '', '', '', '']);
  }
  return rows;
}

export interface ExecutivePackSummary {
  companyName: string;
  periodStart: string;
  periodEnd: string;
  periodLabel: string;
  basis: 'accrual' | 'cash';
  closingStatus: 'closed' | 'open';
  closingDate: string | null;
  revenue: string;
  expenses: string;
  netIncome: string;
  cashOnHand: string;
  accountsReceivable: string | null;
  accountsPayable: string | null;
  closeProgress: { resolved: number; total: number } | null;
}

export interface ExecutiveMonthEndPackInput {
  periodEnd: string;
  basis?: 'accrual' | 'cash';
  includeReconciliations?: boolean;
  emailTo?: string | null;
  emailSubject?: string | null;
  emailMessage?: string | null;
}

export interface ExecutiveMonthEndPackResult {
  bytes: Uint8Array;
  filename: string;
  pageCount: number;
  sections: string[];
  summary: ExecutivePackSummary;
}

async function embedBrandLogo(doc: PDFDocument, brand: Brand): Promise<PDFImage | null> {
  if (!brand.logo || brand.logo.bytes.length === 0) return null;
  try {
    return /png/i.test(brand.logo.mimeType)
      ? await doc.embedPng(brand.logo.bytes)
      : await doc.embedJpg(brand.logo.bytes);
  } catch {
    return null;
  }
}

function drawCoverPage(
  doc: PDFDocument,
  font: PDFFont,
  bold: PDFFont,
  logo: PDFImage | null,
  accent: RGB,
  summary: ExecutivePackSummary,
  brand: Brand,
  toc: Array<{ title: string; detail: string }>,
) {
  const page = doc.addPage([LETTER_W, LETTER_H]);

  // Top accent banner bar
  page.drawRectangle({ x: 0, y: LETTER_H - 14, width: LETTER_W, height: 14, color: accent });

  let y = LETTER_H - 72;
  if (logo) {
    const scale = Math.min(150 / logo.width, 52 / logo.height, 1);
    const w = logo.width * scale;
    const h = logo.height * scale;
    page.drawImage(logo, { x: MARGIN, y: y - h + 16, width: w, height: h });
    y -= h + 24;
  }

  // Company Name & Tagline
  page.drawText(fitText(summary.companyName, bold, 15, LETTER_W - MARGIN * 2), {
    x: MARGIN,
    y,
    size: 15,
    font: bold,
    color: SLATE,
  });
  y -= 18;
  if (brand.tagline) {
    page.drawText(fitText(brand.tagline, font, 10, LETTER_W - MARGIN * 2), {
      x: MARGIN,
      y,
      size: 10,
      font,
      color: SLATE,
    });
    y -= 20;
  }

  y -= 18;
  page.drawText('Executive Month-End', { x: MARGIN, y, size: 28, font: bold, color: NAVY });
  y -= 34;
  page.drawText('Financial Pack', { x: MARGIN, y, size: 28, font: bold, color: accent });
  y -= 28;

  // Period & Prepared metadata line
  const preparedDay = prettyDay(new Date().toISOString().slice(0, 10));
  const basisLabel = summary.basis === 'cash' ? 'Cash Basis' : 'Accrual Basis';
  page.drawText(
    pdfSafeText(
      `${summary.periodLabel}  ·  Period Ending ${prettyDay(summary.periodEnd)}  ·  ${basisLabel}`,
      font,
    ),
    { x: MARGIN, y, size: 11, font, color: NAVY },
  );
  y -= 18;
  page.drawText(pdfSafeText(`Prepared ${preparedDay}`, font), {
    x: MARGIN,
    y,
    size: 10,
    font,
    color: SLATE,
  });
  y -= 28;

  // Closing Status Badge
  const isClosed = summary.closingStatus === 'closed';
  const badgeText = isClosed
    ? `BOOKS CLOSED THROUGH ${prettyDay(summary.closingDate ?? summary.periodEnd).toUpperCase()}`
    : 'DRAFT PACK — BOOKS OPEN FOR THIS PERIOD';
  const badgeSafe = pdfSafeText(badgeText, bold);
  const badgeW = Math.min(LETTER_W - MARGIN * 2, bold.widthOfTextAtSize(badgeSafe, 9.5) + 24);
  page.drawRectangle({
    x: MARGIN,
    y: y - 6,
    width: badgeW,
    height: 24,
    color: isClosed ? EMERALD_BG : AMBER_BG,
    borderColor: isClosed ? EMERALD_TEXT : AMBER_TEXT,
    borderWidth: 0.75,
  });
  page.drawText(badgeSafe, {
    x: MARGIN + 12,
    y: y + 2,
    size: 9.5,
    font: bold,
    color: isClosed ? EMERALD_TEXT : AMBER_TEXT,
  });
  y -= 42;

  // Divider rule
  page.drawLine({
    start: { x: MARGIN, y },
    end: { x: LETTER_W - MARGIN, y },
    thickness: 1,
    color: BORDER,
  });
  y -= 28;

  // Table of Contents
  page.drawText('CONTENTS', { x: MARGIN, y, size: 10, font: bold, color: accent });
  y -= 20;

  toc.forEach((item, idx) => {
    const num = `${idx + 1}.`;
    page.drawText(num, { x: MARGIN, y, size: 10, font: bold, color: SLATE });
    page.drawText(fitText(item.title, bold, 10.5, 220), {
      x: MARGIN + 22,
      y,
      size: 10.5,
      font: bold,
      color: NAVY,
    });
    page.drawText(fitText(item.detail, font, 9.5, LETTER_W - MARGIN * 2 - 245), {
      x: MARGIN + 245,
      y,
      size: 9.5,
      font,
      color: SLATE,
    });
    y -= 22;
  });
}

function drawExecutiveSummaryPage(
  doc: PDFDocument,
  font: PDFFont,
  bold: PDFFont,
  accent: RGB,
  summary: ExecutivePackSummary,
  closeSteps: Array<{ title: string; status: string; summary: string }>,
) {
  const page = doc.addPage([LETTER_W, LETTER_H]);
  let y = LETTER_H - MARGIN;

  page.drawText(fitText(summary.companyName, bold, 9.5, LETTER_W - MARGIN * 2), {
    x: MARGIN,
    y,
    size: 9.5,
    font: bold,
    color: SLATE,
  });
  y -= 18;
  page.drawText('Executive Summary Highlights', { x: MARGIN, y, size: 17, font: bold, color: accent });
  y -= 15;
  page.drawText(
    pdfSafeText(
      `Period ${prettyDay(summary.periodStart)} - ${prettyDay(summary.periodEnd)} (${summary.basis === 'cash' ? 'Cash Basis' : 'Accrual Basis'})`,
      font,
    ),
    { x: MARGIN, y, size: 9.5, font, color: SLATE },
  );
  y -= 10;
  page.drawLine({ start: { x: MARGIN, y }, end: { x: LETTER_W - MARGIN, y }, thickness: 0.9, color: accent });
  y -= 24;

  // 2 rows x 3 columns of KPI highlight cards
  const availW = LETTER_W - MARGIN * 2;
  const gap = 12;
  const cardW = (availW - gap * 2) / 3;
  const cardH = 68;

  const netMarginNote =
    !Money.of(summary.revenue).isZero()
      ? `${Money.of(summary.netIncome).dividedBy(Money.of(summary.revenue).abs()).times(100).toFixed(1)}% net margin`
      : 'Period net result';

  const kpis = [
    { label: 'TOTAL REVENUE', value: moneyStr(summary.revenue), sub: `${summary.periodLabel}` },
    { label: 'TOTAL EXPENSES', value: moneyStr(summary.expenses), sub: 'COGS + Operating + Other' },
    { label: 'NET INCOME', value: moneyStr(summary.netIncome), sub: netMarginNote },
    { label: 'CASH ON HAND', value: moneyStr(summary.cashOnHand), sub: `As of ${prettyDay(summary.periodEnd)}` },
    {
      label: 'ACCOUNTS RECEIVABLE',
      value: summary.accountsReceivable !== null ? moneyStr(summary.accountsReceivable) : 'Restricted',
      sub: `Open A/R as of ${prettyDay(summary.periodEnd)}`,
    },
    {
      label: 'ACCOUNTS PAYABLE',
      value: summary.accountsPayable !== null ? moneyStr(summary.accountsPayable) : 'Restricted',
      sub: `Open A/P as of ${prettyDay(summary.periodEnd)}`,
    },
  ];

  kpis.forEach((kpi, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const x = MARGIN + col * (cardW + gap);
    const topY = y - row * (cardH + gap);
    const bottomY = topY - cardH;

    page.drawRectangle({
      x,
      y: bottomY,
      width: cardW,
      height: cardH,
      color: LIGHT_BG,
      borderColor: BORDER,
      borderWidth: 0.75,
    });
    page.drawRectangle({ x, y: topY - 3, width: cardW, height: 3, color: idx === 2 ? accent : BORDER });

    page.drawText(fitText(kpi.label, bold, 7.5, cardW - 16), {
      x: x + 10,
      y: topY - 18,
      size: 7.5,
      font: bold,
      color: SLATE,
    });
    page.drawText(fitText(kpi.value, bold, 14, cardW - 16), {
      x: x + 10,
      y: topY - 40,
      size: 14,
      font: bold,
      color: NAVY,
    });
    page.drawText(fitText(kpi.sub, font, 7.5, cardW - 16), {
      x: x + 10,
      y: topY - 56,
      size: 7.5,
      font,
      color: SLATE,
    });
  });

  y -= cardH * 2 + gap + 32;

  // Month-End Close Status Section
  page.drawText('Month-End Close Status', { x: MARGIN, y, size: 12, font: bold, color: NAVY });
  y -= 16;

  const statusLine =
    summary.closingStatus === 'closed'
      ? `Closed through ${prettyDay(summary.closingDate ?? summary.periodEnd)}.`
      : summary.closeProgress
        ? `In progress: ${summary.closeProgress.resolved} of ${summary.closeProgress.total} close checklist steps resolved.`
        : 'Books are currently open for this period.';
  page.drawText(pdfSafeText(statusLine, font), { x: MARGIN, y, size: 9.5, font, color: SLATE });
  y -= 20;

  if (closeSteps.length > 0) {
    // Column headers
    page.drawText('Checklist Step', { x: MARGIN, y, size: 8.5, font: bold, color: NAVY });
    page.drawText('Status', { x: MARGIN + 215, y, size: 8.5, font: bold, color: NAVY });
    page.drawText('Summary', { x: MARGIN + 285, y, size: 8.5, font: bold, color: NAVY });
    y -= 5;
    page.drawLine({ start: { x: MARGIN, y }, end: { x: LETTER_W - MARGIN, y }, thickness: 0.7, color: BORDER });
    y -= 14;

    for (const step of closeSteps) {
      if (y < MARGIN + 40) break;
      const statusLabel =
        step.status === 'done' ? 'Done' : step.status === 'skipped' ? 'Skipped' : 'Attention';
      const statusColor =
        step.status === 'done' ? EMERALD_TEXT : step.status === 'skipped' ? SLATE : AMBER_TEXT;

      page.drawText(fitText(step.title, bold, 8, 208), { x: MARGIN, y, size: 8, font: bold, color: NAVY });
      page.drawText(statusLabel, { x: MARGIN + 215, y, size: 8, font: bold, color: statusColor });
      const lines = wrapText(step.summary, font, 8, LETTER_W - MARGIN - (MARGIN + 285));
      page.drawText(lines[0] ?? '', { x: MARGIN + 285, y, size: 8, font, color: SLATE });
      y -= 16;
      if (lines[1] && y >= MARGIN + 40) {
        page.drawText(lines[1], { x: MARGIN + 285, y: y + 4, size: 8, font, color: SLATE });
        y -= 10;
      }
    }
  }
}

/**
 * Generate the unified branded Executive Month-End PDF Pack.
 */
export async function buildExecutiveMonthEndPack(
  ctx: ServiceContext,
  input: ExecutiveMonthEndPackInput,
): Promise<ExecutiveMonthEndPackResult> {
  const periodEnd = parsePeriodEnd(input.periodEnd);
  await requireEffectivePermission(ctx, 'reports_financial.company', 'print');

  const periodStart = periodStartFor(periodEnd);
  const company = await getCompany(ctx);
  if (!company) throw notFound('company');

  const basis: 'accrual' | 'cash' = input.basis ?? (await companyReportBasis(ctx));
  const [closing, brand, canAr, canAp, canRecon, canCloseChecklist] = await Promise.all([
    getClosingDateSettings(ctx),
    loadBrand(ctx),
    canAccess(ctx, 'reports_sales.receivables', 'view'),
    canAccess(ctx, 'reports_purchases.payables', 'view'),
    canAccess(ctx, 'accounting.reconcile', 'print'),
    canAccess(ctx, 'accounting.month_end', 'view'),
  ]);

  const range = { from: periodStart, to: periodEnd, basis } as ReportParams;
  const asOf = { asOf: periodEnd, basis } as ReportParams;
  const agingAsOf = { asOf: periodEnd } as ReportParams;

  const [plReport, bsReport, cfReport, arReport, apReport, checklist] = await Promise.all([
    profitAndLossReport(ctx, range),
    balanceSheetReport(ctx, asOf),
    statementOfCashFlows(ctx, { from: periodStart, to: periodEnd } as ReportParams),
    canAr ? agingSummary(ctx, agingAsOf, 'ar') : Promise.resolve(null),
    canAp ? agingSummary(ctx, agingAsOf, 'ap') : Promise.resolve(null),
    canCloseChecklist ? getMonthEndChecklist(ctx, periodEnd).catch(() => null) : Promise.resolve(null),
  ]);

  // Compute Executive Summary figures directly from the generated reports so every KPI ties 100%.
  const income = Money.of(rowMoney(plReport, 'pl:income:total')).plus(
    Money.of(rowMoney(plReport, 'pl:other_income:total')),
  );
  const expenses = Money.of(rowMoney(plReport, 'pl:cogs:total'))
    .plus(Money.of(rowMoney(plReport, 'pl:expense:total')))
    .plus(Money.of(rowMoney(plReport, 'pl:other_expense:total')));
  const netIncome = rowMoney(plReport, 'pl:net');
  const cashOnHand = await cashOnHandAsOf(ctx, periodEnd, bsReport);
  const arTotal = arReport ? rowMoney(arReport, 'ag:grand') : null;
  const apTotal = apReport ? rowMoney(apReport, 'ag:grand') : null;

  const closingStatus: 'closed' | 'open' =
    closing.closingDate && closing.closingDate >= periodEnd ? 'closed' : 'open';

  const summary: ExecutivePackSummary = {
    companyName: company.name,
    periodStart,
    periodEnd,
    periodLabel: monthTitle(periodEnd),
    basis,
    closingStatus,
    closingDate: closing.closingDate,
    revenue: toAmountString(income),
    expenses: toAmountString(expenses),
    netIncome,
    cashOnHand,
    accountsReceivable: arTotal,
    accountsPayable: apTotal,
    closeProgress: checklist ? checklist.progress : null,
  };

  // Build individual report PDFs using Ironbooks' standard branded tabular renderer.
  const sections: string[] = ['Cover Page', 'Executive Summary'];
  const toc: Array<{ title: string; detail: string }> = [
    { title: 'Executive Summary Highlights', detail: `Key KPIs & close status for ${summary.periodLabel}` },
  ];
  const subDocs: Uint8Array[] = [];

  const appendStdReport = async (rep: StdReport) => {
    sections.push(rep.title);
    toc.push({ title: rep.title, detail: rep.subtitle ?? `Through ${prettyDay(periodEnd)}` });
    const t = stdToPdfRows(rep);
    subDocs.push(
      await buildReportPdf({
        title: rep.title,
        company: company.name,
        brand,
        subtitle: rep.subtitle,
        columns: t.columns,
        rows: t.rows,
        notes: rep.notes,
        landscape: t.columns.length > 4,
      }),
    );
  };

  await appendStdReport(plReport);
  await appendStdReport(bsReport);
  await appendStdReport(cfReport);
  if (arReport) await appendStdReport(arReport);
  if (apReport) await appendStdReport(apReport);

  if (input.includeReconciliations !== false) {
    const reconTitle = 'Reconciliation Summary';
    sections.push(reconTitle);
    toc.push({
      title: reconTitle,
      detail: `Bank & credit card statements ending ${prettyDay(periodStart)} - ${prettyDay(periodEnd)}`,
    });
    const reconRows: PdfCell[][] = canRecon
      ? await reconciliationSummaryRows(ctx, periodStart, periodEnd)
      : [[RECON_NO_ACCESS, '', '', '', '', '', '', '']];
    subDocs.push(
      await buildReportPdf({
        title: reconTitle,
        company: company.name,
        brand,
        subtitle: `Bank and credit card statements ending ${prettyDay(periodStart)} - ${prettyDay(periodEnd)}`,
        columns: [
          { header: 'Account' },
          { header: 'Statement Date' },
          { header: 'Beginning', numeric: true },
          { header: 'Cleared In', numeric: true },
          { header: 'Cleared Out', numeric: true },
          { header: 'Ending', numeric: true },
          { header: 'Difference', numeric: true },
          { header: 'Status' },
        ],
        rows: reconRows,
        landscape: true,
      }),
    );
  }

  // Assemble unified PDF document
  const pack = await PDFDocument.create();
  const font = await pack.embedFont(StandardFonts.Helvetica);
  const bold = await pack.embedFont(StandardFonts.HelveticaBold);
  const accent = hexToRgb(brand.color) ?? NAVY;
  const logo = await embedBrandLogo(pack, brand);

  pack.setTitle(`${company.name} - Executive Month-End Pack - ${periodEnd}`);
  pack.setSubject(sections.join('; '));
  pack.setKeywords(sections);
  pack.setProducer('Ironbooks');
  pack.setCreator('Ironbooks Executive Month-End Pack');

  drawCoverPage(pack, font, bold, logo, accent, summary, brand, toc);
  drawExecutiveSummaryPage(
    pack,
    font,
    bold,
    accent,
    summary,
    (checklist?.steps ?? []).map((s) => ({ title: s.title, status: s.status, summary: s.summary })),
  );

  // Stamp SANDBOX on the Cover + Executive Summary BEFORE copying subDocs (buildReportPdf already
  // stamps every sub-document page once, so this avoids double-stamping pages 3..N).
  await stampSandbox(pack);

  for (const bytes of subDocs) {
    const doc = await PDFDocument.load(bytes);
    const copied = await pack.copyPages(doc, doc.getPageIndices());
    for (const p of copied) pack.addPage(p);
  }

  // Unified consistent footer pass across EVERY page ("Company Name · Executive Month-End Pack" + "Page X of Y").
  const pages = pack.getPages();
  const totalPages = pages.length;
  const footerLeft = pdfSafeText(`${company.name}  ·  Executive Month-End Pack (${summary.periodLabel})`, font);

  pages.forEach((p, idx) => {
    const { width } = p.getSize();
    // Cleanly mask any sub-document per-report footer so numbering is 100% unified across the pack.
    p.drawRectangle({ x: 0, y: 0, width, height: 32, color: WHITE });
    p.drawLine({
      start: { x: 40, y: 31 },
      end: { x: width - 40, y: 31 },
      thickness: 0.5,
      color: BORDER,
    });
    const pageLabel = `Page ${idx + 1} of ${totalPages}`;
    const rightWidth = font.widthOfTextAtSize(pageLabel, 8);
    p.drawText(fitText(footerLeft, font, 8, width - 80 - rightWidth - 16), {
      x: 40,
      y: 16,
      size: 8,
      font,
      color: SLATE,
    });
    p.drawText(pageLabel, {
      x: width - 40 - rightWidth,
      y: 16,
      size: 8,
      font,
      color: SLATE,
    });
  });

  const bytes = await pack.save();
  return {
    bytes,
    filename: `executive-month-end-pack-${periodEnd}.pdf`,
    pageCount: totalPages,
    sections,
    summary,
  };
}

/**
 * Generate and email the Executive Month-End PDF Pack via Ironbooks' configured email service.
 */
export async function emailExecutiveMonthEndPack(
  ctx: ServiceContext,
  input: ExecutiveMonthEndPackInput & { emailTo: string },
): Promise<{
  emailed: true;
  to: string;
  from: string;
  filename: string;
  pageCount: number;
  sections: string[];
  summary: ExecutivePackSummary;
}> {
  const pack = await buildExecutiveMonthEndPack(ctx, input);
  const subject =
    input.emailSubject?.trim() ||
    `${pack.summary.companyName} — Executive Month-End Financial Pack (${pack.summary.periodLabel})`;
  const defaultBody = [
    `Attached is the Executive Month-End Financial Pack for ${pack.summary.companyName} (${pack.summary.periodLabel}, period ending ${prettyDay(pack.summary.periodEnd)}).`,
    '',
    'Key Highlights:',
    `  • Revenue: ${moneyStr(pack.summary.revenue)}`,
    `  • Expenses: ${moneyStr(pack.summary.expenses)}`,
    `  • Net Income: ${moneyStr(pack.summary.netIncome)}`,
    `  • Cash on Hand: ${moneyStr(pack.summary.cashOnHand)}`,
    ...(pack.summary.accountsReceivable !== null
      ? [`  • Accounts Receivable: ${moneyStr(pack.summary.accountsReceivable)}`]
      : []),
    ...(pack.summary.accountsPayable !== null
      ? [`  • Accounts Payable: ${moneyStr(pack.summary.accountsPayable)}`]
      : []),
    `  • Status: ${pack.summary.closingStatus === 'closed' ? `Books closed through ${prettyDay(pack.summary.closingDate ?? pack.summary.periodEnd)}` : 'Draft (books open)'}`,
  ].join('\n');

  const sent = await sendMail(
    {
      to: input.emailTo.trim(),
      subject,
      text: input.emailMessage?.trim() ? `${input.emailMessage.trim()}\n\n${defaultBody}` : defaultBody,
      attachments: [
        {
          filename: pack.filename,
          content: Buffer.from(pack.bytes),
          contentType: 'application/pdf',
        },
      ],
    },
    ctx,
  );

  return {
    emailed: true,
    to: sent.to,
    from: sent.from,
    filename: pack.filename,
    pageCount: pack.pageCount,
    sections: pack.sections,
    summary: pack.summary,
  };
}
