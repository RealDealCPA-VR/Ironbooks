/**
 * Inline Register Spreadsheet Batch Edit (Pillar 4) — lib/services/registerBatchEdit.ts
 *
 * Atomically saves per-row inline edits of `ref`, `memo`, `payeeName`, `offsetAccountId`,
 * and `classId` on non-reconciled, open-period, 2-line register entries.
 *
 * Strict accounting & safety invariants:
 *  - Scoped to `ctx.companyId` and the requested `accountId`.
 *  - NEVER modifies reconciled entries (any line cleared in a completed reconciliation).
 *  - NEVER modifies closed fiscal periods or closing-date locked entries without override.
 *  - NEVER modifies multi-line split entries (only exact 2-line entries are eligible).
 *  - NEVER modifies rebuilt sources (paychecks, customer/vendor payments, item receipts, COGS).
 *  - NEVER moves offset account from/to a sub-ledger control account or breaks item lines.
 *  - NEVER modifies payee on A/P bills, A/R invoices, payments, paychecks, or entries touching A/R or A/P.
 *  - NEVER changes debits or credits — double-entry balance is guaranteed invariant.
 *  - Keeps source documents (`expenses`, `deposits`, `bills`, etc.) in sync and bumps record version.
 */
import { and, eq, inArray } from 'drizzle-orm';
import {
  accounts,
  billLines,
  classes,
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
} from '@/lib/db/schema';
import { Money } from '@/lib/money';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { allowLedgerRewrite } from './posting';
import { assertPeriodOpen, recordClosingDateException, type PeriodCheck } from './fiscalPeriods';
import { activeCopy } from './accountantCopy/guard';
import { controlAccountIds, sourceTypeOf } from './accountant/reclassify';
import {
  REBUILT_SOURCES,
  applyDocumentSync,
  planDocumentSync,
  touchDocumentVersion,
  type DocKind,
  type DocSyncPlan,
} from './accountant/reclassifySync';

export interface RegisterInlineEditRow {
  lineId: string;
  ref?: string | null;
  memo?: string | null;
  payeeName?: string | null;
  offsetAccountId?: string;
  classId?: string | null;
}

export interface RegisterBatchEditInput {
  edits: RegisterInlineEditRow[];
  mode?: 'all' | 'skip_ineligible';
}

export interface RegisterBatchEditSkipped {
  lineId: string;
  entryId: string;
  entryNumber: number;
  reason: string;
  code: string;
}

