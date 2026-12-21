/**
 * Expense Reports service.
 *
 * Workflow:
 *   createReport  → status "draft"  (no GL impact)
 *   submitReport  → status "submitted"
 *   approveAndReimburse → status "reimbursed" + posts GL:
 *
 *     Dr  <line.accountId>  (each expense account)   amount
 *     Cr  the bank account chosen (else 1000 Checking) total, on the date chosen (else today)
 *
 * The total is computed from the sum of all line amounts.
 * postedEntryId is stored on the expense_reports row after posting.
 *
 * Fixing a mistake (gap audit F18-03 / F37-03):
 *   updateReport  → change a report that was not reimbursed (a rejected one goes back to draft)
 *   rejectReport  → status "rejected" (submitted only; sent back to be fixed or deleted)
 *   deleteReport  → removes a report that was never reimbursed (nothing was posted)
 *   voidReport    → status "void": voids the reimbursement entry (closing date and reconciliation
 *                   rules apply); the report stays on file
 */
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import { isBankAccount } from '@/lib/accountTypes';
import type Decimal from 'decimal.js';
import { MAX_LEDGER_AMOUNT, Money, toAmountString } from '@/lib/money';
import { accounts, employees, expenseReports, expenseReportLines } from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  assertRefInCompany,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { assertNotControlLineAccount, postJournalEntry, voidJournalEntry } from './posting';
import { effectiveHomeCurrency } from './multiCurrency';
import { refuseInAccountantCopy } from './nonPostingDocs';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExpenseLineInput {
  accountId: string;
  date?: Date | null;
  description?: string | null;
  amount: string | number;
}

export interface CreateReportInput {
  employeeId: string;
  title?: string | null;
  lines: ExpenseLineInput[];
}

/** A change to a report: each field given replaces the stored one; a field left out is kept. */
export interface UpdateReportInput {
  employeeId?: string;
  title?: string | null;
  lines?: ExpenseLineInput[];
}

/** Statuses with nothing posted: the report can still be changed or deleted. */
const UNPOSTED_STATUSES = ['draft', 'submitted', 'rejected'];

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Today's local calendar day at UTC midnight. */
function todayCalendarDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/**
 * A line amount: a finite decimal rounded to cents. "NaN" / "Infinity" parse as decimals but are
 * not amounts (NaN used to be stored as the line amount and the report total).
 */
function lineAmount(raw: string | number, lineNo: number): Decimal {
  let d: Decimal;
  try {
    d = Money.of(typeof raw === 'string' ? raw.trim() : raw);
  } catch {
    throw validation(`Line ${lineNo}: the amount is not a number.`);
  }
  if (!d.isFinite()) throw validation(`Line ${lineNo}: the amount is not a number.`);
  const r = Money.round2(d);
  if (r.abs().greaterThan(MAX_LEDGER_AMOUNT)) throw validation(`Line ${lineNo}: the amount is larger than the books can hold.`);
  return r;
}

/**
 * The bank account the reimbursement is paid from: the one the caller chose, else the company's
 * 1000 Checking when that number IS a bank account, else its first active checking account. A
 * chart converted from QuickBooks has no "1000" (Checking is 10000, or unnumbered), and a "1000"
 * that is not a bank must never be credited with the reimbursement.
 */
async function reimbursementBankAccountId(ctx: ServiceContext, chosenId?: string | null): Promise<string> {
  const home = await effectiveHomeCurrency(ctx);
  const usable = (a: { type: string; subtype: string | null; isActive: boolean; currency: string | null }) =>
    isBankAccount(a) && a.isActive && (!a.currency || a.currency === home);
  const rows = await ctx.db
    .select({ id: accounts.id, code: accounts.code, type: accounts.type, subtype: accounts.subtype, isActive: accounts.isActive, currency: accounts.currency })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId))
    .orderBy(asc(accounts.code));
  if (chosenId) {
    const chosen = rows.find((a) => a.id === chosenId);
    if (!chosen) throw notFound('Bank account');
    if (!usable(chosen)) throw validation('Reimbursements are paid from an active home-currency bank account.');
    return chosen.id;
  }
  const byNumber = rows.find((a) => a.code === '1000' && usable(a));
  const fallback = byNumber ?? rows.find((a) => a.subtype === 'checking' && usable(a)) ?? rows.find(usable);
  if (!fallback) throw validation('Add a bank account to pay the reimbursement from.');
  return fallback.id;
}

