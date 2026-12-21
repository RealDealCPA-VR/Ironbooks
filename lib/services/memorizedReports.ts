/**
 * Memorized (saved) reports — store a report type + its settings / filters so users can re-run a
 * customized report later (QuickBooks "Memorized Reports"), organised in Memorized Report Groups,
 * run a whole group at once ("Process Multiple Reports") and run on a schedule (exports saved to
 * a local folder; the desktop shell's timer calls runDueSchedules), optionally emailed to the
 * schedule's recipients (QB "Send report as e-mail") through lib/services/email.ts.
 *
 * A scheduled run's files and emails go through the effects outbox (lib/effects.ts): saved and
 * sent at once for the timer and for a person, only recorded in an agent's preview, and done once
 * the work is saved in an agent's real run. A schedule an agent set up or changed (or whose report
 * an agent changed) does not run until a person has saved its recipients again (runDueSchedules).
 *
 * Config shape for standard reports: { params: { from, to, accountId, … }, display: { … } }.
 * Report builder ("custom") reports keep their own config shape.
 */
import path from 'node:path';
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { auditLogs, memorizedReportGroups, memorizedReports, reportSchedules } from '@/lib/db/schema';
import { resolveDataDir } from '@/lib/db';
import { effects, type EffectStatus } from '@/lib/effects';
import { buildXlsx, buildXlsxWorkbook } from '@/lib/export/xlsx';
import { localDateISO } from '@/lib/dates';
import { collapseReportRows, collapsibleRowIds, reportToCsv, reportToTable, type StdReport } from '@/lib/reports/types';
import { exportNotes } from '@/lib/reports/exportNotes';
import { type ServiceContext, ServiceError, notFound, validation, writeAudit, inTransaction } from './_base';
import { runStandardReport, standardReportEntry } from './reportRegistry';
import { runReport, type ReportConfig } from './reportBuilder';
import { requireActivity, requirePermission, resolveAccess } from './access';
import { reportActivity } from '@/lib/reports/catalog';
import { mayCopyReportInBrowser } from '@/lib/reports/exportRight';
import { requireAnyReportAccess } from './reportsAccess';
import { assertNotSandbox } from './sandboxState';
import { internetHeldHere } from '@/lib/net/fileTrust';
import { sendMail } from './email';
import { SEND_JUST_THE_ADDRESSES, isEmailAddress, isPlainAddress, senderMergeFields } from './emailSettings';
import { getCompany, getPreferences } from './company';
import { fillMergeFields } from '@/lib/preferences';
import { can, canActivity, type Area, type EffectiveAccess } from '@/lib/permissions/model';

/**
 * Permission area a memorized report's data belongs to. Report builder ("custom") reports read
 * general-ledger lines, so they need the financial reports area. Unknown types → undefined.
 */
function areaForReportType(reportType: string): Area | undefined {
  if (reportType === 'custom') return 'reports_financial';
  return standardReportEntry(reportType)?.area;
}

/** The caller must be able to view the report's area (and so run it) to save or change it. */
function requireReportTypeAccess(ctx: ServiceContext, reportType: string): void {
  const area = areaForReportType(reportType);
  if (!area) throw validation(`Unknown report type "${reportType}".`);
  requireReportView(ctx, reportType, area);
}

/** View of the report's own activity (prefsperms), or of Custom Reports for the report builder. */
function requireReportView(ctx: ServiceContext, reportType: string, area: Area): void {
  const entry = standardReportEntry(reportType);
  if (entry) requireActivity(ctx, reportActivity(entry), 'view');
  else if (reportType === 'custom') requireActivity(ctx, 'reports_financial.custom', 'view');
  else requirePermission(ctx, area, 'view');
}

/**
 * Gate for changing or removing an existing row. Rows saved before report types were validated
 * may carry a type no longer in the catalog; they can't be run (NOT_FOUND), so they expose no data,
 * and anyone with report access may rename, move or delete them instead of being stuck forever.
 */
function requireExistingRowAccess(ctx: ServiceContext, reportType: string): void {
  const area = typeof reportType === 'string' ? areaForReportType(reportType) : undefined;
  if (!area) {
    requireAnyReportAccess(ctx);
    return;
  }
  requireReportView(ctx, reportType, area);
}

// ---------------------------------------------------------------------------
// Memorized reports
// ---------------------------------------------------------------------------

export async function listMemorizedReports(ctx: ServiceContext) {
  requireAnyReportAccess(ctx);
  return ctx.db
    .select()
    .from(memorizedReports)
    .where(eq(memorizedReports.companyId, ctx.companyId))
    .orderBy(asc(memorizedReports.name));
}

async function assertGroup(ctx: ServiceContext, groupId: string | null | undefined) {
  if (!groupId) return;
  const [g] = await ctx.db
    .select({ id: memorizedReportGroups.id })
    .from(memorizedReportGroups)
    .where(and(eq(memorizedReportGroups.id, groupId), eq(memorizedReportGroups.companyId, ctx.companyId)));
  if (!g) throw notFound('Report group');
}

export async function saveMemorizedReport(
  ctx: ServiceContext,
  input: { name: string; reportType: string; config: Record<string, unknown>; groupId?: string | null },
) {
  requireAnyReportAccess(ctx);
  if (!input.name?.trim()) throw validation('Report name is required.');
  if (typeof input.reportType !== 'string' || !input.reportType.trim()) throw validation('Report type is required.');
  requireReportTypeAccess(ctx, input.reportType);
  await assertGroup(ctx, input.groupId);
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(memorizedReports)
      .values({
        companyId: tx.companyId,
        name: input.name.trim(),
        reportType: input.reportType,
        config: input.config ?? {},
        groupId: input.groupId ?? null,
      })
      .returning();
    await writeAudit(tx, {
      action: 'create',
      entityType: 'memorized_report',
      entityId: row.id,
      newValues: { name: row.name, reportType: row.reportType, groupId: row.groupId },
    });
    return row;
  });
}

async function getMemorized(ctx: ServiceContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(memorizedReports)
    .where(and(eq(memorizedReports.id, id), eq(memorizedReports.companyId, ctx.companyId)));
  if (!row) throw notFound('Memorized report');
  return row;
}

/** Rename, move to another group, or replace the saved settings ("Memorize → Replace"). */
export async function updateMemorizedReport(
  ctx: ServiceContext,
  id: string,
  patch: { name?: string; config?: Record<string, unknown>; groupId?: string | null },
) {
  requireAnyReportAccess(ctx);
  const before = await getMemorized(ctx, id);
  // Only someone who may run this report can rename, move or re-point it.
  requireExistingRowAccess(ctx, before.reportType);
  if (patch.name !== undefined && !patch.name.trim()) throw validation('Report name is required.');
  if (patch.groupId !== undefined) await assertGroup(ctx, patch.groupId);
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .update(memorizedReports)
      .set({
        name: patch.name !== undefined ? patch.name.trim() : before.name,
        config: patch.config ?? before.config,
        groupId: patch.groupId !== undefined ? patch.groupId : before.groupId,
        updatedAt: new Date(),
      })
      .where(eq(memorizedReports.id, id))
      .returning();
    await writeAudit(tx, {
      action: 'update',
      entityType: 'memorized_report',
      entityId: id,
      oldValues: { name: before.name, groupId: before.groupId, config: before.config },
      newValues: { name: row.name, groupId: row.groupId, config: row.config },
    });
    return row;
  });
}