export interface RegisterBatchEditResult {
  updated: number;
  documentsUpdated: number;
  skipped: RegisterBatchEditSkipped[];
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

const STANDARD_PAYEE_PREFIX_RE = /^(?:Check|Credit card charge|Credit card credit|Cash expense|Deposit)\s+[—–-]\s+/i;

/** Strip standard journal-entry prefixes ("Check — ", "Credit card charge — ", "Deposit — ") so payee edits never double-prefix. */
export function stripStandardPayeePrefix(raw: string): string {
  let out = (raw ?? '').trim();
  while (STANDARD_PAYEE_PREFIX_RE.test(out)) {
    out = out.replace(STANDARD_PAYEE_PREFIX_RE, '').trim();
  }
  return out;
}

function expenseDescriptionWithPayee(method: string, total: string, payeeDisplay: string): string {
  const cleanPayee = stripStandardPayeePrefix(payeeDisplay);
  const isRefund = Money.of(total ?? 0).isNegative();
  if (isRefund) return `Credit card credit — ${cleanPayee}`;
  if (method === 'credit_card') return `Credit card charge — ${cleanPayee}`;
  if (method === 'cash') return `Cash expense — ${cleanPayee}`;
  return `Check — ${cleanPayee}`;
}

export async function batchEditRegisterRows(
  ctx: ServiceContext,
  accountId: string,
  input: RegisterBatchEditInput,
): Promise<RegisterBatchEditResult> {
  const copy = await activeCopy(ctx.db, ctx.companyId);
  if (copy?.side === 'accountant') {
    throw new ServiceError(
      'FORBIDDEN',
      "Inline register batch edit isn't available inside an Accountant's Copy because in-place edits cannot travel back in the changes file.",
      { accountantCopy: true },
    );
  }

  if (!UUID_RE.test(accountId)) throw notFound('Account');
  if (!input.edits || input.edits.length === 0) throw validation('No edits provided.');
  if (input.edits.length > 200) throw validation('Save at most 200 edits per batch.');

  const mode = input.mode ?? 'skip_ineligible';

  // Deduplicate by lineId (last write wins if duplicated).
  const editByLineId = new Map<string, RegisterInlineEditRow>();
  for (const e of input.edits) editByLineId.set(e.lineId, e);
  const requestedLineIds = [...editByLineId.keys()];

  const [regAccount] = await ctx.db
    .select({ id: accounts.id, name: accounts.name, type: accounts.type, subtype: accounts.subtype })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.companyId, ctx.companyId)));
  if (!regAccount) throw notFound('Account');

  const controlIds = await controlAccountIds(ctx);

  // Pre-validate all referenced target offset accounts & classes belong to this company.
  const targetAccountIds = [...new Set([...editByLineId.values()].map((e) => e.offsetAccountId).filter((x): x is string => Boolean(x)))];
  const validAccounts = new Map<string, { id: string; isActive: boolean; name: string }>();
  if (targetAccountIds.length > 0) {
    const rows = await ctx.db
      .select({ id: accounts.id, isActive: accounts.isActive, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, targetAccountIds)));
    for (const r of rows) validAccounts.set(r.id, r);
    for (const tid of targetAccountIds) {
      const a = validAccounts.get(tid);
      if (!a) throw notFound(`Offset account ${tid}`);
      if (!a.isActive) throw validation(`Account "${a.name}" is inactive.`);
      if (controlIds.has(tid)) {
        throw validation(`Account "${a.name}" is a control/sub-ledger account and cannot be set via inline register edit.`);
      }
      if (tid === accountId) {
        throw validation('The offset account cannot be the same as the register account.');
      }
    }
  }

  const targetClassIds = [...new Set([...editByLineId.values()].map((e) => e.classId).filter((x): x is string => Boolean(x)))];
  if (targetClassIds.length > 0) {
    const clsRows = await ctx.db
      .select({ id: classes.id })
      .from(classes)
      .where(and(eq(classes.companyId, ctx.companyId), inArray(classes.id, targetClassIds)));
    const found = new Set(clsRows.map((c) => c.id));
    for (const cid of targetClassIds) {
      if (!found.has(cid)) throw notFound(`Class ${cid}`);
    }
  }

  return inTransaction(ctx, async (tx) => {
    const regLines = await tx.db
      .select({
        id: journalEntryLines.id,
        accountId: journalEntryLines.accountId,
        memo: journalEntryLines.memo,
        classId: journalEntryLines.classId,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        entryId: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
        date: journalEntries.date,
        status: journalEntries.status,
        reference: journalEntries.reference,
        description: journalEntries.description,
        sourceRef: journalEntries.sourceRef,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(
        and(
          eq(journalEntries.companyId, tx.companyId),
          eq(journalEntryLines.accountId, accountId),
          inArray(journalEntryLines.id, requestedLineIds),
        ),
      );

    if (regLines.length !== requestedLineIds.length) {
      throw notFound('One or more register rows');
    }

    const entryIds = [...new Set(regLines.map((l) => l.entryId))];
    const allEntryLines = await tx.db
      .select({
        id: journalEntryLines.id,
        entryId: journalEntryLines.journalEntryId,
        accountId: journalEntryLines.accountId,
        subtype: accounts.subtype,
        classId: journalEntryLines.classId,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        memo: journalEntryLines.memo,
      })
      .from(journalEntryLines)
      .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
      .where(inArray(journalEntryLines.journalEntryId, entryIds));

    const linesByEntry = new Map<string, typeof allEntryLines>();
    for (const l of allEntryLines) {
      linesByEntry.set(l.entryId, [...(linesByEntry.get(l.entryId) ?? []), l]);
    }

    // Batch lookup reconciled entries (completed reconciliations on ANY line of the entry).
    const allLineIds = allEntryLines.map((l) => l.id);
    const entryByLine = new Map(allEntryLines.map((l) => [l.id, l.entryId]));
    const reconciledEntryIds = new Set<string>();
    for (let i = 0; i < allLineIds.length; i += 500) {
      const chunk = allLineIds.slice(i, i + 500);
      const ticked = await tx.db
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
      for (const t of ticked) {
        const eid = entryByLine.get(t.lineId);
        if (eid) reconciledEntryIds.add(eid);
      }
    }

    interface PlannedRowEdit {
      regLine: (typeof regLines)[number];
      offsetLine: (typeof allEntryLines)[number];
      /** Line that carries class & source-doc detail: offsetLine on control registers, regLine on non-control registers. */
      detailLine: (typeof allEntryLines)[number];
      edit: RegisterInlineEditRow;
      periodCheck: PeriodCheck;
      docSyncPlan: DocSyncPlan | null;
      payeeKind: 'expense' | 'deposit' | 'manual_je' | null;
      expenseDoc?: typeof expenses.$inferSelect;
      depositDoc?: typeof deposits.$inferSelect;
      depositExtraLines?: Array<typeof depositLines.$inferSelect>;
      prefix: string | null;
      docId: string | null;
    }

    const planned: PlannedRowEdit[] = [];
    const skipped: RegisterBatchEditSkipped[] = [];
    let firstPeriodClosedErr: ServiceError | null = null;

    for (const regLine of regLines) {
      const edit = editByLineId.get(regLine.id)!;
      const failRow = (err: ServiceError) => {
        if (mode === 'all') throw err;
        if (err.code === 'PERIOD_CLOSED' && !firstPeriodClosedErr) firstPeriodClosedErr = err;
        skipped.push({
          lineId: regLine.id,
          entryId: regLine.entryId,
          entryNumber: regLine.entryNumber,
          reason: err.message,
          code: err.code,
        });
      };

      if (regLine.status !== 'posted') {
        failRow(new ServiceError('CONFLICT', `Entry #${regLine.entryNumber} is not posted and cannot be edited.`));
        continue;
      }

      if (reconciledEntryIds.has(regLine.entryId)) {
        failRow(
          new ServiceError(
            'CONFLICT',
            `Entry #${regLine.entryNumber} is reconciled and cannot be edited inline.`,
          ),
        );
        continue;
      }

      const peers = linesByEntry.get(regLine.entryId) ?? [];
      if (peers.length !== 2) {
        failRow(
          validation(
            `Entry #${regLine.entryNumber} is a split transaction (${peers.length} lines) and must be edited from its source form.`,
          ),
        );
        continue;
      }

      const offsetLine = peers.find((p) => p.id !== regLine.id);
      if (!offsetLine) {
        failRow(validation(`Entry #${regLine.entryNumber}: could not resolve offset line.`));
        continue;
      }

      let periodCheck: PeriodCheck;
      try {
        periodCheck = await assertPeriodOpen(tx, regLine.date, { movable: false });
      } catch (err) {
        if (err instanceof ServiceError) {
          failRow(err);
          continue;
        }
        throw err;
      }

      const { prefix, docId } = parseSourceRef(regLine.sourceRef);
      if (prefix && REBUILT_SOURCES[prefix]) {
        failRow(
          validation(
            `Entry #${regLine.entryNumber} was posted by a ${REBUILT_SOURCES[prefix]} and cannot be edited inline.`,
          ),
        );
        continue;
      }
      if (prefix === 'transfer') {
        failRow(
          validation(`Entry #${regLine.entryNumber} is a bank transfer; edit it from Transfer Funds.`),
        );
        continue;
      }

      // Resolve which side is the detail line: on a control register (Bank/CC/AR/AP) the offsetLine
      // is the expense/income detail line; on a non-control register (e.g. an Expense account) the
      // register's own line is the detail line (never stamp class onto the bank/A/P control line!).
      const regIsControl = controlIds.has(regLine.accountId);
      const regLinePeer = peers.find((p) => p.id === regLine.id)!;
      const detailLine = regIsControl ? offsetLine : regLinePeer;

      const changeAccount = Boolean(edit.offsetAccountId && edit.offsetAccountId !== offsetLine.accountId);
      const changeClass = edit.classId !== undefined && (edit.classId ?? null) !== (detailLine.classId ?? null);
      const changePayee = edit.payeeName !== undefined;
      const changeRef = edit.ref !== undefined && (edit.ref?.trim() || null) !== (regLine.reference ?? null);
      const changeMemo = edit.memo !== undefined && (edit.memo?.trim() || null) !== (regLine.memo ?? null);

      if (!changeAccount && !changeClass && !changePayee && !changeRef && !changeMemo) {
        continue;
      }

      if (changeAccount && controlIds.has(offsetLine.accountId)) {
        failRow(
          validation(
            `Entry #${regLine.entryNumber}: offset account is a control/transfer account and cannot be reassigned inline.`,
          ),
        );
        continue;
      }
      if (changeClass && controlIds.has(detailLine.accountId)) {
        failRow(
          validation(
            `Entry #${regLine.entryNumber}: class cannot be changed inline on a control/sub-ledger line.`,
          ),
        );
        continue;
      }
      if (!regIsControl && changeAccount && changeClass) {
        failRow(
          validation(
            `Entry #${regLine.entryNumber}: on a non-control register, edit class and offset account separately or from the source form.`,
          ),
        );
        continue;
      }

      if (changeRef && prefix === 'deposit') {
        failRow(validation(`Entry #${regLine.entryNumber}: deposits do not carry a reference number.`));
        continue;
      }
      if (changeRef && prefix && prefix !== 'expense' && prefix !== 'manual') {
        failRow(
          validation(
            `Entry #${regLine.entryNumber} (${sourceTypeOf(regLine.sourceRef)}): edit reference numbers on the source form.`,
          ),
        );
        continue;
      }

      let payeeKind: 'expense' | 'deposit' | 'manual_je' | null = null;
      let expenseDoc: typeof expenses.$inferSelect | undefined;
      let depositDoc: typeof deposits.$inferSelect | undefined;
      let depositExtraLines: Array<typeof depositLines.$inferSelect> | undefined;

      if (changePayee) {
        const nextPayee = stripStandardPayeePrefix(edit.payeeName ?? '');
        if (!nextPayee) {
          failRow(validation(`Entry #${regLine.entryNumber}: payee cannot be blank.`));
          continue;
        }
        const touchesArAp = peers.some((pl) => SUBLEDGER_AR_AP.has(String(pl.subtype)));
        if (touchesArAp) {
          failRow(
            validation(
              `Entry #${regLine.entryNumber} touches A/R or A/P; change payee on the source document.`,
            ),
          );
          continue;
        }
        if (prefix === 'expense' && docId) {
          const [exp] = await tx.db
            .select()
            .from(expenses)
            .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, docId)));
          if (!exp || exp.postedEntryId !== regLine.entryId || exp.voidedAt) {
            failRow(validation(`Entry #${regLine.entryNumber}: source expense could not be verified.`));
            continue;
          }
          payeeKind = 'expense';
          expenseDoc = exp;
        } else if (prefix === 'deposit' && docId) {
          const [dep] = await tx.db
            .select()
            .from(deposits)
            .where(and(eq(deposits.companyId, tx.companyId), eq(deposits.id, docId)));
          if (!dep || dep.postedEntryId !== regLine.entryId || dep.voidedAt) {
            failRow(validation(`Entry #${regLine.entryNumber}: source deposit could not be verified.`));
            continue;
          }
          const dLines = await tx.db.select().from(depositLines).where(eq(depositLines.depositId, dep.id));
          if (
            dLines.some(
              (dl) =>
                dl.paymentId != null ||
                (dl.description ?? '').startsWith('salesReceipt:') ||
                (dl.description ?? '').startsWith('invoicePayment:'),
            )
          ) {
            failRow(
              validation(`Entry #${regLine.entryNumber} is a customer-payment deposit; edit the payment instead.`),
            );
            continue;
          }
          payeeKind = 'deposit';
          depositDoc = dep;
          depositExtraLines = dLines.filter((dl) => !(dl.description ?? '').startsWith('cashback:'));
        } else if (!regLine.sourceRef || regLine.sourceRef === 'manual') {
          payeeKind = 'manual_je';
        } else {
          failRow(
            validation(
              `Entry #${regLine.entryNumber} (${sourceTypeOf(regLine.sourceRef)}): payee cannot be changed inline.`,
            ),
          );
          continue;
        }
      }

      let docSyncPlan: DocSyncPlan | null = null;
      const syncTargetLine = !regIsControl && changeAccount ? offsetLine : detailLine;
      if ((changeAccount || changeClass || changeMemo) && prefix && docId) {
        try {
          docSyncPlan = await planDocumentSync(
            tx,
            [
              {
                id: syncTargetLine.id,
                entryId: regLine.entryId,
                entryNumber: regLine.entryNumber,
                accountId: syncTargetLine.accountId,
                classId: syncTargetLine.classId,
                debit: syncTargetLine.debit,
                credit: syncTargetLine.credit,
                sourceRef: regLine.sourceRef,
              },
            ],
            { account: changeAccount, class: changeClass },
          );
        } catch (err) {
          if (err instanceof ServiceError) {
            failRow(err);
            continue;
          }
          throw err;
        }
      }

      planned.push({
        regLine,
        offsetLine,
        detailLine,
        edit,
        periodCheck,
        docSyncPlan,
        payeeKind,
        expenseDoc,
        depositDoc,
        depositExtraLines,
        prefix,
        docId,
      });
    }

    if (planned.length === 0) {
      if (firstPeriodClosedErr && skipped.every((s) => s.code === 'PERIOD_CLOSED')) {
        throw firstPeriodClosedErr;
      }
      return { updated: 0, documentsUpdated: 0, skipped };
    }

    await allowLedgerRewrite(tx, 'reclassify');

    let documentsUpdated = 0;

    for (const p of planned) {
      const touchedDocs = new Set<DocKind>();
      const oldValues: Record<string, unknown> = {};
      const newValues: Record<string, unknown> = {};

      const changeAccount = Boolean(p.edit.offsetAccountId && p.edit.offsetAccountId !== p.offsetLine.accountId);
      const changeClass = p.edit.classId !== undefined && (p.edit.classId ?? null) !== (p.detailLine.classId ?? null);
      const changeRef = p.edit.ref !== undefined && (p.edit.ref?.trim() || null) !== (p.regLine.reference ?? null);
      const changeMemo = p.edit.memo !== undefined && (p.edit.memo?.trim() || null) !== (p.regLine.memo ?? null);
      const changePayee = p.edit.payeeName !== undefined;

      // 1. Offset account & detail class
      if (changeAccount || changeClass) {
        if (changeAccount && changeClass && p.detailLine.id === p.offsetLine.id) {
          oldValues.offsetAccountId = p.offsetLine.accountId;
          newValues.offsetAccountId = p.edit.offsetAccountId!;
          oldValues.classId = p.detailLine.classId;
          newValues.classId = p.edit.classId ?? null;
          await tx.db
            .update(journalEntryLines)
            .set({ accountId: p.edit.offsetAccountId!, classId: p.edit.classId ?? null })
            .where(eq(journalEntryLines.id, p.offsetLine.id));
        } else {
          if (changeAccount) {
            oldValues.offsetAccountId = p.offsetLine.accountId;
            newValues.offsetAccountId = p.edit.offsetAccountId!;
            await tx.db
              .update(journalEntryLines)
              .set({ accountId: p.edit.offsetAccountId! })
              .where(eq(journalEntryLines.id, p.offsetLine.id));
          }
          if (changeClass) {
            oldValues.classId = p.detailLine.classId;
            newValues.classId = p.edit.classId ?? null;
            await tx.db
              .update(journalEntryLines)
              .set({ classId: p.edit.classId ?? null })
              .where(eq(journalEntryLines.id, p.detailLine.id));
          }
        }

        if (p.docSyncPlan) {
          await applyDocumentSync(tx, p.docSyncPlan, {
            account: changeAccount,
            class: changeClass,
            accountId: p.edit.offsetAccountId,
            classId: p.edit.classId,
          });
          touchedDocs.add(p.docSyncPlan.doc.kind);
        }
      }

      // 2. Memo (register line + offset line + source document header/line)
      if (changeMemo) {
        const nextMemo = p.edit.memo?.trim() || null;
        oldValues.memo = p.regLine.memo;
        newValues.memo = nextMemo;
        await tx.db
          .update(journalEntryLines)
          .set({ memo: nextMemo })
          .where(eq(journalEntryLines.id, p.regLine.id));
        await tx.db
          .update(journalEntryLines)
          .set({ memo: nextMemo })
          .where(eq(journalEntryLines.id, p.offsetLine.id));

        if (p.prefix === 'expense' && p.docId) {
          await tx.db
            .update(expenses)
            .set({ memo: nextMemo })
            .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, p.docId)));
          touchedDocs.add('expense');
        } else if (p.prefix === 'deposit' && p.docId) {
          await tx.db
            .update(deposits)
            .set({ memo: nextMemo })
            .where(and(eq(deposits.companyId, tx.companyId), eq(deposits.id, p.docId)));
          touchedDocs.add('deposit');
        }
        if (p.docSyncPlan) {
          for (const docRow of p.docSyncPlan.rows) {
            if (docRow.cashBack) continue;
            if (docRow.table === 'expense') await tx.db.update(expenseLines).set({ description: nextMemo }).where(eq(expenseLines.id, docRow.id));
            else if (docRow.table === 'bill') await tx.db.update(billLines).set({ description: nextMemo }).where(eq(billLines.id, docRow.id));
            else if (docRow.table === 'invoice') await tx.db.update(invoiceLines).set({ description: nextMemo }).where(eq(invoiceLines.id, docRow.id));
            else if (docRow.table === 'salesreceipt') await tx.db.update(salesReceiptLines).set({ description: nextMemo }).where(eq(salesReceiptLines.id, docRow.id));
            else if (docRow.table === 'credit_memo') await tx.db.update(creditMemoLines).set({ description: nextMemo }).where(eq(creditMemoLines.id, docRow.id));
            else if (docRow.table === 'vendor_credit') await tx.db.update(vendorCreditLines).set({ description: nextMemo }).where(eq(vendorCreditLines.id, docRow.id));
            else if (docRow.table === 'deposit') await tx.db.update(depositLines).set({ description: nextMemo }).where(eq(depositLines.id, docRow.id));
            touchedDocs.add(docRow.table);
          }
        }
      }

      // 3. Reference / check number
      if (changeRef) {
        const nextRef = p.edit.ref?.trim() || null;
        oldValues.ref = p.regLine.reference;
        newValues.ref = nextRef;
        await tx.db
          .update(journalEntries)
          .set({ reference: nextRef })
          .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.regLine.entryId)));
        if (p.prefix === 'expense' && p.docId) {
          await tx.db
            .update(expenses)
            .set({ reference: nextRef })
            .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, p.docId)));
          touchedDocs.add('expense');
        }
      }

      // 4. Payee name
      if (changePayee && p.payeeKind) {
        const nextPayee = stripStandardPayeePrefix(p.edit.payeeName ?? '');
        oldValues.payeeName = p.regLine.description;
        newValues.payeeName = nextPayee;
        if (p.payeeKind === 'expense' && p.expenseDoc) {
          const nextDesc = expenseDescriptionWithPayee(p.expenseDoc.method, p.expenseDoc.total, nextPayee);
          await tx.db
            .update(expenses)
            .set({ payeeName: nextPayee, vendorId: null, otherNameId: null })
            .where(and(eq(expenses.companyId, tx.companyId), eq(expenses.id, p.expenseDoc.id)));
          await tx.db
            .update(journalEntries)
            .set({ description: nextDesc })
            .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.regLine.entryId)));
          touchedDocs.add('expense');
        } else if (p.payeeKind === 'deposit' && p.depositDoc) {
          const nextDesc = `Deposit — ${nextPayee}`;
          await tx.db
            .update(journalEntries)
            .set({ description: nextDesc })
            .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.regLine.entryId)));
          // Preserve deposit line memos (never overwrite description on payee-only edit) and clear stale GL entity links.
          for (const dl of p.depositExtraLines ?? []) {
            await tx.db
              .update(depositLines)
              .set({ entityType: null, entityId: null })
              .where(eq(depositLines.id, dl.id));
          }
          const nonBankLine = p.regLine.accountId === p.depositDoc.depositAccountId ? p.offsetLine : p.regLine;
          await tx.db
            .update(journalEntryLines)
            .set({ entityType: null, entityId: null })
            .where(eq(journalEntryLines.id, nonBankLine.id));
          touchedDocs.add('deposit');
        } else if (p.payeeKind === 'manual_je') {
          await tx.db
            .update(journalEntries)
            .set({ description: nextPayee })
            .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.id, p.regLine.entryId)));
        }
      }

      if (touchedDocs.size > 0) {
        for (const kind of touchedDocs) {
          await touchDocumentVersion(tx, kind, p.regLine.entryId);
        }
        documentsUpdated += 1;
      }

      await writeAudit(tx, {
        action: 'update',
        entityType: 'journal_entry',
        entityId: p.regLine.entryId,
        oldValues,
        newValues: { ...newValues, registerInlineEdit: true },
      });

      await recordClosingDateException(tx, p.periodCheck, {
        entryId: p.regLine.entryId,
        operation: 'reclassify',
        transactionDate: p.regLine.date,
        entryNumber: p.regLine.entryNumber,
        description: p.regLine.description,
        sourceRef: p.regLine.sourceRef,
      });
    }

    return {
      updated: planned.length,
      documentsUpdated,
      skipped,
    };
  });
}
