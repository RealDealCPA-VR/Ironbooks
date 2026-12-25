/**
 * GET /api/lists/duplicates?type=all|vendor|customer|account&minScore=0.72
 *
 * Scans active vendors, customers, and chart of accounts for near-duplicate clusters
 * with similarity scores and transaction counts.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { findDuplicateNames } from '@/lib/services/lists/duplicateFinder';
import { duplicatesQuerySchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';
import { can } from '@/lib/permissions/model';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    const rawQuery: Record<string, string> = {};
    const typeParam = sp.get('type');
    const minScoreParam = sp.get('minScore');
    if (typeParam !== null && typeParam !== '') rawQuery.type = typeParam;
    if (minScoreParam !== null && minScoreParam !== '') rawQuery.minScore = minScoreParam;

    const parsed = duplicatesQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }

    // Respect per-area visibility so restricted roles never see vendors/customers they cannot view.
    const requestedType = parsed.data.type ?? 'all';
    const minScore = parsed.data.minScore;

    if (requestedType !== 'all') {
      if (ctx.access) {
        const neededArea =
          requestedType === 'vendor' ? 'vendors' : requestedType === 'customer' ? 'customers' : 'lists';
        if (!can(ctx.access, neededArea, 'view')) {
          return NextResponse.json({ error: 'Forbidden', code: 'FORBIDDEN' }, { status: 403 });
        }
      }
      return NextResponse.json(await findDuplicateNames(ctx, { type: requestedType, minScore }));
    }

    const res = await findDuplicateNames(ctx, { type: 'all', minScore });
    if (ctx.access) {
      const canV = can(ctx.access, 'vendors', 'view');
      const canC = can(ctx.access, 'customers', 'view');
      const canA = can(ctx.access, 'lists', 'view');
      const clusters = res.clusters.filter(
        (c) => (c.type === 'vendor' && canV) || (c.type === 'customer' && canC) || (c.type === 'account' && canA),
      );
      return NextResponse.json({
        clusters,
        summary: {
          vendorClusters: clusters.filter((c) => c.type === 'vendor').length,
          customerClusters: clusters.filter((c) => c.type === 'customer').length,
          accountClusters: clusters.filter((c) => c.type === 'account').length,
          totalDuplicateRecords: clusters.reduce((s, c) => s + Math.max(0, c.items.length - 1), 0),
        },
      });
    }
    return NextResponse.json(res);
  } catch (err) {
    return routeError(err, 'GET /api/lists/duplicates');
  }
}
