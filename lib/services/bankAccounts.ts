/**
 * Bank accounts — links a real bank/credit-card account to its GL account. Required before
 * importing transactions or reconciling. (Account numbers should be encrypted at rest — Phase 12.4.)
 */
import { and, count, eq } from 'drizzle-orm';
import { accounts, bankAccounts, bankTransactions, fileImports, reconciliations, transactionRules } from '@/lib/db/schema';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from './_base';
import { maskForContext } from './access';
import { isMaskedValue } from '@/lib/permissions/mask';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';

// Account numbers leave this service masked (last 4 only) unless the caller's roles grant
// "view full bank / account numbers" (Users & Roles); see maskForContext.

export async function listBankAccounts(ctx: ServiceContext) {
  const rows = await ctx.db
    .select({
      id: bankAccounts.id,
      accountId: bankAccounts.accountId,
      bankName: bankAccounts.bankName,
      accountNumber: bankAccounts.accountNumber,
      lastReconciledDate: bankAccounts.lastReconciledDate,
      lastReconciledBalance: bankAccounts.lastReconciledBalance,
      lastFeedBalance: bankAccounts.lastFeedBalance,
      lastFeedBalanceDate: bankAccounts.lastFeedBalanceDate,
      lastAvailableBalance: bankAccounts.lastAvailableBalance,
      lastAvailableBalanceDate: bankAccounts.lastAvailableBalanceDate,
      /**
       * The linked GL account's current balance (the cached natural balance, home currency, as the
       * Registers list shows it). Blanked by the route for a role without View Balance.
       */
      balance: accounts.balance,
      glAccountName: accounts.name,
      glAccountCode: accounts.code,
      /** The GL account's type / detail type (e.g. a card's "Pay From" list offers bank accounts only). */
      glAccountType: accounts.type,
      glAccountSubtype: accounts.subtype,
      /** p1 fx: the GL account's currency (null = home); feed amounts are in it. */
      currency: accounts.currency,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(eq(bankAccounts.companyId, ctx.companyId));
  return maskForContext(ctx, rows);
}

export async function createBankAccount(
  ctx: ServiceContext,
  input: { accountId: string; bankName: string; accountNumber: string },
) {
  if (typeof input.bankName !== 'string' || !input.bankName.trim()) throw validation('Bank name is required.');
  if (input.bankName.trim().length > 255) throw validation('The bank name is too long (max 255 characters).');
  if (input.accountNumber != null && typeof input.accountNumber !== 'string') {
    throw validation('Enter the account number as text.');
  }
  if ((input.accountNumber ?? '').length > 100) throw validation('The account number is too long.');
  // A role without "view full account numbers" only ever sees "••••6789"; never store that
  // placeholder as if it were the real number.
  if (isMaskedValue(input.accountNumber)) {
    throw validation('Enter the full account number (a masked number cannot be saved).');
  }
  if (typeof input.accountId !== 'string' || !input.accountId) throw validation('Choose the GL account to link.');

  return inTransaction(ctx, async (tx) => {
    // The GL account must belong to this company and be an asset/liability (bank or credit card).
    const [gl] = await tx.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.id, input.accountId), eq(accounts.companyId, tx.companyId)));
    if (!gl) throw notFound('GL account');
    if (gl.type !== 'asset' && gl.type !== 'liability') {
      throw validation('A bank account must map to an asset or liability GL account.');
    }
    // Lines imported for the link are added to the GL account itself: on Undeposited Funds or an
    // inventory asset account they moved a balance Make Deposits / the inventory valuation keep;
    // on A/R or A/P every line would need a customer or vendor (and could never be added).
    const reason =
      subledgerAccountReason(gl) ??
      (gl.subtype === 'accounts_receivable' || gl.subtype === 'accounts_payable'
        ? `"${gl.name}" is ${gl.subtype === 'accounts_receivable' ? 'Accounts Receivable' : 'Accounts Payable'}: its amounts belong to customers or vendors.`
        : null);
    if (reason) throw validation(`${reason} Link a bank, credit card or other balance-sheet account instead.`);
    // One link per GL account (QB: one register, one reconciliation history per account). A
    // second link — e.g. a double-clicked "Add Account" — gave the same register two separate
    // reconciliation histories, opening balances and in-progress sessions. Checked inside the
    // transaction, so two saves at once cannot both pass.
    const [linked] = await tx.db
      .select({ id: bankAccounts.id })
      .from(bankAccounts)
      .where(and(eq(bankAccounts.companyId, tx.companyId), eq(bankAccounts.accountId, input.accountId)))
      .limit(1);
    if (linked) {
      throw new ServiceError('CONFLICT', `"${gl.name}" is already linked to a bank account.`, { bankAccountId: linked.id });
    }

    const [row] = await tx.db
      .insert(bankAccounts)
      .values({
        companyId: tx.companyId,
        accountId: input.accountId,
        bankName: input.bankName.trim(),
        accountNumber: input.accountNumber ?? '',
      })
      .returning();

    await writeAudit(tx, {
      action: 'create',
      entityType: 'bank_account',
      entityId: row.id,
      newValues: { bankName: row.bankName, accountId: row.accountId },
    });
    return maskForContext(ctx, row);
  });
}

