/**
 * GET /api/accountant/reclassify/history?limit=25 — recent reclassification batches for 1-click Undo.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { listReclassifyHistory } from '@/lib/services/accountant/reclassify';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const limitRaw = req.nextUrl.searchParams.get('limit');
    const limit = limitRaw ? Number(limitRaw) : 25;
    return NextResponse.json(await listReclassifyHistory(ctx, Number.isFinite(limit) ? limit : 25));
  } catch (err) {
    return routeError(err, '/api/accountant/reclassify/history');
  }
}
