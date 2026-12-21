/**
 * POST /api/sales-forms/statement-email — email a customer statement PDF (wave2 sales C7).
 * Body: { customerId, from?, to?, email? }  (from/to = statement period, ISO dates).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { emailCustomerStatement } from '@/lib/services/salesForms';
import { routeError } from '@/lib/routeErrors';
import { parseDateInput } from '@/lib/validation/helpers';

/**
 * A statement period date: undefined when left out, null when it is not a real date. A date that
 * could not be read used to be dropped without a word, so a statement asked for one month went
 * out for the customer's whole history; "2026-02-30" was read as March 2.
 */
function parseDate(v: unknown): Date | undefined | null {
  if (v === undefined || v === null || v === '') return undefined;
  return typeof v === 'string' ? parseDateInput(v) : null;
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    // A JSON null reads as {} → 400 below (never a TypeError).
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (typeof body.customerId !== 'string' || !body.customerId) {
      return NextResponse.json({ error: 'customerId is required', code: 'VALIDATION' }, { status: 400 });
    }
    const from = parseDate(body.from);
    const to = parseDate(body.to);
    if (from === null || to === null) {
      return NextResponse.json({ error: `The statement's ${from === null ? 'start' : 'end'} date is not a valid date.`, code: 'VALIDATION' }, { status: 400 });
    }
    return NextResponse.json(
      await emailCustomerStatement(ctx, body.customerId, {
        from,
        to,
        email: typeof body.email === 'string' ? body.email : null,
      }),
    );
  } catch (err) {
    return routeError(err, 'POST /api/sales-forms/statement-email');
  }
}
