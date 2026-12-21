/**
 * POST /api/finance-charges — assess finance charges (QB "Assess Finance Charges").
 *
 * Body:
 *   asOf         (required) — ISO date the charges are assessed as of.
 *   customerIds  (optional) — subset of preview customers to assess.
 *   settings     (optional) — per-run override { annualRate, minCharge, graceDays }.
 *
 * Creates one finance-charge invoice per customer with a chargeable overdue
 * balance (idempotent per asOf month). Returns { assessed, skipped }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { canRef } from '@/lib/permissions/model';
import { getServerContext } from '@/lib/context';
import { assessFinanceCharges } from '@/lib/services/financeCharges';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus } from '@/lib/routeErrors';
import { bodyValidationError, parseDateInput } from '@/lib/validation/helpers';
import { assessFinanceChargesSchema } from '@/lib/validation/financeCharges';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code, { PERIOD_CLOSED: 423 });
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[finance-charges] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    if (!body?.asOf) {
      return NextResponse.json({ error: 'asOf is required.' }, { status: 400 });
    }
    // parseDateInput: a day that does not exist ("2026-02-30") is refused. A bare `new Date`
    // rolled it over to March 2 and assessed charges as of the wrong day.
    const asOf = typeof body.asOf === 'string' ? parseDateInput(body.asOf) : null;
    if (!asOf) {
      return NextResponse.json({ error: 'Invalid asOf date.', code: 'VALIDATION' }, { status: 400 });
    }
    // The body as agents read it described (lib/validation/financeCharges.ts). The checks above
    // answer first, and it refuses nothing they let through.
    const checked = assessFinanceChargesSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);

    const ctx = await getServerContext();
    const result = await assessFinanceCharges(ctx, {
      asOf,
      customerIds: Array.isArray(body.customerIds) ? body.customerIds.map(String) : undefined,
      // Run-time overrides of the stored preferences (rate, account, charging finance charges)
      // need the right to change those preferences; otherwise the company's settings apply.
      settings: body.settings && (!ctx.access || canRef(ctx.access, 'company', 'modify')) ? body.settings : undefined,
    });
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
