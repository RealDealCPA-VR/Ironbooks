/**
 * /api/qb-import/gl — QuickBooks General Ledger migration (lib/services/qbGlImport.ts).
 *
 * POST body (JSON, see lib/validation/qbGlImport.ts):
 *   {
 *     action: 'preview' | 'dry-run' | 'import',
 *     file: { name, data: base64 },             // GL report: .xlsx, .csv or .pdf
 *     references?: [{ name, data }],            // QB Account List / Trial Balance / IIF chart
 *     periodStart?, periodEnd?: 'YYYY-MM-DD',   // override the dates read from the report
 *     accounts?: { [qbAccountKey]: { qbType?, mapTo?: 'new' | accountId } },
 *     acceptVariance?: boolean,                 // post differences to 'QB Import Suspense'
 *     acceptExistingEntries?: boolean,          // import although mapped accounts hold non-GL entries
 *   }
 *
 * preview → GlPreview (accounts with suggested types/mappings, totals, review list, problems).
 * dry-run → GlImportResult; everything is done and proven, then rolled back.
 * import  → GlImportResult; committed only when every account reconciles (or the user accepted
 *           the variance). A failed proof returns 200 with ok:false and the proof — nothing saved.
 *
 * GET → past General Ledger imports with their stored proof.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { assertExclusiveAccess } from '@/lib/services/sessions';
import { ServiceError } from '@/lib/services/_base';
import { listGlImports, previewGlImport, runGlImport } from '@/lib/services/qbGlImport';
import { importBodyTooLarge } from '@/lib/services/qbImport';
import { zodErrorBody } from '@/lib/validation/helpers';
import { qbGlImportSchema } from '@/lib/validation/qbGlImport';
import { serviceErrorStatus } from '@/lib/routeErrors';

// Large reports take a while to post; never let the platform cache or time-box this route.
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function errorResponse(err: unknown) {
  if (err instanceof ServiceError) {
    const status = serviceErrorStatus(err.code, { PERIOD_CLOSED: 409 });
    return NextResponse.json({ error: err.message, code: err.code, details: err.details }, { status });
  }
  console.error('[qb-import/gl] unexpected error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

/**
 * True when `data` is whole base64 text (a `data:` prefix and line breaks are allowed, and so is
 * the URL-safe alphabet with `-` and `_`, which the decoder reads too). Decoding skips whatever is
 * not base64 and reads the rest, so a damaged upload would otherwise turn into some other file
 * and fail later with a message about the report's layout.
 */
function arrivedWhole(data: string): boolean {
  let text = data.replace(/^data:[^,]*,/, '');
  if (/\s/.test(text)) text = text.replace(/\s+/g, '');
  const padded = text.includes('=');
  return /^[A-Za-z0-9+/_-]*={0,2}$/.test(text) && (padded ? text.length % 4 === 0 : text.length % 4 !== 1);
}

export async function GET() {
  try {
    const ctx = await getServerContext();
    const imports = await listGlImports(ctx);
    return NextResponse.json({ imports });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    // Refuse an oversized upload before reading it into memory, as the other import routes do
    // (the 60 MB cap is also checked on each decoded file by the service). The request holds the
    // report and any reference files, and which of them is too large is not known before reading.
    if (importBodyTooLarge(req.headers)) {
      return NextResponse.json(
        { error: 'The upload is larger than 60 MB (the report and any reference files together).', code: 'VALIDATION' },
        { status: 413 },
      );
    }
    const body = await req.json().catch(() => ({}));
    const parsed = qbGlImportSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    for (const f of [parsed.data.file, ...(parsed.data.references ?? [])]) {
      if (!arrivedWhole(f.data)) {
        return NextResponse.json(
          { error: `"${f.name}" did not arrive whole, so it can't be read. Choose the file again.`, code: 'VALIDATION' },
          { status: 400 },
        );
      }
    }
    const { action, ...input } = parsed.data;
    if (action === 'preview') {
      return NextResponse.json(await previewGlImport(ctx, input));
    }
    // Bringing years of history into the books is an import like the IIF / open-items ones (QB:
    // File > Utilities > Import is admin-only, in single-user mode): owner/admin, nobody else on.
    // The dry run does the same work in one long transaction (then rolls it back), which holds
    // the company file for everyone while it runs — so it needs the same.
    await assertExclusiveAccess(ctx, 'Import');
    const result = await runGlImport(ctx, input, { dryRun: action === 'dry-run' });
    return NextResponse.json(result);
  } catch (err) {
    return errorResponse(err);
  }
}
