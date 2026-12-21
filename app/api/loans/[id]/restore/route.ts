/**
 * POST /api/loans/:id/restore — put a loan removed from the Loan Manager back on its list
 * (DELETE /api/loans/:id removes it; its checks and bills stayed on the books either way).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { reactivateLoan } from '@/lib/services/loans';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { loanRestoreSchema } from '@/lib/validation/purchases';

type RouteContext = { params: Promise<{ id: string }> };

export async function POST(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    // No fields: the schema is here so an agent is told the body is empty.
    const parsed = loanRestoreSchema.safeParse(await requireJsonObject(req, { optional: true }));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await reactivateLoan(ctx, id));
  } catch (err) {
    return routeError(err, 'POST /api/loans/[id]/restore');
  }
}
