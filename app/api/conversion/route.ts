/**
 * /api/conversion — Conversion Assistant: "Start fresh" from QuickBooks in one go
 * (lib/services/conversion; plan in _vr_tmp/CONVERSION-ASSISTANT-PLAN.md).
 *
 * POST body (JSON, lib/validation/conversion.ts):
 *   { action: 'plan' | 'opening' | 'rehearse' | 'run', files: [{ name, data: base64 }], accounts? }
 *
 * plan     → ConversionPlan: what each file is, the steps in order, problems and notes.
 * opening  → TbOpeningPreview of the Trial Balance among the files (lines, matches, unmatched).
 * rehearse → ConversionResult with rehearsal: true; the whole conversion is done and rolled back.
 * run      → ConversionResult; all of it or none.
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
import { zodErrorBody } from '@/lib/validation/helpers';
import { conversionSchema } from '@/lib/validation/conversion';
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

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = conversionSchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const { action, accounts } = parsed.data;
    const files = parsed.data.files.map((f) => ({ name: f.name, bytes: new Uint8Array(Buffer.from(f.data, 'base64')) }));

    if (action === 'plan') return NextResponse.json(await planConversion(files));
    if (action === 'opening') {
      const kinds = await identifyFiles(files);
      const i = kinds.findIndex((k) => k.kind === 'trial-balance');
      if (i < 0) throw validation('Add the Trial Balance to see its opening balances.');
      return NextResponse.json(await previewTbOpening(ctx, { file: files[i], accounts }));
    }
    await assertExclusiveAccess(ctx, 'Import');
    return NextResponse.json(await runConversion(ctx, files, { rehearse: action === 'rehearse', accounts }));
  } catch (err) {
    return errorResponse(err);
  }
}