export async function deleteMemorizedReport(ctx: ServiceContext, id: string) {
  requireAnyReportAccess(ctx);
  const row = await getMemorized(ctx, id);
  requireExistingRowAccess(ctx, row.reportType);
  return inTransaction(ctx, async (tx) => {
    // Schedules that run this report go with it.
    await tx.db.delete(reportSchedules).where(and(eq(reportSchedules.companyId, tx.companyId), eq(reportSchedules.memorizedReportId, id)));
    await tx.db.delete(memorizedReports).where(eq(memorizedReports.id, id));
    await writeAudit(tx, {
      action: 'delete',
      entityType: 'memorized_report',
      entityId: id,
      oldValues: { name: row.name, reportType: row.reportType },
    });
    return { deleted: true };
  });
}

/** Turn a report-builder result into the standard report shape (for groups / schedules). */
async function runCustomReport(ctx: ServiceContext, name: string, config: Record<string, unknown>): Promise<StdReport> {
  // Report builder output is general-ledger data: the Custom Reports activity, as for the builder.
  requireActivity(ctx, 'reports_financial.custom', 'view');
  const res = await runReport(ctx, config as unknown as ReportConfig);
  return {
    key: 'custom',
    title: name,
    subtitle: [config.from, config.to].filter(Boolean).join(' – ') || 'All dates',
    columns: [
      { key: 'label', header: 'Group' },
      { key: 'debit', header: 'Debit', type: 'money' },
      { key: 'credit', header: 'Credit', type: 'money' },
      { key: 'net', header: 'Net', type: 'money' },
    ],
    rows: [
      ...res.rows.map((r) => ({ id: r.key, depth: 0, kind: 'data' as const, cells: { label: r.label, debit: r.debit, credit: r.credit, net: r.net } })),
      { id: 'total', depth: 0, kind: 'grand' as const, cells: { label: 'TOTAL', ...res.totals } },
    ],
  };
}

/** Run one memorized report with its saved settings (permission-checked per report area). */
export async function runMemorizedReport(ctx: ServiceContext, id: string): Promise<StdReport> {
  requireAnyReportAccess(ctx);
  const row = await getMemorized(ctx, id);
  return runMemorizedRow(ctx, row);
}

async function runMemorizedRow(
  ctx: ServiceContext,
  row: { name: string; reportType: string; config: Record<string, unknown> },
  opts: { now?: Date } = {},
): Promise<StdReport> {
  if (row.reportType === 'custom') return runCustomReport(ctx, row.name, row.config ?? {});
  const cfg = row.config ?? {};
  const params = (cfg.params && typeof cfg.params === 'object' ? cfg.params : cfg) as Record<string, unknown>;
  const report = await runStandardReport(ctx, row.reportType, params, { now: opts.now });
  const display = (cfg.display ?? {}) as { title?: unknown; subtitle?: unknown; hiddenColumns?: unknown; collapsed?: unknown };
  // The columns hidden when it was memorized stay hidden in a scheduled / batch export (the
  // first, label column always shows).
  const hidden = new Set(Array.isArray(display.hiddenColumns) ? display.hiddenColumns.filter((x): x is string => typeof x === 'string') : []);
  const columns = hidden.size ? report.columns.filter((c, i) => i === 0 || !hidden.has(c.key)) : report.columns;
  // Memorized with its rows collapsed: the files are collapsed too, as the report opens on screen
  // (StdReportView collapses every heading then). Its number format is the screen's and the PDF's:
  // the CSV and Excel files a schedule or batch makes keep plain amounts a spreadsheet can add up.
  const shaped = display.collapsed === true ? collapseReportRows(report, collapsibleRowIds(report)) : report;
  // A report memorized before its display options were checked (lib/validation/reports.ts
  // reportDisplaySchema) may hold a title that is not text: it is left out, not a failed run.
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  return { ...shaped, columns, title: text(display.title) || row.name || report.title, subtitle: text(display.subtitle) || report.subtitle };
}

// ---------------------------------------------------------------------------
// Memorized report groups + Process Multiple Reports
// ---------------------------------------------------------------------------

export async function listMemorizedGroups(ctx: ServiceContext) {
  requireAnyReportAccess(ctx);
  return ctx.db
    .select()
    .from(memorizedReportGroups)
    .where(eq(memorizedReportGroups.companyId, ctx.companyId))
    .orderBy(asc(memorizedReportGroups.name));
}

export async function createMemorizedGroup(ctx: ServiceContext, input: { name: string }) {
  requireAnyReportAccess(ctx);
  if (!input.name?.trim()) throw validation('Group name is required.');
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(memorizedReportGroups)
      .values({ companyId: tx.companyId, name: input.name.trim() })
      .returning();
    await writeAudit(tx, { action: 'create', entityType: 'memorized_report_group', entityId: row.id, newValues: { name: row.name } });
    return row;
  });
}

async function getGroup(ctx: ServiceContext, id: string) {
  const [g] = await ctx.db
    .select()
    .from(memorizedReportGroups)
    .where(and(eq(memorizedReportGroups.id, id), eq(memorizedReportGroups.companyId, ctx.companyId)));
  if (!g) throw notFound('Report group');
  return g;
}

/** Report types a schedule would run: its one memorized report, or every report in its group. */
async function scheduleReportTypes(
  ctx: ServiceContext,
  target: { memorizedReportId?: string | null; groupId?: string | null },
): Promise<string[]> {
  if (target.memorizedReportId) {
    const [row] = await ctx.db
      .select({ reportType: memorizedReports.reportType })
      .from(memorizedReports)
      .where(and(eq(memorizedReports.id, target.memorizedReportId), eq(memorizedReports.companyId, ctx.companyId)));
    return row ? [row.reportType] : [];
  }
  if (target.groupId) {
    const rows = await ctx.db
      .select({ reportType: memorizedReports.reportType })
      .from(memorizedReports)
      .where(and(eq(memorizedReports.companyId, ctx.companyId), eq(memorizedReports.groupId, target.groupId)));
    return rows.map((r) => r.reportType);
  }
  return [];
}

/**
 * True when `access` may view every report a schedule runs. Report types no longer in the catalog
 * can't run (and expose no data), so they don't block. Undefined access = trusted context.
 */