// ---------------------------------------------------------------------------
// Service functions
// ---------------------------------------------------------------------------

/** The employee must be on this company's employee list. */
async function assertEmployee(ctx: ServiceContext, employeeId: string): Promise<void> {
  const [emp] = await ctx.db
    .select({ id: employees.id })
    .from(employees)
    .where(and(eq(employees.companyId, ctx.companyId), eq(employees.id, employeeId)));
  if (!emp) throw notFound('Employee');
}

/**
 * Validate the lines of a new or changed report and compute its total. Each line is rounded to
 * cents FIRST and the total is the sum of the stored lines, so the report total always equals its
 * lines (and the reimbursement, which re-adds the stored lines).
 */
async function checkLines(ctx: ServiceContext, lines: ExpenseLineInput[]): Promise<{ total: Decimal; amounts: string[] }> {
  if (!lines || lines.length === 0) throw validation('At least one expense line is required.');
  let total = Money.zero();
  const amounts: string[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.accountId) throw validation(`Line ${i + 1}: accountId is required.`);
    // The account must belong to THIS company (never store another company's account id).
    await assertRefInCompany(ctx, accounts, line.accountId, `Line ${i + 1}: Account`);
    const [acct] = await ctx.db
      .select({ type: accounts.type, subtype: accounts.subtype, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, line.accountId)));
    // A/R and A/P need a customer / vendor name and non-posting accounts take no amounts: the
    // reimbursement could never post, so refuse the line now rather than at approval.
    assertNotControlLineAccount(acct, `Line ${i + 1}`);
    if (acct.subtype === 'non_posting') {
      throw validation(`Line ${i + 1}: "${acct.name}" is a non-posting account and cannot hold an expense.`);
    }
    const amt = lineAmount(line.amount, i + 1);
    if (amt.isNegative()) throw validation(`Line ${i + 1}: amount cannot be negative.`);
    if (amt.isZero()) throw validation(`Line ${i + 1}: amount must be greater than zero.`);
    total = total.plus(amt);
    amounts.push(toAmountString(amt));
  }
  if (total.greaterThan(MAX_LEDGER_AMOUNT)) throw validation('The report total is larger than the books can hold.');
  return { total, amounts };
}

/**
 * Create a new expense report in "draft" status.
 * Total is computed from the provided lines. No GL entry is posted.
 */
export async function createReport(ctx: ServiceContext, input: CreateReportInput) {
  if (!input.employeeId) throw validation('employeeId is required.');
  if (!input.lines || input.lines.length === 0) throw validation('At least one expense line is required.');

  // Verify employee belongs to this company.
  await assertEmployee(ctx, input.employeeId);

  // Validate line amounts and compute total.
  const { total, amounts } = await checkLines(ctx, input.lines);

  return inTransaction(ctx, async (tx) => {
    const [report] = await tx.db
      .insert(expenseReports)
      .values({
        companyId: tx.companyId,
        employeeId: input.employeeId,
        title: input.title?.trim() ?? null,
        status: 'draft',
        total: toAmountString(total),
      })
      .returning();

    // Insert lines.
    await tx.db.insert(expenseReportLines).values(
      input.lines.map((line, idx) => ({
        expenseReportId: report.id,
        accountId: line.accountId,
        date: line.date ?? null,
        description: line.description?.trim() ?? null,
        amount: amounts[idx],
        lineOrder: idx,
      })),
    );

    await writeAudit(tx, {
      action: 'create',
      entityType: 'expense_report',
      entityId: report.id,
      newValues: { employeeId: input.employeeId, total: toAmountString(total), status: 'draft' },
    });

    return report;
  });
}

