import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { attachReceiptToTransaction } from '@/lib/services/receipts';
import { attachReceiptSchema } from '@/lib/validation/receipts';
import { ServiceError } from '@/lib/services/_base';
import { requireJsonObject, serviceErrorStatus } from '@/lib/routeErrors';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getServerContext();
    const { id } = await params;
    const raw = await requireJsonObject(req);
    if (raw.entityType !== 'expense' && raw.entityType !== 'bill') {
      return NextResponse.json({ error: 'entityType must be expense or bill', code: 'VALIDATION' }, { status: 400 });
    }
    if (typeof raw.entityId !== 'string' || !raw.entityId) {
      return NextResponse.json({ error: 'entityId is required', code: 'VALIDATION' }, { status: 400 });
    }
    const parsed = attachReceiptSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.issues[0]?.message ?? 'Invalid request', code: 'VALIDATION' }, { status: 400 });
    }
    const res = await attachReceiptToTransaction(ctx, id, {
      entityType: parsed.data.entityType,
      entityId: parsed.data.entityId,
      version: parsed.data.version,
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
