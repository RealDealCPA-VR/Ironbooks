/**
 * PUT   /api/locations/:id  — rename a location, or make an inactive location active again.
 *                             Body: { name?: string; isActive?: true }
 * PATCH /api/locations/:id  — deactivate (soft-delete) a location. Reads no body.
 *
 * The PUT comes first in this file: classes/lists.test.ts reads the PATCH to the end of the file
 * to hold that it reads no body.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { deactivateLocation, updateLocation } from '@/lib/services/dimensions';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { updateLocationSchema } from '@/lib/validation/dimensions';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[locations/:id] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const parsed = updateLocationSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    if (parsed.data.name === undefined && parsed.data.isActive === undefined) {
      return NextResponse.json(
        { error: 'Nothing to change: send name or isActive.', code: 'VALIDATION' },
        { status: 400 },
      );
    }
    return NextResponse.json(await updateLocation(ctx, id, parsed.data));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function PATCH(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const updated = await deactivateLocation(ctx, id);
    return NextResponse.json(updated);
  } catch (err) {
    return errorResponse(err);
  }
}
