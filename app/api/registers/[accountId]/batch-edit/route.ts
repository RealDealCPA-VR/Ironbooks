/**
 * POST /api/registers/[accountId]/batch-edit
 *
 * Atomically applies per-row inline spreadsheet edits (`ref`, `memo`, `payeeName`,
 * `offsetAccountId`, `classId`) on non-reconciled, open-period, 2-line register entries.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { accounts } from '@/lib/db/schema';
import { getServerContext } from '@/lib/context';
import { permissionDenied, requirePermission } from '@/lib/services/access';
import { canViewRegister, registerViewAreas } from '@/lib/permissions/registers';
import { batchEditRegisterRows } from '@/lib/services/registerBatchEdit';
import { registerBatchEditSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RouteParams {
  params: Promise<{ accountId: string }>;
}

export async function POST(req: NextRequest, { params }: RouteParams) {
  try {
    const { accountId } = await params;
    const ctx = await getServerContext();
    if (!UUID_RE.test(accountId)) {
      return NextResponse.json({ error: 'Account not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    if (ctx.access) {
      const [acct] = await ctx.db
        .select({ type: accounts.type, subtype: accounts.subtype })
        .from(accounts)
        .where(and(eq(accounts.id, accountId), eq(accounts.companyId, ctx.companyId)));
      if (acct && !canViewRegister(ctx.access, acct)) {
        throw permissionDenied(registerViewAreas(acct)[0], 'modify');
      }
    }
    requirePermission(ctx, 'banking.registers', 'modify');

    const body = await req.json().catch(() => null);
    const parsed = registerBatchEditSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }

    const result = await batchEditRegisterRows(ctx, accountId, parsed.data);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'POST /api/registers/[accountId]/batch-edit');
  }
}
