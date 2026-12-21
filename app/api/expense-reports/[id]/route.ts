/**
 * GET    /api/expense-reports/[id]            — get report with lines.
 * POST   /api/expense-reports/[id]            — perform an action on the report.
 * PATCH  /api/expense-reports/[id]            — change a report that was not reimbursed
 *                                               { employeeId?, title?, lines? } (a field left out is kept).
 * DELETE /api/expense-reports/[id]            — delete a report that was never reimbursed (nothing
 *                                               was posted); a reimbursed one is VOIDED instead (its
 *                                               entry is reversed, the report stays on file marked void).
 *
 * PATCH and DELETE take the optional x-expected-updated-at header (the report's updatedAt as it was
 * read) and answer 409, changing nothing, when the report changed since.
 *
 * POST body:
 *   { action: 'submit' }     — transition draft → submitted
 *   { action: 'reject' }     — transition submitted → rejected (sent back; change it or delete it)
 *   { action: 'reimburse', bankAccountId?, date? }  — transition submitted → reimbursed + post GL
 *                                             (paid from bankAccountId, else the default checking account,
 *                                             dated `date` YYYY-MM-DD, else today)
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import {
  getReport,
  submitReport,
  approveAndReimburse,
  rejectReport,
  updateReport,
  deleteReport,
  voidReport,
} from '@/lib/services/expenseReports';
import { ServiceError } from '@/lib/services/_base';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import { serviceErrorStatus, requireJsonObject, assertStringFields } from '@/lib/routeErrors';
import { bodyValidationError, parseDateInput } from '@/lib/validation/helpers';
import { expenseReportActionSchema, updateExpenseReportSchema } from '@/lib/validation/expenseReports';

/**
 * The POST body as agents read it described (lib/validation/expenseReports.ts). Called once the
 * action is known, so it refuses nothing the handler let through.
 */
function checkActionBody(body: unknown): void {
  const checked = expenseReportActionSchema.safeParse(body);
  if (!checked.success) throw bodyValidationError(checked.error);
}

function errorResponse(err: unknown, prefix = 'expense-reports') {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error(`[${prefix}] unexpected error:`, err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const report = await getReport(ctx, id);
    return NextResponse.json(report);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const action = body?.action;

    if (action === 'submit') {
      checkActionBody(body);
      const updated = await submitReport(ctx, id);
      return NextResponse.json(updated);
    }

    if (action === 'reject') {
      checkActionBody(body);
      const updated = await rejectReport(ctx, id);
      return NextResponse.json(updated);
    }

    if (action === 'reimburse') {
      checkActionBody(body);
      const bankAccountId = typeof body.bankAccountId === 'string' && body.bankAccountId ? body.bankAccountId : null;
      // Real calendar days only: new Date('2026-02-30') rolls over to March 2.
      let date: Date | null = null;
      if (body.date != null && body.date !== '') {
        date = typeof body.date === 'string' ? parseDateInput(body.date) : null;
        if (!date) {
          return NextResponse.json({ error: 'The reimbursement date must be a real date (YYYY-MM-DD).', code: 'VALIDATION' }, { status: 400 });
        }
      }
      const updated = await approveAndReimburse(ctx, id, { bankAccountId, date });
      return NextResponse.json(updated);
    }

    return NextResponse.json(
      { error: `Unknown action "${action}". Valid actions: submit, reject, reimburse.`, code: 'VALIDATION' },
      { status: 400 },
    );
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    assertStringFields(body, ['title']);
    if (body.lines !== undefined && !Array.isArray(body.lines)) {
      return NextResponse.json({ error: 'lines must be a list of expense lines.', code: 'VALIDATION' }, { status: 400 });
    }
    // Same line checks as a new report (app/api/expense-reports/route.ts).
    if (Array.isArray(body.lines) && body.lines.some((l: unknown) => !l || typeof l !== 'object' || Array.isArray(l))) {
      return NextResponse.json({ error: 'Each expense line must be an object.', code: 'VALIDATION' }, { status: 400 });
    }
    const lineDate = (d: unknown) => (typeof d === 'string' ? parseDateInput(d) : null);
    if (Array.isArray(body.lines) && body.lines.some((l: Record<string, unknown>) => l.date && !lineDate(l.date))) {
      return NextResponse.json({ error: 'An expense line date is not a valid date.', code: 'VALIDATION' }, { status: 400 });
    }
    if (body.employeeId !== undefined && (typeof body.employeeId !== 'string' || !body.employeeId)) {
      return NextResponse.json({ error: 'employeeId must be the id of an employee.', code: 'VALIDATION' }, { status: 400 });
    }
    const checked = updateExpenseReportSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);

    // Record locking (0108): a change made on top of a copy someone else changed since is refused.
    const updated = await withVersionCheck(ctx, 'expense_report', id, expectedVersion(req), (c) =>
      updateReport(c, id, {
        ...(body.employeeId !== undefined ? { employeeId: body.employeeId as string } : {}),
        ...(body.title !== undefined ? { title: (body.title as string | null) ?? null } : {}),
        ...(Array.isArray(body.lines)
          ? {
              lines: body.lines.map((l: Record<string, unknown>) => ({
                accountId: l.accountId as string,
                date: l.date ? lineDate(l.date) : null,
                description: (l.description as string | null | undefined) ?? null,
                amount: l.amount as string | number,
              })),
            }
          : {}),
      }),
    );
    return NextResponse.json(updated);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    // A report with a posted reimbursement is voided (the books keep a record of it); one that was
    // never reimbursed posted nothing and is deleted. Either is refused when the report changed
    // since the copy it was asked from (record locking, 0108).
    const report = await getReport(ctx, id);
    if (report.status === 'reimbursed' || report.status === 'void') {
      const voided = await withVersionCheck(ctx, 'expense_report', id, expectedVersion(req), (c) => voidReport(c, id));
      return NextResponse.json({ action: 'void', report: voided });
    }
    const deleted = await withVersionCheck(ctx, 'expense_report', id, expectedVersion(req), (c) => deleteReport(c, id));
    return NextResponse.json({ action: 'delete', ...deleted });
  } catch (err) {
    return errorResponse(err);
  }
}
