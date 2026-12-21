/**
 * POST /api/errors/:id/reject
 *
 * Rejects one suggestion for a possible error (it is wrong, or the problem will be fixed another
 * way): the error_corrections row becomes "rejected" and can no longer be applied. The possible
 * error stays open, so a new suggestion can be asked for (POST /api/errors/:id/analyze). The id
 * segment is the error DETECTION id; the suggestion must belong to it.
 *
 * Request body: { correctionId: string }
 */
import { NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { rejectCorrection } from '@/lib/services/llmCorrector';
import { requireJsonObject, serviceErrorStatus } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { rejectCorrectionSchema } from '@/lib/validation/ai';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const raw = await requireJsonObject(request);
    const parsed = rejectCorrectionSchema.safeParse(raw);
    if (!parsed.success) throw bodyValidationError(parsed.error);
    const ctx = await getServerContext();
    const correction = await rejectCorrection(ctx, parsed.data.correctionId, { detectionId: id });
    return NextResponse.json({ correction });
  } catch (err) {
    if (err instanceof ServiceError) {
      const status = serviceErrorStatus(err.code);
      return NextResponse.json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, { status });
    }
    console.error('[POST /api/errors/:id/reject]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
