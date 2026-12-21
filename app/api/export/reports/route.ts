/**
 * POST /api/export/reports — generic report file export.
 *
 * The client posts the already-rendered tabular report (columns + rows +
 * optional totals) and gets back a downloadable file:
 *   { format: 'xlsx' | 'pdf', filename, title, subtitle?, columns, rows,
 *     totals?, notes?, landscape? }
 *
 * One endpoint serves every report page — the ReportToolbar component builds
 * the payload from whatever table the page is currently showing, so Excel/PDF
 * exports always match the on-screen filters exactly.
 *
 * Who may: the Print right of the report named by `report` (a catalog key or the report's page),
 * checked in lib/services/reportExport.ts; the route map lets any member in for that reason.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { renderReportFile, reportFileName as safeFilename, requireReportExportAccess } from '@/lib/services/reportExport';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { exportReportSchema } from '@/lib/validation/reports';

/**
 * Content-Disposition for a download. A header value must be Latin-1 (a ByteString): a name with
 * "利润表", an emoji or an em dash threw and the export answered 500. The plain `filename` is an
 * ASCII fallback; `filename*` (RFC 6266 / 5987) carries the real UTF-8 name.
 */
function attachment(name: string, ext: string): string {
  const file = safeFilename(name, ext);
  const ascii = file.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
  if (ascii === file) return `attachment; filename="${file}"`;
  const encoded = encodeURIComponent(file).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = exportReportSchema.safeParse(await requireJsonObject(req));
    if (!parsed.success) {
      return NextResponse.json(
        { error: `Invalid export payload: ${parsed.error.issues[0]?.message ?? 'bad request'}` },
        { status: 400 },
      );
    }
    const body = parsed.data;
    requireReportExportAccess(ctx, body.report);

    const file = await renderReportFile(ctx, body);
    return new NextResponse(new Uint8Array(file.bytes), {
      headers: {
        'Content-Type': file.contentType,
        'Content-Disposition': attachment(body.filename, file.ext),
      },
    });
  } catch (err) {
    if (err instanceof ServiceError) {
      const status = serviceErrorStatus(err.code);
      return NextResponse.json({ error: err.message, code: err.code }, { status });
    }
    console.error('[export/reports] unexpected error:', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
