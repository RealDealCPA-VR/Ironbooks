/**
 * Memorized transactions (QB Lists > Memorized Transaction List).
 *
 * A template stores a docType, a schedule (frequency + nextRunDate), a JSON payload that mirrors
 * the create-input of the target service, and the QB options:
 *   - mode            'automatic' (enter on schedule) | 'remind' (Reminders list, the user enters
 *                     it) | 'never' (only when the user chooses Enter Now)
 *   - groupName       memorized-transaction group (run a whole group at once)
 *   - remaining       number of entries left (null = no limit); reaching 0 deactivates it
 *   - daysInAdvance   enter / remind this many days before the scheduled date
 *
 * Documents always post through the regular create services (createInvoice, createBill, …), so
 * every ledger rule (balanced entries, closing date, permissions, audit) applies unchanged. The
 * generated document is dated on its SCHEDULED date (not the day the run happened).
 *
 * Back-compat: templates created before the `mode` column carried { __options: { autoEnter } }
 * inside the jsonb; createTemplate still writes it and templateAutoEnter() still reads it, but
 * `mode` is authoritative (migration 0031 back-filled it).
 */

import { and, eq, inArray, lte } from 'drizzle-orm';
import { recurringTemplates, customers, vendors, items, accounts, salesTaxCodes, classes } from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  assertRefInCompany,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { requireEffectivePermission } from './access';
import { canRef, type AccessRef } from '@/lib/permissions/model';
import { createInvoice, type CreateInvoiceInput } from './invoices';
import { createBill, type CreateBillInput } from './bills';
import { createManualEntry, type ManualEntryInput } from './journal';
import { getPreferences } from './company';
import { createExpense, type CreateExpenseInput } from './expenses';
import { createSalesReceipt, type CreateSalesReceiptInput } from './salesReceipts';
import { createCreditMemo, type CreateCreditMemoInput } from './creditMemos';
import { createDeposit, type CreateDepositInput } from './deposits';
import { createTransfer, type CreateTransferInput } from './transfers';
import { accountCurrencyOf, currencyRate } from './exchangeRates';
import { Money } from '@/lib/money';
import { createPurchaseOrder, type CreatePurchaseOrderInput } from './purchaseOrders';
import { createEstimate, type CreateEstimateInput } from './estimates';
import { createSalesOrder, type CreateSalesOrderInput } from './salesOrders';
import { createVendorCredit, type CreateVendorCreditInput } from './vendorCredits';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export const DOC_TYPES = [
  'invoice',
  'estimate',
  'sales_order',
  'bill',
  'journal_entry',
  'expense',
  'check',
  'sales_receipt',
  'credit_memo',
  'deposit',
  'transfer',
  'purchase_order',
  'vendor_credit',
] as const;
export type DocType = (typeof DOC_TYPES)[number];

/**
 * Permission area whose 'create' entering a memorized document needs (the same area as the
 * document's own create route in lib/permissions/routes.ts). /api/recurring/run only requires
 * Accounting, so Enter Now / Enter Group / Run due must also hold the document's own right.
 */
const DOC_AREA: Record<DocType, AccessRef> = {
  // prefsperms: the document's own activity (Invoices, Enter Bills, Write Checks, …).
  invoice: 'customers.invoices',
  estimate: 'customers.estimates',
  sales_order: 'customers.sales_orders',
  sales_receipt: 'customers.sales_receipts',
  credit_memo: 'customers.credit_memos',
  bill: 'vendors.bills',
  purchase_order: 'vendors.purchase_orders',
  vendor_credit: 'vendors.vendor_credits',
  expense: 'banking.write_checks',
  check: 'banking.write_checks',
  deposit: 'banking.deposits',
  journal_entry: 'accounting.journal_entries',
  transfer: 'accounting.transfers',
};

const DOC_LABEL_PLURAL: Record<DocType, string> = {
  invoice: 'invoices',
  estimate: 'estimates',
  sales_order: 'sales orders',
  sales_receipt: 'sales receipts',
  credit_memo: 'credit memos',
  bill: 'bills',
  purchase_order: 'purchase orders',
  vendor_credit: 'vendor credits',
  expense: 'expenses',
  check: 'checks',
  deposit: 'deposits',
  journal_entry: 'journal entries',
  transfer: 'transfers',
};

export const FREQUENCIES = [
  'never',
  'daily',
  'weekly',
  'biweekly',
  'every_four_weeks',
  'semimonthly',
  'monthly',
  'bimonthly',
  'quarterly',
  'semiannually',
  'yearly',
] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export const MODES = ['automatic', 'remind', 'never'] as const;
export type MemorizedMode = (typeof MODES)[number];

export interface CreateTemplateInput {
  name: string;
  docType: DocType;
  frequency: Frequency;
  /** ISO date string or Date — the first (or next) scheduled run. */
  nextRunDate: string | Date;
  /** JSON payload matching the create-input of the docType. Date fields as ISO strings. */
  template: Record<string, unknown>;
  /**
   * Legacy switch: true = automatic, false = remind. Ignored when `mode` is given.
   */
  autoEnter?: boolean;
  mode?: MemorizedMode;
  groupName?: string | null;
  remaining?: number | null;
  daysInAdvance?: number;
}

export interface UpdateTemplateInput {
  name?: string;
  frequency?: Frequency;
  nextRunDate?: string | Date | null;
  mode?: MemorizedMode;
  groupName?: string | null;
  remaining?: number | null;
  daysInAdvance?: number;
  isActive?: boolean;
  /** True clears recorded skipped overdue dates stored on the template. */
  clearSkippedDates?: boolean;
  template?: Record<string, unknown>;
}

export interface GeneratedDoc {
  templateId: string;
  templateName: string;
  docType: DocType;
  /** The id of the created document. */
  docId: string;
  /** Overdue ISO calendar dates (YYYY-MM-DD) skipped when advancing past today. */
  skippedDates: string[];
}

export interface SkippedOccurrence {
  templateId: string;
  templateName: string;
  docType: DocType;
  /** Overdue ISO calendar dates (YYYY-MM-DD) skipped when advancing past today. */
  dates: string[];
}

export interface TemplateReminder {
  templateId: string;
  templateName: string;
  docType: DocType;
  /** The run date the template is (over)due for. */
  dueDate: Date;
}

export interface RunFailure {
  templateId: string;
  templateName: string;
  error: string;
}

/** Reserved key inside the template jsonb that carries legacy non-payload options. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPTIONS_KEY = '__options';
const MAX_SKIPPED_DATES = 500;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

interface TemplateOptions {
  autoEnter?: boolean;
  /** Overdue ISO calendar dates (YYYY-MM-DD) skipped when advancing past today. */
  skippedDates?: string[];
}

/** Read the legacy auto-enter flag from a stored template jsonb (default true). */
export function templateAutoEnter(template: Record<string, unknown>): boolean {
  const opts = template[OPTIONS_KEY] as TemplateOptions | undefined;
  return opts?.autoEnter !== false;
}

