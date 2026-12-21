/**
 * POST /api/bank-transactions/match
 *
 * Match a staged bank transaction to an EXISTING posted journal entry without
 * posting anything new (QB Bank Feeds "Match" — vs "Quick Add").
 *
 * Request body:
 *   {
 *     bankTransactionId: string;   // UUID of the bank_transactions row
 *     journalEntryId: string;      // UUID of the existing journal entry
 *   }
 *
 * Response 200: { transaction, entry }
 *
 * Header x-expected-updated-at (optional): the line's updatedAt as last read. When someone changed
 * the line since, the answer is 409 and nothing is linked (lib/services/concurrency.ts).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { matchTransaction } from '@/lib/services/bankCategorize';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { matchBankLineSchema } from '@/lib/validation/bankTransactions';

function errResponse(err: ServiceError): NextResponse {
  return NextResponse.json(
    { error: err.message, code: err.code, details: err.details ?? null },
    { status: serviceErrorStatus(err.code) },
  );
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const body = await requireJsonObject(req);
    const { bankTransactionId, journalEntryId } = body ?? {};

    if (!bankTransactionId) {
      return NextResponse.json({ error: 'bankTransactionId is required.' }, { status: 400 });
    }
    if (!journalEntryId) {
      return NextResponse.json({ error: 'journalEntryId is required.' }, { status: 400 });
    }
    // The body as agents read it described (lib/validation/bankTransactions.ts). The checks above
    // answer first, so this refuses only a value the service could not have used.
    const checked = matchBankLineSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);

    const result = await withVersionCheck(ctx, 'bank_transaction', String(bankTransactionId), expectedVersion(req), (c) =>
      matchTransaction(c, bankTransactionId, journalEntryId),
    );
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[POST /api/bank-transactions/match]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
