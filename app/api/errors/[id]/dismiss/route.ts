/**
 * POST /api/errors/:id/dismiss
 *
 * Dismisses a possible error as not a problem (a false finding). Nothing is posted: every
 * suggestion still pending for it is rejected, the dismissal is kept with its reason, and the error
 * is marked resolved. An unbalanced entry cannot be dismissed (lib/services/llmCorrector.ts
 * dismissDetection).
 *
 * Request body: { reason?: string }
 */
import { NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { dismissDetection } from '@/lib/services/llmCorrector';
import { requireJsonObject, serviceErrorStatus } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { dismissDetectionSchema } from '@/lib/validation/ai';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    // The body is optional: no body dismisses without a reason; a malformed one is refused.
    const raw = await requireJsonObject(request, { optional: true });
    const parsed = dismissDetectionSchema.safeParse(raw);
    if (!parsed.success) throw bodyValidationError(parsed.error);
    const ctx = await getServerContext();
    const result = await dismissDetection(ctx, id, { reason: parsed.data.reason ?? null });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ServiceError) {
      const status = serviceErrorStatus(err.code);
      return NextResponse.json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, { status });
    }
    console.error('[POST /api/errors/:id/dismiss]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
