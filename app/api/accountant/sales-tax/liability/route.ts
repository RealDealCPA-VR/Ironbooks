/**
 * GET /api/accountant/sales-tax/liability?from=YYYY-MM-DD&to=YYYY-MM-DD&basis=accrual|cash
 * Sales Tax Liability report (per agency + component), tied to the GL (accrual).
 *
 * Agent-only: no screen calls this route. The screens show the standard report sales-tax-liability
 * (/reports/std/sales-tax-liability, app/reports/sales-tax redirects there), which reads the same
 * salesTaxLiabilityReport. It stays as the agent read accountant.sales-tax.liability (gap audit
 * F28-09; agentOnlyReportRoutes.gf-B049.test.ts).
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { getPreferences } from '@/lib/services/company';
import { salesTaxLiabilityReport } from '@/lib/services/accountant/salesTaxLedger';
import { dayParam } from '../../_lib';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    // Default: the company's sales tax basis preference (QB Preferences > Sales Tax).
    const qb = sp.get('basis');
    const basis = qb === 'cash' || qb === 'accrual' ? qb : (await getPreferences(ctx)).salesTaxBasis === 'cash' ? 'cash' : 'accrual';
    return NextResponse.json(
      await salesTaxLiabilityReport(ctx, {
        from: dayParam(sp.get('from'), 'from'),
        to: dayParam(sp.get('to'), 'to', true),
        basis,
      }),
    );
  } catch (err) {
    return routeError(err, '/api/accountant/sales-tax/liability');
  }
}
