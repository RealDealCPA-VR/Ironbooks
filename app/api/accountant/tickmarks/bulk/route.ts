/**
 * POST /api/accountant/tickmarks/bulk — upsert up to 500 review tickmarks in one transaction.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { bulkUpsertTickmarks } from '@/lib/services/accountant/tickmarks';
import { zodErrorBody } from '@/lib/validation/helpers';
import { bulkUpsertTickmarksSchema } from '@/lib/validation/uxReview';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const parsed = bulkUpsertTickmarksSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await bulkUpsertTickmarks(ctx, parsed.data.items));
  } catch (err) {
    return routeError(err, '/api/accountant/tickmarks/bulk');
  }
}
