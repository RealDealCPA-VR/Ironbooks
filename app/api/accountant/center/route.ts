/** GET /api/accountant/center — Accountant Center summary (reconciliation status, memorized
 * reports, closing date, sales tax owed, list changes to review, last client data review).
 *
 * No screen calls this route (gap audit F28-10): the Accountant Center page reads the same
 * accountantCenterSummary on the server (app/accountant/page.tsx), so the two cannot differ. It
 * stays for agents (agent operation accountant.center) and API callers. */
import { NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { accountantCenterSummary } from '@/lib/services/accountant/accountantCenter';

export async function GET() {
  try {
    const ctx = await getServerContext();
    return NextResponse.json(await accountantCenterSummary(ctx));
  } catch (err) {
    return routeError(err, '/api/accountant/center');
  }
}
