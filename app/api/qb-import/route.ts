/**
 * POST /api/qb-import
 *
 * The older address of the QuickBooks list import. No screen calls it: Migrate from QuickBooks
 * imports through POST /api/import/qb (app/qb-import/ListImport.tsx). It stays for agents
 * (agent operation qb-import) and API callers who still use this address, and it runs the very
 * same handler, so both addresses import the same way: the same body (IIF, CSV or .xlsx; customers,
 * vendors, items or accounts; open items, opening balances and their date, replacing the starter
 * chart), the same checks and the same answer. Gap audit F43-09: this route used to import IIF
 * with none of those options and only customer and vendor CSV files.
 *
 * Body (JSON): as POST /api/import/qb (app/api/import/qb/route.ts):
 *   {
 *     format:  'iif' | 'csv' | 'xlsx',
 *     kind?:   'customers' | 'vendors' | 'items' | 'accounts',  // required for csv / xlsx
 *     content?: string,                                         // raw text (iif / csv)
 *     data?:   string,                                          // base64 bytes (xlsx)
 *     mapping?: Record<string, string>,                         // required for csv / xlsx
 *     preview?: boolean,
 *     openItems?: { asDocuments: boolean, alreadyInGl?: boolean },
 *     postOpeningBalances?: boolean,
 *     openingBalanceDate?: 'YYYY-MM-DD',
 *     replaceStarterChart?: boolean
 *   }
 *
 * Response (200 JSON): ImportCounts, as POST /api/import/qb answers.
 */
import type { NextRequest } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { POST as importQuickBooks } from '../import/qb/route';

export async function POST(req: NextRequest) {
  // This address's own check in the route map (File Utilities) runs here, in this file, as for
  // every mapped route (lib/permissions/routes.test.ts and the agent registry read it off this
  // file). The import/qb handler then asks for the same context again and gets the same answer.
  try {
    await getServerContext();
  } catch (err) {
    return routeError(err, 'qb-import');
  }
  return importQuickBooks(req);
}
