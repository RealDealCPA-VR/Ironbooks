import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { previewOFX } from '@/lib/services/import';
import { previewOfxSchema } from '@/lib/validation/bankImport';
import { ServiceError } from '@/lib/services/_base';
import { requireJsonObject, serviceErrorStatus } from '@/lib/routeErrors';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const raw = await requireJsonObject(req);
    if (typeof raw.content !== 'string' || !raw.content.trim()) {
      return NextResponse.json({ error: 'content is required', code: 'VALIDATION' }, { status: 400 });
    }
    const parsed = previewOfxSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request', code: 'VALIDATION' }, { status: 400 });
    }
    const body = parsed.data;
    const fileType =
      body.fileType === 'ofx' || body.fileType === 'qfx' || body.fileType === 'qbo' || body.fileType === 'qif'
        ? body.fileType
        : 'ofx';
    const result = await previewOFX(ctx, {
      content: body.content,
      fileType,
      bankAccountId: typeof body.bankAccountId === 'string' && body.bankAccountId ? body.bankAccountId : undefined,
      statementIndex: typeof body.statementIndex === 'number' && Number.isInteger(body.statementIndex) ? body.statementIndex : undefined,
      flipSign: Boolean(body.flipSign),
    });
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: serviceErrorStatus(err.code) });
    }
    console.error('[import/ofx-preview]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
