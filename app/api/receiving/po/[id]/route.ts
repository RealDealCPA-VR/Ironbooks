/**
 * GET /api/receiving/po/:id — ordered / received / billed per line of a purchase order.
 *
 *   Purchase Orders' Receive & Bill window calls it (gap audit F28-06) to show Received and Billed
 *   apart: a line's quantityBilled (GET /api/purchase-orders/:id) also counts what an item receipt
 *   received and nobody has billed yet. Agents read it too (agent operation receiving.po.get,
 *   lib/agent/operations/classes/purchases.ts).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { poReceivingStatus } from '@/lib/services/receiving';
import { routeError } from '@/lib/routeErrors';

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(await poReceivingStatus(ctx, id));
  } catch (err) {
    return routeError(err, 'GET /api/receiving/po/:id');
  }
}
