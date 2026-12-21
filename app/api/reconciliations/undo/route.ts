/**
 * POST /api/reconciliations/undo
 *
 * Undo the most recent COMPLETED reconciliation for a bank account
 * (QB Banking ▸ Reconcile ▸ Undo Last Reconciliation).
 *
 * Body: { bankAccountId: string }
 * Response: the reconciliation row, now with status "undone".
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { undoLastReconciliation } from '@/lib/services/reconcile';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { undoReconciliationSchema } from '@/lib/validation/reconciliations';

function errResponse(err: ServiceError): NextResponse {
  return NextResponse.json(
    { error: err.message, code: err.code, details: err.details ?? null },
    { status: serviceErrorStatus(err.code) },
  );
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const { bankAccountId, expectStatementDate } = body ?? {};
    if (!bankAccountId) {
      return NextResponse.json({ error: 'bankAccountId is required.' }, { status: 400 });
    }
    // The body as agents read it described (lib/validation/reconciliations.ts). The check above
    // answers first, so this refuses only an account id that is not text.
    const checked = undoReconciliationSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);
    const undone = await undoLastReconciliation(ctx, bankAccountId, typeof expectStatementDate === 'string' ? expectStatementDate : null);
    return NextResponse.json(undone);
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[POST /api/reconciliations/undo]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