const BANK_ACCOUNT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lastFour = (n: string | null | undefined) => (n ? n.replace(/\s/g, '').slice(-4) : '');

/**
 * Change a linked bank account's name or its account number. There was no way to: a number
 * typed wrong, or left empty, when the account was added stayed for good, and the number is how
 * a bank file or a statement is told apart from another account's. The account of the chart of
 * accounts cannot be changed here: the reconciliation history belongs to it.
 *
 * `accountNumber` left out keeps the number; '' or null clears it. A masked number is refused,
 * so a role that only sees "••••6789" changes the name by leaving the number out.
 */
export async function updateBankAccount(
  ctx: ServiceContext,
  id: string,
  input: { bankName?: string; accountNumber?: string | null },
) {
  if (typeof id !== 'string' || !BANK_ACCOUNT_ID_RE.test(id)) throw notFound('Bank account');
  if (input.bankName === undefined && input.accountNumber === undefined) {
    throw validation('Nothing to change: send the bank name, the account number or both.');
  }
  if (input.bankName !== undefined) {
    if (typeof input.bankName !== 'string' || !input.bankName.trim()) throw validation('Bank name is required.');
    if (input.bankName.trim().length > 255) throw validation('The bank name is too long (max 255 characters).');
  }
  if (input.accountNumber != null && typeof input.accountNumber !== 'string') {
    throw validation('Enter the account number as text.');
  }
  if ((input.accountNumber ?? '').length > 100) throw validation('The account number is too long.');
  if (isMaskedValue(input.accountNumber)) {
    throw validation('Enter the full account number (a masked number cannot be saved). To keep the number as it is, leave it out.');
  }

  return inTransaction(ctx, async (tx) => {
    const mine = and(eq(bankAccounts.id, id), eq(bankAccounts.companyId, tx.companyId));
    const [cur] = await tx.db.select().from(bankAccounts).where(mine);
    if (!cur) throw notFound('Bank account');
    const [row] = await tx.db
      .update(bankAccounts)
      .set({
        bankName: input.bankName !== undefined ? input.bankName.trim() : cur.bankName,
        accountNumber: input.accountNumber !== undefined ? (input.accountNumber ?? '').trim() : cur.accountNumber,
      })
      .where(mine)
      .returning();
    // The audit trail is read by people who may not see full numbers: the last four digits only.
    await writeAudit(tx, {
      action: 'update',
      entityType: 'bank_account',
      entityId: row.id,
      oldValues: { bankName: cur.bankName, accountNumberLast4: lastFour(cur.accountNumber) },
      newValues: { bankName: row.bankName, accountNumberLast4: lastFour(row.accountNumber) },
    });
    return maskForContext(ctx, row);
  });
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Unlink a bank account: remove the link between a real bank or card account and its GL account.
 * A link made by mistake (Reconcile makes one just by picking an account) stayed in every bank
 * picker for good. Only a link nothing hangs on can go: no imported bank lines (reviewed or not),
 * no reconciliation (finished or in progress) and no bank rule limited to it. The GL account, its
 * register and every transaction in it are not touched.
 */
export async function deleteBankAccount(ctx: ServiceContext, id: string): Promise<{ id: string; deleted: true }> {
  if (typeof id !== 'string' || !BANK_ACCOUNT_ID_RE.test(id)) throw notFound('Bank account');
  return inTransaction(ctx, async (tx) => {
    const mine = and(eq(bankAccounts.id, id), eq(bankAccounts.companyId, tx.companyId));
    const [cur] = await tx.db.select().from(bankAccounts).where(mine);
    if (!cur) throw notFound('Bank account');

    const [lines] = await tx.db
      .select({ n: count() })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.companyId, tx.companyId), eq(bankTransactions.bankAccountId, id)));
    // reconciliations has no company column: the link itself was checked to be this company's.
    const recs = await tx.db
      .select({ status: reconciliations.status, n: count() })
      .from(reconciliations)
      .where(eq(reconciliations.bankAccountId, id))
      .groupBy(reconciliations.status);
    // A deleted rule (is_active false) never fires again; one still in Bank Rules would be left
    // pointing at an account that is gone.
    const [rules] = await tx.db
      .select({ n: count() })
      .from(transactionRules)
      .where(
        and(
          eq(transactionRules.companyId, tx.companyId),
          eq(transactionRules.bankAccountId, id),
          eq(transactionRules.isActive, true),
        ),
      );
    const nLines = Number(lines?.n ?? 0);
    const nOpen = recs.filter((r) => r.status === 'in_progress').reduce((s, r) => s + Number(r.n), 0);
    const nDone = recs.filter((r) => r.status !== 'in_progress').reduce((s, r) => s + Number(r.n), 0);
    const nRules = Number(rules?.n ?? 0);
    if (nLines > 0 || nOpen > 0 || nDone > 0 || nRules > 0) {
      const has = [
        nLines > 0 ? plural(nLines, 'imported bank line', 'imported bank lines') : '',
        nDone > 0 ? plural(nDone, 'reconciliation', 'reconciliations') : '',
        nOpen > 0 ? 'a reconciliation in progress' : '',
        nRules > 0 ? plural(nRules, 'bank rule that applies only to it', 'bank rules that apply only to it') : '',
      ].filter(Boolean);
      const list = has.length > 1 ? `${has.slice(0, -1).join(', ')} and ${has[has.length - 1]}` : has[0];
      // Say what would let it go, where something can: lines and finished reconciliations cannot.
      let why = ' Imported lines and reconciliations stay with the bank account they belong to, so it stays linked.';
      if (nLines === 0 && nDone === 0) {
        const steps = [
          nOpen > 0 ? 'cancel the reconciliation in progress on Reconcile' : '',
          nRules > 0 ? 'change or delete those rules in Bank Rules' : '',
        ].filter(Boolean).join(' and ');
        why = ` ${steps.charAt(0).toUpperCase()}${steps.slice(1)} first.`;
      }
      throw new ServiceError('CONFLICT', `"${cur.bankName}" cannot be unlinked: it has ${list}.${why}`, {
        bankTransactions: nLines,
        reconciliations: nDone,
        reconciliationsInProgress: nOpen,
        bankRules: nRules,
      });
    }

    // Detach historical file_imports rows pointing at this bank account (e.g. failed or 0-row
    // imports) before deleting the link so the FK constraint never blocks unlinking.
    await tx.db
      .update(fileImports)
      .set({ bankAccountId: null })
      .where(and(eq(fileImports.companyId, tx.companyId), eq(fileImports.bankAccountId, id)));
    await tx.db.delete(bankAccounts).where(mine);
    // The audit trail is read by people who may not see full numbers: the last four digits only.
    await writeAudit(tx, {
      action: 'delete',
      entityType: 'bank_account',
      entityId: id,
      oldValues: { bankName: cur.bankName, accountId: cur.accountId, accountNumberLast4: lastFour(cur.accountNumber) },
    });
    return { id, deleted: true as const };
  });
}