/** Read overdue ISO dates (YYYY-MM-DD) previously skipped on this template. */
export function templateSkippedDates(template: Record<string, unknown>): string[] {
  const opts = template[OPTIONS_KEY] as TemplateOptions | undefined;
  if (!Array.isArray(opts?.skippedDates)) return [];
  return opts.skippedDates.filter((d): d is string => typeof d === 'string' && ISO_DAY_RE.test(d));
}

/** Strip reserved option keys so the create services see a clean payload. */
function payloadOf(template: Record<string, unknown>): Record<string, unknown> {
  const { [OPTIONS_KEY]: _options, ...payload } = template;
  return payload;
}

function withOptions(template: Record<string, unknown>, opts: TemplateOptions): Record<string, unknown> {
  const clean: TemplateOptions = { autoEnter: opts.autoEnter !== false };
  if (opts.skippedDates && opts.skippedDates.length > 0) {
    clean.skippedDates = [...new Set(opts.skippedDates.filter((d) => ISO_DAY_RE.test(d)))].sort().slice(-MAX_SKIPPED_DATES);
  }
  return { ...payloadOf(template), [OPTIONS_KEY]: clean };
}

function utcDayIso(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

// ---------------------------------------------------------------------------
// Schedule helpers
// ---------------------------------------------------------------------------

// Dates are stored at UTC midnight ('YYYY-MM-DD' parses that way), so all schedule math uses the
// UTC calendar fields. Local-time getDate/setMonth would shift a day west of UTC (a monthly
// template due May 1 would advance to May 31).

/**
 * Add calendar months keeping the day of the month, clamped to the month's last day (Jan 31 +
 * 1 month = Feb 28/29, never Mar 3 — a plain setMonth overflows into the next month). With the
 * template's day of the month (`anchorDay`) a clamped date returns to it: Jan 31 → Feb 28 →
 * Mar 31, not Mar 28 and the 28th for ever after.
 */
function addMonthsClamped(date: Date, months: number, anchorDay?: number | null): Date {
  const d = new Date(date);
  const dayOfMonth = monthDayAnchor(d, anchorDay);
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dayOfMonth, lastDay));
  return d;
}

function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

/** Schedules that step by whole months (and keep a day of the month). */
const MONTHLY_FREQUENCIES = new Set<string>(['monthly', 'bimonthly', 'quarterly', 'semiannually', 'yearly']);

/**
 * The day of the month a monthly-type schedule keeps: the stored day (1-31) while `date` is that
 * day or its month-end clamp (Feb 28 for the 31st), else the date's own day.
 */
function monthDayAnchor(date: Date, anchorDay: number | null | undefined): number {
  const day = date.getUTCDate();
  if (anchorDay == null || !Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) return day;
  return Math.min(anchorDay, lastDayOfMonth(date.getUTCFullYear(), date.getUTCMonth())) === day ? anchorDay : day;
}

function validAnchor(anchorDay: number | null | undefined): number | null {
  return anchorDay != null && Number.isInteger(anchorDay) && anchorDay >= 1 && anchorDay <= 15 ? anchorDay : null;
}

/**
 * The first-half day (1-15) of the twice-a-month pair a date belongs to. A first-half date is its
 * own anchor; a second-half date is day - 15, capped at 15 (the 31st pairs with the 15th). A
 * month-end date in February is read as the clamped half of a 15th/last-day pair — the only
 * ambiguous case (13th/28th and 14th/28th-29th pairs look the same there), which is why
 * templates store the anchor (recurring_templates.anchor_day) when their date is set.
 */
export function semimonthlyAnchor(date: Date): number {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const dayOfMonth = date.getUTCDate();
  if (dayOfMonth <= 15) return dayOfMonth;
  if (dayOfMonth === lastDayOfMonth(y, m) && dayOfMonth < 30) return 15;
  return Math.min(dayOfMonth - 15, 15);
}

/** True when `date` is one of the two days of the twice-a-month pair anchored on `anchor`. */
function inSemimonthlyPair(date: Date, anchor: number): boolean {
  const dayOfMonth = date.getUTCDate();
  const last = lastDayOfMonth(date.getUTCFullYear(), date.getUTCMonth());
  return dayOfMonth === Math.min(anchor, last) || dayOfMonth === Math.min(anchor + 15, last);
}

/** The anchor to store for `date`: the existing one when the date still belongs to its pair. */
function anchorFor(date: Date, stored: number | null | undefined): number {
  const keep = validAnchor(stored);
  return keep != null && inSemimonthlyPair(date, keep) ? keep : semimonthlyAnchor(date);
}

/**
 * The anchor to store for a schedule starting on `date`: the day of the month for monthly-type
 * schedules (kept through month-end clamps), the twice-a-month pair's first day otherwise.
 */
function storedAnchorFor(date: Date, frequency: string, stored: number | null | undefined): number {
  return MONTHLY_FREQUENCIES.has(frequency) ? monthDayAnchor(date, stored) : anchorFor(date, stored);
}

/** The anchor advanceDate takes for a template row (see storedAnchorFor). */
function scheduleAnchor(frequency: string, anchorDay: number | null | undefined, date: Date): number | null {
  if (frequency === 'semimonthly') return validAnchor(anchorDay) ?? semimonthlyAnchor(date);
  return anchorDay ?? null;
}

/**
 * Next occurrence after `date` for a frequency ('never' returns null). `anchorDay` is the
 * twice-a-month pair's first-half day (semimonthly) or the day of the month a monthly-type
 * schedule keeps; without it the anchor is derived from the date.
 */
export function advanceDate(date: Date, frequency: Frequency, anchorDay?: number | null): Date | null {
  const d = new Date(date);
  switch (frequency) {
    case 'never':
      return null;
    case 'daily':
      d.setUTCDate(d.getUTCDate() + 1);
      break;
    case 'weekly':
      d.setUTCDate(d.getUTCDate() + 7);
      break;
    case 'biweekly':
      d.setUTCDate(d.getUTCDate() + 14);
      break;
    case 'every_four_weeks':
      d.setUTCDate(d.getUTCDate() + 28);
      break;
    case 'semimonthly': {
      // Twice a month on a fixed pair of days: the anchor day (1st-15th) and anchor + 15, the
      // second one clamped to the month's last day (15th/30th, and 15th/28th in February). From
      // the second date the schedule returns to the anchor day next month, never the clamped day.
      const y = d.getUTCFullYear();
      const m = d.getUTCMonth();
      const dayOfMonth = d.getUTCDate();
      if (dayOfMonth <= 15) return new Date(Date.UTC(y, m, Math.min(dayOfMonth + 15, lastDayOfMonth(y, m))));
      const anchor = validAnchor(anchorDay) ?? semimonthlyAnchor(d);
      return new Date(Date.UTC(y, m + 1, anchor));
    }
    case 'monthly':
      return addMonthsClamped(d, 1, anchorDay);
    case 'bimonthly':
      return addMonthsClamped(d, 2, anchorDay);
    case 'quarterly':
      return addMonthsClamped(d, 3, anchorDay);
    case 'semiannually':
      return addMonthsClamped(d, 6, anchorDay);
    case 'yearly':
      return addMonthsClamped(d, 12, anchorDay);
  }
  return d;
}

