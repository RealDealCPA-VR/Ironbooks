/**
 * GET  /api/collections/notes?customerId= — collection notes for a customer.
 * POST /api/collections/notes — { customerId, invoiceId?, note, followUpDate? } (wave2 sales C9).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { addCollectionNote, listCollectionNotes } from '@/lib/services/incomeTracker';
import { routeError, requireJsonObject } from '@/lib/routeErrors';
import { parseDateInput } from '@/lib/validation/helpers';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const customerId = req.nextUrl.searchParams.get('customerId');
    if (!customerId) {
      return NextResponse.json({ error: 'customerId is required', code: 'VALIDATION' }, { status: 400 });
    }
    return NextResponse.json({ notes: await listCollectionNotes(ctx, customerId) });
  } catch (err) {
    return routeError(err, 'GET /api/collections/notes');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const b = (await requireJsonObject(req, { optional: true })) as Record<string, unknown>;
    if (typeof b.customerId !== 'string') {
      return NextResponse.json({ error: 'customerId is required', code: 'VALIDATION' }, { status: 400 });
    }
    // parseDateInput: a day that does not exist ("2026-02-30") is refused. A bare `new Date`
    // rolled it over to March 2. A follow-up date that is not text is refused too, not dropped.
    const follow = typeof b.followUpDate === 'string' && b.followUpDate ? parseDateInput(b.followUpDate) : null;
    if (b.followUpDate != null && b.followUpDate !== '' && !follow) {
      return NextResponse.json({ error: 'followUpDate is not a valid date', code: 'VALIDATION' }, { status: 400 });
    }
    const note = await addCollectionNote(ctx, {
      customerId: b.customerId,
      invoiceId: typeof b.invoiceId === 'string' && b.invoiceId ? b.invoiceId : null,
      note: typeof b.note === 'string' ? b.note : '',
      followUpDate: follow,
    });
    return NextResponse.json(note, { status: 201 });
  } catch (err) {
    return routeError(err, 'POST /api/collections/notes');
  }
}