/** List all expense reports for the active company, ordered newest first. */
export async function listReports(ctx: ServiceContext) {
  return ctx.db
    .select()
    .from(expenseReports)
    .where(eq(expenseReports.companyId, ctx.companyId))
    .orderBy(desc(expenseReports.createdAt));
}

/** Get a single expense report with its lines. */
export async function getReport(ctx: ServiceContext, id: string) {
  const report = await reportRow(ctx, id);
  const lines = await reportLines(ctx, id);
  return { ...report, lines };
}

/**
 * Submit an expense report for approval.
 * Allowed transition: draft → submitted.
 */
export async function submitReport(ctx: ServiceContext, id: string) {
  const [report] = await ctx.db
    .select()
    .from(expenseReports)
    .where(and(eq(expenseReports.companyId, ctx.companyId), eq(expenseReports.id, id)));
  if (!report) throw notFound('Expense report');
  if (report.status !== 'draft') {
    throw validation(`Cannot submit a report with status "${report.status}". Only draft reports can be submitted.`);
  }

  // Conditional on the status so a concurrent submit/approve can't move the report twice.
  const [updated] = await ctx.db
    .update(expenseReports)
    .set({ status: 'submitted', submittedAt: new Date() })
    .where(and(eq(expenseReports.id, id), eq(expenseReports.companyId, ctx.companyId), eq(expenseReports.status, 'draft')))
    .returning();
  if (!updated) {
    throw new ServiceError('CONFLICT', 'This expense report was changed by another request. Reload and try again.');
  }

  await writeAudit(ctx, {
    action: 'update',
    entityType: 'expense_report',
    entityId: id,
    oldValues: { status: 'draft' },
    newValues: { status: 'submitted' },
  });

  return updated;
}

/**
 * Approve and reimburse an expense report.
 * Allowed transition: submitted → reimbursed.
 *
 * Posts GL:
 *   Dr  <line.accountId>  (expense)   per-line amount
 *   Cr  bank account (chosen, else 1000 Checking / first checking)  total reimbursement
 *
 * Dated `opts.date` (the day the employee is paid back, chosen in the Reimburse window), else
 * today. Stores postedEntryId on the report row.
 */