/**
 * Today's calendar date (on this computer) at UTC midnight — the same convention stored dates
 * use, so "due today" compares like for like.
 */
export function todayUtcMidnight(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/** Upcoming scheduled dates for a template within [from, to] (calendar projection). */
export function projectOccurrences(
  start: Date | null,
  frequency: Frequency,
  from: Date,
  to: Date,
  limit = 100,
  anchorDay?: number | null,
): Date[] {
  if (!start) return [];
  const anchor = scheduleAnchor(frequency, anchorDay, start);
  const out: Date[] = [];
  let d: Date | null = new Date(start);
  while (d && d.getTime() <= to.getTime() && out.length < limit) {
    if (d.getTime() >= from.getTime()) out.push(new Date(d));
    d = advanceDate(d, frequency, anchor);
  }
  return out;
}

function daysBefore(date: Date, days: number): Date {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() - days);
  return d;
}

/**
 * The run date is authoritative for generated documents: a template payload built from a real
 * create-input carries the ORIGINAL document date, and reusing it would post every recurrence
 * into the same historical period. The stored secondary date (due date / expected date) only
 * carries its offset from the original date (e.g. the payment terms) forward.
 */
function shiftedDate(payload: Record<string, unknown>, key: string, runDate: Date): Date | null {
  const baseDate = payload.date ? new Date(payload.date as string) : null;
  const base = payload[key] ? new Date(payload[key] as string) : null;
  if (!base || isNaN(base.getTime())) return null;
  if (!baseDate || isNaN(baseDate.getTime())) return base;
  return new Date(runDate.getTime() + (base.getTime() - baseDate.getTime()));
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export type TemplateRow = typeof recurringTemplates.$inferSelect;

export async function listTemplates(ctx: ServiceContext): Promise<TemplateRow[]> {
  return ctx.db
    .select()
    .from(recurringTemplates)
    .where(eq(recurringTemplates.companyId, ctx.companyId))
    .orderBy(recurringTemplates.createdAt);
}

export async function getTemplate(ctx: ServiceContext, id: string): Promise<TemplateRow> {
  const [row] = await ctx.db
    .select()
    .from(recurringTemplates)
    .where(
      and(eq(recurringTemplates.id, id), eq(recurringTemplates.companyId, ctx.companyId)),
    );
  if (!row) throw notFound('Memorized transaction');
  return row;
}

/** Re-read a template inside a transaction and hold its row lock until commit. */
async function lockTemplate(tx: ServiceContext, id: string): Promise<TemplateRow> {
  const [row] = await tx.db
    .select()
    .from(recurringTemplates)
    .where(and(eq(recurringTemplates.id, id), eq(recurringTemplates.companyId, tx.companyId)))
    .for('update');
  if (!row) throw notFound('Memorized transaction');
  return row;
}

// ---------------------------------------------------------------------------
// Create / update / delete
// ---------------------------------------------------------------------------

function checkOptions(input: {
  frequency?: Frequency;
  mode?: MemorizedMode;
  remaining?: number | null;
  daysInAdvance?: number;
  groupName?: string | null;
}) {
  if (input.frequency !== undefined && !FREQUENCIES.includes(input.frequency)) {
    throw validation(`frequency must be one of: ${FREQUENCIES.join(', ')}.`);
  }
  if (input.mode !== undefined && !MODES.includes(input.mode)) {
    throw validation(`mode must be one of: ${MODES.join(', ')}.`);
  }
  if (input.remaining !== undefined && input.remaining !== null) {
    if (!Number.isInteger(input.remaining) || input.remaining < 0 || input.remaining > 9999) {
      throw validation('Number remaining must be a whole number from 0 to 9999 (or blank for no limit).');
    }
  }
  if (input.daysInAdvance !== undefined) {
    if (!Number.isInteger(input.daysInAdvance) || input.daysInAdvance < 0 || input.daysInAdvance > 365) {
      throw validation('Days in advance must be a whole number from 0 to 365.');
    }
  }
  if (input.groupName && input.groupName.length > 100) throw validation('Group name is too long.');
}

function parseRunDate(v: string | Date | null | undefined): Date | null {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) throw validation('nextRunDate is not a valid date.');
  return d;
}

/**
 * Automatic memorized transactions are posted unattended (at launch and hourly by the desktop
 * app, or by Run due) through a trusted context, so deciding WHAT gets posted automatically is
 * as sensitive as running memorized transactions (/api/recurring/run needs Accounting). Lists
 * permission alone may still rename/regroup any template and edit remind-only or never
 * templates, which only post when a user with the document's own permission enters them.
 * An automatic template also needs the right to create that kind of document (Customers for
 * invoices, Vendors for bills, Banking for checks…): it enters them unattended, so a member who
 * may not create bills could otherwise have bills entered on their behalf.
 * Trusted contexts (no `access`) are unrestricted, as everywhere else.
 */
async function assertMayAutomate(ctx: ServiceContext, docType: string): Promise<void> {
  if (!ctx.access) return;
  await requireEffectivePermission(ctx, 'accounting.memorized_run', 'create');
  const area = DOC_AREA[docType as DocType];
  if (area) await requireEffectivePermission(ctx, area, 'create');
}

/**
 * Memorizing an estimate / sales order / vendor credit checks what would otherwise fail only when
 * the recurrence fires: the name must exist in this company, there must be at least one line, and
 * every item / account / Sales Tax Code / class a line names must be this company's. (Amounts and
 * the rest of the create rules are applied by the document's own service when it is entered.)
 */
async function validateDocPayload(
  tx: ServiceContext,
  docType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (docType === 'estimate' || docType === 'sales_order' || docType === 'vendor_credit') {
    const nameTable = docType === 'vendor_credit' ? vendors : customers;
    const nameField = docType === 'vendor_credit' ? 'vendorId' : 'customerId';
    const nameId = payload[nameField];
    if (typeof nameId !== 'string' || nameId.length === 0) {
      throw validation(`${docType === 'vendor_credit' ? 'Vendor' : 'Customer'} is required.`);
    }
    const [name] = await tx.db
      .select({ id: nameTable.id })
      .from(nameTable)
      .where(and(eq(nameTable.id, nameId), eq(nameTable.companyId, tx.companyId)));
    if (!name) throw notFound(`${docType === 'vendor_credit' ? 'Vendor' : 'Customer'} not found.`);
    const lines = payload.lines;
    if (!Array.isArray(lines) || lines.length === 0) {
      throw validation('At least one line is required.');
    }
    for (const line of lines) {
      if (!line || typeof line !== 'object' || Array.isArray(line)) {
        throw validation('Each line must be an object.');
      }
      const l = line as Record<string, unknown>;
      if (l.itemId) await assertRefInCompany(tx, items, String(l.itemId), 'Item');
      if (l.accountId) await assertRefInCompany(tx, accounts, String(l.accountId), 'Account');
      if (l.salesTaxCodeId) await assertRefInCompany(tx, salesTaxCodes, String(l.salesTaxCodeId), 'Sales tax code');
      if (l.classId) await assertRefInCompany(tx, classes, String(l.classId), 'Class');
    }
  }
}

