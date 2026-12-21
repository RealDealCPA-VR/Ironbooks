/**
 * /api/conversion — Conversion Assistant: a QuickBooks conversion in one go, "Start fresh" or
 * "Full history" (lib/services/conversion; plan in _vr_tmp/CONVERSION-ASSISTANT-PLAN.md).
 *
 * POST body (JSON, lib/validation/conversion.ts):
 *   { action: 'plan' | 'opening' | 'rehearse' | 'run', path?: 'start-fresh' | 'full-history',
 *     files: [{ name, data: base64 }], accounts? }
 *   `path` (default 'start-fresh') is how much history to bring; plan, rehearse and run follow it.
 *
 * plan     → ConversionPlan: what each file is, the steps in order, problems and notes.
 * opening  → TbOpeningPreview of the Trial Balance among the files (lines, matches, unmatched).
 * rehearse → ConversionResult with rehearsal: true; the whole conversion is done and rolled back.
 * run      → ConversionResult; all of it or none. The report card is saved with the run.
 *            Both stop with 400 VALIDATION and details.questions ({ unmatched, accounts }) when a
 *            Trial Balance line has no matching account: send the chosen refs in `accounts`.
 * sign-off → { action: 'sign-off', id, name }: "Reviewed by" on a saved run's report card.
 * checklist → { action: 'checklist', id, key, done }: tick a step of what is left after converting.
 *
 * GET                    → { runs }: past conversions, newest first.
 * GET ?id=…              → the run with its report card (lib/services/conversion/reportCard.ts).
 * GET ?id=…&format=pdf   → the report card as a PDF.
 * GET ?checklist=1[&id=…] → { checklist }: what is left after the conversion (the latest one
 *                          without id), or null when the company was never converted
 *                          (lib/services/conversion/afterChecklist.ts).
 *
 * Like the other QuickBooks imports (File > Utilities > Import): Owner or Admin, and rehearse /
 * run need nobody else working in the company (they hold the company file while they run).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { assertExclusiveAccess } from '@/lib/services/sessions';
import { ServiceError, validation } from '@/lib/services/_base';
import { planConversion, runConversion } from '@/lib/services/conversion/run';
import { previewTbOpening } from '@/lib/services/conversion/trialBalanceOpening';
import { identifyFiles } from '@/lib/services/conversion/identify';
import { importBodyTooLarge } from '@/lib/services/qbImport';
import { zodErrorBody } from '@/lib/validation/helpers';
import { conversionChecklistSchema, conversionSchema, conversionSignOffSchema } from '@/lib/validation/conversion';
import { afterConversionChecklist, tickConversionChecklist } from '@/lib/services/conversion/afterChecklist';
import { conversionReportCardPdf, getConversionRun, listConversionRuns, signOffConversionRun } from '@/lib/services/conversion/reportCard';
import { serviceErrorStatus } from '@/lib/routeErrors';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code, { PERIOD_CLOSED: 409 });
    return NextResponse.json({ error: err.message, code: err.code, details: err.details }, { status });
  }
  console.error('[conversion] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A file's bytes from the base64 text it was sent as. Buffer.from skips what is not base64 and
 * decodes the rest, so a damaged upload became some other file ("not one of the QuickBooks
 * reports") instead of being refused. Line breaks, a `data:` prefix and the URL-safe alphabet
 * ("-" and "_", which the decoder reads too) are allowed, as on the other import routes.
 */
function fileBytes(name: string, data: string): Uint8Array {
  let text = data.replace(/^data:[^,]*,/, '');
  if (/\s/.test(text)) text = text.replace(/\s+/g, '');
  const padded = text.includes('=');
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(text) || (padded ? text.length % 4 !== 0 : text.length % 4 === 1)) {
    throw validation(`"${name}" did not arrive whole, so it can't be read. Add the file again.`);
  }
  const bytes = new Uint8Array(Buffer.from(text, 'base64'));
  if (!bytes.length) throw validation(`"${name}" is empty. Export it from QuickBooks again.`);
  return bytes;
}

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const id = req.nextUrl.searchParams.get('id');
    if (id && !UUID.test(id)) throw validation('That is not a conversion report card.');
    if (req.nextUrl.searchParams.get('checklist')) {
      return NextResponse.json({ checklist: await afterConversionChecklist(ctx, id ?? undefined) });
    }
    if (!id) return NextResponse.json({ runs: await listConversionRuns(ctx) });
    if (req.nextUrl.searchParams.get('format') === 'pdf') {
      const pdf = await conversionReportCardPdf(ctx, id);
      return new NextResponse(Buffer.from(pdf.bytes), {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `inline; filename="${pdf.filename}"`,
          'Cache-Control': 'no-store',
        },
      });
    }
    return NextResponse.json(await getConversionRun(ctx, id));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    // Before the body is read, like the other QuickBooks imports: all the files travel in one
    // request, so together they can be as large as one file may be there.
    if (importBodyTooLarge(req.headers)) {
      return NextResponse.json({ error: 'The files are larger than 60 MB together.', code: 'VALIDATION' }, { status: 413 });
    }
    const body = await req.json().catch(() => ({}));
    if ((body as { action?: unknown } | null)?.action === 'sign-off') {
      const signOff = conversionSignOffSchema.safeParse(body);
      if (!signOff.success) return NextResponse.json(zodErrorBody(signOff.error), { status: 400 });
      return NextResponse.json(await signOffConversionRun(ctx, signOff.data.id, signOff.data.name));
    }
    if ((body as { action?: unknown } | null)?.action === 'checklist') {
      const tick = conversionChecklistSchema.safeParse(body);
      if (!tick.success) return NextResponse.json(zodErrorBody(tick.error), { status: 400 });
      return NextResponse.json({ checklist: await tickConversionChecklist(ctx, tick.data.id, tick.data.key, tick.data.done) });
    }
    // The two refusals a person meets by dropping files, in plain words and with the file's name:
    // the schema's own are "files.1.data: file is empty" and "Array must contain at most 12
    // element(s)" (12: the schema's limit, lib/validation/conversion.ts).
    const dropped = (body as { files?: unknown } | null)?.files;
    if (Array.isArray(dropped)) {
      if (dropped.length > 12) throw validation(`That is ${dropped.length} files; a conversion takes 12 at most. Remove the ones it does not need.`);
      // A browser reads a file of 0 bytes as "data:" with nothing after it.
      const empty = dropped.find(
        (f): f is { name: string; data: string } => typeof f?.name === 'string' && typeof f.data === 'string' && /^(data:[^,]*,?)?$/.test(f.data),
      );
      if (empty) throw validation(`"${empty.name}" is empty. Remove it, then export it from QuickBooks again.`);
    }
    const parsed = conversionSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const { action, accounts, path } = parsed.data;
    const files = parsed.data.files.map((f) => ({ name: f.name, bytes: fileBytes(f.name, f.data) }));

    if (action === 'plan') return NextResponse.json(await planConversion(files, path));
    if (action === 'opening') {
      const kinds = await identifyFiles(files);
      const i = kinds.findIndex((k) => k.kind === 'trial-balance');
      if (i < 0) throw validation('Add the Trial Balance to see its opening balances.');
      return NextResponse.json(await previewTbOpening(ctx, { file: files[i], accounts }));
    }
    await assertExclusiveAccess(ctx, 'Import');
    return NextResponse.json(await runConversion(ctx, files, { path, rehearse: action === 'rehearse', accounts }));
  } catch (err) {
    return errorResponse(err);
  }
}
