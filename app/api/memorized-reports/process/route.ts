/**
 * POST /api/memorized-reports/process — Process Multiple Reports.
 *   body: { groupId } or { ids: [...] }, optional { format: 'xlsx' } to download one workbook
 *   (one sheet per report). Each report is permission-checked for its own area; a report the
 *   caller may not run comes back with an error instead of failing the batch. The workbook leaves
 *   out a report whose Print right the caller lacks.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { processMultipleReports, reportsToWorkbook } from '@/lib/services/memorizedReports';
import { mayExportReport } from '@/lib/reports/exportRight';
import { zodErrorBody } from '@/lib/validation/helpers';
import { processReportsSchema } from '@/lib/validation/reports';
import { reportError } from '../../reports/_lib';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = processReportsSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const results = await processMultipleReports(ctx, parsed.data);
    if (parsed.data.format === 'xlsx') {
      // The workbook is a copy of each report, so each one needs its own Print right, as Excel on
      // the report's window does (lib/reports/exportRight.ts, gap audit F31-04). A Report Builder
      // report is named by its page.
      const mayCopy = (key: string) => !ctx.access || mayExportReport(ctx.access, key === 'custom' ? '/reports/builder' : key);
      const ran = results.filter((r) => r.report);
      const ok = ran.filter((r) => mayCopy(r.report!.key)).map((r) => r.report!);
      if (ok.length === 0) {
        return ran.length
          ? NextResponse.json({ error: 'Your role cannot print or export these reports. Ask your administrator for access.', code: 'FORBIDDEN', results }, { status: 403 })
          : NextResponse.json({ error: 'None of the selected reports could be run.', results }, { status: 400 });
      }
      return new NextResponse(new Uint8Array(reportsToWorkbook(ok)), {
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': 'attachment; filename="memorized-reports.xlsx"',
        },
      });
    }
    return NextResponse.json({ results });
  } catch (e) {
    return reportError(e, 'memorized-reports/process');
  }
}