function canRunReportTypes(access: EffectiveAccess | undefined, types: string[]): boolean {
  if (!access) return true;
  return types.every((t) => {
    const area = typeof t === 'string' ? areaForReportType(t) : undefined;
    if (!area) return true;
    // prefsperms: the report's own activity, as runStandardReport checks it.
    const entry = standardReportEntry(t);
    if (entry) return canActivity(access, reportActivity(entry), 'view');
    if (t === 'custom') return canActivity(access, 'reports_financial.custom', 'view');
    return can(access, area, 'view'); // an area with no catalog entry: the whole area (fail closed)
  });
}

/**
 * May `access` take this report out of the app the way a schedule does? A schedule's files and
 * emails are copies of the report, so they need the report's Print right (gap audit F31-04: unticking
 * it in the role editor left Scheduled Reports copying the report every day). Only a Print box the
 * role editor shows for the report takes it away (mayCopyReportInBrowser, lib/reports/exportRight.ts):
 * a report whose activity has none (Sales Tax Reports, Time) keeps its schedules for whoever views it,
 * as before, in every format, so no built-in role loses one. A Report Builder report is named by its
 * page. Report types no longer in the catalog can't run (and expose no data), so they don't block.
 * Undefined access = trusted context.
 */
function mayCopyScheduledReport(access: EffectiveAccess | undefined, reportType: string): boolean {
  if (!access) return true;
  if (typeof reportType !== 'string' || !areaForReportType(reportType)) return true;
  return mayCopyReportInBrowser(access, reportType === 'custom' ? '/reports/builder' : reportType);
}

/** Why a scheduled report the role may view is not saved or sent: it may not print or export it. */
export const SCHEDULE_NO_PRINT_MESSAGE = 'Your role cannot print or export this report. It stays due and will run for someone who can.';
/** The same for the timer's run, which runs with the access of the person who set the schedule up. */
export const SCHEDULE_CREATOR_NO_PRINT_MESSAGE = 'The person who set up this schedule cannot print or export this report.';

/**
 * Setting a schedule up, or adding its recipients, needs the Print right of every report it runs
 * (mayCopyScheduledReport), as the run will: otherwise it is refused at once rather than saved to
 * fail or wait on every run.
 */
async function requireScheduleCopyRight(
  ctx: ServiceContext,
  target: { memorizedReportId?: string | null; groupId?: string | null },
): Promise<void> {
  if (!ctx.access) return;
  const where = target.memorizedReportId
    ? eq(memorizedReports.id, target.memorizedReportId)
    : target.groupId
      ? eq(memorizedReports.groupId, target.groupId)
      : null;
  if (!where) return;
  const rows = await ctx.db
    .select({ name: memorizedReports.name, reportType: memorizedReports.reportType })
    .from(memorizedReports)
    .where(and(eq(memorizedReports.companyId, ctx.companyId), where))
    .orderBy(asc(memorizedReports.name));
  const refused = rows.filter((r) => !mayCopyScheduledReport(ctx.access, r.reportType));
  if (refused.length) {
    throw new ServiceError(
      'FORBIDDEN',
      `Your role cannot print or export ${refused.map((r) => `"${r.name}"`).join(', ')}, so a schedule cannot save or send ${refused.length === 1 ? 'it' : 'them'}. Ask your administrator for access.`,
    );
  }
}

export async function renameMemorizedGroup(ctx: ServiceContext, id: string, input: { name: string }) {
  requireAnyReportAccess(ctx);
  const g = await getGroup(ctx, id);
  if (!input.name?.trim()) throw validation('Group name is required.');
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .update(memorizedReportGroups)
      .set({ name: input.name.trim() })
      .where(eq(memorizedReportGroups.id, id))
      .returning();
    await writeAudit(tx, { action: 'update', entityType: 'memorized_report_group', entityId: id, oldValues: { name: g.name }, newValues: { name: row.name } });
    return row;
  });
}

/**
 * Delete a group; its reports are kept (moved to "no group"), its schedules are removed. Removing
 * schedules needs the right that deleting a schedule itself needs (Scheduled Reports: delete),
 * so a group with schedules can't be used to take them away without it.
 */
export async function deleteMemorizedGroup(ctx: ServiceContext, id: string) {
  requireAnyReportAccess(ctx);
  const g = await getGroup(ctx, id);
  return inTransaction(ctx, async (tx) => {
    // Checked in the transaction that deletes them, so a schedule added meanwhile counts too.
    const [scheduled] = await tx.db
      .select({ id: reportSchedules.id })
      .from(reportSchedules)
      .where(and(eq(reportSchedules.companyId, tx.companyId), eq(reportSchedules.groupId, id)))
      .limit(1);
    if (scheduled) requireActivity(ctx, 'file_utilities.schedules', 'delete');
    await tx.db.update(memorizedReports).set({ groupId: null }).where(and(eq(memorizedReports.companyId, tx.companyId), eq(memorizedReports.groupId, id)));
    await tx.db.delete(reportSchedules).where(and(eq(reportSchedules.companyId, tx.companyId), eq(reportSchedules.groupId, id)));
    await tx.db.delete(memorizedReportGroups).where(eq(memorizedReportGroups.id, id));
    await writeAudit(tx, { action: 'delete', entityType: 'memorized_report_group', entityId: id, oldValues: { name: g.name } });
    return { deleted: true };
  });
}

export interface ProcessedReport {
  id: string;
  name: string;
  report?: StdReport;
  error?: string;
}

/**
 * Process Multiple Reports: run every report in a group (or the given ids). A report the caller
 * may not run, or that fails, is reported with its error instead of aborting the batch.
 */
export async function processMultipleReports(
  ctx: ServiceContext,
  input: { groupId?: string; ids?: string[] },
  opts: { now?: Date } = {},
): Promise<ProcessedReport[]> {
  requireAnyReportAccess(ctx);
  let rows;
  if (input.groupId) {
    await getGroup(ctx, input.groupId);
    rows = await ctx.db
      .select()
      .from(memorizedReports)
      .where(and(eq(memorizedReports.companyId, ctx.companyId), eq(memorizedReports.groupId, input.groupId)))
      .orderBy(asc(memorizedReports.name));
  } else if (input.ids?.length) {
    rows = await ctx.db
      .select()
      .from(memorizedReports)
      .where(and(eq(memorizedReports.companyId, ctx.companyId), inArray(memorizedReports.id, input.ids)))
      .orderBy(asc(memorizedReports.name));
  } else {
    throw validation('Choose a report group or at least one memorized report.');
  }
  const out: ProcessedReport[] = [];
  for (const r of rows) {
    try {
      out.push({ id: r.id, name: r.name, report: await runMemorizedRow(ctx, r, opts) });
    } catch (err) {
      out.push({ id: r.id, name: r.name, error: err instanceof Error ? err.message : 'Report failed.' });
    }
  }
  return out;
}

