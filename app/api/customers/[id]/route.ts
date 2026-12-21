/**
 * GET    /api/customers/[id]  — fetch a single customer.
 * PATCH  /api/customers/[id]  — update mutable fields; { isActive: true } makes an inactive
 *                               customer active again.
 * DELETE /api/customers/[id]  — soft-deactivate (isActive = false).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { balancesForContext } from '@/lib/services/access';
import {
  getCustomer,
  updateCustomer,
  deactivateCustomer,
  reactivateCustomer,
} from '@/lib/services/customers';
import { ServiceError } from '@/lib/services/_base';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import { zodErrorBody } from '@/lib/validation/helpers';
import { updateCustomerSchema } from '@/lib/validation/customers';
import { serviceErrorStatus } from '@/lib/routeErrors';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[customers/[id]] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(_req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const customer = await getCustomer(ctx, id);
    return NextResponse.json(balancesForContext(ctx, 'customers.center', customer)); // QB View Balance
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = updateCustomerSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    // Multi-user: 409 if someone else saved this customer since it was loaded.
    const { isActive, ...fields } = parsed.data;
    const customer = await withVersionCheck(ctx, 'customer', id, expectedVersion(req), async (c) => {
      // Make Active (the list's "Show inactive" view): the only way back for a customer made
      // inactive once the Undo of that has gone.
      if (isActive === true) {
        const row = await reactivateCustomer(c, id);
        if (Object.keys(fields).length === 0) return row;
      }
      return updateCustomer(c, id, fields);
    });
    return NextResponse.json(customer);
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: NextRequest, { params }: RouteParams) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const customer = await withVersionCheck(ctx, 'customer', id, expectedVersion(req), (c) =>
      deactivateCustomer(c, id),
    );
    return NextResponse.json(customer);
  } catch (err) {
    return errorResponse(err);
  }
}
