/**
 * Mass Payee & Memo Cleanup (Pillar 4) — lib/services/accountant/massCleanup.ts
 *
 * Safely bulk-updates:
 *  - `memo` on any eligible open-period, non-reconciled, non-rebuilt posted line
 *    (syncing source document line descriptions so future edits don't revert it), AND/OR
 *  - `payee` (`vendorId` or free-text `payeeName`) STRICTLY restricted to non-A/P, non-A/R
 *    checks, credit-card charges/credits, direct cash expenses, direct non-payment deposits,
 *    and manual journal entries.
 *
 * Accounting & audit invariants:
 *  - NEVER mutates debits, credits, or account balances (trial balance stays 100% invariant).
 *  - NEVER mutates reconciled entries (any line cleared in a completed reconciliation).
 *  - NEVER mutates closed fiscal periods or closing-date locked entries without an active
 *    closing-date override (honors `ctx.closingDateOverride` + `recordClosingDateException`).
 *  - NEVER changes payee on A/P bills, A/R invoices, credit memos, sales receipts, vendor
 *    credits, customer payments, bill payments, paychecks, transfers, or any entry touching
 *    an A/R or A/P control account — always reports clear `Entry #N` skip reasons.
 *  - Uses `allowLedgerRewrite(tx, 'reclassify')` + `touchDocumentVersion(...)` + `writeAudit(...)`.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import {
  accounts,
  billLines,
  creditMemoLines,
  depositLines,
  deposits,
  expenseLines,
  expenses,
  invoiceLines,
  journalEntries,
  journalEntryLines,
  reconciliationItems,
  reconciliations,
  salesReceiptLines,
  vendorCreditLines,
  vendors,
} from '@/lib/db/schema';
import { Money } from '@/lib/money';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from '../_base';
import { allowLedgerRewrite } from '../posting';
import { assertPeriodOpen, recordClosingDateException, type PeriodCheck } from '../fiscalPeriods';
import { activeCopy } from '../accountantCopy/guard';
import {
  REBUILT_SOURCES,
  planDocumentSync,
  touchDocumentVersion,
  type DocKind,
  type DocSyncPlan,
} from './reclassifySync';
import { sourceTypeOf } from './reclassify';

export type MemoMode = 'replace' | 'append' | 'prefix';

export interface MassCleanupInput {
  lineIds: string[];
  memo?: string | null;
  memoMode?: MemoMode;
  vendorId?: string | null;
  payeeName?: string | null;
  mode?: 'all' | 'skip_ineligible';
  dryRun?: boolean;
}

export interface MassCleanupSkippedItem {
  lineId: string;
  entryId: string;
  entryNumber: number;
  reason: string;
  code: string;
}

export interface MassCleanupResult {
  batchId: string | null;
  linesUpdated: number;
  entriesUpdated: number;
  documentsUpdated: number;
  skipped: MassCleanupSkippedItem[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBLEDGER_AR_AP = new Set(['accounts_receivable', 'accounts_payable']);

function parseSourceRef(sourceRef: string | null): { prefix: string | null; docId: string | null } {
  if (!sourceRef) return { prefix: null, docId: null };
  const idx = sourceRef.indexOf(':');
  if (idx <= 0) return { prefix: sourceRef, docId: null };
  const prefix = sourceRef.slice(0, idx);
  const docId = sourceRef.slice(idx + 1);
  return { prefix, docId: UUID_RE.test(docId) ? docId : null };
}

function computeMemo(existing: string | null, nextMemo: string | null, mode: MemoMode): string | null {
  if (nextMemo === null) return null;
  const trimmed = nextMemo.trim();
  if (!trimmed) return null;
  const cur = (existing ?? '').trim();
  if (mode === 'append') return cur ? `${cur} ${trimmed}`.slice(0, 500) : trimmed;
  if (mode === 'prefix') return cur ? `${trimmed} ${cur}`.slice(0, 500) : trimmed;
  return trimmed;
}

function expenseDescriptionWithPayee(method: string, total: string, payeeDisplay: string): string {
  const isRefund = Money.of(total ?? 0).isNegative();
  if (isRefund) return `Credit card credit — ${payeeDisplay}`;
  if (method === 'credit_card') return `Credit card charge — ${payeeDisplay}`;
  if (method === 'cash') return `Cash expense — ${payeeDisplay}`;
  return `Check — ${payeeDisplay}`;
}

export async function runMassCleanup(
  ctx: ServiceContext,
  input: MassCleanupInput,
): Promise<MassCleanupResult> {
  const copy = await activeCopy(ctx.db, ctx.companyId);
  if (copy?.side === 'accountant') {
    throw new ServiceError(
      'FORBIDDEN',
      "Mass memo & payee cleanup isn't available inside an Accountant's Copy because in-place edits cannot travel back in the changes file.",
      { accountantCopy: true },
    );
  }

  const lineIds = [...new Set(input.lineIds ?? [])];
  if (lineIds.length === 0) throw validation('Select at least one line to update.');
  if (lineIds.length > 2000) throw validation('Clean up at most 2,000 lines at a time.');

  const changeMemo = input.memo !== undefined;
  const changePayee = input.vendorId !== undefined || input.payeeName !== undefined;
  if (!changeMemo && !changePayee) {
    throw validation('Choose a memo update and/or a payee update.');
  }
  const memoMode: MemoMode = input.memoMode ?? 'replace';
  const mode = input.mode ?? 'skip_ineligible';
  const dryRun = Boolean(input.dryRun);

  let resolvedVendorId: string | null | undefined = input.vendorId;
  let resolvedPayeeName: string | null = null;
  if (changePayee) {
    if (input.vendorId) {
      const [vendor] = await ctx.db
        .select({ id: vendors.id, displayName: vendors.displayName, isActive: vendors.isActive })
        .from(vendors)
        .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.id, input.vendorId)));
      if (!vendor) throw notFound('Vendor');
      if (!vendor.isActive) throw validation(`Vendor "${vendor.displayName}" is inactive.`);
      resolvedVendorId = vendor.id;
      resolvedPayeeName = vendor.displayName;
    } else {
      const trimmed = (input.payeeName ?? '').trim();
      if (!trimmed) throw validation('Enter a payee name or choose a vendor.');
      resolvedVendorId = null;
      resolvedPayeeName = trimmed;
    }
  }

  const runWork = async (tx: ServiceContext): Promise<MassCleanupResult> => {
    const selectedRows = await tx.db
      .select({
        id: journalEntryLines.id,
        accountId: journalEntryLines.accountId,
        classId: journalEntryLines.classId,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        memo: journalEntryLines.memo,
        entityType: journalEntryLines.entityType,
        entityId: journalEntryLines.entityId,
        entryId: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
        date: journalEntries.date,
        status: journalEntries.status,
        description: journalEntries.description,
        sourceRef: journalEntries.sourceRef,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(and(eq(journalEntries.companyId, tx.companyId), inArray(journalEntryLines.id, lineIds)));

    if (selectedRows.length !== lineIds.length) {
      throw notFound('One or more selected lines');
    }

    const byEntry = new Map<string, typeof selectedRows>();
    for (const row of selectedRows) {
      byEntry.set(row.entryId, [...(byEntry.get(row.entryId) ?? []), row]);
    }
    const entryIds = [...byEntry.keys()];

    // Load ALL lines & account subtypes for every touched entry so we can enforce
    // entry-level reconciliation and non-A/P, non-A/R invariants cleanly in batch.
    const allEntryLines: Array<{
      id: string;
      entryId: string;
      accountId: string;
      subtype: string;
      memo: string | null;
      entityType: string | null;
      entityId: string | null;
    }> = [];
    for (let i = 0; i < entryIds.length; i += 500) {
      const chunk = entryIds.slice(i, i + 500);
      const rows = await tx.db
        .select({
          id: journalEntryLines.id,
          entryId: journalEntryLines.journalEntryId,
          accountId: journalEntryLines.accountId,
          subtype: accounts.subtype,
          memo: journalEntryLines.memo,
          entityType: journalEntryLines.entityType,
          entityId: journalEntryLines.entityId,
        })
        .from(journalEntryLines)
        .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
        .where(inArray(journalEntryLines.journalEntryId, chunk));
      for (const r of rows) {
        allEntryLines.push({ ...r, subtype: String(r.subtype) });
      }
    }

    const linesByEntry = new Map<string, typeof allEntryLines>();
    for (const l of allEntryLines) {
      linesByEntry.set(l.entryId, [...(linesByEntry.get(l.entryId) ?? []), l]);
    }

    const allLineIds = allEntryLines.map((l) => l.id);
    const reconciledEntryIds = new Set<string>();
    const entryByLineId = new Map(allEntryLines.map((l) => [l.id, l.entryId]));
    for (let i = 0; i < allLineIds.length; i += 500) {
      const chunk = allLineIds.slice(i, i + 500);
      const cleared = await tx.db
        .select({ lineId: reconciliationItems.journalEntryLineId })
        .from(reconciliationItems)
        .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
        .where(
          and(
            inArray(reconciliationItems.journalEntryLineId, chunk),
            eq(reconciliationItems.isCleared, true),
            eq(reconciliations.status, 'completed'),
          ),
        );
      for (const c of cleared) {
        const eid = entryByLineId.get(c.lineId);
        if (eid) reconciledEntryIds.add(eid);
      }
    }

    interface PlannedEntry {
      entryId: string;
      entryNumber: number;
      date: Date;
      description: string;
      sourceRef: string | null;
      selected: typeof selectedRows;
      detailSelected: typeof selectedRows;
      headerSelected: typeof selectedRows;
      peerLines: typeof allEntryLines;
      periodCheck: PeriodCheck;
      docSyncPlan: DocSyncPlan | null;
      payeeKind: 'expense' | 'deposit' | 'manual_je' | null;
      expenseDoc?: typeof expenses.$inferSelect;
      depositDoc?: typeof deposits.$inferSelect;
      depositExtraLines?: Array<typeof depositLines.$inferSelect>;
    }

    const planned: PlannedEntry[] = [];
    const skipped: MassCleanupSkippedItem[] = [];
    let firstPeriodClosedErr: ServiceError | null = null;

    for (const [entryId, ls] of byEntry) {
      const first = ls[0];
      const failEntry = (err: ServiceError) => {
        if (mode === 'all') throw err;
        if (err.code === 'PERIOD_CLOSED' && !firstPeriodClosedErr) firstPeriodClosedErr = err;
        for (const l of ls) {
          skipped.push({
            lineId: l.id,
            entryId: l.entryId,
            entryNumber: l.entryNumber,
            reason: err.message,
            code: err.code,
          });
        }
      };

      if (first.status !== 'posted') {
        failEntry(new ServiceError('CONFLICT', `Entry #${first.entryNumber} is not posted (void or draft) and cannot be updated.`));
        continue;
      }

      if (reconciledEntryIds.has(entryId)) {
        failEntry(
          new ServiceError(
            'CONFLICT',
            `Entry #${first.entryNumber} has a line cleared in a completed reconciliation and cannot be bulk-modified.`,
          ),
        );
        continue;
      }

      let periodCheck: PeriodCheck;
      try {
        periodCheck = await assertPeriodOpen(tx, first.date, { movable: false });
      } catch (err) {
        if (err instanceof ServiceError) {
          failEntry(err);
          continue;
        }
        throw err;
      }

      const { prefix, docId } = parseSourceRef(first.sourceRef);
      if (prefix && REBUILT_SOURCES[prefix]) {
        const what = REBUILT_SOURCES[prefix];
        failEntry(
          validation(
            `Entry #${first.entryNumber} was posted by a ${what}, which rebuilds its lines from its own settings and cannot be bulk-edited.`,
          ),
        );
        continue;
      }
      if (prefix === 'transfer') {
        failEntry(
          validation(`Entry #${first.entryNumber} is a bank transfer; edit it from Transfer Funds.`),
        );
        continue;
      }

      const peerLines = linesByEntry.get(entryId) ?? [];
      const touchesArAp = peerLines.some((pl) => SUBLEDGER_AR_AP.has(pl.subtype));

      let payeeKind: 'expense' | 'deposit' | 'manual_je' | null = null;
      let expenseDoc: typeof expenses.$inferSelect | undefined;
      let depositDoc: typeof deposits.$inferSelect | undefined;
      let depositExtraLines: Array<typeof depositLines.$inferSelect> | undefined;

      // Load expense/deposit headers once when needed for payee validation OR header/detail line separation.
      if (prefix === 'expense' && docId) {
        const [exp] = await tx.db
          .select()
          .from(expenses)
          .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, docId)));
        if (exp && exp.postedEntryId === entryId && !exp.voidedAt) {
          expenseDoc = exp;
        }
      } else if (prefix === 'deposit' && docId) {
        const [dep] = await tx.db
          .select()
          .from(deposits)
          .where(and(eq(deposits.companyId, tx.companyId), eq(deposits.id, docId)));
        if (dep && dep.postedEntryId === entryId && !dep.voidedAt) {
          depositDoc = dep;
        }
      }

      if (changePayee) {
        if (touchesArAp) {
          failEntry(
            validation(
              `Entry #${first.entryNumber} touches Accounts Receivable or Accounts Payable; payee cannot be bulk-changed here.`,
            ),
          );
          continue;
        }
        if (prefix === 'expense' && docId) {
          if (!expenseDoc) {
            failEntry(validation(`Entry #${first.entryNumber}: source expense could not be verified for payee update.`));
            continue;
          }
          payeeKind = 'expense';
        } else if (prefix === 'deposit' && docId) {
          if (!depositDoc) {
            failEntry(validation(`Entry #${first.entryNumber}: source deposit could not be verified for payee update.`));
            continue;
          }
          const dLines = await tx.db.select().from(depositLines).where(eq(depositLines.depositId, depositDoc.id));
          const hasCustomerPayments = dLines.some(
            (dl) =>
              dl.paymentId != null ||
              (dl.description ?? '').startsWith('salesReceipt:') ||
              (dl.description ?? '').startsWith('invoicePayment:'),
          );
          if (hasCustomerPayments) {
            failEntry(
              validation(
                `Entry #${first.entryNumber} is a customer-payment deposit (Undeposited Funds); edit the customer payment instead.`,
              ),
            );
            continue;
          }
          payeeKind = 'deposit';
          depositExtraLines = dLines.filter((dl) => !(dl.description ?? '').startsWith('cashback:'));
        } else if (!first.sourceRef || first.sourceRef === 'manual') {
          payeeKind = 'manual_je';
        } else {
          const label = sourceTypeOf(first.sourceRef);
          failEntry(
            validation(
              `Entry #${first.entryNumber} (${label}) cannot have its payee changed in bulk — only direct checks/expenses, credit-card charges, direct deposits, and manual journal entries are eligible.`,
            ),
          );
          continue;
        }
      }

      // Separate payment/bank header lines from detail lines on expense/deposit entries
      // so selecting BOTH sides of a check/deposit syncs detail rows AND header memo cleanly.
      const headerAcctId =
        expenseDoc?.paymentAccountId ?? depositDoc?.depositAccountId ?? null;
      const headerSelected = headerAcctId ? ls.filter((l) => l.accountId === headerAcctId) : [];
      const detailSelected = headerAcctId ? ls.filter((l) => l.accountId !== headerAcctId) : ls;

      let docSyncPlan: DocSyncPlan | null = null;
      if (changeMemo && prefix && docId && detailSelected.length > 0) {
        try {
          docSyncPlan = await planDocumentSync(tx, detailSelected, { account: false, class: false });
        } catch (err) {
          if (err instanceof ServiceError) {
            failEntry(err);
            continue;
          }
          throw err;
        }
      }

      planned.push({
        entryId,
        entryNumber: first.entryNumber,
        date: first.date,
        description: first.description,
        sourceRef: first.sourceRef,
        selected: ls,
        detailSelected,
        headerSelected,
        peerLines,
        periodCheck,
        docSyncPlan,
        payeeKind,
        expenseDoc,
        depositDoc,
        depositExtraLines,
      });
    }

    if (planned.length === 0) {
      if (firstPeriodClosedErr && skipped.every((s) => s.code === 'PERIOD_CLOSED')) {
        throw firstPeriodClosedErr;
      }
      return {
        batchId: null,
        linesUpdated: 0,
        entriesUpdated: 0,
        documentsUpdated: 0,
        skipped,
      };
    }

    const totalLines = planned.reduce((s, p) => s + p.selected.length, 0);
    if (dryRun) {
      const docs = planned.filter((p) => p.docSyncPlan || p.expenseDoc || p.depositDoc).length;
      return {
        batchId: null,
        linesUpdated: totalLines,
        entriesUpdated: planned.length,
        documentsUpdated: docs,
        skipped,
      };
    }

    const batchId = randomUUID();
    await allowLedgerRewrite(tx, 'reclassify');

    let documentsUpdated = 0;

    for (const p of planned) {
      const touchedDocKinds = new Set<DocKind>();
      const oldMemoByLine: Record<string, string | null> = {};
      const newMemoByLine: Record<string, string | null> = {};

      if (changeMemo) {
        for (const l of p.selected) {
          const nextMemo = computeMemo(l.memo, input.memo ?? null, memoMode);
          oldMemoByLine[l.id] = l.memo;
          newMemoByLine[l.id] = nextMemo;
          await tx.db
            .update(journalEntryLines)
            .set({ memo: nextMemo })
            .where(eq(journalEntryLines.id, l.id));
        }

        if (p.docSyncPlan) {
          // Pair each synced document row to its matching selected GL line by
          // (accountId, classId, homeAmount) rather than raw array index.
          const pool = p.detailSelected.map((l) => ({
            id: l.id,
            accountId: l.accountId,
            classId: p.docSyncPlan!.doc.lineClass ? (l.classId ?? null) : null,
            amt: Money.of(l.debit != null && Money.gt(l.debit, 0) ? l.debit : (l.credit ?? 0)),
            oldMemo: l.memo ?? null,
            used: false,
          }));
          const rate = p.docSyncPlan.doc.rate;
          const fallbackMemo = newMemoByLine[p.detailSelected[0]?.id ?? p.selected[0].id] ?? null;
          for (const docRow of p.docSyncPlan.rows) {
            if (docRow.cashBack) continue;
            const rowHome = Money.round2(docRow.amount.times(rate));
            const rowCls = p.docSyncPlan.doc.lineClass ? (docRow.classId ?? null) : null;
            // Exact (account, class, amount, old memo) -> (account, class, amount) -> (account, class) for aggregated lines.
            let matched =
              pool.find(
                (cand) =>
                  !cand.used &&
                  cand.accountId === docRow.accountId &&
                  cand.classId === rowCls &&
                  cand.amt.equals(rowHome) &&
                  cand.oldMemo === (docRow.description ?? null),
              ) ??
              pool.find(
                (cand) =>
                  !cand.used &&
                  cand.accountId === docRow.accountId &&
                  cand.classId === rowCls &&
                  cand.amt.equals(rowHome),
              );
            if (matched) {
              matched.used = true;
            } else {
              matched = pool.find((cand) => cand.accountId === docRow.accountId && cand.classId === rowCls);
            }
            const desc = matched ? (newMemoByLine[matched.id] ?? fallbackMemo) : fallbackMemo;
            if (docRow.table === 'expense') {
              await tx.db.update(expenseLines).set({ description: desc }).where(eq(expenseLines.id, docRow.id));
            } else if (docRow.table === 'bill') {
              await tx.db.update(billLines).set({ description: desc }).where(eq(billLines.id, docRow.id));
            } else if (docRow.table === 'invoice') {
              await tx.db.update(invoiceLines).set({ description: desc }).where(eq(invoiceLines.id, docRow.id));
            } else if (docRow.table === 'salesreceipt') {
              await tx.db.update(salesReceiptLines).set({ description: desc }).where(eq(salesReceiptLines.id, docRow.id));
            } else if (docRow.table === 'credit_memo') {
              await tx.db.update(creditMemoLines).set({ description: desc }).where(eq(creditMemoLines.id, docRow.id));
            } else if (docRow.table === 'vendor_credit') {
              await tx.db.update(vendorCreditLines).set({ description: desc }).where(eq(vendorCreditLines.id, docRow.id));
            } else if (docRow.table === 'deposit') {
              await tx.db.update(depositLines).set({ description: desc }).where(eq(depositLines.id, docRow.id));
            }
            touchedDocKinds.add(docRow.table);
          }
        }
        if (p.headerSelected.length > 0) {
          // Sync header memo when the bank/payment line of an expense or deposit was selected.
          const nextHeaderMemo = newMemoByLine[p.headerSelected[0].id] ?? null;
          if (p.expenseDoc) {
            await tx.db
              .update(expenses)
              .set({ memo: nextHeaderMemo })
              .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, p.expenseDoc.id)));
            touchedDocKinds.add('expense');
          } else if (p.depositDoc) {
            await tx.db
              .update(deposits)
              .set({ memo: nextHeaderMemo })
              .where(and(eq(deposits.companyId, tx.companyId), eq(deposits.id, p.depositDoc.id)));
            touchedDocKinds.add('deposit');
          }
        }
      }

      let oldPayeeInfo: Record<string, unknown> | undefined;
      let newPayeeInfo: Record<string, unknown> | undefined;

      if (changePayee && resolvedPayeeName) {
        if (p.payeeKind === 'expense' && p.expenseDoc) {
          const newDesc = expenseDescriptionWithPayee(p.expenseDoc.method, p.expenseDoc.total, resolvedPayeeName);
          oldPayeeInfo = {
            vendorId: p.expenseDoc.vendorId,
            otherNameId: p.expenseDoc.otherNameId,
            payeeName: p.expenseDoc.payeeName,
            description: p.description,
          };
          newPayeeInfo = {
            vendorId: resolvedVendorId ?? null,
            otherNameId: null,
            payeeName: resolvedPayeeName,
            description: newDesc,
          };
          await tx.db
            .update(expenses)
            .set({
              vendorId: resolvedVendorId ?? null,
              otherNameId: null,
              payeeName: resolvedPayeeName,
            })
            .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, p.expenseDoc.id)));
          await tx.db
            .update(journalEntries)
            .set({ description: newDesc })
            .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.entryId)));
          touchedDocKinds.add('expense');
        } else if (p.payeeKind === 'deposit' && p.depositDoc) {
          const newDesc = `Deposit — ${resolvedPayeeName}`;
          oldPayeeInfo = { description: p.description };
          newPayeeInfo = {
            vendorId: resolvedVendorId ?? null,
            payeeName: resolvedPayeeName,
            description: newDesc,
          };
          const entityPatch = resolvedVendorId
            ? { entityType: 'vendor' as const, entityId: resolvedVendorId }
            : { entityType: null, entityId: null };
          await tx.db
            .update(journalEntries)
            .set({ description: newDesc })
            .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.entryId)));
          // Preserve existing deposit line memos (never overwrite description on payee-only edits).
          for (const dl of p.depositExtraLines ?? []) {
            await tx.db.update(depositLines).set(entityPatch).where(eq(depositLines.id, dl.id));
          }
          // Keep non-bank GL lines' Name column in sync with depositLines.
          for (const pl of p.peerLines) {
            if (pl.accountId === p.depositDoc.depositAccountId) continue;
            await tx.db.update(journalEntryLines).set(entityPatch).where(eq(journalEntryLines.id, pl.id));
          }
          touchedDocKinds.add('deposit');
        } else if (p.payeeKind === 'manual_je') {
          oldPayeeInfo = { description: p.description };
          newPayeeInfo = {
            vendorId: resolvedVendorId ?? null,
            payeeName: resolvedPayeeName,
            description: resolvedPayeeName,
          };
          await tx.db
            .update(journalEntries)
            .set({ description: resolvedPayeeName })
            .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.entryId)));
          const jeEntityPatch = resolvedVendorId
            ? { entityType: 'vendor' as const, entityId: resolvedVendorId }
            : { entityType: null, entityId: null };
          for (const l of p.selected) {
            await tx.db
              .update(journalEntryLines)
              .set(jeEntityPatch)
              .where(eq(journalEntryLines.id, l.id));
          }
        }
      }

      if (touchedDocKinds.size > 0) {
        for (const kind of touchedDocKinds) {
          await touchDocumentVersion(tx, kind, p.entryId);
        }
        documentsUpdated += 1;
      }

      await writeAudit(tx, {
        action: 'update',
        entityType: 'journal_entry',
        entityId: p.entryId,
        oldValues: {
          batchId,
          ...(changeMemo ? { memos: oldMemoByLine } : {}),
          ...(oldPayeeInfo ? { payee: oldPayeeInfo } : {}),
        },
        newValues: {
          batchId,
          massCleanup: true,
          ...(changeMemo ? { memos: newMemoByLine, memoMode } : {}),
          ...(newPayeeInfo ? { payee: newPayeeInfo } : {}),
        },
      });

      await recordClosingDateException(tx, p.periodCheck, {
        entryId: p.entryId,
        operation: 'reclassify',
        transactionDate: p.date,
        entryNumber: p.entryNumber,
        description: p.description,
        sourceRef: p.sourceRef,
      });
    }

    await writeAudit(tx, {
      action: 'update',
      entityType: 'mass_cleanup',
      entityId: batchId,
      newValues: {
        batchId,
        linesUpdated: totalLines,
        entriesUpdated: planned.length,
        documentsUpdated,
        skippedCount: skipped.length,
        changeMemo,
        memoMode: changeMemo ? memoMode : null,
        changePayee,
        vendorId: resolvedVendorId ?? null,
        payeeName: resolvedPayeeName,
      },
    });

    return {
      batchId,
      linesUpdated: totalLines,
      entriesUpdated: planned.length,
      documentsUpdated,
      skipped,
    };
  };

  return dryRun ? runWork(ctx) : inTransaction(ctx, runWork);
}
