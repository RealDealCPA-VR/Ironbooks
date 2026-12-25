/**
 * POST /api/companies/copy-template
 *
 * Copies selected setup templates (`chartOfAccounts`, `bankRules`, `memorizedReports`)
 * from `sourceCompanyId` to `targetCompanyId`. Verifies the authenticated user's membership
 * and effective permissions on BOTH source (read) and target (admin/modify) companies.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSessionGate } from '@/lib/context';
import { copyCompanyTemplate } from '@/lib/services/companyTemplateCopy';
import { companyCopyTemplateSchema } from '@/lib/validation/uxMassFirm';
import { zodErrorBody } from '@/lib/validation/helpers';
import { routeError } from '@/lib/routeErrors';

export async function POST(req: NextRequest) {
  try {
    const { db, userId, sessionId } = await getSessionGate();
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized', code: 'FORBIDDEN' }, { status: 401 });
    }
    const body = await req.json().catch(() => null);
    const parsed = companyCopyTemplateSchema.safeParse(body ?? {});
    if (!parsed.success) {
      return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    }
    // Membership & archived checks run inside copyCompanyTemplate BEFORE assertSessionAllowed
    // so non-members get 404 without leaking single-user mode state or holder names.
    const result = await copyCompanyTemplate(db, userId, parsed.data, sessionId);
    return NextResponse.json(result);
  } catch (err) {
    return routeError(err, 'POST /api/companies/copy-template');
  }
}
