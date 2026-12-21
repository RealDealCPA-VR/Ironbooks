/**
 * Report files made from the table a report window shows (app/reports/_components/ReportToolbar.tsx):
 * the Excel and PDF buttons download one (POST /api/export/reports) and the Email button sends one
 * through the company's mail server (POST /api/export/reports/email, lib/services/email.ts
 * sendMail), the way a scheduled report is sent.
 *
 * Who may: the Print right of the report the table came from. The request names it (`report`): a
 * key of the report catalog (lib/reports/catalog.ts; the standard report viewer sends it) or the
 * path of the page the report is on (/reports/ar-aging, /transaction-log). Every export used to need
 * the Print right of Company & Financial reports, so an A/R Clerk could view and print A/R Aging but
 * got "not allowed" on Excel and PDF (gap audit F31-03).
 *
 * The rows are the caller's own: each report's data route checked View when they were read, so
 * naming another report shows nothing the caller could not already see; it only decides whose Print
 * right is asked for. A request that names no report (an older screen, the agents' export_report
 * tool) needs the Print right of Company & Financial reports, as before, and that right still saves
 * any report (the old rule), so naming the report only ever lets more people in. The rule itself is
 * lib/reports/exportRight.ts, which the report toolbar also uses to grey out what the role cannot do.
 */
import type { z } from 'zod';
import type { ServiceContext } from './_base';
import { ServiceError } from './_base';
import { permissionDenied } from './access';
import { getCompany } from './company';
import { loadBrand } from './branding';
import { emailNotReadyError, isConfigured, sendMail } from './email';
import { recipientProblem } from './emailSettings';
import { assertNotSandbox } from './sandboxState';
import { activityDef } from '@/lib/permissions/activities';
import { exportNeeds, mayExportReport } from '@/lib/reports/exportRight';
import { buildXlsx, type XlsxCell } from '@/lib/export/xlsx';
import { buildReportPdf } from '@/lib/export/reportPdf';
import type { emailReportSchema, exportReportSchema } from '@/lib/validation/reports';

export { exportNeeds };

export type ReportExportInput = z.infer<typeof exportReportSchema>;
export type ReportEmailInput = z.infer<typeof emailReportSchema>;

/** Most people one report email goes to (as many as a scheduled report's list). */
export const MAX_REPORT_EMAIL_RECIPIENTS = 20;

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Refuse (FORBIDDEN) a caller without the Print right of the named report. The old rule still lets
 * a caller in: Company & Financial reports' Print right saves any report on screen, so no role loses
 * an export it had (View Only saves Time by Job and Sales Tax Liability, Full Access saves Closing
 * Date Exceptions: those reports have no Print right of their own that these roles hold).
 * Trusted contexts pass.
 */
export function requireReportExportAccess(ctx: Pick<ServiceContext, 'access'>, report: string | null | undefined): void {
  if (!ctx.access) return;
  if (mayExportReport(ctx.access, report)) return;
  const need = exportNeeds(report);
  if ('activities' in need) {
    const k = need.activities[0];
    throw permissionDenied(activityDef(k)!.area, 'print', k);
  }
  throw permissionDenied(need.areas[0], 'print');
}

/** A file name without path separators or control characters, with its extension. */
export function reportFileName(name: string, ext: string): string {
  const base = name.replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, '-').trim() || 'report';
  return base.endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

export interface ReportFile {
  bytes: Uint8Array;
  contentType: string;
  ext: 'xlsx' | 'pdf';
}

/** The Excel workbook or PDF of the table (the PDF with the company's name and branding). */
export async function renderReportFile(ctx: ServiceContext, body: ReportExportInput): Promise<ReportFile> {
  if (body.format === 'xlsx') {
    const buffer = buildXlsx({
      sheetName: body.title,
      title: body.title,
      subtitle: body.subtitle,
      columns: body.columns,
      rows: body.rows as XlsxCell[][],
      totals: body.totals as XlsxCell[][] | undefined,
      notes: body.notes,
    });
    return { bytes: new Uint8Array(buffer), contentType: XLSX_TYPE, ext: 'xlsx' };
  }
  const [company, brand] = await Promise.all([getCompany(ctx), loadBrand(ctx)]);
  const bytes = await buildReportPdf({
    brand,
    title: body.title,
    company: company?.name ?? undefined,
    subtitle: body.subtitle,
    columns: body.columns,
    rows: body.rows,
    totals: body.totals,
    notes: body.notes,
    // Wide tables flip to landscape automatically unless the caller decides.
    landscape: body.landscape ?? body.columns.length > 6,
  });
  return { bytes, contentType: 'application/pdf', ext: 'pdf' };
}

/** The recipients typed (commas or semicolons between them), checked, or a VALIDATION error. */
function recipientsOf(ctx: ServiceContext, to: string): string[] {
  const text = to.trim();
  if (!text) throw new ServiceError('VALIDATION', 'Type the email address to send the report to.');
  const problem = recipientProblem(ctx, text, 'list');
  if (problem) throw new ServiceError('VALIDATION', problem);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[,;]/)) {
    const a = raw.trim();
    if (!a || seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    out.push(a);
  }
  if (out.length > MAX_REPORT_EMAIL_RECIPIENTS) {
    throw new ServiceError('VALIDATION', `A report can be emailed to at most ${MAX_REPORT_EMAIL_RECIPIENTS} people at once.`);
  }
  return out;
}

/**
 * Email the table as an Excel or PDF attachment through the company's mail server (the Email
 * button of the report toolbar). Needs the report's Print right, as a download does; refused in a
 * practice copy and when no mail server is set up (with the "Set up email" fix), before the file is
 * made. Answers who it went to, from whom, and the attachment's name.
 */
export async function emailReportFile(
  ctx: ServiceContext,
  input: ReportEmailInput,
): Promise<{ to: string; from: string; filename: string }> {
  requireReportExportAccess(ctx, input.report);
  const recipients = recipientsOf(ctx, input.to);
  assertNotSandbox('Email');
  // Not set up, or set up with a password typed on another computer: each says so (F55-05).
  if (!(await isConfigured(ctx))) throw await emailNotReadyError(ctx);

  const file = await renderReportFile(ctx, input);
  const filename = reportFileName(input.filename, file.ext);
  const company = await getCompany(ctx);
  const companyName = company?.name?.trim() ?? '';
  const title = input.title.trim();
  // One line: a line break typed into the subject is not a second mail header.
  const subject = (input.subject ?? '').replace(/[\r\n]+/g, ' ').trim() || (companyName ? `${title} from ${companyName}` : title);
  const what = input.subtitle?.trim() ? `${title} (${input.subtitle.trim()})` : title;
  const text =
    (input.message ?? '').trim() ||
    `Hello,\n\nAttached: ${what}, as ${file.ext === 'pdf' ? 'a PDF file' : 'an Excel workbook'}.${companyName ? `\n\n${companyName}` : ''}`;

  const sent = await sendMail(
    {
      to: recipients.join(', '),
      subject,
      text,
      attachments: [{ filename, content: Buffer.from(file.bytes), contentType: file.contentType }],
    },
    ctx,
  );
  return { to: sent.to, from: sent.from, filename };
}
