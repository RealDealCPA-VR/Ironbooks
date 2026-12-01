/**
 * GET    /api/company/branding/logo — the company logo image (any member; 404 when there is none)
 * POST   /api/company/branding/logo — upload/replace it { filename, mimeType, base64 }
 *        (PNG or JPEG, up to 2 MB; stored locally in the company file)
 * DELETE /api/company/branding/logo — remove it
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { getBrandLogoFile, removeBrandLogo, setBrandLogo } from '@/lib/services/branding';
import { routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { uploadFileSchema } from '@/lib/validation/prefs';

export async function GET() {
  try {
    const ctx = await getServerContext();
    const logo = await getBrandLogoFile(ctx);
    if (!logo) return NextResponse.json({ error: 'This company has no logo yet.', code: 'NOT_FOUND' }, { status: 404 });
    return new NextResponse(new Uint8Array(logo.bytes), {
      status: 200,
      headers: {
        'Content-Type': logo.mimeType,
        'Content-Length': String(logo.bytes.byteLength),
        // The page asks again with a new ?v= when the logo changes; never served as anything
        // but the image type it was checked to be.
        'Cache-Control': 'private, no-cache',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (err) {
    return routeError(err, 'GET /api/company/branding/logo');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = uploadFileSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await setBrandLogo(ctx, parsed.data));
  } catch (err) {
    return routeError(err, 'POST /api/company/branding/logo');
  }
}

export async function DELETE() {
  try {
    const ctx = await getServerContext();
    return NextResponse.json(await removeBrandLogo(ctx));
  } catch (err) {
    return routeError(err, 'DELETE /api/company/branding/logo');
  }
}
