/**
 * POST /api/accountant/client-questions/apply — bulk-reclassify answered client-question lines
 * via reclassifyLines (skip_ineligible) and stamp tickmarks as 'adjusted' or 'reviewed'.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { applyClientQuestionAnswers } from '@/lib/services/accountant/tickmarks';
import { zodErrorBody } from '@/lib/validation/helpers';
import { applyClientQuestionsSchema } from '@/lib/validation/uxReview';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const parsed = applyClientQuestionsSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await applyClientQuestionAnswers(ctx, parsed.data));
  } catch (err) {
    return routeError(err, '/api/accountant/client-questions/apply');
  }
}