/** One workbook, one sheet per report (Process Multiple Reports → Export all). */
export function reportsToWorkbook(reports: StdReport[]): Buffer {
  const used = new Set<string>();
  return buildXlsxWorkbook(
    reports.map((r) => {
      const t = reportToTable(r);
      let sheet = r.title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 28) || 'Report';
      let n = 2;
      while (used.has(sheet.toLowerCase())) sheet = `${sheet.slice(0, 25)} ${n++}`;
      used.add(sheet.toLowerCase());
      // With its notes ("Only the first 50,000 lines were included"), as the screen shows them.
      return { sheetName: sheet, title: r.title, subtitle: r.subtitle, columns: t.columns, rows: t.rows, notes: exportNotes(r.notes) };
    }),
  );
}

// ---------------------------------------------------------------------------
// Scheduled reports
// ---------------------------------------------------------------------------

export type ScheduleFrequency = 'daily' | 'weekly' | 'monthly';

/**
 * Next run after `from`. Monthly schedules keep their anchor day (the start date's day of month):
 * one started Jan 31 runs Feb 28, then Mar 31 — the clamped day never becomes the new anchor.
 */
export function nextRunAfter(from: Date, frequency: ScheduleFrequency, anchorDay?: number | null): Date {
  // Calendar arithmetic on this computer's LOCAL calendar (the desktop timer's clock): a run stays
  // at the same local time of day across daylight-saving changes and on its local calendar day,
  // which is the day its relative dates ("Last month") are resolved on.
  const d = new Date(from);
  if (frequency === 'daily') d.setDate(d.getDate() + 1);
  else if (frequency === 'weekly') d.setDate(d.getDate() + 7);
  else {
    const day = anchorDay && anchorDay >= 1 && anchorDay <= 31 ? anchorDay : d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + 1);
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, last));
  }
  return d;
}

/**
 * Root folder for scheduled exports: BKA_REPORT_EXPORT_DIR when the desktop shell sets one,
 * else "Report Exports/<company file>" next to the company's data folder. Never inside the
 * database directory itself.
 */
export function reportExportRoot(): string {
  if (process.env.BKA_REPORT_EXPORT_DIR) return path.resolve(process.env.BKA_REPORT_EXPORT_DIR);
  // A single company file (1.6): the server runs on its private working copy under
  // %LOCALAPPDATA%\Ironbooks\Working\…\data — a cache that is replaced and cleaned up — so the
  // exports go next to the company file itself ("Report Exports/<file name>").
  const companyFile = process.env.BKA_COMPANY_FILE?.trim();
  if (companyFile) {
    const file = path.resolve(companyFile);
    return path.join(path.dirname(file), 'Report Exports', path.basename(file, path.extname(file)));
  }
  const dataDir = resolveDataDir();
  return path.join(path.dirname(dataDir), 'Report Exports', path.basename(dataDir));
}

/** Local midnight of a 'YYYY-MM-DD' calendar day (Invalid Date for anything else). */
function localMidnight(day: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return new Date(NaN);
  const d = new Date(2000, Number(m[2]) - 1, Number(m[3]));
  d.setFullYear(Number(m[1])); // years below 100 are not 19xx
  return d.getDate() === Number(m[3]) && d.getMonth() === Number(m[2]) - 1 ? d : new Date(NaN);
}

/**
 * A name made safe for a file or folder. Invisible formatting characters (a right-to-left mark, a
 * zero-width space) are left out and control characters replaced: the effects outbox refuses a
 * file name holding them, because the name saved would not read as the name shown.
 */
function safeSegment(s: string, fallback: string): string {
  const out = s
    .replace(/\p{Cf}/gu, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g, '-')
    .replace(/\.{2,}/g, '.')
    .trim()
    .slice(0, 80);
  return out && out !== '.' ? out : fallback;
}

/** Most recipients one schedule may email (QB keeps a short To list on a report email). */
export const MAX_SCHEDULE_RECIPIENTS = 20;

/**
 * A schedule's recipients: comma / semicolon / space separated addresses, trimmed, duplicates
 * (any case) dropped, joined with ", ". Empty → null (files only). Anything that is not one email
 * address each (a name, a header injection, a list of 21) is refused, by the app's one address
 * rule (lib/services/emailSettings.ts isEmailAddress: none of the characters the mailer reads as a
 * comment, a quoted name, an address literal, an escape or a group, so "acme.com:x@evil.example"
 * cannot reach another mailbox). With `ctx` of an agent each must be a plain address
 * (isPlainAddress), and the message says to send just the addresses. Recipients saved before keep
 * working: a schedule's saved list is not checked again when it runs.
 */
export function normalizeRecipients(
  input: string | null | undefined,
  ctx?: Pick<ServiceContext, 'agent'>,
): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'string') throw validation('Recipients must be email addresses.');
  if (/[\r\n]/.test(input)) throw validation('Recipients must be email addresses, one after another.');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of input.split(/[,;\s]+/)) {
    const a = raw.trim();
    if (!a) continue;
    if (ctx?.agent && !(a.length <= 254 && isPlainAddress(a))) throw validation(`Recipients: ${SEND_JUST_THE_ADDRESSES}`);
    if (a.length > 254 || !isEmailAddress(a)) throw validation(`"${a.slice(0, 60)}" is not a valid email address.`);
    if (seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    out.push(a);
  }
  if (out.length > MAX_SCHEDULE_RECIPIENTS) throw validation(`A schedule can email at most ${MAX_SCHEDULE_RECIPIENTS} people.`);
  return out.length ? out.join(', ') : null;
}

/**
 * Save one export file through the effects outbox (lib/effects.ts effects.writeFile), which creates
 * the folder and writes so a reader never sees half a file: a temporary file next to it, renamed
 * over the old one, and a failed write leaves the previous export as it was. Saved at once outside
 * an agent's work ('done'); only recorded in an agent's preview ('previewed'); saved after the work
 * is saved in an agent's real run ('queued').
 */
async function saveExport(dir: string, name: string, bytes: string | Uint8Array): Promise<{ file: string; status: EffectStatus }> {
  const out = await effects.writeFile({ dir, name, bytes });
  return { file: out.path, status: out.status };
}

/**
 * Why a schedule an agent set up or changed does not run yet. A schedule runs unattended, unmasked,
 * and emails whoever is on it, with the full access of the person recorded as its creator, not the
 * agent's limits. So what it runs and who it emails must have been looked at by a person since the
 * agent last touched it. The Scheduled Reports page shows both; saving the recipients is the
 * deliberate step that counts (pausing and resuming do not).
 */
export const AGENT_SCHEDULE_HELD_MESSAGE =
  'Waiting for a person: an agent set up or changed this schedule or a report it runs. Under Scheduled Reports, check the report and who it emails, then open its email recipients (the envelope button) and choose Save to let it run. It stays due until then.';

