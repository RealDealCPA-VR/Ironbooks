/**
 * POST /api/reports/month-end-pack — build the One-Click Executive Month-End PDF Pack
 * (cover page, Executive Summary highlights, P&L, Balance Sheet, Cash Flows, A/R & A/P aging,
 * reconciliation summaries, unified Page X of Y footers) and either download as application/pdf
 * or email via configured SMTP when `emailTo` is supplied.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { headerSafeFilename, requireJsonObject, routeError } from '@/lib/routeErrors';
import { buildExecutiveMonthEndPack, emailExecutiveMonthEndPack } from '@/lib/services/monthEndPack';
import { zodErrorBody } from '@/lib/validation/helpers';
import { monthEndPackSchema } from '@/lib/validation/uxReview';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const parsed = monthEndPackSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });

    if (parsed.data.emailTo) {
      const sent = await emailExecutiveMonthEndPack(ctx, {
        ...parsed.data,
        emailTo: parsed.data.emailTo,
      });
      return NextResponse.json({ ok: true, ...sent });
    }

    const pack = await buildExecutiveMonthEndPack(ctx, parsed.data);
    const buf = pack.bytes.buffer.slice(
      pack.bytes.byteOffset,
      pack.bytes.byteOffset + pack.bytes.byteLength,
    ) as ArrayBuffer;
    const filename = headerSafeFilename(pack.filename);
    return new NextResponse(buf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': String(buf.byteLength),
        'X-Page-Count': String(pack.pageCount),
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return routeError(err, '/api/reports/month-end-pack');
  }
}
