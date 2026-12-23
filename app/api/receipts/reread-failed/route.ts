import { NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { rereadFailedReceipts } from '@/lib/services/receipts';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus } from '@/lib/routeErrors';

export async function POST() {
  try {
    const ctx = await getServerContext();
    const res = await rereadFailedReceipts(ctx);
    return NextResponse.json(res);
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: serviceErrorStatus(err.code) });
    }
    console.error('[POST /api/receipts/reread-failed]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
