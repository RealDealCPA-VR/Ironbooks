/**
 * GET    /api/reconciliations/[id]  — fetch reconciliation progress.
 * PATCH  /api/reconciliations/[id]  — complete, toggle a line, or correct the statement.
 * DELETE /api/reconciliations/[id]  — cancel an in-progress reconciliation.
 *
 * PATCH request body variants:
 *
 *   Complete the reconciliation (adjust: true posts a remaining difference to Reconciliation
 *   Discrepancies first, QuickBooks' "Enter Adjustment"):
 *     { action: "complete", adjust?: boolean }

 *   Mark or un-mark many lines (Mark All / Unmark All):
 *     { action: "setClearedMany", journalEntryLineIds: string[], isCleared: boolean }
 *
 *   Toggle a journal entry line as cleared / un-cleared:
 *     { action: "toggleCleared", journalEntryLineId: string, isCleared: boolean }
 *
 *   Correct the statement balance and/or date (in-progress only):
 *     { action: "updateStatement", statementBalance?: string, statementDate?: string }
 *
 *   Record statement adjustments (auto-posted + auto-cleared, in-progress only):
 *     { action: "adjustments",
 *       serviceCharge?:  { amount: string, accountId: string },
 *       interestEarned?: { amount: string, accountId: string } }
 *
 * Every answer carries the reconciliation's version (updatedAt, drizzle/0101). A PATCH or DELETE
 * that sends it back as the x-expected-updated-at header is refused with 409, and changes nothing,
 * when someone changed the reconciliation since (lib/services/concurrency.ts). The agent's banking
 * tools send it; a request without it works as before.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError, type ServiceContext } from '@/lib/services/_base';
import { currentVersion, expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import {
  getProgress,
  completeReconciliation,
  completeWithAdjustment,
  cancelReconciliation,
  toggleCleared,
  setClearedMany,
  updateStatement,
  listClearable,
  addStatementAdjustments,
} from '@/lib/services/reconcile';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { reconciliationUpdateSchema } from '@/lib/validation/reconciliations';

/** Map ServiceErrorCode to an HTTP status. */
function errResponse(err: ServiceError): NextResponse {
  return NextResponse.json(
    { error: err.message, code: err.code, details: err.details ?? null },
    { status: serviceErrorStatus(err.code) },
  );
}

/**
 * The PATCH body as agents read it described (lib/validation/reconciliations.ts). Called once the
 * checks of the action answered, so it refuses only a value the service could not have used.
 */
function checkPatchBody(body: unknown): void {
  const checked = reconciliationUpdateSchema.safeParse(body);
  if (!checked.success) throw bodyValidationError(checked.error);
}

/**
 * Run one piece of work on the reconciliation under the version the caller last read (none: no
 * check), and answer with the version it has afterwards, so the next request can send it.
 */
function lockedWork<T extends object>(ctx: ServiceContext, id: string, req: NextRequest, fn: (c: ServiceContext) => Promise<T>) {
  return withVersionCheck(ctx, 'reconciliation', id, expectedVersion(req), async (c) => {
    const out = await fn(c);
    return { ...out, updatedAt: await currentVersion(c, 'reconciliation', id) };
  });
}

// ---------------------------------------------------------------------------
// GET /api/reconciliations/[id]
// ---------------------------------------------------------------------------
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const progress = await getProgress(ctx, id);
    return NextResponse.json({ ...progress, updatedAt: await currentVersion(ctx, 'reconciliation', id) });
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[GET /api/reconciliations/:id]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// PATCH /api/reconciliations/[id]
// ---------------------------------------------------------------------------
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const { action } = body ?? {};

    if (action === 'complete') {
      checkPatchBody(body);
      if (body?.adjust === true) {
        const reconciliation = await lockedWork(ctx, id, req, async (c) => (await completeWithAdjustment(c, id)).reconciliation);
        return NextResponse.json(reconciliation);
      }
      const completed = await lockedWork(ctx, id, req, (c) => completeReconciliation(c, id));
      return NextResponse.json(completed);
    }

    if (action === 'setClearedMany') {
      const { journalEntryLineIds, isCleared, allowAfterStatementDate } = body ?? {};
      if (!Array.isArray(journalEntryLineIds)) {
        return NextResponse.json({ error: 'journalEntryLineIds (a list) is required.' }, { status: 400 });
      }
      if (typeof isCleared !== 'boolean') {
        return NextResponse.json({ error: 'isCleared (boolean) is required.' }, { status: 400 });
      }
      checkPatchBody(body);
      return NextResponse.json(
        await lockedWork(ctx, id, req, (c) =>
          setClearedMany(c, id, journalEntryLineIds, isCleared, {
            allowAfterStatementDate: allowAfterStatementDate === true,
          }),
        ),
      );
    }

    if (action === 'toggleCleared') {
      const { journalEntryLineId, isCleared, allowAfterStatementDate } = body ?? {};
      if (!journalEntryLineId) {
        return NextResponse.json({ error: 'journalEntryLineId is required.' }, { status: 400 });
      }
      if (typeof isCleared !== 'boolean') {
        return NextResponse.json({ error: 'isCleared (boolean) is required.' }, { status: 400 });
      }
      checkPatchBody(body);
      const progress = await lockedWork(ctx, id, req, async (c) => {
        await toggleCleared(c, id, journalEntryLineId, isCleared, {
          allowAfterStatementDate: allowAfterStatementDate === true,
        });
        // Return updated progress so the client can refresh in one round-trip.
        return getProgress(c, id);
      });
      return NextResponse.json(progress);
    }

    if (action === 'updateStatement') {
      const { statementBalance, statementDate } = body ?? {};
      if (statementBalance == null && !statementDate) {
        return NextResponse.json(
          { error: 'statementBalance and/or statementDate is required.' },
          { status: 400 },
        );
      }
      checkPatchBody(body);
      const progress = await lockedWork(ctx, id, req, async (c) => {
        await updateStatement(c, id, {
          statementBalance: statementBalance ?? undefined,
          statementDate: statementDate || undefined,
        });
        // Return updated progress so the client can refresh in one round-trip.
        return getProgress(c, id);
      });
      return NextResponse.json(progress);
    }

    if (action === 'adjustments') {
      const { serviceCharge, interestEarned, exchangeRate } = body ?? {};
      if (!serviceCharge && !interestEarned) {
        return NextResponse.json(
          { error: 'serviceCharge and/or interestEarned is required.' },
          { status: 400 },
        );
      }
      checkPatchBody(body);
      const progress = await lockedWork(ctx, id, req, (c) =>
        addStatementAdjustments(c, id, {
          serviceCharge: serviceCharge ?? null,
          interestEarned: interestEarned ?? null,
          exchangeRate: exchangeRate ?? null,
        }),
      );
      return NextResponse.json(progress);
    }

    return NextResponse.json(
      {
        error: `Unknown action "${action}". Expected "complete", "toggleCleared", "setClearedMany", "updateStatement", or "adjustments".`,
      },
      { status: 400 },
    );
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[PATCH /api/reconciliations/:id]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/reconciliations/[id] — cancel an in-progress reconciliation
// ---------------------------------------------------------------------------
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    await withVersionCheck(ctx, 'reconciliation', id, expectedVersion(req), (c) => cancelReconciliation(c, id));
    return NextResponse.json({ cancelled: true });
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[DELETE /api/reconciliations/:id]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