/** The latest time per entity id, from rows of (id, createdAt). */
function latestById(rows: Array<{ id: string; at: Date }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    const t = new Date(r.at).getTime();
    if (!Number.isNaN(t) && t > (out.get(r.id) ?? -Infinity)) out.set(r.id, t);
  }
  return out;
}

/**
 * The schedules among `schedules` that wait for a person: an agent changed them, or what they run,
 * after the last time a person confirmed them. The schedule table records no agent, so the audit
 * trail decides, by time:
 *  - an agent's change: the schedule's 'create' row or one of its edits (updateReportSchedule: rows
 *    carrying `frequency`; the rows a run writes, ran / held, do not), or a 'create' / 'update' row
 *    of its memorized report, its group or any report now in its group, naming an agent. Approved
 *    or not: an approval let the agent make the change, not the schedule run on its own later.
 *  - a person's confirmation: a person (no agent on the row) creating the schedule, or saving its
 *    recipients (updateReportSchedule marks that row `recipientsConfirmed`). Pausing, resuming or
 *    renaming it is not one.
 * A schedule waits when its latest agent change is not older than its latest confirmation. Two at
 * the same moment count as waiting: when unsure, it waits.
 */
async function schedulesWaitingForAPerson(
  ctx: ServiceContext,
  schedules: Array<{ id: string; memorizedReportId: string | null; groupId: string | null }>,
): Promise<Set<string>> {
  const waiting = new Set<string>();
  if (!schedules.length) return waiting;
  const ids = schedules.map((s) => s.id);
  const groupIds = [...new Set(schedules.map((s) => s.groupId).filter((g): g is string => !!g))];
  const grouped = groupIds.length
    ? await ctx.db
        .select({ id: memorizedReports.id, groupId: memorizedReports.groupId })
        .from(memorizedReports)
        .where(and(eq(memorizedReports.companyId, ctx.companyId), inArray(memorizedReports.groupId, groupIds)))
    : [];
  const runs = new Map<string, string[]>();
  for (const s of schedules) {
    const parts: string[] = [];
    if (s.memorizedReportId) parts.push(s.memorizedReportId);
    if (s.groupId) {
      parts.push(s.groupId);
      for (const r of grouped) if (r.groupId === s.groupId) parts.push(r.id);
    }
    runs.set(s.id, parts);
  }
  const contentIds = [...new Set([...runs.values()].flat())];

  // One query after another: this also runs inside a transaction (updateReportSchedule).
  const agentEdits = await ctx.db
    .select({ id: auditLogs.entityId, at: auditLogs.createdAt })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.companyId, ctx.companyId),
        eq(auditLogs.entityType, 'report_schedule'),
        inArray(auditLogs.entityId, ids),
        isNotNull(auditLogs.agentId),
        or(eq(auditLogs.action, 'create'), and(eq(auditLogs.action, 'update'), sql`${auditLogs.newValues} ->> 'frequency' is not null`)),
      ),
    );
  const contentEdits = contentIds.length
    ? await ctx.db
        .select({ id: auditLogs.entityId, at: auditLogs.createdAt })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.companyId, ctx.companyId),
            inArray(auditLogs.entityType, ['memorized_report', 'memorized_report_group']),
            inArray(auditLogs.action, ['create', 'update']),
            inArray(auditLogs.entityId, contentIds),
            isNotNull(auditLogs.agentId),
          ),
        )
    : [];
  const confirmations = await ctx.db
    .select({ id: auditLogs.entityId, at: auditLogs.createdAt })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.companyId, ctx.companyId),
        eq(auditLogs.entityType, 'report_schedule'),
        inArray(auditLogs.entityId, ids),
        isNull(auditLogs.agentId),
        isNotNull(auditLogs.userId),
        or(
          eq(auditLogs.action, 'create'),
          and(eq(auditLogs.action, 'update'), sql`(${auditLogs.newValues} ->> 'recipientsConfirmed') = 'true'`),
        ),
      ),
    );
  const agentAt = latestById(agentEdits);
  const contentAt = latestById(contentEdits);
  const confirmedAt = latestById(confirmations);
  for (const s of schedules) {
    let changed = agentAt.get(s.id) ?? -Infinity;
    for (const part of runs.get(s.id) ?? []) changed = Math.max(changed, contentAt.get(part) ?? -Infinity);
    if (changed === -Infinity) continue;
    if (changed >= (confirmedAt.get(s.id) ?? -Infinity)) waiting.add(s.id);
  }
  return waiting;
}

async function emailScheduledReport(
  ctx: ServiceContext,
  schedule: { name: string; frequency: string; emailTo: string },
  attachments: { filename: string; content: Buffer; contentType: string }[],
  reportNames: string[],
  stamp: string,
): Promise<void> {
  const [company, prefs, sender] = await Promise.all([getCompany(ctx), getPreferences(ctx), senderMergeFields(ctx)]);
  // Its wording is the "Scheduled Report" template of Preferences > Send Forms (the default until
  // the company changes it; lib/preferences.ts DEFAULT_SEND_FORMS.report).
  const tpl = prefs.sendForms.report;
  const merge = {
    'report.name': schedule.name,
    'report.list': reportNames.join(', '),
    'company.name': company?.name ?? '',
    date: stamp,
    'schedule.frequency': schedule.frequency === 'daily' ? 'every day' : schedule.frequency === 'weekly' ? 'every week' : 'every month',
    ...sender,
  };
  await sendMail(
    {
      to: schedule.emailTo,
      subject: fillMergeFields(tpl.subject, merge).trim() || schedule.name,
      text: fillMergeFields(tpl.body, merge),
      attachments,
    },
    ctx,
  );
}

// Scheduled reports are their own File Utilities activity (prefsperms): another File Utilities
// activity (Back Up, Import, ...) gives no right to them.
//
// Each row also says whether it waits for a person now (`waitingForAPerson`: an agent set it up
// or changed it, or what it runs, since a person last confirmed it), decided from the audit trail
// on every listing exactly as runDueSchedules decides it. The stored lastMessage is only what its
// last run said, and stays until the next run; the Scheduled Reports page shows the current reason
// from this (app/reports/schedules/page.tsx).
export async function listReportSchedules(ctx: ServiceContext) {
  requireActivity(ctx, 'file_utilities.schedules', 'view');
  const rows = await ctx.db
    .select()
    .from(reportSchedules)
    .where(eq(reportSchedules.companyId, ctx.companyId))
    .orderBy(asc(reportSchedules.nextRunAt));
  const waiting = await schedulesWaitingForAPerson(ctx, rows);
  return rows.map((r) => ({ ...r, waitingForAPerson: waiting.has(r.id) }));
}