export async function createTemplate(ctx: ServiceContext, input: CreateTemplateInput) {
  if (!input.name?.trim()) {
    throw validation('Template name is required.');
  }
  if (!DOC_TYPES.includes(input.docType)) {
    throw validation(`docType must be one of: ${DOC_TYPES.join(', ')}.`);
  }
  if (!input.template || typeof input.template !== 'object' || Array.isArray(input.template)) {
    throw validation('template payload is required and must be an object.');
  }
  checkOptions(input);
  const nextRunDate = parseRunDate(input.nextRunDate);
  const mode: MemorizedMode = input.mode ?? (input.autoEnter === false ? 'remind' : 'automatic');

  // Keep the legacy option inside the jsonb so older readers see the same behavior.
  const template: Record<string, unknown> = {
    ...payloadOf(input.template),
    [OPTIONS_KEY]: { autoEnter: mode === 'automatic' },
  };

  // The view-only check, the insert and its audit entry commit together: a refused call leaves
  // nothing behind.
  return inTransaction(ctx, async (tx) => {
    await validateDocPayload(tx, input.docType, payloadOf(input.template));
    if (mode === 'automatic') await assertMayAutomate(tx, input.docType);
    const [row] = await tx.db
      .insert(recurringTemplates)
      .values({
        companyId: tx.companyId,
        name: input.name.trim(),
        docType: input.docType,
        frequency: input.frequency,
        nextRunDate,
        anchorDay: nextRunDate ? storedAnchorFor(nextRunDate, input.frequency, null) : null,
        template,
        isActive: true,
        mode,
        groupName: input.groupName?.trim() || null,
        remaining: input.remaining ?? null,
        daysInAdvance: input.daysInAdvance ?? 0,
      })
      .returning();

    await writeAudit(tx, {
      action: 'create',
      entityType: 'recurring_template',
      entityId: row.id,
      newValues: {
        name: row.name,
        docType: row.docType,
        frequency: row.frequency,
        mode,
        autoEnter: mode === 'automatic',
        groupName: row.groupName,
        remaining: row.remaining,
        daysInAdvance: row.daysInAdvance,
        nextRunDate: row.nextRunDate,
        // What is memorized (to post automatically): reconstructable from the audit trail.
        template: payloadOf(row.template as Record<string, unknown>),
      },
    });

    return row;
  });
}

/** Edit a memorized transaction's schedule, options or (re-memorized) payload. */
export async function updateTemplate(ctx: ServiceContext, id: string, input: UpdateTemplateInput) {
  checkOptions(input);
  return inTransaction(ctx, async (tx) => {
    const before = await lockTemplate(tx, id);
    const patch: Partial<typeof recurringTemplates.$inferInsert> = {};
    if (input.name !== undefined) {
      if (!input.name.trim()) throw validation('Template name is required.');
      patch.name = input.name.trim();
    }
    if (input.frequency !== undefined) patch.frequency = input.frequency;
    if (input.nextRunDate !== undefined) patch.nextRunDate = parseRunDate(input.nextRunDate);
    if (input.nextRunDate !== undefined || input.frequency !== undefined) {
      // The UI re-sends the next date on every save, and a frequency switch keeps the current date,
      // so keep the stored twice-a-month pair whenever the (new or current) date is still one of its
      // days (a 14th/29th pair saved on Feb 28 stays 14th/29th); otherwise pair on that date.
      const nextDate = input.nextRunDate !== undefined ? patch.nextRunDate ?? null : before.nextRunDate;
      patch.anchorDay = nextDate ? storedAnchorFor(nextDate, patch.frequency ?? before.frequency, before.anchorDay) : null;
    }
    if (input.groupName !== undefined) patch.groupName = input.groupName?.trim() || null;
    // Saving the template (the cause fixed, or switched to remind-only) clears the last failure.
    if (before.lastError) {
      patch.lastError = null;
      patch.lastErrorAt = null;
    }
    if (input.remaining !== undefined) patch.remaining = input.remaining;
    if (input.daysInAdvance !== undefined) patch.daysInAdvance = input.daysInAdvance;
    if (input.isActive !== undefined) patch.isActive = input.isActive;
    const mode = input.mode ?? (before.mode as MemorizedMode);
    if (input.mode !== undefined) patch.mode = input.mode;
    const beforeTemplate = before.template as Record<string, unknown>;
    const beforeSkipped = templateSkippedDates(beforeTemplate);
    const nextRunChanged =
      input.nextRunDate !== undefined && utcDayIso(patch.nextRunDate ?? null) !== utcDayIso(before.nextRunDate);
    const keepSkipped = input.clearSkippedDates || nextRunChanged ? [] : beforeSkipped;
    if (input.template !== undefined) {
      if (!input.template || typeof input.template !== 'object' || Array.isArray(input.template)) {
        throw validation('template payload must be an object.');
      }
      patch.template = withOptions(input.template, { autoEnter: mode === 'automatic', skippedDates: keepSkipped });
      await validateDocPayload(tx, before.docType, payloadOf(input.template));
    } else if (input.mode !== undefined || ((input.clearSkippedDates || nextRunChanged) && beforeSkipped.length > 0)) {
      patch.template = withOptions(beforeTemplate, { autoEnter: mode === 'automatic', skippedDates: keepSkipped });
    }
    if (Object.keys(patch).length === 0) return before;
    // Anything that changes what, when or how often an AUTOMATIC template posts (payload, schedule,
    // remaining, re-activation, switching to automatic) needs Accounting. Rename/regroup is a list edit.
    const touchesPosting = Object.keys(patch).some((k) => !['name', 'groupName', 'lastError', 'lastErrorAt'].includes(k));
    if (mode === 'automatic' && touchesPosting) await assertMayAutomate(tx, before.docType);
    const [row] = await tx.db
      .update(recurringTemplates)
      .set(patch)
      .where(and(eq(recurringTemplates.id, id), eq(recurringTemplates.companyId, tx.companyId)))
      .returning();
    await writeAudit(tx, {
      action: 'update',
      entityType: 'recurring_template',
      entityId: id,
      oldValues: {
        name: before.name,
        frequency: before.frequency,
        nextRunDate: before.nextRunDate,
        mode: before.mode,
        groupName: before.groupName,
        remaining: before.remaining,
        daysInAdvance: before.daysInAdvance,
        isActive: before.isActive,
        ...(input.template !== undefined ? { template: before.template } : {}),
      },
      newValues: {
        name: row.name,
        frequency: row.frequency,
        nextRunDate: row.nextRunDate,
        mode: row.mode,
        groupName: row.groupName,
        remaining: row.remaining,
        daysInAdvance: row.daysInAdvance,
        isActive: row.isActive,
        ...(input.template !== undefined ? { template: row.template } : {}),
      },
    });
    return row;
  });
}

