/**
 * PATCH  /api/split-templates/[id]  — update a saved split template
 * DELETE /api/split-templates/[id]  — deactivate (soft-delete) a saved split template
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requirePermission } from '@/lib/services/access';
import { deleteSplitTemplate, updateSplitTemplate } from '@/lib/services/splitTemplates';
import { updateSplitTemplateSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const ctx = await getServerContext();
    requirePermission(ctx, 'lists.other_lists', 'modify');
    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: 'Split template not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    const body = await req.json().catch(() => null);
    const parsed = updateSplitTemplateSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const template = await updateSplitTemplate(ctx, id, parsed.data);
    return NextResponse.json({ template });
  } catch (err) {
    return routeError(err, 'PATCH /api/split-templates/[id]');
  }
}

export async function DELETE(_req: NextRequest, { params }: RouteParams) {
  try {
    const ctx = await getServerContext();
    requirePermission(ctx, 'lists.other_lists', 'delete');
    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: 'Split template not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    const result = await deleteSplitTemplate(ctx, id);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'DELETE /api/split-templates/[id]');
  }
}