export async function createReportSchedule(
  ctx: ServiceContext,
  input: {
    name: string;
    memorizedReportId?: string | null;
    groupId?: string | null;
    frequency: ScheduleFrequency;
    startDate?: string;
    format?: 'csv' | 'xlsx';
    folder?: string;
    isActive?: boolean;
    /** Also email the export to these addresses (comma / semicolon separated); empty = files only. */
    emailTo?: string | null;
  },
) {
  requireActivity(ctx, 'file_utilities.schedules', 'create');
  const emailTo = normalizeRecipients(input.emailTo, ctx);
  if (!!input.memorizedReportId === !!input.groupId) throw validation('Choose either one memorized report or one report group.');
  if (input.memorizedReportId) {
    // A schedule later runs unattended and writes the report to disk, so the person setting it up
    // must be able to view that report's own area (file_utilities alone is not enough).
    const row = await getMemorized(ctx, input.memorizedReportId);
    requireExistingRowAccess(ctx, row.reportType);
  }
  if (input.groupId) {
    await getGroup(ctx, input.groupId);
    requireAnyReportAccess(ctx);
    for (const t of await scheduleReportTypes(ctx, { groupId: input.groupId })) {
      const area = typeof t === 'string' ? areaForReportType(t) : undefined;
      if (area) requireReportView(ctx, t, area);
    }
  }
  // Its files are copies of the reports: they need each report's Print right, as the run does.
  await requireScheduleCopyRight(ctx, input);
  // The first run is at the start (local midnight) of the start date on this computer's calendar:
  // 06:00 UTC was the previous evening west of UTC, so a schedule set to start on the 1st ran on
  // the last day of the month before and its "Last month" exported the wrong month.
  const start = input.startDate ? localMidnight(input.startDate) : new Date();
  if (Number.isNaN(start.getTime())) throw validation('Invalid start date.');
  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(reportSchedules)
      .values({
        companyId: tx.companyId,
        name: input.name.trim(),
        memorizedReportId: input.memorizedReportId ?? null,
        groupId: input.groupId ?? null,
        frequency: input.frequency,
        nextRunAt: start,
        anchorDay: start.getDate(),
        format: input.format ?? 'csv',
        folder: input.folder?.trim() || null,
        isActive: input.isActive ?? true,
        createdBy: tx.userId,
        emailTo,
      })
      .returning();
    await writeAudit(tx, { action: 'create', entityType: 'report_schedule', entityId: row.id, newValues: { name: row.name, frequency: row.frequency, nextRunAt: row.nextRunAt, emailTo } });
    return row;
  });
}

export async function updateReportSchedule(
  ctx: ServiceContext,
  id: string,
  patch: {
    name?: string;
    frequency?: ScheduleFrequency;
    isActive?: boolean;
    format?: 'csv' | 'xlsx';
    emailTo?: string | null;
    /** Sub-folder of the export folder; '' or null = the default ("Scheduled"). */
    folder?: string | null;
    /** The next run (YYYY-MM-DD, local midnight, as the first run of a new schedule). */
    nextRunDate?: string;
  },
) {
  requireActivity(ctx, 'file_utilities.schedules', 'modify');
  const emailTo = patch.emailTo !== undefined ? normalizeRecipients(patch.emailTo, ctx) : undefined;
  // Gap audit F41-10: an edit can move the next run (the Edit window of Scheduled Reports, through
  // PATCH /api/report-schedules/:id). It starts at local midnight of that day, as a new schedule's
  // first run does (createReportSchedule).
  const nextRunAt = patch.nextRunDate !== undefined ? localMidnight(patch.nextRunDate) : undefined;
  if (nextRunAt && Number.isNaN(nextRunAt.getTime())) throw validation('Invalid next run date.');
  const [before] = await ctx.db.select().from(reportSchedules).where(and(eq(reportSchedules.id, id), eq(reportSchedules.companyId, ctx.companyId)));
  if (!before) throw notFound('Report schedule');
  // The unattended run uses its creator's access and mails the reports to these addresses: only
  // someone who may view every report it runs may add or change recipients (as when creating it).
  if (emailTo && emailTo !== before.emailTo) {
    for (const t of await scheduleReportTypes(ctx, before)) {
      const area = typeof t === 'string' ? areaForReportType(t) : undefined;
      if (area) requireReportView(ctx, t, area);
    }
    // Emailing a report is exporting it: each one's Print right too.
    await requireScheduleCopyRight(ctx, before);
  }
  // Monthly schedules run on an anchor day of month. Keep it when frequency is unchanged (and set);
  // otherwise derive it from the next scheduled run so a switch to monthly doesn't drift. A next
  // run chosen by hand is the new anchor, as a new schedule's start date is.
  const frequency = patch.frequency ?? before.frequency;
  const anchorDay = nextRunAt
    ? nextRunAt.getDate()
    : frequency === before.frequency && before.anchorDay
      ? before.anchorDay
      : new Date(before.nextRunAt).getDate();
  const folder = patch.folder !== undefined ? patch.folder?.trim() || null : before.folder;
  // A person saving the recipients (the page's recipients Save) has looked at who the schedule
  // emails: that confirms it, and lets one an agent set up or changed run (runDueSchedules). Pausing
  // or resuming it does not, and nothing an agent does ever confirms.
  const confirms = !ctx.agent && !!ctx.userId && patch.emailTo !== undefined;
  return inTransaction(ctx, async (tx) => {
    let createdBy = before.createdBy;
    // Checked in the transaction that confirms, so an agent's change made meanwhile counts too.
    if (confirms && (await schedulesWaitingForAPerson(tx, [before])).has(id)) {
      // Letting it run is letting it export every report it runs, unattended: only someone who
      // may view them all may do that, as when adding recipients.
      for (const t of await scheduleReportTypes(tx, before)) {
        const area = typeof t === 'string' ? areaForReportType(t) : undefined;
        if (area) requireReportView(ctx, t, area);
      }
      await requireScheduleCopyRight(tx, before);
      // Made under an agent's standing permission, it has no creator, and a schedule without one
      // runs with the timer's full access. It runs with this person's access from now on.
      createdBy ??= ctx.userId;
    }
    const [row] = await tx.db
      .update(reportSchedules)
      .set({
        name: patch.name?.trim() || before.name,
        frequency,
        anchorDay,
        isActive: patch.isActive ?? before.isActive,
        format: patch.format ?? before.format,
        folder,
        ...(nextRunAt ? { nextRunAt } : {}),
        ...(emailTo !== undefined ? { emailTo } : {}),
        ...(createdBy !== before.createdBy ? { createdBy } : {}),
      })
      .where(eq(reportSchedules.id, id))
      .returning();
    // Every edit row carries `frequency` (runDueSchedules tells an edit from a run's row by it);
    // a person's recipients save also carries `recipientsConfirmed`.
    await writeAudit(tx, {
      action: 'update',
      entityType: 'report_schedule',
      entityId: id,
      oldValues: {
        name: before.name,
        frequency: before.frequency,
        isActive: before.isActive,
        emailTo: before.emailTo,
        format: before.format,
        folder: before.folder,
        nextRunAt: before.nextRunAt,
      },
      newValues: {
        name: row.name,
        frequency: row.frequency,
        isActive: row.isActive,
        emailTo: row.emailTo,
        format: row.format,
        folder: row.folder,
        nextRunAt: row.nextRunAt,
        ...(confirms ? { recipientsConfirmed: true } : {}),
        ...(createdBy !== before.createdBy ? { createdBy } : {}),
      },
    });
    return row;
  });
}

