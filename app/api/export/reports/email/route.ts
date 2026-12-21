/**
 * POST /api/export/reports/email — email the report on screen as an Excel or PDF attachment through
 * the company's mail server (Preferences > Send Forms): the Email button of the report toolbar.
 *
 * Body: the same table as POST /api/export/reports ({ format, filename, title, subtitle?, columns,
 * rows, totals?, notes?, landscape?, report? }) plus { to, subject?, message? }.
 * Answers { ok: true, to, from, filename }.
 *
 * Needs the Print right of the report named by `report`, as the download does
 * (lib/services/reportExport.ts); the route map lets any member in for that reason. No mail server
 * set up answers 400 with a "Set up email" fix; a practice copy (sandbox) sends nothing.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { emailReportFile } from '@/lib/services/reportExport';
import { requireJsonObject, routeError } from '@/lib/routeErrors';
import { emailReportSchema } from '@/lib/validation/reports';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = emailReportSchema.safeParse(await requireJsonObject(req));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return NextResponse.json(
        { error: issue?.path[0] === 'to' ? issue.message : `Invalid email request: ${issue?.message ?? 'bad request'}`, code: 'VALIDATION' },
        { status: 400 },
      );
    }
    const sent = await emailReportFile(ctx, parsed.data);
    return NextResponse.json({ ok: true, ...sent });
  } catch (err) {
    return routeError(err, 'POST /api/export/reports/email');
  }
}
