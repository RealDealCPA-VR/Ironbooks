/**
 * POST /api/accountant/client-questions/import — re-import client answers and optional
 * suggested accounts from an edited "Ask the Client" CSV packet. Preserves 'needs_client'
 * status so the bookkeeper reviews before clicking Apply & Reclassify.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { importClientQuestionsCsv } from '@/lib/services/accountant/tickmarks';
import { zodErrorBody } from '@/lib/validation/helpers';
import { importClientQuestionsCsvSchema } from '@/lib/validation/uxReview';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const parsed = importClientQuestionsCsvSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await importClientQuestionsCsv(ctx, parsed.data));
  } catch (err) {
    return routeError(err, '/api/accountant/client-questions/import');
  }
}
