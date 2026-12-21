/**
 * Sales tax payments for tests. Not a test file (vitest picks up *.test.ts only).
 *
 * The app pays sales tax only through paySalesTaxAgencies (Pay Sales Tax, POST /api/sales-tax/pay):
 * one check per agency. The old single-payment paySalesTax had no caller in the app any more and
 * was removed (gap audit 2026-12-20, F34-03); tests that set books up with one payment use these
 * instead.
 */
import { and, eq } from 'drizzle-orm';
import { accounts, journalEntries, paymentChecks } from '@/lib/db/schema';
import { toAmountString, Money } from '@/lib/money';
import type { ServiceContext } from '@/lib/services/_base';
import { paySalesTaxAgencies } from '@/lib/services/liabilityPayments';
import { postJournalEntry } from '@/lib/services/posting';

export interface OneAgencyPayment {
  agencyId: string;
  amount: number | string;
  date: Date;
  paymentAccountId: string;
  memo?: string | null;
  checkNumber?: string | null;
  toPrint?: boolean;
  allowDuplicateNumber?: boolean;
}

/** Pay one agency through the app's Pay Sales Tax; answers the posted journal entry. */
export async function paySalesTaxForAgency(ctx: ServiceContext, input: OneAgencyPayment) {
  const res = await paySalesTaxAgencies(ctx, {
    date: input.date,
    paymentAccountId: input.paymentAccountId,
    payments: [{ agencyId: input.agencyId, amount: input.amount }],
    memo: input.memo,
    checkNumber: input.checkNumber,
    toPrint: input.toPrint,
    allowDuplicateNumber: input.allowDuplicateNumber,
  });
  const [entry] = await ctx.db.select().from(journalEntries).where(eq(journalEntries.id, res.checks[0].entryId));
  return entry;
}

/**
 * A Sales Tax Payment check that names no agency, as older versions wrote one (payable to "Sales
 * Tax", Dr 2200 / Cr the bank, no sourceRef). The app no longer makes these, but books kept from
 * then still hold them, so the code that reads checks, prints them and condenses the file must
 * still handle them. Answers the posted journal entry.
 */
export async function legacyUnattributedSalesTaxCheck(
  ctx: ServiceContext,
  input: { amount: string; date: Date; paymentAccountId: string; memo?: string | null; checkNumber?: string | null; toPrint?: boolean },
) {
  const amount = toAmountString(Money.of(input.amount));
  const toPrint = Boolean(input.toPrint);
  const reference = toPrint ? null : input.checkNumber?.trim() || null;
  const [salesTaxPayable] = await ctx.db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, '2200')));
  const entry = await postJournalEntry(ctx, {
    date: input.date,
    description: input.memo?.trim() || 'Pay Sales Tax',
    reference,
    lines: [
      { accountId: salesTaxPayable.id, debit: amount },
      { accountId: input.paymentAccountId, credit: amount },
    ],
  });
  await ctx.db.insert(paymentChecks).values({
    companyId: ctx.companyId,
    kind: 'sales_tax',
    payeeName: 'Sales Tax',
    paymentAccountId: input.paymentAccountId,
    date: input.date,
    amount,
    reference,
    toPrint,
    memo: input.memo?.trim() || null,
    postedEntryId: entry.id,
  });
  return entry;
}