export async function approveAndReimburse(
  ctx: ServiceContext,
  id: string,
  opts: { bankAccountId?: string | null; date?: Date | null } = {},
) {
  if (opts.date && Number.isNaN(opts.date.getTime())) throw validation('The reimbursement date is not a date.');
  const [report] = await ctx.db
    .select()
    .from(expenseReports)
    .where(and(eq(expenseReports.companyId, ctx.companyId), eq(expenseReports.id, id)));
  if (!report) throw notFound('Expense report');
  if (report.status !== 'submitted') {
    throw validation(`Cannot reimburse a report with status "${report.status}". Only submitted reports can be reimbursed.`);
  }

  const lines = await ctx.db
    .select()
    .from(expenseReportLines)
    .where(eq(expenseReportLines.expenseReportId, id))
    .orderBy(expenseReportLines.lineOrder);

  if (lines.length === 0) throw validation('Cannot reimburse an expense report with no lines.');

  // Re-compute total from lines as the authoritative source.
  let total = Money.zero();
  for (const line of lines) {
    total = total.plus(Money.of(line.amount));
  }
  if (total.isZero()) throw validation('Total reimbursement amount is zero.');

  const checkingId = await reimbursementBankAccountId(ctx, opts.bankAccountId);

  return inTransaction(ctx, async (tx) => {
    // Claim the report first (conditional on 'submitted') so two concurrent approvals can never
    // both post a reimbursement; the loser gets CONFLICT and its transaction rolls back.
    const [claimed] = await tx.db
      .update(expenseReports)
      .set({ status: 'reimbursed' })
      .where(and(eq(expenseReports.id, id), eq(expenseReports.companyId, tx.companyId), eq(expenseReports.status, 'submitted')))
      .returning({ id: expenseReports.id });
    if (!claimed) {
      throw new ServiceError('CONFLICT', 'This expense report was already reimbursed or changed by another request.');
    }

    // Build posting lines: one debit per expense line, one credit to Checking.
    const postingLines: Array<{
      accountId: string;
      debit?: string;
      credit?: string;
      memo?: string | null;
    }> = lines.map((line) => ({
      accountId: line.accountId,
      debit: toAmountString(Money.of(line.amount)),
      memo: line.description ?? null,
    }));

    postingLines.push({
      accountId: checkingId,
      credit: toAmountString(total),
      memo: `Reimbursement — ${report.title ?? report.id.slice(0, 8)}`,
    });

    const entry = await postJournalEntry(tx, {
      // The day chosen, as a calendar day at UTC midnight (the stored-date convention); else
      // today's calendar day on this computer: `new Date()` is the current instant, already
      // tomorrow in the evening west of UTC.
      date: opts.date
        ? new Date(Date.UTC(opts.date.getUTCFullYear(), opts.date.getUTCMonth(), opts.date.getUTCDate()))
        : todayCalendarDay(),
      description: `Expense reimbursement — ${report.title ?? report.id.slice(0, 8)}`,
      reference: report.id.slice(0, 8),
      sourceRef: `expense_report:${report.id}`,
      lines: postingLines,
    });

    // Update report: status → reimbursed, total (recalculated), postedEntryId, approvedBy.
    const [updated] = await tx.db
      .update(expenseReports)
      .set({
        status: 'reimbursed',
        total: toAmountString(total),
        postedEntryId: entry.id,
        approvedBy: tx.userId ?? null,
      })
      .where(eq(expenseReports.id, id))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'expense_report',
      entityId: id,
      oldValues: { status: 'submitted' },
      newValues: { status: 'reimbursed', postedEntryId: entry.id, total: toAmountString(total) },
    });

    // Return report with lines.
    return { ...updated, lines };
  });
}

// ---------------------------------------------------------------------------
// Fixing a mistake: change, reject, delete, void
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The report row of this company (a malformed id is "not found", not a Postgres uuid error). */
async function reportRow(ctx: ServiceContext, id: string) {
  if (!UUID_RE.test(String(id))) throw notFound('Expense report');
  const [report] = await ctx.db
    .select()
    .from(expenseReports)
    .where(and(eq(expenseReports.companyId, ctx.companyId), eq(expenseReports.id, id)));
  if (!report) throw notFound('Expense report');
  return report;
}

async function reportLines(ctx: ServiceContext, id: string) {
  return ctx.db
    .select()
    .from(expenseReportLines)
    .where(eq(expenseReportLines.expenseReportId, id))
    .orderBy(expenseReportLines.lineOrder);
}

/** "First Last" of the employee, for the audit trail (the Voided/Deleted report shows it as the name). */
async function employeeName(ctx: ServiceContext, employeeId: string): Promise<string | null> {
  const [e] = await ctx.db
    .select({ first: employees.firstName, last: employees.lastName })
    .from(employees)
    .where(and(eq(employees.companyId, ctx.companyId), eq(employees.id, employeeId)));
  return e ? `${e.first ?? ''} ${e.last ?? ''}`.trim() || null : null;
}

/** Why a report that was posted cannot be changed or deleted, by its status. */
function refusePosted(status: string, what: 'changed' | 'deleted'): never {
  if (status === 'reimbursed') {
    throw new ServiceError(
      'CONFLICT',
      `This report was reimbursed and posted to the books, so it can't be ${what}. Void it instead: its entry is reversed and the report stays on file marked void.`,
    );
  }
  if (status === 'void') throw new ServiceError('CONFLICT', `This report was voided. A voided report stays on file and can't be ${what}.`);
  throw new ServiceError('CONFLICT', `A report with status "${status}" can't be ${what}.`);
}

