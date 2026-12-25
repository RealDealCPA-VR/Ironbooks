/**
 * GET /api/reports/variance-diff — comparative P&L variance breakdown between Period A and
 * Period B: totals, $/% change, new vendors, missing recurring vendors, and top vendor/transaction
 * deltas with QuickZoom links.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { computeVarianceDiff } from '@/lib/services/varianceDiff';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    const result = await computeVarianceDiff(ctx, {
      report: sp.get('report') ?? undefined,
      accountId: sp.get('accountId') ?? undefined,
      rowId: sp.get('rowId') ?? undefined,
      rowLabel: sp.get('rowLabel') ?? undefined,
      column: sp.get('column') ?? undefined,
      columns: sp.get('columns') ?? undefined,
      compare: sp.get('compare') ?? undefined,
      dates: sp.get('dates') ?? undefined,
      from: sp.get('from') ?? undefined,
      to: sp.get('to') ?? undefined,
      compareFrom: sp.get('compareFrom') ?? undefined,
      compareTo: sp.get('compareTo') ?? undefined,
      basis: sp.get('basis') ?? undefined,
      classId: sp.get('classId') ?? undefined,
    });
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, '/api/reports/variance-diff');
  }
}
