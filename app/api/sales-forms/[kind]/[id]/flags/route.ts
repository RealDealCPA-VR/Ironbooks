/**
 * PATCH /api/sales-forms/:kind/:id/flags — set "to be printed" / "to be emailed" (wave2 sales C7).
 * Body: { toBePrinted?: boolean, toBeEmailed?: boolean }.
 *
 * Print & Send Forms calls it for "Remove from list" (QB's Remove: the form leaves the queue
 * without being sent or printed; gap audit F36-10). The forms themselves save their marks with the
 * form. Agents call it too (agent operation sales-forms.flags.update).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { isSalesFormKind, setSendFlags } from '@/lib/services/salesForms';
import { routeError, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { sendFlagsUpdateSchema } from '@/lib/validation/sales';

type RouteContext = { params: Promise<{ kind: string; id: string }> };

export async function PATCH(req: NextRequest, { params }: RouteContext) {
  try {
    const { kind, id } = await params;
    const ctx = await getServerContext();
    if (!isSalesFormKind(kind)) {
      return NextResponse.json({ error: `Unknown form type "${kind}"`, code: 'NOT_FOUND' }, { status: 404 });
    }
    const body = (await requireJsonObject(req, { optional: true })) as { toBePrinted?: unknown; toBeEmailed?: unknown };
    // The body as agents read it described (lib/validation/sales.ts). It refuses nothing: a flag
    // counts only when it is true or false, as below.
    const checked = sendFlagsUpdateSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);
    const flags: { toBePrinted?: boolean; toBeEmailed?: boolean } = {};
    if (typeof body.toBePrinted === 'boolean') flags.toBePrinted = body.toBePrinted;
    if (typeof body.toBeEmailed === 'boolean') flags.toBeEmailed = body.toBeEmailed;
    return NextResponse.json(await setSendFlags(ctx, kind, id, flags));
  } catch (err) {
    return routeError(err, 'PATCH /api/sales-forms/[kind]/[id]/flags');
  }
}
