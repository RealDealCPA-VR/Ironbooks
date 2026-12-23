/**
 * POST /api/bank-transactions/categorize
 *
 * Categorize a single staged bank transaction into the GL (QB "Add to register").
 *
 * Request body:
 *   {
 *     bankTransactionId: string;   // UUID of the bank_transactions row
 *     accountId: string;           // offsetting GL account (income, expense, etc.)
 *     payee?: string;              // optional payee override
 *     memo?: string;               // optional memo / reference
 *     exchangeRate?: string;       // foreign-currency account: home units per 1 unit (default: list rate)
 *     classId?: string;            // bankrules: class for the offset line(s)
 *     splits?: [{ accountId, classId?, percent }]  // bankrules: split by percentage (sums to 100)
 *   }
 *
 * Response 200: { transaction, entry, ruleOffer }
 *   ruleOffer (bankrules): "Always categorize SHELL OIL as Fuel?" when this was the 2nd+ time the
 *   same pattern went to the same account and no rule covers it yet; otherwise null.
 *
 * Header x-expected-updated-at (optional): the line's updatedAt as last read. When someone changed
 * the line since, the answer is 409 and nothing is posted (lib/services/concurrency.ts).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { ServiceError } from '@/lib/services/_base';
import { categorize } from '@/lib/services/bankCategorize';
import { expectedVersion, withVersionCheck } from '@/lib/services/concurrency';
import { learnRuleFromChoice, offerForTransaction } from '@/lib/services/bankRules';
import { splitSchema } from '@/lib/bankRules/schemas';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { categorizeBankLineSchema, splitLineSchema } from '@/lib/validation/bankTransactions';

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

    const {
      bankTransactionId,
      accountId,
      payee,
      vendorId,
      otherNameId,
      customerId,
      reference,
      memo,
      exchangeRate,
      classId,
      splits,
      splitLines,
    } = body ?? {};

    if (!bankTransactionId) {
      return NextResponse.json({ error: 'bankTransactionId is required.' }, { status: 400 });
    }
    const parsedSplits = Array.isArray(splits) && splits.length > 0 ? splitSchema.array().max(20).safeParse(splits) : null;
    if (parsedSplits && !parsedSplits.success) {
      return NextResponse.json({ error: 'splits must be a list of { accountId, classId?, percent }.', code: 'VALIDATION' }, { status: 400 });
    }
    const parsedSplitLines =
      Array.isArray(splitLines) && splitLines.length > 0 ? splitLineSchema.array().max(50).safeParse(splitLines) : null;
    if (parsedSplitLines && !parsedSplitLines.success) {
      return NextResponse.json(
        { error: 'splitLines must be a list of { accountId, amount, classId?, memo? }.', code: 'VALIDATION' },
        { status: 400 },
      );
    }
    if (!accountId && !parsedSplits && !parsedSplitLines) {
      return NextResponse.json({ error: 'accountId is required.' }, { status: 400 });
    }
    // The body as agents read it described (lib/validation/bankTransactions.ts). The checks above
    // answer first, so this refuses only a value the service could not have used.
    const checked = categorizeBankLineSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);

    const result = await withVersionCheck(ctx, 'bank_transaction', String(bankTransactionId), expectedVersion(req), (c) =>
      categorize(c, {
        bankTransactionId,
        accountId: accountId ?? null,
        payee: payee ?? null,
        vendorId: typeof vendorId === 'string' && vendorId ? vendorId : null,
        otherNameId: typeof otherNameId === 'string' && otherNameId ? otherNameId : null,
        customerId: typeof customerId === 'string' && customerId ? customerId : null,
        reference: typeof reference === 'string' && reference.trim() ? reference.trim() : null,
        memo: memo ?? null,
        exchangeRate: exchangeRate ?? null,
        classId: typeof classId === 'string' && classId ? classId : null,
        splits: parsedSplits?.success ? parsedSplits.data : null,
        splitLines: parsedSplitLines?.success ? parsedSplitLines.data : null,
        source: 'user',
      }),
    );

    // Proactive rules: this payee gets a suggest-only rule now, so the next import is pre-filled
    // (best effort — never fails the post). A choice a rule already covers may still be offered.
    const learnedRule = await learnRuleFromChoice(ctx, bankTransactionId).catch(() => null);
    const ruleOffer = learnedRule ? null : await offerForTransaction(ctx, bankTransactionId).catch(() => null);
    return NextResponse.json({ ...result, ruleOffer, learnedRule });
  } catch (err) {
    if (err instanceof ServiceError) return errResponse(err);
    console.error('[POST /api/bank-transactions/categorize]', err);
    return NextResponse.json({ error: 'Internal server error.' }, { status: 500 });
  }
}
