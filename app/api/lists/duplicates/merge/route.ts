/**
 * POST /api/lists/duplicates/merge
 *
 * Executes single or batch duplicate merges by delegating to Ironbooks' authoritative
 * `mergeVendors`, `mergeCustomers`, and `mergeAccounts` services. Enforces both Lists:delete
 * (Merge Entries) and the owning list's delete permission (matching POST /api/merge).
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requirePermission } from '@/lib/services/access';
import { mergeDuplicatePairs } from '@/lib/services/lists/duplicateFinder';
import { duplicateMergeSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

const OWNER_ACTIVITY = {
  customer: 'customers.center',
  vendor: 'vendors.center',
  account: 'accounting.chart_of_accounts',
} as const;

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await req.json().catch(() => null);
    const parsed = duplicateMergeSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }

    const { type, fromId, toId, merges } = parsed.data;
    requirePermission(ctx, 'lists.merge', 'delete');
    requirePermission(ctx, OWNER_ACTIVITY[type], 'delete');

    const pairs = merges ?? [{ fromId: fromId!, toId: toId! }];
    const result = await mergeDuplicatePairs(ctx, type, pairs);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'POST /api/lists/duplicates/merge');
  }
}
