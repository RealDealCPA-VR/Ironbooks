import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { attachReceiptToTransaction } from '@/lib/services/receipts';
import { ServiceError } from '@/lib/services/_base';
import { requireJsonObject, serviceErrorStatus } from '@/lib/routeErrors';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getServerContext();
    const { id } = await params;
    const body = await requireJsonObject(req);
    if (body.entityType !== 'expense' && body.entityType !== 'bill') {
      return NextResponse.json({ error: 'entityType must be expense or bill', code: 'VALIDATION' }, { status: 400 });
    }
    if (typeof body.entityId !== 'string' || !body.entityId) {
      return NextResponse.json({ error: 'entityId is required', code: 'VALIDATION' }, { status: 400 });
    }
    const version = typeof body.version === 'number' && Number.isInteger(body.version) ? body.version : undefined;
    const res = await attachReceiptToTransaction(ctx, id, {
      entityType: body.entityType,
      entityId: body.entityId,
      version,
    });
    return NextResponse.json(res);
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json({ error: err.message, code: err.code, details: err.details ?? null }, { status: serviceErrorStatus(err.code) });
    }
    console.error('[POST /api/receipts/[id]/attach]', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
