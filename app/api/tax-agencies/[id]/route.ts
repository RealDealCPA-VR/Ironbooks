/**
 * PATCH  /api/tax-agencies/:id — rename a sales tax agency ({ name }), set its extra sales tax
 *                               liability account ({ liabilityAccountId }, null clears it), and/or
 *                               make it inactive or active again ({ isActive }). Its sales tax
 *                               items, payments and liability stay with it; the vendor its payment
 *                               checks are made out to keeps its own name (Vendor Center).
 * DELETE /api/tax-agencies/:id — delete an agency nothing uses. Refused (409) while a sales tax
 *                               item, a combined-rate part, a payment, an adjustment or a fixed line
 *                               names it, and while an Accountant's Copy is out.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { deleteTaxAgency, updateTaxAgency } from '@/lib/services/salesTax';
import { taxAgencyPatchSchema } from '@/lib/validation/salesTax';
import { zodErrorBody } from '@/lib/validation/helpers';

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const parsed = taxAgencyPatchSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const { name, liabilityAccountId, isActive } = parsed.data;
    if (name === undefined && liabilityAccountId === undefined && isActive === undefined) {
      return NextResponse.json(
        { error: 'Nothing to change: send name, liabilityAccountId or isActive.', code: 'VALIDATION' },
        { status: 400 },
      );
    }
    return NextResponse.json(await updateTaxAgency(ctx, id, parsed.data));
  } catch (err) {
    return routeError(err, 'PATCH /api/tax-agencies/:id');
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteContext) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    return NextResponse.json(await deleteTaxAgency(ctx, id));
  } catch (err) {
    return routeError(err, 'DELETE /api/tax-agencies/:id');
  }
}
