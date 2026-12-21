/** GET /api/accountant/closing-date-exceptions?from=&to= — Closing Date Exception report
 * (changes made on/before the closing date with the closing-date password).
 *
 * Agent-only: no screen calls this route. The screens show the standard report
 * closing-date-exceptions (/reports/std/closing-date-exceptions), which reads the same
 * closingDateExceptionReport. It stays as the agent read accountant.closing-date-exceptions
 * (gap audit F28-09; agentOnlyReportRoutes.gf-B049.test.ts). */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { closingDateExceptionReport } from '@/lib/services/accountant/auditReports';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    return NextResponse.json(
      await closingDateExceptionReport(ctx, { from: sp.get('from'), to: sp.get('to') }),
    );
  } catch (err) {
    return routeError(err, '/api/accountant/closing-date-exceptions');
  }
}
