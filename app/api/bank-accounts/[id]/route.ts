/**
 * PATCH  /api/bank-accounts/:id — change a linked bank account's name or account number.
 * DELETE /api/bank-accounts/:id — unlink it (only a link with no bank lines, reconciliations or
 *                                 bank rules of its own; the GL account is not touched).
 */
import { NextRequest, NextResponse } from 'next/server';
import { getServerContext } from '@/lib/context';
import { deleteBankAccount, updateBankAccount } from '@/lib/services/bankAccounts';
import { ServiceError } from '@/lib/services/_base';
import { serviceErrorStatus, requireJsonObject } from '@/lib/routeErrors';
import { bodyValidationError } from '@/lib/validation/helpers';
import { updateBankAccountSchema } from '@/lib/validation/bankTransactions';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const ctx = await getServerContext();
    const { id } = await params;
    const body = await requireJsonObject(req);
    // The body as agents read it described (lib/validation/bankTransactions.ts). It refuses nothing:
    // the service checks every field with its own messages.
    const checked = updateBankAccountSchema.safeParse(body);
    if (!checked.success) throw bodyValidationError(checked.error);
    const b = body as { bankName?: string; accountNumber?: string | null };
    // A field that was not sent is left as it is; the account number is masked on the way out for
    // roles without "view full bank / account numbers" (the service).
    return NextResponse.json(
      await updateBankAccount(ctx, id, {
        ...(b.bankName !== undefined ? { bankName: b.bankName } : {}),
        ...(b.accountNumber !== undefined ? { accountNumber: b.accountNumber } : {}),
      }),
    );
  } catch (err) {
    if (err instanceof ServiceError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: serviceErrorStatus(err.code) });
    }
    console.error('[bank-accounts/:id] error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  try {
    const ctx = await getServerContext();
    const { id } = await params;
    return NextResponse.json(await deleteBankAccount(ctx, id));
  } catch (err) {
    if (err instanceof ServiceError) {
      // details: what keeps the link (bank lines, reconciliations, rules), for the screen and agents.
      return NextResponse.json({ error: err.message, code: err.code, details: err.details }, { status: serviceErrorStatus(err.code) });
    }
    console.error('[bank-accounts/:id] error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
