/**
 * General Journal A/R items of a customer in Receive Payments (QB invariant I11).
 *
 * GET  /api/payments/journal-items?customerId=
 *        → { charges, credits } — open JE A/R debits (payable) and credits (applicable to invoices)
 * GET  /api/payments/journal-items?journalEntryId=
 *        → { applications } — what that entry's A/R lines were applied to or paid by
 *          (listEntryApplications), for the entry's detail view
 * POST /api/payments/journal-items
 *        { action: 'apply_credit', journalLineId, invoiceId | chargeLineId, amount, date? }
 *                                   — JE credit → invoice, or → General Journal charge
 *        { action: 'apply_payment', paymentId, items: [{ journalLineId, amount }] }
 *                                   — an earlier payment's unapplied credit → JE charges
 *        { action: 'unapply', applicationId } — remove one application
 *
 * Receive Payments calls the GET only (app/payments/page.tsx): a payment applies General Journal
 * credits and charges as part of its own save (journalItems, journalCredits and journalOffsets in
 * the payment body). The POST is
 * for agents (agent operation payments.journal-items.apply) and API callers, to apply or unapply
 * one item on its own (gap audit F36-10). The journal entry detail view
 * (components/EntryDetailModal.tsx) lists an entry's applications with the GET and removes one that
 * no payment holds with the POST 'unapply' (gap audit F28-07).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import {
  applyJournalCredit,
  applyPaymentToJournalCharges,
  listEntryApplications,
  listJournalOpenItems,
  unapplyJournalApplication,
} from '@/lib/services/journalApplications';
import { routeError } from '@/lib/routeErrors';
import { zodErrorBody } from '@/lib/validation/helpers';
import { paymentJournalItemsSchema } from '@/lib/validation/payments';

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
      return NextResponse.json({ applications: await listEntryApplications(ctx, 'ar', journalEntryId) });
    }
    const customerId = req.nextUrl.searchParams.get('customerId');
    if (!customerId) {
      return NextResponse.json({ error: 'customerId is required', code: 'VALIDATION' }, { status: 400 });
    }
    return NextResponse.json(await listJournalOpenItems(ctx, 'ar', customerId));
  } catch (err) {
    return routeError(err, 'GET /api/payments/journal-items');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = paymentJournalItemsSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    const b = parsed.data;
    if (b.action === 'apply_credit') {
      const application = await applyJournalCredit(ctx, {
        journalLineId: b.journalLineId,
        invoiceId: b.invoiceId ?? null,
        chargeLineId: b.chargeLineId ?? null,
        amount: b.amount,
        date: b.date ?? null,
      }, { side: 'ar' }); // this screen's side only (an A/P credit is not applied here)
      return NextResponse.json({ application }, { status: 201 });
    }
    if (b.action === 'apply_payment') {
      const payment = await applyPaymentToJournalCharges(ctx, { paymentId: b.paymentId, items: b.items });
      return NextResponse.json({ payment });
    }
    const application = await unapplyJournalApplication(ctx, b.applicationId, { side: 'ar' });
    return NextResponse.json({ application });
  } catch (err) {
    return routeError(err, 'POST /api/payments/journal-items');
  }
}
