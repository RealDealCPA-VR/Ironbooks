/**
 * GET /api/bank-rules/export[?format=csv|xlsx] → every bank rule as a file download (CSV by
 * default), one row per rule in the order the rules are checked, with account, class and bank
 * account names instead of ids. The same file goes back in through POST /api/bank-rules/import.
 */
import { NextRequest } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { exportBankRules, type RuleFileFormat } from '@/lib/services/bankRulesTransfer';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const format = (req.nextUrl.searchParams.get('format') ?? 'csv').toLowerCase() as RuleFileFormat;
    const file = await exportBankRules(ctx, format);
    const body = typeof file.body === 'string' ? file.body : new Uint8Array(file.body);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': file.contentType,
        'Content-Disposition': `attachment; filename="${file.filename}"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return routeError(err, 'GET /api/bank-rules/export');
  }
}
