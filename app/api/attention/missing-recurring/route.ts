/**
 * GET /api/attention/missing-recurring[?asOf=YYYY-MM-DD&lookbackMonths=6&overdueGraceDays=5]
 *
 * Returns recurring monthly expenses, bills, invoices, and deposits that appear overdue in the
 * current month based on the company's last 3–12 months of posted history.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { missingRecurringQuerySchema } from '@/lib/validation/uxGuardrails';
import { detectMissingRecurring } from '@/lib/services/missingRecurring';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    const raw: Record<string, string> = {};
    for (const key of ['asOf', 'lookbackMonths', 'overdueGraceDays'] as const) {
      const val = sp.get(key);
      if (val !== null && val.trim() !== '') raw[key] = val;
    }
    const parsed = missingRecurringQuerySchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const result = await detectMissingRecurring(ctx, parsed.data);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'GET /api/attention/missing-recurring');
  }
}
