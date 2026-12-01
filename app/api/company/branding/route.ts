/**
 * GET   /api/company/branding — the company's brand: { hasLogo, logoVersion, color, tagline }
 *       (any member: forms and reports print with it)
 * PATCH /api/company/branding — change { color?, tagline? } (Preferences: modify). The logo has
 *       its own address: /api/company/branding/logo.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { getBranding, updateBranding } from '@/lib/services/branding';
import { routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { updateBrandingSchema } from '@/lib/validation/prefs';

export async function GET() {
  try {
    const ctx = await getServerContext();
    return NextResponse.json(await getBranding(ctx));
  } catch (err) {
    return routeError(err, 'GET /api/company/branding');
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = updateBrandingSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await updateBranding(ctx, parsed.data));
  } catch (err) {
    return routeError(err, 'PATCH /api/company/branding');
  }
}
