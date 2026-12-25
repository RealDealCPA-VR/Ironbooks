/**
 * Reclassify Transactions.
 * GET  /api/accountant/reclassify?view=accounts&from=&to= → left-pane account summary with activity/counts
 * GET  /api/accountant/reclassify?accountId=&from=&to=&sourceType=&classId=&payee=&search=&amountMin=&amountMax=&cleared=&onlyEligible= → lines
 * POST /api/accountant/reclassify { lineIds, newAccountId?, newClassId?, mode?, dryRun? } → reclassify (or dryRun preview)
 */
import { type NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { routeError } from '@/lib/routeErrors';
import { listReclassifyAccounts, listReclassifyLines, reclassifyLines } from '@/lib/services/accountant/reclassify';
import { ServiceError } from '@/lib/services/_base';
import { zodErrorBody } from '@/lib/validation/helpers';
import { reclassifySchema } from '@/lib/validation/accountant';
import { dayParam } from '../_lib';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const sp = req.nextUrl.searchParams;
    const from = dayParam(sp.get('from'), 'from');
    const to = dayParam(sp.get('to'), 'to', true);

    if (sp.get('view') === 'accounts') {
      return NextResponse.json(await listReclassifyAccounts(ctx, { from, to }));
    }

    const rawAccountId = sp.get('accountId') ?? '';
    if (
      rawAccountId !== '' &&
      rawAccountId !== '__all__' &&
      rawAccountId !== '__uncategorized__' &&
      !UUID.test(rawAccountId)
    ) {
      throw new ServiceError('VALIDATION', 'Choose a valid account.');
    }

    const rawClassId = sp.get('classId') ?? '';
    if (rawClassId !== '' && rawClassId !== '__none__' && !UUID.test(rawClassId)) {
      throw new ServiceError('VALIDATION', 'Choose a valid class.');
    }

    const rawCleared = sp.get('cleared') ?? '';
    const cleared =
      rawCleared === 'reconciled' || rawCleared === 'cleared' || rawCleared === 'uncleared' || rawCleared === 'any'
        ? rawCleared
        : null;

    return NextResponse.json(
      await listReclassifyLines(ctx, {
        accountId: rawAccountId || null,
        from,
        to,
        sourceType: sp.get('sourceType'),
        classId: rawClassId || null,
        payee: sp.get('payee'),
        search: sp.get('search'),
        amountMin: sp.get('amountMin'),
        amountMax: sp.get('amountMax'),
        cleared,
        onlyEligible: sp.get('onlyEligible') === '1' || sp.get('onlyEligible') === 'true',
      }),
    );
  } catch (err) {
    return routeError(err, '/api/accountant/reclassify');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await req.json().catch(() => ({}));
    const parsed = reclassifySchema.safeParse(body);
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    return NextResponse.json(await reclassifyLines(ctx, parsed.data));
  } catch (err) {
    return routeError(err, '/api/accountant/reclassify');
  }
}
