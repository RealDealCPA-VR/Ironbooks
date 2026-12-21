/**
 * GET /api/import/history?limit=50 — Import history (Banking › Import Transactions): the bank
 * files imported into this company, newest first, with what each brought in, what it left out
 * and why (lib/services/import.ts listFileImports). Read only.
 *
 * Response 200: { imports: FileImportHistoryRow[] }
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { listFileImports } from '@/lib/services/import';
import { routeError } from '@/lib/routeErrors';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const limit = req.nextUrl.searchParams.get('limit');
    return NextResponse.json({ imports: await listFileImports(ctx, { limit: limit ? Number(limit) : undefined }) });
  } catch (err) {
    return routeError(err, 'GET /api/import/history');
  }
}
