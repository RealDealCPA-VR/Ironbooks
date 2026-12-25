/**
 * GET  /api/split-templates  — list active split templates for the current company
 * POST /api/split-templates  — create a new saved split template (percent or fixed)
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { requirePermission } from '@/lib/services/access';
import { createSplitTemplate, listSplitTemplates } from '@/lib/services/splitTemplates';
import { createSplitTemplateSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const includeInactive = req.nextUrl.searchParams.get('includeInactive') === '1';
    const templates = await listSplitTemplates(ctx, { includeInactive });
    return NextResponse.json({ templates });
  } catch (err) {
    return routeError(err, 'GET /api/split-templates');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    requirePermission(ctx, 'lists.other_lists', 'create');
    const body = await req.json().catch(() => null);
    const parsed = createSplitTemplateSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    const template = await createSplitTemplate(ctx, parsed.data);
    return NextResponse.json({ template }, { status: 201 });
  } catch (err) {
    return routeError(err, 'POST /api/split-templates');
  }
}
