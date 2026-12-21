/**
 * GET /api/reports/pl-percent
 *   ?from=YYYY-MM-DD ?to=YYYY-MM-DD (optional) — P&L with each line as % of income.
 *
 * No screen calls this route (gap audit F19-12): P&L % of Income on screen runs the standard
 * report profit-loss-percent (StdReportView). It stays for agents (agent operation
 * reports.pl-percent), always on accrual basis; each percentage is of Total Income as that report
 * shows it (the Income section, without Other Income), and legacyReportRoutes.gf-B072.test.ts
 * keeps its numbers equal to that report's.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { profitAndLossPercentOfIncome } from '@/lib/services/reportsComparative';
import { parseDateParam, parseRange, reportError } from '../_lib';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const params = req.nextUrl.searchParams;
    const report = await profitAndLossPercentOfIncome(ctx, parseRange(params));
    return NextResponse.json(report);
  } catch (err) {
    return reportError(err, 'pl-percent');
  }
}
