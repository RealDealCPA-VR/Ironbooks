/**
 * PATCH  /api/mileage/[id]  — change a mileage trip (only the fields sent).
 * DELETE /api/mileage/[id]  — hard-delete a mileage log entry.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { deleteMileage, updateMileage } from '@/lib/services/mileage';
import { ServiceError } from '@/lib/services/_base';
import { zodErrorBody } from '@/lib/validation/helpers';
import { updateMileageSchema } from '@/lib/validation/mileage';
import { serviceErrorStatus } from '@/lib/routeErrors';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[mileage/[id]] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * A wrong trip used to have to be deleted and logged again. A field left out keeps its value
 * (zod strip mode keeps absent keys absent); null clears it, and a null rate per mile takes the IRS
 * business rate for the trip's date. A billed trip refuses changes to what its invoice bills.
 */
export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = updateMileageSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const updated = await updateMileage(ctx, id, parsed.data);
    return NextResponse.json(updated);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const result = await deleteMileage(ctx, id);
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
