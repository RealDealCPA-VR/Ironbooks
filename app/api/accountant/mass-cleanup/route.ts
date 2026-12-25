/**
 * POST /api/accountant/mass-cleanup
 *
 * Bulk-update memos (eligible non-closed, non-reconciled, non-rebuilt lines) and/or payees
 * (strictly non-A/P, non-A/R checks, credit-card charges, direct expenses, deposits, and manual JEs).
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requirePermission } from '@/lib/services/access';
import { runMassCleanup } from '@/lib/services/accountant/massCleanup';
import { massCleanupSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    requirePermission(ctx, 'accounting.accountant_tools', 'modify');
    const body = await req.json().catch(() => null);
    const parsed = massCleanupSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const result = await runMassCleanup(ctx, parsed.data);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'POST /api/accountant/mass-cleanup');
  }
}
