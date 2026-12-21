/**
 * API route: /api/payments/[id]/adjacent
 *
 * GET — the payments just before and just after this one in date order (then entry order), over
 *       every payment of the company: { previous: { id, date } | null, next: { id, date } | null }.
 *       Previous / Next on the Receive Payment form (lib/services/payments.ts adjacentPayments).
 */
import { NextRequest, NextResponse } from 'next/server';
import { serviceErrorBody, serviceErrorStatus } from '@/lib/routeErrors';
import { getServerContext } from '@/lib/context';
import { adjacentPayments } from '@/lib/services/payments';
import { ServiceError } from '@/lib/services/_base';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(await adjacentPayments(ctx, id));
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json(serviceErrorBody(err), { status: serviceErrorStatus(err.code) });
    }
    console.error('[GET /api/payments/[id]/adjacent]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