/**
 * Change a report that was not reimbursed (draft, submitted or rejected). Each field given
 * replaces the stored one (the lines all together); a field left out is kept. A rejected report
 * goes back to draft, to be submitted again; a draft or submitted one keeps its status. Nothing is
 * posted, so no closing date applies.
 */
export async function updateReport(ctx: ServiceContext, id: string, input: UpdateReportInput) {
  const report = await reportRow(ctx, id);
  if (!UNPOSTED_STATUSES.includes(report.status) || report.postedEntryId) refusePosted(report.status, 'changed');

  const employeeId = input.employeeId !== undefined ? input.employeeId : report.employeeId;
  if (!employeeId) throw validation('employeeId is required.');
  if (employeeId !== report.employeeId) await assertEmployee(ctx, employeeId);
  const checked = input.lines !== undefined ? await checkLines(ctx, input.lines) : null;
  const title = input.title !== undefined ? input.title?.trim() || null : report.title;
  const status = report.status === 'rejected' ? 'draft' : report.status;

  return inTransaction(ctx, async (tx) => {
    // Conditional on the report still being unposted, so a reimbursement that ran meanwhile is
    // never changed under its entry.
    const [updated] = await tx.db
      .update(expenseReports)
      .set({
        employeeId,
        title,
        status,
        ...(checked ? { total: toAmountString(checked.total) } : {}),
        ...(status === 'draft' && report.status === 'rejected' ? { submittedAt: null } : {}),
      })
      .where(
        and(
          eq(expenseReports.id, id),
          eq(expenseReports.companyId, tx.companyId),
          eq(expenseReports.status, report.status),
          isNull(expenseReports.postedEntryId),
        ),
      )
      .returning();
    if (!updated) {
      throw new ServiceError('CONFLICT', 'This expense report was changed by another request. Reload and try again.');
    }

    if (checked && input.lines) {
      await tx.db.delete(expenseReportLines).where(eq(expenseReportLines.expenseReportId, id));
      await tx.db.insert(expenseReportLines).values(
        input.lines.map((line, idx) => ({
          expenseReportId: id,
          accountId: line.accountId,
          date: line.date ?? null,
          description: line.description?.trim() ?? null,
          amount: checked.amounts[idx],
          lineOrder: idx,
        })),
      );
    }

    await writeAudit(tx, {
      action: 'update',
      entityType: 'expense_report',
      entityId: id,
      oldValues: { employeeId: report.employeeId, title: report.title, total: report.total, status: report.status },
      newValues: { employeeId, title, total: updated.total, status, ...(checked ? { linesReplaced: input.lines!.length } : {}) },
    });

    return { ...updated, lines: await reportLines(tx, id) };
  });
}

/**
 * Reject a submitted report (the approver sends it back). Nothing was posted. The report can then
 * be changed (it goes back to draft) and submitted again, or deleted.
 */
export async function rejectReport(ctx: ServiceContext, id: string) {
  const report = await reportRow(ctx, id);
  if (report.status !== 'submitted') {
    throw validation(`Cannot reject a report with status "${report.status}". Only submitted reports can be rejected.`);
  }
  return inTransaction(ctx, async (tx) => {
    const [updated] = await tx.db
      .update(expenseReports)
      .set({ status: 'rejected' })
      .where(and(eq(expenseReports.id, id), eq(expenseReports.companyId, tx.companyId), eq(expenseReports.status, 'submitted')))
      .returning();
    if (!updated) {
      throw new ServiceError('CONFLICT', 'This expense report was changed by another request. Reload and try again.');
    }
    await writeAudit(tx, {
      action: 'update',
      entityType: 'expense_report',
      entityId: id,
      oldValues: { status: 'submitted' },
      newValues: { status: 'rejected' },
    });
    return updated;
  });
}

