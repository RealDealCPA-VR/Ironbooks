/**
 * POST /api/transactions/guardrails — real-time, non-blocking pre-save transaction guardrails
 * (duplicate detector, vendor coding memory, year-boundary typo, sign/direction checks).
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { entryGuardrailCheckSchema } from '@/lib/validation/uxGuardrails';
import { checkEntryGuardrails } from '@/lib/services/entryGuardrails';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const parsed = entryGuardrailCheckSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const result = await checkEntryGuardrails(ctx, parsed.data);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'POST /api/transactions/guardrails');
  }
}
