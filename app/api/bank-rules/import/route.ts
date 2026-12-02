/**
 * POST /api/bank-rules/import { csv | xlsxBase64, dryRun?, onSameName?, useFileOrder? }
 *   → { dryRun, rows: [{ line, name, action, problems, when, then, mode }], counts, autoCount, reordered }
 *
 * Reads a bank rules file (the layout GET /api/bank-rules/export writes). With dryRun nothing is
 * saved: the answer says what each row would do. Without it the readable rows are saved together.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { importBankRules } from '@/lib/services/bankRulesTransfer';
import { ruleImportSchema } from '@/lib/bankRules/schemas';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = ruleImportSchema.safeParse(await req.json());
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await importBankRules(ctx, parsed.data));
  } catch (err) {
    return routeError(err, 'POST /api/bank-rules/import');
  }
}
