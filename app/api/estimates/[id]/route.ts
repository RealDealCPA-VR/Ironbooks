/**
 * GET   /api/estimates/:id           — fetch estimate with lines.
 * PATCH /api/estimates/:id           — update status (body: { status }), or — when the body
 *                                      carries `lines` — edit the whole estimate (wave2 sales C1).
 * POST  /api/estimates/:id           — action dispatch:
 *          { action: 'convert' }                              — one-shot full conversion
 *          { action: 'progress', percent }                    — bill % of the entire estimate
 *          { action: 'progress', remaining: true }            — bill everything not billed yet
 *          { action: 'progress', lines: [{lineId, percent|quantity|amount}] } — selected lines
 *          (lineAmounts: [{lineId,amount}] still accepted). Billing over 100% of a line answers
 *          409 { code: 'PROGRESS_OVERBILL' }; resend with allowOverBilling: true to save anyway.
 *          { action: 'void' }                                 — void the estimate (also PATCH { status: 'void' })
 * DELETE /api/estimates/:id          — delete the estimate (refused while an invoice made from it stands)
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import {
  getEstimate,
  updateEstimateStatus,
  convertToInvoice,
  createProgressInvoice,
  updateEstimate,
  voidEstimate,
  deleteEstimate,
  PROGRESS_OVERBILL_WARNING,
  type EstimateStatus,
} from '@/lib/services/estimates';
import { routeErrorWithWarnings } from '@/lib/salesRouteErrors';
import { ServiceError } from '@/lib/services/_base';
import { bodyValidationError, parseDateInput, zodErrorBody } from '@/lib/validation/helpers';
import { createEstimateSchema, estimateActionSchema } from '@/lib/validation/estimates';
import { requireJsonObject } from '@/lib/routeErrors';

function errorResponse(err: unknown) {
  // Over-billing an estimate line is a soft warning (QB asks, then lets you go ahead).
  if (
    err instanceof ServiceError &&
    (err.details as { warning?: unknown } | undefined)?.warning === PROGRESS_OVERBILL_WARNING
  ) {
    return NextResponse.json(
      { error: err.message, code: PROGRESS_OVERBILL_WARNING, details: err.details },
      { status: 409 },
    );
  }
  return routeErrorWithWarnings(err, 'estimates/[id]');
}

/**
 * The POST body as agents read it described (lib/validation/estimates.ts estimateActionSchema).
 * Called once the checks of the action answered, so it refuses nothing they let through.
 */
function checkActionBody(body: unknown): void {
  const checked = estimateActionSchema.safeParse(body);
  if (!checked.success) throw bodyValidationError(checked.error);
}

type Num = string | number;
const numOrNull = (v: unknown): Num | null =>
  typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? (v as Num) : null;

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const estimate = await getEstimate(ctx, id);
    return NextResponse.json(estimate);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const { status } = body;

    // Full edit (C1): the body is a complete estimate form.
    if (Array.isArray(body?.lines)) {
      const parsed = createEstimateSchema.safeParse(body);
      if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
      return NextResponse.json(await withVersionCheck(ctx, 'estimate', id, expectedVersion(req), (c) => updateEstimate(c, id, parsed.data)));
    }

    if (!status) {
      return NextResponse.json({ error: 'Missing required field: status' }, { status: 400 });
    }

    const updated = await withVersionCheck(ctx, 'estimate', id, expectedVersion(req), (c) =>
      status === 'void' ? voidEstimate(c, id) : updateEstimateStatus(c, id, status as EstimateStatus),
    );
    return NextResponse.json(updated);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const { action } = body;

    if (action === 'convert') {
      checkActionBody(body);
      // A stale tab must not convert an estimate another user just changed.
      const invoice = await withVersionCheck(ctx, 'estimate', id, expectedVersion(req), (c) =>
        convertToInvoice(c, id, { overrideCreditLimit: body.overrideCreditLimit === true }),
      );
      return NextResponse.json(invoice, { status: 201 });
    }

    if (action === 'progress') {
      if (body.percent == null && body.remaining !== true && !Array.isArray(body.lines) && !Array.isArray(body.lineAmounts)) {
        return NextResponse.json(
          { error: 'Choose a percentage, the remaining amounts, or amounts for selected lines.', code: 'VALIDATION' },
          { status: 400 },
        );
      }
      // parseDateInput: a day that does not exist ("2026-02-30") is refused. A bare `new Date`
      // rolled it over to March 2, and read a number as milliseconds since 1970.
      const date = body.date ? (typeof body.date === 'string' ? parseDateInput(body.date) : null) : null;
      if (body.date && !date) {
        return NextResponse.json({ error: 'Invalid invoice date.', code: 'VALIDATION' }, { status: 400 });
      }
      checkActionBody(body);
      const result = await createProgressInvoice(ctx, id, {
        percent: numOrNull(body.percent),
        remaining: body.remaining === true,
        lines: Array.isArray(body.lines)
          ? body.lines.map((l: Record<string, unknown>) => ({
              lineId: String(l.lineId ?? ''),
              percent: numOrNull(l.percent),
              quantity: numOrNull(l.quantity),
              amount: numOrNull(l.amount),
            }))
          : null,
        lineAmounts: Array.isArray(body.lineAmounts)
          ? body.lineAmounts.map((la: Record<string, unknown>) => ({
              lineId: String(la.lineId ?? ''),
              amount: numOrNull(la.amount) ?? 0,
            }))
          : null,
        date,
        overrideCreditLimit: body.overrideCreditLimit === true,
        allowOverBilling: body.allowOverBilling === true,
      });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === 'void') {
      checkActionBody(body);
      // QB Edit > Void Estimate; a stale tab must not void an estimate another user just changed.
      return NextResponse.json(await withVersionCheck(ctx, 'estimate', id, expectedVersion(req), (c) => voidEstimate(c, id)));
    }

    return NextResponse.json({ error: `Unknown action: "${action}"` }, { status: 400 });
  } catch (err) {
    return errorResponse(err);
  }
}

/** DELETE /api/estimates/:id — QB Edit > Delete Estimate (Ctrl+D). */
export async function DELETE(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(await withVersionCheck(ctx, 'estimate', id, expectedVersion(req), (c) => deleteEstimate(c, id)));
  } catch (err) {
    return errorResponse(err);
  }
}
