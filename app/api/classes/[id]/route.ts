/**
 * PUT   /api/classes/:id  — rename a class, move it under another class (or to the top level), or
 *                           make an inactive class active again.
 *                           Body: { name?: string; parentId?: string | null; isActive?: true }
 * PATCH /api/classes/:id  — deactivate (soft-delete) a class. Reads no body.
 *
 * The PUT comes first in this file: classes/lists.test.ts reads the PATCH to the end of the file
 * to hold that it reads no body.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { deactivateClass, updateClass } from '@/lib/services/dimensions';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { updateClassSchema } from '@/lib/validation/dimensions';

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code);
    return NextResponse.json({ error: err.message, code: err.code }, { status });
  }
  console.error('[classes/:id] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ctx = await getServerContext();
    const parsed = updateClassSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const { name, parentId, isActive } = parsed.data;
    if (name === undefined && parentId === undefined && isActive === undefined) {
      return NextResponse.json(
        { error: 'Nothing to change: send name, parentId or isActive.', code: 'VALIDATION' },
        { status: 400 },
      );
    }
    return NextResponse.json(await updateClass(ctx, id, parsed.data));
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
    const updated = await deactivateClass(ctx, id);
    return NextResponse.json(updated);
  } catch (err) {
    return errorResponse(err);
  }
}