/** Delete a memorized transaction (documents it already entered are untouched). */
export async function deleteTemplate(ctx: ServiceContext, id: string): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const before = await lockTemplate(tx, id);
    await tx.db
      .delete(recurringTemplates)
      .where(and(eq(recurringTemplates.id, id), eq(recurringTemplates.companyId, tx.companyId)));
    await writeAudit(tx, {
      action: 'delete',
      entityType: 'recurring_template',
      entityId: id,
      oldValues: {
        name: before.name,
        docType: before.docType,
        frequency: before.frequency,
        mode: before.mode,
        nextRunDate: before.nextRunDate,
        template: payloadOf(before.template as Record<string, unknown>),
      },
    });
  });
}

// ---------------------------------------------------------------------------
// generateFromTemplate — internal
// ---------------------------------------------------------------------------

/**
 * A memorized entry never posts for a customer, vendor or item that was made inactive (how QB
 * retires a name): an automatic retainer invoice kept billing a client who had left. The run
 * reports it (and keeps the reason on the template) instead.
 */
async function assertNamesActive(ctx: ServiceContext, payload: Record<string, unknown>): Promise<void> {
  const customerId = typeof payload.customerId === 'string' ? payload.customerId : null;
  const vendorId = typeof payload.vendorId === 'string' ? payload.vendorId : null;
  if (customerId) {
    const [c] = await ctx.db
      .select({ name: customers.displayName, isActive: customers.isActive })
      .from(customers)
      .where(and(eq(customers.id, customerId), eq(customers.companyId, ctx.companyId)));
    if (c && !c.isActive) throw validation(`Customer "${c.name}" is inactive. Make it active, or make this memorized transaction inactive.`);
  }
  if (vendorId) {
    const [v] = await ctx.db
      .select({ name: vendors.displayName, isActive: vendors.isActive })
      .from(vendors)
      .where(and(eq(vendors.id, vendorId), eq(vendors.companyId, ctx.companyId)));
    if (v && !v.isActive) throw validation(`Vendor "${v.name}" is inactive. Make it active, or make this memorized transaction inactive.`);
  }
  const lines = Array.isArray(payload.lines) ? (payload.lines as Array<Record<string, unknown>>) : [];
  const itemIds = [...new Set(lines.map((l) => l?.itemId).filter((x): x is string => typeof x === 'string' && x.length > 0))];
  if (itemIds.length) {
    const rows = await ctx.db
      .select({ name: items.name, isActive: items.isActive })
      .from(items)
      .where(and(eq(items.companyId, ctx.companyId), inArray(items.id, itemIds)));
    const off = rows.find((r) => !r.isActive);
    if (off) throw validation(`Item "${off.name}" is inactive. Make it active, or make this memorized transaction inactive.`);
  }
}

async function generateFromTemplate(
  ctx: ServiceContext,
  template: TemplateRow,
  runDate: Date,
): Promise<GeneratedDoc> {
  const payload = payloadOf(template.template as Record<string, unknown>);
  let docId: string;
  // No-op for trusted contexts without `access` (the desktop launch-time / hourly run).
  const area = DOC_AREA[template.docType as DocType];
  if (area && ctx.access && !canRef(ctx.access, area, 'create')) {
    throw new ServiceError(
      'FORBIDDEN',
      `You don't have permission to create ${DOC_LABEL_PLURAL[template.docType as DocType]}.`,
      { area, action: 'create', docPermission: true },
    );
  }

  await assertNamesActive(ctx, payload);

  // review5 fx: a memorized foreign-currency invoice / bill / check / deposit / transfer is entered
  // at the exchange rate of the day it is entered (the currency list's), as QB does — not the rate
  // memorized months ago.
  const fresh = { exchangeRate: undefined };
  switch (template.docType as DocType) {
    case 'invoice': {
      const input = { ...(payload as unknown as CreateInvoiceInput), ...fresh, date: runDate, dueDate: shiftedDate(payload, 'dueDate', runDate) };
      docId = (await createInvoice(ctx, input)).id;
      break;
    }
    case 'bill': {
      const input = { ...(payload as unknown as CreateBillInput), ...fresh, date: runDate, dueDate: shiftedDate(payload, 'dueDate', runDate) };
      docId = (await createBill(ctx, input)).id;
      break;
    }
    case 'journal_entry': {
      // With "Automatically assign general journal entry numbers" on, each entry gets the NEXT
      // number (as in QB), not the number the entry had when it was memorized — re-using it gave
      // every recurrence the same Entry No. With the preference off the stored number is kept.
      const autoNumber = (await getPreferences(ctx)).autoAssignJeNumbers;
      const input = {
        ...(payload as unknown as ManualEntryInput),
        ...(autoNumber ? { reference: null } : {}),
        date: runDate,
      };
      docId = (await createManualEntry(ctx, input)).id;
      break;
    }
    case 'expense': {
      const input = { ...(payload as unknown as CreateExpenseInput), ...fresh, date: runDate };
      docId = (await createExpense(ctx, input)).id;
      break;
    }
    case 'check': {
      // A memorized check: an expense paid by check. A stored reference (check number) is never
      // reused — the next number comes from the check sequence (or Print Checks).
      const input = {
        ...(payload as unknown as CreateExpenseInput),
        ...fresh,
        method: 'check' as const,
        reference: null,
        date: runDate,
      };
      docId = (await createExpense(ctx, input)).id;
      break;
    }
    case 'sales_receipt': {
      const input = { ...(payload as unknown as CreateSalesReceiptInput), date: runDate };
      docId = (await createSalesReceipt(ctx, input)).id;
      break;
    }
    case 'credit_memo': {
      const input = { ...(payload as unknown as CreateCreditMemoInput), date: runDate };
      docId = (await createCreditMemo(ctx, input)).id;
      break;
    }
    case 'deposit': {
      // Only the "other" deposit lines recur — customer payments in Undeposited Funds are
      // one-time money and are never re-deposited from a memorized deposit.
      const input = {
        ...(payload as unknown as CreateDepositInput),
        ...fresh,
        paymentIds: [],
        salesReceiptIds: [],
        date: runDate,
      };
      docId = (await createDeposit(ctx, input)).id;
      break;
    }
    case 'transfer': {
      // review5 fx: the memorized home amount is never reused (it is recomputed at today's rate). A
      // same-currency foreign transfer also drops the memorized rate (home per unit). Between a
      // foreign and a home account the cross rate is the foreign currency's home rate (or its
      // inverse), so it is today's too - unless the amount that arrived was memorized. Between two
      // foreign currencies `exchangeRate` is the cross rate the user memorized, so it stays.
      const memorized = payload as unknown as CreateTransferInput;
      // A missing / malformed / deleted account is left to createTransfer's own plain message.
      const currencyOf = async (id: unknown): Promise<string | null | undefined> => {
        if (typeof id !== 'string' || !UUID_RE.test(id)) return undefined;
        try {
          return (await accountCurrencyOf(ctx, id)).currency;
        } catch (err) {
          if (err instanceof ServiceError) return undefined;
          throw err;
        }
      };
      const from = await currencyOf(memorized.fromAccountId);
      const to = await currencyOf(memorized.toAccountId);
      const known = from !== undefined && to !== undefined;
      let rate: { exchangeRate?: string | undefined } = {};
      if (known && from === to) rate = fresh;
      else if (known && (from === null) !== (to === null) && (memorized.toAmount == null || String(memorized.toAmount).trim() === '')) {
        try {
          const listed = (await currencyRate(ctx, from ?? to)).rate;
          rate = { exchangeRate: (from ? listed : Money.of(1).dividedBy(listed)).toFixed(8) };
        } catch (err) {
          if (!(err instanceof ServiceError)) throw err; // no list rate: the memorized one stays
        }
      }
      const input = { ...memorized, ...rate, homeAmount: undefined, date: runDate };
      docId = (await createTransfer(ctx, input)).id;
      break;
    }
    case 'estimate': {
      // The memorized ref number is never reused — a fresh number comes from the sequence.
      const { refNumber: _drop, ...rest } = payload as unknown as CreateEstimateInput;
      const input = {
        ...rest,
        date: runDate,
        expirationDate: shiftedDate(payload, 'expirationDate', runDate),
      };
      docId = (await createEstimate(ctx, input)).id;
      break;
    }
    case 'sales_order': {
      const { refNumber: _drop, trackingNumber: _dropTracking, ...rest } = payload as unknown as CreateSalesOrderInput;
      const input = {
        ...rest,
        date: runDate,
        shipDate: shiftedDate(payload, 'shipDate', runDate),
      };
      docId = (await createSalesOrder(ctx, input)).id;
      break;
    }
    case 'vendor_credit': {
      const { refNumber: _drop, ...rest } = payload as unknown as CreateVendorCreditInput;
      const input = { ...rest, ...fresh, date: runDate };
      docId = (await createVendorCredit(ctx, input)).id;
      break;
    }
    case 'purchase_order': {
      const input = {
        ...(payload as unknown as CreatePurchaseOrderInput),
        date: runDate,
        expectedDate: shiftedDate(payload, 'expectedDate', runDate),
      };
      docId = (await createPurchaseOrder(ctx, input)).id;
      break;
    }
    default:
      throw new ServiceError('VALIDATION', `Unknown docType: ${template.docType}`);
  }

  return {
    templateId: template.id,
    templateName: template.name,
    docType: template.docType as DocType,
    docId,
    skippedDates: [],
  };
}

