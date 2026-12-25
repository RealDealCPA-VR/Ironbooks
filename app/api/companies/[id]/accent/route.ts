/**
 * PATCH /api/companies/[id]/accent
 *
 * Updates `companies.accentColor` using a 6-digit hex color, preset id from
 * `COMPANY_ACCENT_PRESETS`, or `null` to clear. Requires authenticated session +
 * company Admin/Owner access on company `[id]`.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSessionGate } from '@/lib/context';
import { updateCompanyAccent } from '@/lib/services/firmOverview';
import { companyAccentSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { db, userId, sessionId } = await getSessionGate();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized', code: 'FORBIDDEN' }, { status: 401 });
    }
    const { id } = await params;
    if (!UUID_RE.test(id)) {
      return NextResponse.json({ error: 'Company not found', code: 'NOT_FOUND' }, { status: 404 });
    }
    const body = await req.json().catch(() => null);
    const parsed = companyAccentSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }

    // Membership & archived checks run inside updateCompanyAccent BEFORE assertSessionAllowed
    // so non-members get 404 without leaking single-user mode state or holder names.
    const updated = await updateCompanyAccent(db, userId, id, parsed.data.accentColor, sessionId);
    return NextResponse.json(updated);
  } catch (err) {
    return routeError(err, 'PATCH /api/companies/[id]/accent');
  }
}
