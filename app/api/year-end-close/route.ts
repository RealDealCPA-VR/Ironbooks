/**
 * GET /api/year-end-close
 * The years already closed (posted closing entries) and the most recent fiscal year that has ended,
 * so the Year-End Close screen starts on that year and warns before a running year is sent.
 *
 * POST /api/year-end-close
 * Body: { fiscalYear: number }
 *
 * Runs the year-end closing process for the given fiscal year:
 *   - Aggregates all posted revenue and expense entries for the year.
 *   - Posts a single balanced closing journal entry that zeros out P&L
 *     accounts into Retained Earnings (code 3900).
 *
 * Returns the closing entry and summary figures on success.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { yearEndClose, yearEndCloseStatus } from '@/lib/services/fiscalClose';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { yearEndCloseSchema } from '@/lib/validation/fiscalClose';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code, { PERIOD_CLOSED: 409 });
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[year-end-close] error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function GET() {
  try {
    const ctx = await getServerContext();
    return NextResponse.json(await yearEndCloseStatus(ctx));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);

    const fiscalYear = Number(body.fiscalYear);
    if (!Number.isInteger(fiscalYear) || fiscalYear < 1900 || fiscalYear > 2100) {
      return NextResponse.json(
        { error: 'fiscalYear must be a valid four-digit year (1900–2100).', code: 'VALIDATION' },
        { status: 400 },
      );
    }
    // The body as agents read it described (lib/validation/fiscalClose.ts). The check above answers
    // first, and it refuses nothing that check lets through.
    const checked = yearEndCloseSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);

    const result = await yearEndClose(ctx, { fiscalYear });

    return NextResponse.json(
      {
        entryId: result.entry.id,
        entryNumber: result.entry.entryNumber,
        description: result.entry.description,
        date: result.entry.date,
        netIncome: result.netIncome,
        totalRevenue: result.totalRevenue,
        totalExpenses: result.totalExpenses,
        retainedEarnings: result.retainedEarnings,
      },
      { status: 201 },
    );
  } catch (err) {
    return errorResponse(err);
  }
}
