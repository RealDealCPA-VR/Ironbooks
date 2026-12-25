/**
 * POST /api/accountant/client-questions/export — export flagged client questions as a CSV or
 * printable branded PDF packet.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { headerSafeFilename, requireJsonObject, routeError } from '@/lib/routeErrors';
import { exportClientQuestionsCsv, exportClientQuestionsPdf } from '@/lib/services/accountant/tickmarks';
import { zodErrorBody } from '@/lib/validation/helpers';
import { exportClientQuestionsSchema } from '@/lib/validation/uxReview';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req, { optional: true });
    const parsed = exportClientQuestionsSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });

    if (parsed.data.format === 'pdf') {
      const pdf = await exportClientQuestionsPdf(ctx, parsed.data);
      const buf = pdf.bytes.buffer.slice(
        pdf.bytes.byteOffset,
        pdf.bytes.byteOffset + pdf.bytes.byteLength,
      ) as ArrayBuffer;
      const filename = headerSafeFilename(pdf.filename);
      return new NextResponse(buf, {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Content-Length': String(buf.byteLength),
          'Cache-Control': 'no-store',
        },
      });
    }

    const csv = await exportClientQuestionsCsv(ctx, parsed.data);
    const filename = headerSafeFilename(csv.filename);
    return new NextResponse(csv.csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return routeError(err, '/api/accountant/client-questions/export');
  }
}