/**
 * Delete a report that was never reimbursed (draft, submitted or rejected): nothing was posted, so
 * the report and its lines are removed. The audit trail keeps what it held (the Voided/Deleted
 * Transactions report lists it). A reimbursed report is voided instead (voidReport).
 */
export async function deleteReport(ctx: ServiceContext, id: string) {
  return inTransaction(ctx, async (tx) => {
    // Read in the transaction: a double-clicked delete removes (and audits) it once.
    const report = await reportRow(tx, id);
    if (!UNPOSTED_STATUSES.includes(report.status) || report.postedEntryId) refusePosted(report.status, 'deleted');
    const lines = await reportLines(tx, id);
    await tx.db.delete(expenseReportLines).where(eq(expenseReportLines.expenseReportId, id));
    const [gone] = await tx.db
      .delete(expenseReports)
      .where(
        and(
          eq(expenseReports.id, id),
          eq(expenseReports.companyId, tx.companyId),
          inArray(expenseReports.status, UNPOSTED_STATUSES),
          isNull(expenseReports.postedEntryId),
        ),
      )
      .returning({ id: expenseReports.id });
    if (!gone) {
      throw new ServiceError('CONFLICT', 'This expense report was changed by another request. Reload and try again.');
    }
    await writeAudit(tx, {
      action: 'delete',
      entityType: 'expense_report',
      entityId: id,
      oldValues: {
        employeeId: report.employeeId,
        payeeName: await employeeName(tx, report.employeeId),
        title: report.title,
        description: report.title,
        status: report.status,
        total: report.total,
        date: report.createdAt,
        lines: lines.map((l) => ({ accountId: l.accountId, date: l.date, description: l.description, amount: l.amount })),
      },
    });
    return { id, deleted: true as const };
  });
}

/**
 * Void a reimbursed report: its reimbursement entry is voided (voidJournalEntry: the closing date
 * and a completed bank reconciliation are respected) and the report stays on file with status
 * "void". Voiding a void report again changes nothing.
 */
export async function voidReport(ctx: ServiceContext, id: string) {
  return inTransaction(ctx, async (tx) => {
    // Read in the transaction: a double-submitted void voids (and audits) it once.
    const report = await reportRow(tx, id);
    if (report.status === 'void') return { ...report, lines: await reportLines(tx, id) };
    if (report.status !== 'reimbursed') {
      throw validation(
        `Cannot void a report with status "${report.status}". Only a reimbursed report is voided; a report that was never reimbursed has nothing posted, so delete it instead.`,
      );
    }
    if (!report.postedEntryId) {
      // Condense Data summarized its entry away (lib/services/condense.ts clears the link).
      throw new ServiceError(
        'CONFLICT',
        "This report's reimbursement entry is no longer in the books on its own (Condense Data summarized it), so it can't be voided.",
      );
    }
    // The changes file of an Accountant's Copy cannot carry expense reports, and the register's
    // Void reaches this in the copy (the Expense Reports routes are refused there).
    await refuseInAccountantCopy(tx, 'Voiding an expense report', 'Your client can void it in the company file.');
    await voidJournalEntry(tx, report.postedEntryId);
    const [updated] = await tx.db
      .update(expenseReports)
      .set({ status: 'void' })
      .where(and(eq(expenseReports.id, id), eq(expenseReports.companyId, tx.companyId), eq(expenseReports.status, 'reimbursed')))
      .returning();
    if (!updated) {
      throw new ServiceError('CONFLICT', 'This expense report was changed by another request. Reload and try again.');
    }
    await writeAudit(tx, {
      action: 'void',
      entityType: 'expense_report',
      entityId: id,
      oldValues: {
        status: 'reimbursed',
        payeeName: await employeeName(tx, report.employeeId),
        description: report.title,
        total: report.total,
        postedEntryId: report.postedEntryId,
        reference: report.id.slice(0, 8),
      },
      newValues: { status: 'void' },
    });
    return { ...updated, lines: await reportLines(tx, id) };
  });
}