/**
 * After an entry: the next date, remaining count, deactivate when done. Clears the last failure.
 * A template several periods overdue fires once and skips ahead (QB asks before entering a
 * backlog; posting it unattended — a template reactivated after a year — is not done) — but only
 * past days BEFORE today: today's occurrence stays due (it was skipped when compared with the
 * current moment, and in a US evening the UTC clock skipped tomorrow's too).
 * Every skipped overdue date is recorded in `template.__options.skippedDates`, written to the
 * audit trail, and returned so callers (toast, Memorized Transaction List, Reminders) never
 * discard missed occurrences silently.
 */
async function recordRun(
  ctx: ServiceContext,
  template: TemplateRow,
  fromDate: Date,
  now: Date,
  docId: string,
  /** Today's calendar date at UTC midnight (the stored dates' convention). */
  today: Date,
): Promise<string[]> {
  const frequency = template.frequency as Frequency;
  const anchor = scheduleAnchor(frequency, template.anchorDay, fromDate);
  const remaining = template.remaining === null ? null : Math.max(0, template.remaining - 1);
  const finished = remaining === 0;
  let nextRun = advanceDate(fromDate, frequency, anchor);
  const skippedDates: string[] = [];
  while (nextRun && nextRun.getTime() < today.getTime()) {
    if (!finished && (remaining === null || skippedDates.length < remaining) && skippedDates.length < MAX_SKIPPED_DATES) {
      skippedDates.push(nextRun.toISOString().slice(0, 10));
    }
    nextRun = advanceDate(nextRun, frequency, anchor);
  }
  const storedTemplate = template.template as Record<string, unknown>;
  const existingSkipped = templateSkippedDates(storedTemplate);
  const nextTemplate =
    skippedDates.length > 0
      ? withOptions(storedTemplate, {
          autoEnter: templateAutoEnter(storedTemplate),
          skippedDates: [...existingSkipped, ...skippedDates],
        })
      : undefined;
  await ctx.db
    .update(recurringTemplates)
    .set({
      nextRunDate: nextRun,
      remaining,
      lastRunAt: now,
      lastError: null,
      lastErrorAt: null,
      ...(nextTemplate ? { template: nextTemplate } : {}),
      ...(finished ? { isActive: false } : {}),
    })
    .where(eq(recurringTemplates.id, template.id));
  await writeAudit(ctx, {
    action: 'update',
    entityType: 'recurring_template',
    entityId: template.id,
    oldValues: { nextRunDate: template.nextRunDate, remaining: template.remaining },
    newValues: {
      nextRunDate: nextRun,
      remaining,
      generatedDocId: docId,
      ...(skippedDates.length > 0 ? { skippedDates } : {}),
      ...(finished ? { isActive: false } : {}),
    },
  });
  return skippedDates;
}

/**
 * Record entering one previously skipped overdue occurrence: removes that date from
 * `skippedDates`, counts toward `remaining`, and leaves `nextRunDate` untouched (the schedule
 * already jumped past this date).
 */
async function recordMissedRun(
  ctx: ServiceContext,
  template: TemplateRow,
  missedIso: string,
  now: Date,
  docId: string,
): Promise<void> {
  const remaining = template.remaining === null ? null : Math.max(0, template.remaining - 1);
  const finished = remaining === 0;
  const storedTemplate = template.template as Record<string, unknown>;
  const existingSkipped = templateSkippedDates(storedTemplate);
  const nextSkipped = existingSkipped.filter((d) => d !== missedIso);
  const nextTemplate = withOptions(storedTemplate, {
    autoEnter: templateAutoEnter(storedTemplate),
    skippedDates: nextSkipped,
  });
  await ctx.db
    .update(recurringTemplates)
    .set({
      remaining,
      lastRunAt: now,
      lastError: null,
      lastErrorAt: null,
      template: nextTemplate,
      ...(finished ? { isActive: false } : {}),
    })
    .where(eq(recurringTemplates.id, template.id));
  await writeAudit(ctx, {
    action: 'update',
    entityType: 'recurring_template',
    entityId: template.id,
    oldValues: { remaining: template.remaining, skippedDates: existingSkipped },
    newValues: {
      remaining,
      generatedDocId: docId,
      enteredMissedDate: missedIso,
      skippedDates: nextSkipped,
      ...(finished ? { isActive: false } : {}),
    },
  });
}

