/**
 * POST /api/accountant/reclassify/undo { batchId } — 1-click rollback of a reclassification batch.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { undoReclassifyBatch } from '@/lib/services/accountant/reclassify';
import { zodErrorBody } from '@/lib/validation/helpers';
import { reclassifyUndoSchema } from '@/lib/validation/accountant';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = reclassifyUndoSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await undoReclassifyBatch(ctx, parsed.data.batchId));
  } catch (err) {
    return routeError(err, '/api/accountant/reclassify/undo');
  }
}
