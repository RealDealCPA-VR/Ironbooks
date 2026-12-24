/**
 * GET /api/import/history?limit=50 — Import history (Banking › Import Transactions): the bank
 * files imported into this company, newest first, with what each brought in, what it left out
 * and why (lib/services/import.ts listFileImports). Read only.
 *
 * Response 200: { imports: FileImportHistoryRow[] }
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { balancesForContext } from '@/lib/services/access';
import { listFileImports } from '@/lib/services/import';
import { routeError } from '@/lib/routeErrors';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const limit = req.nextUrl.searchParams.get('limit');
    const imports = balancesForContext(
      ctx,
      'banking.bank_accounts',
      await listFileImports(ctx, { limit: limit ? Number(limit) : undefined }),
    );
    return NextResponse.json({ imports });
  } catch (err) {
    return routeError(err, 'GET /api/import/history');
  }
}
