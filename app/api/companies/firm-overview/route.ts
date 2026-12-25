/**
 * GET /api/companies/firm-overview
 *
 * Returns live multi-company health metrics (`unreviewedBankCount`, `lastReconciledDate`,
 * `openAttentionCount`, `closedThroughDate`, `accentColor`, `isActive`) strictly for the
 * signed-in user's active, non-archived company memberships.
 *
 * SECURITY: uses `getSessionGate()` (mapped 'self') — fails closed with 401 when no valid
 * session exists. Zero cross-tenant leakage.
 */
import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { COMPANY_COOKIE, getSessionGate } from '@/lib/context';
import { getFirmOverview } from '@/lib/services/firmOverview';
import { routeError } from '@/lib/routeErrors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET() {
  try {
    const { db, userId } = await getSessionGate();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized', code: 'FORBIDDEN' }, { status: 401 });
    }
    let activeCompanyId: string | null = null;
    try {
      const store = await cookies();
      const raw = store.get(COMPANY_COOKIE)?.value;
      if (raw && UUID_RE.test(raw)) activeCompanyId = raw;
    } catch {
      /* ignore outside request cookies */
    }
    return NextResponse.json(await getFirmOverview(db, userId, activeCompanyId));
  } catch (err) {
    return routeError(err, 'GET /api/companies/firm-overview');
  }
}