export async function deleteReportSchedule(ctx: ServiceContext, id: string) {
  requireActivity(ctx, 'file_utilities.schedules', 'delete');
  const [before] = await ctx.db.select().from(reportSchedules).where(and(eq(reportSchedules.id, id), eq(reportSchedules.companyId, ctx.companyId)));
  if (!before) throw notFound('Report schedule');
  return inTransaction(ctx, async (tx) => {
    await tx.db.delete(reportSchedules).where(eq(reportSchedules.id, id));
    await writeAudit(tx, { action: 'delete', entityType: 'report_schedule', entityId: id, oldValues: { name: before.name } });
    return { deleted: true };
  });
}

export interface ScheduleRunResult {
  scheduleId: string;
  name: string;
  status: 'ok' | 'partial' | 'failed' | 'skipped' | 'held';
  files: string[];
  message?: string;
}

/**
 * Why a schedule that emails waits in a company file this computer has not approved
 * (lib/net/fileTrust.ts). Recorded once as the schedule's last result; the run stays due.
 */
export const SCHEDULE_HELD_MESSAGE =
  'Held: internet services are off for this file on this computer. An Admin here can allow them in Settings → Privacy & Network; the schedule then runs by itself.';

/**
 * Run every active schedule whose next run is due (≤ now): run its report(s), write the export
 * files into the export folder, then advance nextRunAt past `now` (missed runs are not replayed
 * one by one). A schedule with recipients (emailTo) then emails the files it saved, attached,
 * through sendMail — the Send Forms / SMTP settings, sandbox mode and the company's network
 * opt-in apply; the people who set the schedule up chose to send them. A failed email never loses
 * the saved files: the run is 'partial' and says why.
 *
 * Whose access a schedule runs with:
 *  - Trusted context (the desktop timer's internal token): the schedule's creator's current access,
 *    so a report added later to a scheduled group, or an area the creator has since lost, is not
 *    exported. A creator who is no longer an active member → the run fails (and moves on).
 *  - A signed-in user ("Run due reports now"): that user's access. A schedule that would run a
 *    report the user can't view is skipped and left due (not marked failed, nextRunAt unchanged),
 *    so the timer or its owner still runs it and that period's export is not lost.
 * Either way the files are copies of the reports, so each report also needs its Print right
 * (mayCopyScheduledReport, gap audit F31-04): a signed-in user without it is skipped the same way;
 * on the timer a report its creator may view but not print or export is left out with the reason,
 * as one the creator may not view is, and the run is partial or failed.
 *
 * In a company file this computer has not approved (lib/net/fileTrust.ts: it came from another
 * computer), a schedule that emails is held: its recipients were chosen wherever the file came
 * from, and it runs with nobody at the keyboard. It is not run and stays due (nextRunAt unchanged),
 * "held" is recorded once (not rewritten every time the timer asks, only when the reason it is held
 * for changes), and the first run after an
 * Admin here allows the file runs it like any other. Schedules that only save files run as before.
 *
 * A schedule an agent set up or changed, or whose report or group an agent changed, is held the
 * same way until a person has saved its recipients since (schedulesWaitingForAPerson,
 * AGENT_SCHEDULE_HELD_MESSAGE): it would otherwise run unattended, unmasked, and email, with the
 * full access of whoever is recorded as its creator rather than the agent's own limits. The
 * schedule table has no column for the agent, so the audit trail decides. One an agent made under
 * standing permission has no creator; the person who lets it run becomes its creator, so it never
 * runs with the timer's full access.
 *
 * Files and emails go through the effects outbox (saveExport, sendMail): in an agent's preview
 * nothing is saved or sent and the result says what would be; in an agent's real run they are
 * done once its work is saved, and the result says what will be.
 */
