/**
 * GET /api/bills/duplicate-number?vendorId=&billNumber=&excludeId=
 *   QB duplicate vendor reference number check, ahead of a save.
 *   -> { duplicate: boolean, matches: [{ id, date, total, billNumber }] }
 *
 *   No screen calls this. Enter Bills relies on the save itself: the server refuses a reference
 *   number the vendor already has a bill with (409), the form offers a "Keep it anyway" fix and
 *   saves again with allowDuplicateNumber (Receive Bill does the same through
 *   lib/purchasesClient.ts saveWithDuplicateCheck). The route stays for agents, who can check a
 *   number before they enter a bill (lib/agent/operations/classes/purchases.ts).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { findDuplicateBillNumbers } from '@/lib/services/bills';
import { routeError } from '@/lib/routeErrors';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const q = req.nextUrl.searchParams;
    const vendorId = q.get('vendorId');
    if (!vendorId) return NextResponse.json({ duplicate: false, matches: [] });
    const matches = await findDuplicateBillNumbers(ctx, {
      vendorId,
      billNumber: q.get('billNumber'),
      excludeId: q.get('excludeId') ?? undefined,
    });
    return NextResponse.json({ duplicate: matches.length > 0, matches });
  } catch (err) {
    return routeError(err, 'GET /api/bills/duplicate-number');
  }
}