/**
 * Enter one template atomically: lock its row, let `decide` re-check it against the CURRENT
 * state (an overlapping run may have entered it a moment ago), then create the document and
 * advance the schedule in the same transaction. Overlapping runs (desktop launch run, hourly
 * timer, manual Run due / Enter Now / Enter Group) therefore never post the same occurrence
 * twice, and a document that fails to post (e.g. closed period) leaves the template unchanged.
 * Returns null when `decide` says the template is no longer due.
 */
async function enterLocked(
  ctx: ServiceContext,
  id: string,
  now: Date,
  decide: (row: TemplateRow) => { runDate: Date; fromDate: Date; missedIso?: string } | null,
  today: Date = todayUtcMidnight(now),
): Promise<GeneratedDoc | null> {
  return inTransaction(ctx, async (tx) => {
    const row = await lockTemplate(tx, id);
    const plan = decide(row);
    if (!plan) return null;
    const doc = await generateFromTemplate(tx, row, plan.runDate);
    if (plan.missedIso) {
      await recordMissedRun(tx, row, plan.missedIso, now, doc.docId);
      return { ...doc, skippedDates: [] };
    }
    const skippedDates = await recordRun(tx, row, plan.fromDate, now, doc.docId, today);
    return { ...doc, skippedDates };
  });
}

/**
 * Max occurrences one template may enter in a single runDue call (for example, a daily template
 * due on asOf with daysInAdvance; overdue occurrences strictly before asOf are not posted
 * unattended — recordRun advances past them and reports them in skippedDates).
 */
const MAX_ENTRIES_PER_RUN = 60;

/** Keep why an automatic entry failed on the template (shown on the list and in Reminders). */
async function recordFailure(ctx: ServiceContext, id: string, message: string): Promise<void> {
  try {
    await ctx.db
      .update(recurringTemplates)
      .set({ lastError: message.slice(0, 500), lastErrorAt: new Date() })
      .where(and(eq(recurringTemplates.id, id), eq(recurringTemplates.companyId, ctx.companyId)));
  } catch (err) {
    console.error('[recurring] could not record the failure:', err);
  }
}

/** A "feature turned off" refusal (lib/featureGate.ts): skip that template, keep running the rest. */
function isFeatureOff(err: ServiceError): boolean {
  return (err.details as { featureOff?: boolean } | undefined)?.featureOff === true;
}

/**
 * A refusal that only concerns THIS template — the feature is off, or the user lacks the
 * document's own create permission — is recorded in `failed` and the run continues. Any other
 * FORBIDDEN (view-only role, no access to the company) stops the run.
 */
