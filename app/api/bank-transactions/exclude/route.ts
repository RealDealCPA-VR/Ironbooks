/**
 * POST /api/bank-transactions/exclude
 *
 * Exclude a staged bank transaction from review (duplicate / personal charge),
 * or restore a previously excluded one.
 *
 * Request body:
 *   {
 *     bankTransactionId: string;
 *     restore?: boolean;   // true → restore back into the review queue
 *   }
 *
 * Response 200: the updated bank transaction row
 *
 * Header x-expected-updated-at (optional): the line's updatedAt as last read. When someone changed
 * the line since, the answer is 409 and nothing is changed (lib/services/concurrency.ts).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { excludeTransaction, restoreExcluded } from '@/lib/services/bankCategorize';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { excludeBankLineSchema } from '@/lib/validation/bankTransactions';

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
    const { bankTransactionId, restore } = body ?? {};

    if (!bankTransactionId) {
      return NextResponse.json({ error: 'bankTransactionId is required.' }, { status: 400 });
    }
    // The body as agents read it described (lib/validation/bankTransactions.ts). The check above
    // answers first, so this refuses only a value the service could not have used.
    const checked = excludeBankLineSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);

    const updated = await withVersionCheck(ctx, 'bank_transaction', String(bankTransactionId), expectedVersion(req), (c) =>
      restore ? restoreExcluded(c, bankTransactionId) : excludeTransaction(c, bankTransactionId),
    );
    return NextResponse.json(updated);
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[POST /api/bank-transactions/exclude]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