export async function runDueSchedules(
  ctx: ServiceContext,
  opts: { now?: Date; outDir?: string } = {},
): Promise<ScheduleRunResult[]> {
  requireActivity(ctx, 'file_utilities.schedules', 'create');
  assertNotSandbox('Scheduled reports'); // sandbox mode: schedules wait for the real file
  const now = opts.now ?? new Date();
  const root = opts.outDir ?? reportExportRoot();
  const due = await ctx.db
    .select()
    .from(reportSchedules)
    .where(and(eq(reportSchedules.companyId, ctx.companyId), eq(reportSchedules.isActive, true), lte(reportSchedules.nextRunAt, now)));
  const results: ScheduleRunResult[] = [];
  const creatorAccess = new Map<string, EffectiveAccess | null>();
  const waitingForAPerson = await schedulesWaitingForAPerson(ctx, due);
  let heldHere: boolean | undefined;
  for (const s of due) {
    if (waitingForAPerson.has(s.id)) {
      if (s.lastStatus !== 'held' || s.lastMessage !== AGENT_SCHEDULE_HELD_MESSAGE) {
        await inTransaction(ctx, async (tx) => {
          await tx.db
            .update(reportSchedules)
            .set({ lastRunAt: now, lastStatus: 'held', lastMessage: AGENT_SCHEDULE_HELD_MESSAGE })
            .where(eq(reportSchedules.id, s.id));
          await writeAudit(tx, { action: 'update', entityType: 'report_schedule', entityId: s.id, newValues: { held: now, reason: AGENT_SCHEDULE_HELD_MESSAGE } });
        });
      }
      results.push({ scheduleId: s.id, name: s.name, status: 'held', files: [], message: AGENT_SCHEDULE_HELD_MESSAGE });
      continue;
    }
    if (ctx.access) {
      const types = await scheduleReportTypes(ctx, s);
      // Viewing every report is not enough: its files are copies, so each one's Print right too.
      const refusal = !canRunReportTypes(ctx.access, types)
        ? 'You do not have permission to run this report. It stays due and will run for someone who can.'
        : types.every((t) => mayCopyScheduledReport(ctx.access, t))
          ? null
          : SCHEDULE_NO_PRINT_MESSAGE;
      if (refusal) {
        results.push({ scheduleId: s.id, name: s.name, status: 'skipped', files: [], message: refusal });
        continue;
      }
    }
    if (s.emailTo && (heldHere ??= await internetHeldHere(ctx.db))) {
      // Recorded once, and again when the stored reason is another one (an agent hold a person
      // has since confirmed): the row always gives the reason it waits now.
      if (s.lastStatus !== 'held' || s.lastMessage !== SCHEDULE_HELD_MESSAGE) {
        await inTransaction(ctx, async (tx) => {
          await tx.db
            .update(reportSchedules)
            .set({ lastRunAt: now, lastStatus: 'held', lastMessage: SCHEDULE_HELD_MESSAGE })
            .where(eq(reportSchedules.id, s.id));
          await writeAudit(tx, { action: 'update', entityType: 'report_schedule', entityId: s.id, newValues: { held: now, reason: SCHEDULE_HELD_MESSAGE } });
        });
      }
      results.push({ scheduleId: s.id, name: s.name, status: 'held', files: [], message: SCHEDULE_HELD_MESSAGE });
      continue;
    }
    const files: string[] = [];
    const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
    let reportNames: string[] = [];
    let status: ScheduleRunResult['status'] = 'ok';
    let message: string | undefined;
    /**
     * What happened to the files (and so to the email, in the same scope): saved now ('done'), only
     * recorded in an agent's preview ('previewed'), or waiting for its work to be saved ('queued').
     */
    let outcome: EffectStatus = 'done';
    let runCtx: ServiceContext = ctx;
    try {
      if (!ctx.access && s.createdBy) {
        if (!creatorAccess.has(s.createdBy)) {
          const r = await resolveAccess(ctx.db, ctx.companyId, s.createdBy);
          creatorAccess.set(s.createdBy, r.member && r.active ? r.access : null);
        }
        const access = creatorAccess.get(s.createdBy);
        if (!access) throw new Error('The person who set up this schedule no longer has access to this company.');
        runCtx = { ...ctx, access };
      }
      // Relative dates resolve on the run's own moment (`now`), like the export's date stamp.
      let processed = s.groupId
        ? await processMultipleReports(runCtx, { groupId: s.groupId }, { now })
        : await processMultipleReports(runCtx, { ids: [s.memorizedReportId!] }, { now });
      const runAccess = runCtx.access;
      if (runAccess && processed.length) {
        // A report the run's access may view but not print or export is left out, as one it may
        // not view is (the creator's access on the timer; the signed-in person's was checked above).
        const typeOf = new Map(
          (
            await ctx.db
              .select({ id: memorizedReports.id, reportType: memorizedReports.reportType })
              .from(memorizedReports)
              .where(and(eq(memorizedReports.companyId, ctx.companyId), inArray(memorizedReports.id, processed.map((p) => p.id))))
          ).map((r) => [r.id, r.reportType]),
        );
        const noPrint = ctx.access ? 'Your role cannot print or export this report.' : SCHEDULE_CREATOR_NO_PRINT_MESSAGE;
        processed = processed.map((p) =>
          p.report && !mayCopyScheduledReport(runAccess, typeOf.get(p.id) ?? '') ? { id: p.id, name: p.name, error: noPrint } : p,
        );
      }
      const ok = processed.filter((p) => p.report);
      const failed = processed.filter((p) => p.error);
      if (processed.length === 0) throw new Error('The memorized report or group no longer exists.');
      // The folder is created by the save itself (effects.writeFile), so a preview creates none.
      const dir = path.join(root, safeSegment(s.folder ?? '', 'Scheduled'));
      // The run's local calendar day (the UTC day is tomorrow in US evenings).
      const stamp = localDateISO(now);
      reportNames = ok.map((p) => p.name);
      if (s.format === 'xlsx' && ok.length) {
        const name = `${safeSegment(s.name, 'Reports')} ${stamp}.xlsx`;
        const one = ok[0].report!;
        const content =
          ok.length === 1
            ? buildXlsx({ sheetName: one.title.slice(0, 28), title: one.title, subtitle: one.subtitle, ...reportToTable(one), notes: exportNotes(one.notes) })
            : reportsToWorkbook(ok.map((p) => p.report!));
        const saved = await saveExport(dir, name, content);
        if (saved.status !== 'done') outcome = saved.status;
        files.push(saved.file);
        attachments.push({ filename: name, content: Buffer.from(content), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
      } else {
        // One file per report, never two with the same name: reports named alike (or alike once
        // made file-safe — "A/R" and "A:R") overwrote each other's export. Windows names are
        // case-insensitive.
        const used = new Set<string>();
        for (const p of ok) {
          const base = `${safeSegment(p.name, 'Report')} ${stamp}`;
          let name = base;
          for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} (${i})`;
          used.add(name.toLowerCase());
          const fileName = `${name}.csv`;
          const content = '﻿' + reportToCsv(p.report!);
          const saved = await saveExport(dir, fileName, content);
          if (saved.status !== 'done') outcome = saved.status;
          files.push(saved.file);
          attachments.push({ filename: fileName, content: Buffer.from(content, 'utf8'), contentType: 'text/csv; charset=utf-8' });
        }
      }
      if (failed.length) {
        status = ok.length ? 'partial' : 'failed';
        message = failed.map((f) => `${f.name}: ${f.error}`).join('; ');
      }
    } catch (err) {
      status = 'failed';
      message = err instanceof Error ? err.message : 'Scheduled report failed.';
    }
    let emailed = false;
    if (s.emailTo && attachments.length) {
      try {
        await emailScheduledReport(runCtx, { name: s.name, frequency: s.frequency, emailTo: s.emailTo }, attachments, reportNames, localDateISO(now));
        emailed = true;
      } catch (err) {
        if (status === 'ok') status = 'partial';
        const why = err instanceof Error ? err.message : 'the email could not be sent';
        message = [message, `Saved but not emailed: ${why}`].filter(Boolean).join('; ');
      }
    }
    const freq = s.frequency as ScheduleFrequency;
    let next = nextRunAfter(s.nextRunAt, freq, s.anchorDay);
    let guard = 0;
    while (next <= now && guard++ < 5000) next = nextRunAfter(next, freq, s.anchorDay);
    // In an agent's work nothing was saved or sent yet: say what the run would do (a preview) or
    // will do once the work is saved (a real run, where it can still fail then).
    const done = !files.length
      ? null
      : outcome === 'previewed'
        ? `Would save ${files.length} file(s)${emailed ? ` and email them to ${s.emailTo}` : ''}`
        : outcome === 'queued'
          ? `Will save ${files.length} file(s)${emailed ? ` and email them to ${s.emailTo}` : ''} once this work is saved`
          : `Saved ${files.length} file(s)${emailed ? ` and emailed to ${s.emailTo}` : ''}`;
    await inTransaction(ctx, async (tx) => {
      await tx.db
        .update(reportSchedules)
        .set({
          lastRunAt: now,
          lastStatus: status,
          lastMessage: message ?? done,
          nextRunAt: next,
        })
        .where(eq(reportSchedules.id, s.id));
      await writeAudit(tx, { action: 'update', entityType: 'report_schedule', entityId: s.id, newValues: { ran: now, status, files: files.map((f) => path.basename(f)), ...(emailed ? { emailedTo: s.emailTo } : {}) } });
    });
    results.push({ scheduleId: s.id, name: s.name, status, files, message: message ?? (outcome !== 'done' && done ? done : undefined) });
  }
  return results;
}