function skipsTemplate(err: ServiceError): boolean {
  return isFeatureOff(err) || (err.details as { docPermission?: boolean } | undefined)?.docPermission === true;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// runDue
// ---------------------------------------------------------------------------

/**
 * Run every active, scheduled template due on or before `asOf` (+ its days in advance).
 * Automatic templates are entered (dated on their scheduled date) and advanced; remind-only
 * templates come back as reminders without posting; 'never' templates are skipped. A template
 * whose document fails to post (e.g. closed period) is reported in `failed`, keeps the reason
 * (lastError) and is left due — it never blocks the others.
 */
export async function runDue(
  ctx: ServiceContext,
  asOf: Date = todayUtcMidnight(),
): Promise<{
  generated: GeneratedDoc[];
  reminders: TemplateReminder[];
  failed: RunFailure[];
  skippedDates: SkippedOccurrence[];
}> {
  // "Due on or before asOf" is a whole calendar day: anything dated during asOf's (UTC) day is
  // due, so a date stored with a time-of-day (e.g. local midnight) is not skipped.
  const asOfDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
  const dueBy = new Date(asOfDay.getTime() + 86_400_000 - 1);
  const candidates = await ctx.db
    .select()
    .from(recurringTemplates)
    .where(
      and(
        eq(recurringTemplates.companyId, ctx.companyId),
        eq(recurringTemplates.isActive, true),
        // Upper bound: the furthest a template may be entered in advance (filtered per row below).
        lte(recurringTemplates.nextRunDate, new Date(dueBy.getTime() + 366 * 86_400_000)),
      ),
    );

  const generated: GeneratedDoc[] = [];
  const reminders: TemplateReminder[] = [];
  const failed: RunFailure[] = [];
  const skippedByTemplate = new Map<string, SkippedOccurrence>();
  const addSkipped = (doc: GeneratedDoc) => {
    if (!doc.skippedDates.length) return;
    const cur = skippedByTemplate.get(doc.templateId);
    if (cur) cur.dates = [...new Set([...cur.dates, ...doc.skippedDates])].sort();
    else {
      skippedByTemplate.set(doc.templateId, {
        templateId: doc.templateId,
        templateName: doc.templateName,
        docType: doc.docType,
        dates: [...doc.skippedDates],
      });
    }
  };

  for (const template of candidates) {
    if (!template.nextRunDate) continue;
    if (template.mode === 'never' || template.frequency === 'never') continue;
    if (template.remaining === 0) continue;
    const advance = template.daysInAdvance ?? 0;
    if (daysBefore(template.nextRunDate, advance).getTime() > dueBy.getTime()) continue;

    if (template.mode === 'remind') {
      reminders.push({
        templateId: template.id,
        templateName: template.name,
        docType: template.docType as DocType,
        dueDate: template.nextRunDate,
      });
      continue;
    }
    // Each occurrence due by asOf (its days in advance included) is entered in turn, each in its own
    // locked transaction; overdue occurrences before today are recorded in skippedDates instead of
    // posted unattended.
    let runDate: Date | null = template.nextRunDate;
    for (let n = 0; n < MAX_ENTRIES_PER_RUN && runDate && daysBefore(runDate, advance).getTime() <= dueBy.getTime(); n++) {
      const expected: Date = runDate;
      let doc: GeneratedDoc | null;
      try {
        doc = await enterLocked(ctx, template.id, asOf, (cur) =>
          cur.isActive &&
          cur.mode === 'automatic' &&
          cur.frequency !== 'never' &&
          cur.remaining !== 0 &&
          cur.nextRunDate !== null &&
          cur.nextRunDate.getTime() === expected.getTime()
            ? { runDate: expected, fromDate: expected }
            : null, // already entered (or changed) by an overlapping run
          asOfDay,
        );
      } catch (err) {
        if (err instanceof ServiceError && err.code === 'FORBIDDEN' && !skipsTemplate(err)) throw err;
        failed.push({ templateId: template.id, templateName: template.name, error: errMessage(err) });
        await recordFailure(ctx, template.id, errMessage(err));
        break;
      }
      if (!doc) break;
      generated.push(doc);
      addSkipped(doc);
      const [after] = await ctx.db
        .select({ nextRunDate: recurringTemplates.nextRunDate, remaining: recurringTemplates.remaining, isActive: recurringTemplates.isActive })
        .from(recurringTemplates)
        .where(and(eq(recurringTemplates.id, template.id), eq(recurringTemplates.companyId, ctx.companyId)));
      runDate = after && after.isActive && after.remaining !== 0 ? after.nextRunDate : null;
    }
  }

  return { generated, reminders, failed, skippedDates: [...skippedByTemplate.values()] };
}

// ---------------------------------------------------------------------------
// runTemplateNow / runGroup
// ---------------------------------------------------------------------------

/**
 * Enter a single template now (QB "Enter Transaction"). Dated `date` when given, else its
 * scheduled date when that is still ahead but within its days in advance (December's rent entered
 * from the November 26 reminder is dated December 1, not in November), else today. Advances the
 * schedule and counts toward "number remaining".
 */
export function enterNowDate(
  row: { nextRunDate: Date | null; frequency: string; daysInAdvance: number | null },
  today: Date,
): Date {
  if (!row.nextRunDate || row.frequency === 'never') return today;
  const ahead = row.nextRunDate.getTime() > today.getTime();
  return ahead && daysBefore(row.nextRunDate, row.daysInAdvance ?? 0).getTime() <= today.getTime() ? row.nextRunDate : today;
}

export interface RunTemplateNowOptions {
  /** Expected nextRunDate shown on screen (Date, ISO string, or null). Refuses with CONFLICT if moved. */
  expectedNextRunDate?: Date | string | null;
  /** True when entering a previously skipped overdue date (does not advance nextRunDate). */
  enterMissedDate?: boolean;
}

export async function runTemplateNow(
  ctx: ServiceContext,
  id: string,
  date?: Date,
  opts?: RunTemplateNowOptions,
): Promise<GeneratedDoc> {
  const now = new Date();
  const hasExpected = opts !== undefined && opts.expectedNextRunDate !== undefined;
  const expectedIso = hasExpected
    ? opts.expectedNextRunDate === null
      ? null
      : utcDayIso(parseRunDate(opts.expectedNextRunDate))
    : undefined;
  const doc = await enterLocked(ctx, id, now, (cur) => {
    if (!cur.isActive) throw validation('This memorized transaction is inactive. Make it active to enter it.');
    if (cur.remaining === 0) throw validation('No entries remain for this memorized transaction.');
    const curNextIso = utcDayIso(cur.nextRunDate);
    if (hasExpected && curNextIso !== expectedIso) {
      throw new ServiceError(
        'CONFLICT',
        `"${cur.name}" has already been entered or rescheduled (next date is now ${curNextIso ?? 'none'}). Refresh the list before entering it again.`,
        { templateId: cur.id, expectedNextRunDate: expectedIso, actualNextRunDate: curNextIso },
      );
    }
    const storedSkipped = templateSkippedDates(cur.template as Record<string, unknown>);
    const dateIso = date ? utcDayIso(date) : null;
    if (opts?.enterMissedDate) {
      if (!date || !dateIso || !storedSkipped.includes(dateIso)) {
        throw new ServiceError(
          'CONFLICT',
          `The missed occurrence for "${cur.name}" (${dateIso ?? 'unknown date'}) has already been entered or dismissed.`,
          { templateId: cur.id, missedDate: dateIso },
        );
      }
      return { runDate: date, fromDate: date, missedIso: dateIso };
    }
    if (date && dateIso && storedSkipped.includes(dateIso)) {
      return { runDate: date, fromDate: date, missedIso: dateIso };
    }
    const runDate = date ?? enterNowDate(cur, todayUtcMidnight(now));
    return { runDate, fromDate: cur.nextRunDate ?? runDate };
  });
  if (!doc) throw validation('This memorized transaction could not be entered.');
  return doc;
}

export interface RunGroupOptions {
  /** Expected nextRunDate per template id shown on screen; refuses with CONFLICT if a template already moved. */
  expectedNextRunDates?: Record<string, Date | string | null>;
}

/** Enter every active template in a memorized group now (QB "Enter Group"). */
export async function runGroup(
  ctx: ServiceContext,
  groupName: string,
  opts?: RunGroupOptions,
): Promise<{ generated: GeneratedDoc[]; failed: RunFailure[]; skippedDates: SkippedOccurrence[] }> {
  const rows = await ctx.db
    .select()
    .from(recurringTemplates)
    .where(
      and(
        eq(recurringTemplates.companyId, ctx.companyId),
        eq(recurringTemplates.groupName, groupName),
        eq(recurringTemplates.isActive, true),
      ),
    );
  if (rows.length === 0) throw notFound('Memorized group');
  const expectedMap = opts?.expectedNextRunDates;
  // Pre-check before posting anything so a stale group click fails cleanly with CONFLICT rather
  // than partially entering the group when a template already moved. Each row is also re-checked
  // atomically under its FOR UPDATE lock inside runTemplateNow.
  if (expectedMap) {
    for (const t of rows) {
      if (t.remaining === 0) continue;
      if (!Object.prototype.hasOwnProperty.call(expectedMap, t.id)) continue;
      const raw = expectedMap[t.id];
      const expectedIso = raw === null ? null : utcDayIso(parseRunDate(raw));
      const actualIso = utcDayIso(t.nextRunDate);
      if (actualIso !== expectedIso) {
        throw new ServiceError(
          'CONFLICT',
          `"${t.name}" in group "${groupName}" has already been entered or rescheduled (next date is now ${actualIso ?? 'none'}). Refresh the list before entering the group again.`,
          { templateId: t.id, groupName, expectedNextRunDate: expectedIso, actualNextRunDate: actualIso },
        );
      }
    }
  }
  const generated: GeneratedDoc[] = [];
  const failed: RunFailure[] = [];
  const skippedDates: SkippedOccurrence[] = [];
  for (const t of rows) {
    if (t.remaining === 0) continue;
    try {
      const hasExpected = expectedMap !== undefined && Object.prototype.hasOwnProperty.call(expectedMap, t.id);
      const doc = await runTemplateNow(
        ctx,
        t.id,
        undefined,
        hasExpected ? { expectedNextRunDate: expectedMap![t.id] } : undefined,
      );
      generated.push(doc);
      if (doc.skippedDates.length > 0) {
        skippedDates.push({
          templateId: doc.templateId,
          templateName: doc.templateName,
          docType: doc.docType,
          dates: [...doc.skippedDates],
        });
      }
    } catch (err) {
      if (err instanceof ServiceError && err.code === 'FORBIDDEN' && !skipsTemplate(err)) throw err;
      if (err instanceof ServiceError && err.code === 'CONFLICT' && generated.length === 0) throw err;
      failed.push({ templateId: t.id, templateName: t.name, error: errMessage(err) });
    }
  }
  return { generated, failed, skippedDates };
}
