/** GET /api/accountant/voided-deleted?from=&to=&detail=1 — Voided/Deleted Transactions
 * Summary (or Detail with the original values). Dates filter WHEN the void/delete happened.
 *
 * Agent-only: no screen calls this route. The screens show the standard reports
 * voided-deleted-summary / voided-deleted-detail (/reports/std/..., app/reports/voided-deleted
 * redirects there), which read the same voidedDeletedTransactions. It stays as the agent read
 * accountant.voided-deleted (gap audit F28-09; agentOnlyReportRoutes.gf-B049.test.ts). */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { voidedDeletedTransactions } from '@/lib/services/accountant/auditReports';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    return NextResponse.json(
      await voidedDeletedTransactions(ctx, {
        // Calendar days are read in the company's time zone (the service resolves them).
        from: sp.get('from'),
        to: sp.get('to'),
        detail: sp.get('detail') === '1',
      }),
    );
  } catch (err) {
    return routeError(err, '/api/accountant/voided-deleted');
  }
}
