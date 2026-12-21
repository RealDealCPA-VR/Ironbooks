/**
 * General Journal A/P items of a vendor in Pay Bills (QB invariant I11).
 *
 * GET  /api/bill-payments/journal-items?vendorId=
 *        → { charges, credits } — open JE A/P credits (amounts owed, payable in Pay Bills) and
 *          debits (vendor credits, applicable to bills)
 * GET  /api/bill-payments/journal-items?journalEntryId=
 *        → { applications } — what that entry's A/P lines were applied to or paid by
 *          (listEntryApplications), for the entry's detail view
 * POST /api/bill-payments/journal-items
 *        { action: 'apply_credit', journalLineId, billId | chargeLineId, amount, date? }
 *                                   — JE vendor credit → bill, or → General Journal amount owed
 *        { action: 'unapply', applicationId } — remove one credit application
 *
 * Pay Bills calls the GET only: its credits are applied in the one Pay Bills save. The POST is the
 * agent operation bill-payments.journal-items.apply. The journal entry detail view
 * (components/EntryDetailModal.tsx) lists an entry's applications with the GET and removes one that
 * no bill payment holds with the POST 'unapply': a Pay Bills save that applied credits only makes
 * no bill payment, so nothing else could take such a credit off again (gap audit F28-07).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import {
  applyJournalCredit,
  listEntryApplications,
  listJournalOpenItems,
  unapplyJournalApplication,
} from '@/lib/services/journalApplications';
import { routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { billPaymentJournalItemsSchema } from '@/lib/validation/billPayments';

// A plain check, not a schema parse: the agent registry would read a schema parsed against a query
// value as the schema of the whole query.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const journalEntryId = req.nextUrl.searchParams.get('journalEntryId');
    if (journalEntryId !== null) {
      if (!UUID_RE.test(journalEntryId)) {
        return NextResponse.json({ error: 'journalEntryId must be a valid id', code: 'VALIDATION' }, { status: 400 });
      }
      return NextResponse.json({ applications: await listEntryApplications(ctx, 'ap', journalEntryId) });
    }
    const vendorId = req.nextUrl.searchParams.get('vendorId');
    if (!vendorId) {
      return NextResponse.json({ error: 'vendorId is required', code: 'VALIDATION' }, { status: 400 });
    }
    return NextResponse.json(await listJournalOpenItems(ctx, 'ap', vendorId));
  } catch (err) {
    return routeError(err, 'GET /api/bill-payments/journal-items');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = billPaymentJournalItemsSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const b = parsed.data;
    if (b.action === 'apply_credit') {
      const application = await applyJournalCredit(ctx, {
        journalLineId: b.journalLineId,
        billId: b.billId ?? null,
        chargeLineId: b.chargeLineId ?? null,
        amount: b.amount,
        date: b.date ?? null,
      }, { side: 'ap' }); // this screen's side only (an A/R credit is not applied here)
      return NextResponse.json({ application }, { status: 201 });
    }
    const application = await unapplyJournalApplication(ctx, b.applicationId, { side: 'ap' });
    return NextResponse.json({ application });
  } catch (err) {
    return routeError(err, 'POST /api/bill-payments/journal-items');
  }
}
