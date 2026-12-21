/**
 * POST /api/sandbox/discard — leave the sandbox: delete the copy and switch back to the real
 * company file. Mapped 'member' because the copy's own users and roles do not count: the service
 * checks the caller is an Admin of every company in the REAL file (lib/services/sandbox.ts).
 * Returns { realDir }; the desktop shell then relaunches into it (window.bookkeeper.sandbox.left).
 * Only at the computer that holds the company file, like starting it (app/api/sandbox/route.ts).
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { discardSandbox } from '@/lib/services/sandbox';
import { heldUnlock, reissueUnlockCookie } from '@/lib/sandboxUnlock';
import { HOST_ONLY_ACTION_MESSAGE, hostOnlyResponse, isRemoteRequest } from '@/lib/net/hostOnly';

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    if (isRemoteRequest(req)) return hostOnlyResponse(HOST_ONLY_ACTION_MESSAGE);
    const held = await heldUnlock();
    return reissueUnlockCookie(NextResponse.json(await discardSandbox(ctx)), held, req.headers);
  } catch (err) {
    return routeError(err, 'sandbox/discard');
  }
}
