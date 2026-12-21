/**
 * GET /api/network-policy/check?purpose=<ai|email|updates>&url=<destination>
 *
 * Ask the network policy whether a destination may be contacted. Used by the Electron shell
 * (which has no session cookie) before checking for updates.
 *
 * Auth: the per-launch internal token (x-bka-internal — same trusted-local pattern as
 * /api/dashboard/auto-backup; resolves to the file's primary company) or a normal session.
 *
 * A company file protected with passwords that nobody has signed in to yet (lib/db/sealed.ts) keeps
 * its Privacy & Network settings inside books that are not open: the shell is told so
 * ({ allowed: false, sealed: true }) and asks again after the sign-in (electron/updateChecks.js),
 * instead of getting a refusal it would read as "not allowed" until its next check hours later.
 */
import { timingSafeEqual } from 'node:crypto';
import { type NextRequest, NextResponse } from 'next/server';
import { asc } from 'drizzle-orm';
import { getDb, sealedMode } from '@/lib/db';
import { companies } from '@/lib/db/schema';
import { getServerContext } from '@/lib/context';
import { ServiceError, type ServiceContext } from '@/lib/services/_base';
import { getNetworkPolicy } from '@/lib/services/networkPolicy';
import { decideOutbound, isOutboundPurpose } from '@/lib/net/policy';
import { applySandboxToDecision } from '@/lib/services/sandboxState';
import { internetHeldHere } from '@/lib/net/fileTrust';
import { serviceErrorStatus } from '@/lib/routeErrors';
import { isInternalRequest } from '@/lib/net/internalToken';

async function internalContext(
  req: NextRequest,
): Promise<Pick<ServiceContext, 'db' | 'companyId'> | null> {
  const token = process.env.BKA_INTERNAL_TOKEN;
  const header = req.headers.get('x-bka-internal');
  if (!token || !header) return null;
  const a = Buffer.from(header);
  const b = Buffer.from(token);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const db = await getDb();
  const [company] = await db
    .select({ id: companies.id })
    .from(companies)
    .orderBy(asc(companies.createdAt))
    .limit(1);
  if (!company) return null;
  return { db, companyId: company.id };
}

export async function GET(req: NextRequest) {
  try {
    const purpose = req.nextUrl.searchParams.get('purpose');
    const url = req.nextUrl.searchParams.get('url');
    if (!isOutboundPurpose(purpose) || !url) {
      return NextResponse.json(
        { error: 'purpose and url are required.', code: 'VALIDATION' },
        { status: 400 },
      );
    }
    if (sealedMode() && isInternalRequest(req)) {
      return NextResponse.json({
        allowed: false,
        sealed: true,
        reason: 'The company file is protected with passwords: its Privacy & Network settings are read once someone signs in.',
      });
    }
    const internal = await internalContext(req);
    if (!internal && isInternalRequest(req)) {
      // The desktop shell, before anyone has set up this new company file: no policy to apply yet,
      // and never the session-less first-run fallback (it would put a demo company in the file).
      return NextResponse.json({ allowed: false, reason: 'This company file has not been set up yet.' });
    }
    const ctx = internal ?? (await getServerContext());
    // A question, not a connection — decided without adding to the outbound activity log.
    // Sandbox mode: update checks and email are off in a practice copy. A company file this
    // computer has not approved is held to the local network and tailnet (lib/net/fileTrust.ts),
    // as in lib/net/guard.ts; update checks — what the shell asks about — keep their own rules.
    const heldHere = await internetHeldHere(ctx.db);
    return NextResponse.json(applySandboxToDecision(decideOutbound(await getNetworkPolicy(ctx), url, purpose, undefined, { heldHere })));
  } catch (err) {
    if (err instanceof ServiceError) {
      const status = serviceErrorStatus(err.code);
      return NextResponse.json({ error: err.message, code: err.code }, { status });
    }
    console.error('[network-policy/check] unexpected error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
