/**
 * Global-search data layer: parallel, LIMIT-capped, companyId-scoped lookups across every
 * searchable record type. Kept separate from route.ts (which may only export HTTP handlers)
 * so it can be integration-tested directly against a PGlite instance.
 *
 * Scope (each capped at SEARCH_LIMIT rows):
 *  - customers / vendors by display name; items by name or SKU
 *  - invoices by number, PO #, memo, or customer name; bills by number, memo, or vendor name
 *  - checks / expenses by ref/check #, payee name, vendor name, memo, or exact amount
 *  - deposits, transfers, bill payments, vendor credits by ref/memo/vendor or exact amount
 *  - estimates, sales orders, sales receipts, credit memos and purchase orders by number (+ exact amount on receipts/credit memos)
 *  - payments received by reference, memo, customer name, or exact amount
 *  - employees by first/last/full name
 *  - accounts by name or code (with type/subtype for direct register jump)
 *  - journal entries by entry number, description, reference, line memo, or exact line amount
 *  - exact amounts ("123.45", "$1,234.50", "-45.20", "(45.20)") across posted documents
 */
import { and, eq, exists, ilike, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { DB } from '@/lib/db';
import type { ServiceContext } from '@/lib/services/_base';
import { lineMemoFor, searchesShownMemos } from '@/lib/services/journal';
import {
  accounts,
  billPayments,
  bills,
  creditMemos,
  customers,
  deposits,
  employees,
  estimates,
  expenses,
  invoices,
  items,
  journalEntries,
  journalEntryLines,
  paymentsReceived,
  purchaseOrders,
  salesOrders,
  salesReceipts,
  transfers,
  vendorCredits,
  vendors,
} from '@/lib/db/schema';

/** Per-type result cap — keeps the palette snappy even on large files. */
export const SEARCH_LIMIT = 5;

/**
 * If the query looks like a money amount ("123.45", "$1,234.50", "-45.20", "(45.20)", "$(99.99)", "1200"),
 * return the normalized unsigned numeric string for exact-total matching; otherwise null.
 */
export function parseAmountQuery(q: string): string | null {
  let cleaned = q.trim();
  if (!cleaned) return null;
  // Strip outer sign or currency before parens: "$(99.99)", "-$45.20", "-(45.20)"
  cleaned = cleaned.replace(/^[-−]/, '').trim().replace(/^\$/, '').trim();
  // Accounting negative parens: "(45.20)" or "($45.20)"
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned.replace(/^[-−]/, '').trim().replace(/^\$/, '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  return cleaned;
}

/** Same label regex as lib/services/journal.ts MEMO_LABEL_PATTERN: memos that may hold a protected account number. */
const PROTECTED_MEMO_RE = '(acct|account|a/c)s?[^[:alnum:]]*(#|no|number)';

/**
 * Memo ILIKE filter that refuses to match memos holding an "Acct # …" / "Account No. …" pattern
 * when the caller does not hold `fullAccountNumbers`, preventing search-oracle guessing of masked digits.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function safeMemoIlike(col: any, like: string, maskMemos: boolean): SQL {
  return maskMemos
    ? sql`(${ilike(col, like)} AND COALESCE(${col}, '') !~* ${PROTECTED_MEMO_RE})`
    : ilike(col, like);
}

/**
 * Hit groups keyed by short names (cust/vend/itm/inv predate this widening — kept stable so
 * existing buildResults callers/tests keep compiling; buildResults accepts Partial<SearchHits>).
 */
export interface SearchHits {
  cust: { id: string; label: string }[];
  vend: { id: string; label: string }[];
  itm: { id: string; label: string }[];
  inv: {
    id: string;
    num: number | string | null;
    ref?: string | null;
    date?: Date | string | null;
    total?: string | null;
    party?: string | null;
    memo?: string | null;
  }[];
  bill: {
    id: string;
    num: string | null;
    date?: Date | string | null;
    total?: string | null;
    party?: string | null;
    memo?: string | null;
  }[];
  pay: {
    id: string;
    reference: string | null;
    amount: string;
    date?: Date | string | null;
    party?: string | null;
    memo?: string | null;
  }[];
  emp: { id: string; name: string }[];
  acct: { id: string; code: string; name: string; type?: string; subtype?: string }[];
  je: {
    id: string;
    entryNumber: number;
    description: string;
    date?: Date | string | null;
    reference?: string | null;
  }[];
  /** Checks / expenses matched by reference/check #, payee, vendor name, or memo. */
  exp?: {
    id: string;
    reference: string | null;
    payee: string | null;
    total: string;
    date?: Date | string | null;
    memo?: string | null;
  }[];
  /** Deposits matched by memo or exact total. */
  dep?: { id: string; total: string; date?: Date | string | null; memo?: string | null }[];
  /** Transfers matched by memo or exact amount. */
  trf?: { id: string; amount: string; date?: Date | string | null; memo?: string | null }[];
  /** Bill payments matched by reference, vendor name, or exact amount. */
  bp?: { id: string; reference: string | null; amount: string; date?: Date | string | null; party?: string | null }[];
  /** Vendor credits matched by ref #, vendor name, memo, or exact total. */
  vc?: { id: string; ref: string | null; total: string; date?: Date | string | null; party?: string | null; memo?: string | null }[];
  /** Exact-amount matches against document totals. */
  amtInv: { id: string; num: number | string | null; ref?: string | null; total: string; date?: Date | string | null; party?: string | null }[];
  amtBill: { id: string; num: string | null; total: string; date?: Date | string | null; party?: string | null }[];
  amtExp: { id: string; payee: string | null; total: string; reference?: string | null; date?: Date | string | null; memo?: string | null }[];
  /** Other numbered sales / purchase forms matched by their typed number (p1/salesforms) or exact total. */
  docs?: {
    id: string;
    kind: 'estimate' | 'sales_order' | 'sales_receipt' | 'credit_memo' | 'purchase_order';
    num: string;
    total?: string | null;
    date?: Date | string | null;
  }[];
}

/** Search one numbered-document table by its typed number (falls back to the integer). */
function docNumberSearch(
  db: DB,
  companyId: string,
  like: string,
  kind: NonNullable<SearchHits['docs']>[number]['kind'],
  /* eslint-disable @typescript-eslint/no-explicit-any */
  t: { table: any; id: any; companyId: any; ref: any; num: any; total?: any; date?: any },
  /* eslint-enable @typescript-eslint/no-explicit-any */
) {
  const shown = sql<string>`COALESCE(NULLIF(${t.ref}, ''), CAST(${t.num} AS TEXT))`;
  return db
    .select({
      id: t.id,
      num: shown,
      ...(t.total ? { total: t.total } : {}),
      ...(t.date ? { date: t.date } : {}),
    })
    .from(t.table)
    .where(and(eq(t.companyId, companyId), sql`${shown} ILIKE ${like}`))
    .limit(SEARCH_LIMIT)
    .then((rows: Array<{ id: string; num: string; total?: string | null; date?: Date | null }>) =>
      rows.map((r) => ({ ...r, kind })),
    );
}

/** Run all type queries in parallel. Every query is scoped to companyId. */
export async function runGlobalSearch(
  db: DB,
  companyId: string,
  q: string,
  maskCtx?: Pick<ServiceContext, 'access' | 'agent'>,
): Promise<SearchHits> {
  // Strip a leading '#' so "#1042" matches doc numbers cleanly.
  const trimmed = q.trim();
  const textQuery = /^#\S+/.test(trimmed) ? trimmed.slice(1) : trimmed;
  // LIKE wildcards typed by the user are literal ("%%" matched every record), as Advanced Find.
  const like = `%${textQuery.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  const amount = parseAmountQuery(trimmed);
  const none = Promise.resolve([]);
  const maskMemos = Boolean(maskCtx && searchesShownMemos(maskCtx));
  const showMemo = (m: string | null | undefined): string | null =>
    maskMemos && maskCtx ? lineMemoFor(maskCtx, m ?? null) : (m ?? null);

  const [
    cust,
    vend,
    itm,
    inv,
    bill,
    pay,
    emp,
    acct,
    je,
    exp,
    dep,
    trf,
    bp,
    vc,
    amtInv,
    amtBill,
    amtExp,
  ] = await Promise.all([
    db
      .select({ id: customers.id, label: customers.displayName })
      .from(customers)
      .where(and(eq(customers.companyId, companyId), ilike(customers.displayName, like)))
      .limit(SEARCH_LIMIT),
    db
      .select({ id: vendors.id, label: vendors.displayName })
      .from(vendors)
      .where(and(eq(vendors.companyId, companyId), ilike(vendors.displayName, like)))
      .limit(SEARCH_LIMIT),
    db
      .select({ id: items.id, label: items.name })
      .from(items)
      .where(
        and(eq(items.companyId, companyId), or(ilike(items.name, like), ilike(items.sku, like))),
      )
      .limit(SEARCH_LIMIT),
    db
      .select({
        id: invoices.id,
        num: invoices.invoiceNumber,
        ref: invoices.refNumber,
        date: invoices.date,
        total: invoices.total,
        party: customers.displayName,
        memo: invoices.memo,
      })
      .from(invoices)
      .leftJoin(customers, and(eq(customers.id, invoices.customerId), eq(customers.companyId, companyId)))
      .where(
        and(
          eq(invoices.companyId, companyId),
          or(
            sql`CAST(${invoices.invoiceNumber} AS TEXT) ILIKE ${like}`,
            ilike(invoices.refNumber, like),
            safeMemoIlike(invoices.memo, like, maskMemos),
            ilike(invoices.poNumber, like),
            ilike(customers.displayName, like),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    db
      .select({
        id: bills.id,
        num: bills.billNumber,
        date: bills.date,
        total: bills.total,
        party: vendors.displayName,
        memo: bills.memo,
      })
      .from(bills)
      .leftJoin(vendors, and(eq(vendors.id, bills.vendorId), eq(vendors.companyId, companyId)))
      .where(
        and(
          eq(bills.companyId, companyId),
          or(
            ilike(bills.billNumber, like),
            safeMemoIlike(bills.memo, like, maskMemos),
            ilike(vendors.displayName, like),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    db
      .select({
        id: paymentsReceived.id,
        reference: paymentsReceived.reference,
        amount: paymentsReceived.amount,
        date: paymentsReceived.date,
        party: customers.displayName,
        memo: paymentsReceived.memo,
      })
      .from(paymentsReceived)
      .leftJoin(customers, and(eq(customers.id, paymentsReceived.customerId), eq(customers.companyId, companyId)))
      .where(
        and(
          eq(paymentsReceived.companyId, companyId),
          or(
            ilike(paymentsReceived.reference, like),
            safeMemoIlike(paymentsReceived.memo, like, maskMemos),
            ilike(customers.displayName, like),
            ...(amount !== null ? [sql`${paymentsReceived.amount} = CAST(${amount} AS NUMERIC)`] : []),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    db
      .select({
        id: employees.id,
        name: sql<string>`${employees.firstName} || ' ' || ${employees.lastName}`,
      })
      .from(employees)
      .where(
        and(
          eq(employees.companyId, companyId),
          or(
            ilike(employees.firstName, like),
            ilike(employees.lastName, like),
            sql`(${employees.firstName} || ' ' || ${employees.lastName}) ILIKE ${like}`,
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    db
      .select({
        id: accounts.id,
        code: accounts.code,
        name: accounts.name,
        type: accounts.type,
        subtype: accounts.subtype,
      })
      .from(accounts)
      .where(
        and(
          eq(accounts.companyId, companyId),
          or(ilike(accounts.name, like), ilike(accounts.code, like)),
        ),
      )
      .limit(SEARCH_LIMIT),
    db
      .select({
        id: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
        description: journalEntries.description,
        date: journalEntries.date,
        reference: journalEntries.reference,
      })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, companyId),
          // Batch-deleted entries are gone from the books (the journal list hides them too).
          isNull(journalEntries.deletedAt),
          or(
            sql`CAST(${journalEntries.entryNumber} AS TEXT) ILIKE ${like}`,
            ilike(journalEntries.description, like),
            ilike(journalEntries.reference, like),
            exists(
              db
                .select({ one: sql`1` })
                .from(journalEntryLines)
                .where(
                  and(
                    eq(journalEntryLines.journalEntryId, journalEntries.id),
                    or(
                      safeMemoIlike(journalEntryLines.memo, like, maskMemos),
                      ...(amount !== null
                        ? [
                            sql`${journalEntryLines.debit} = CAST(${amount} AS NUMERIC)`,
                            sql`${journalEntryLines.credit} = CAST(${amount} AS NUMERIC)`,
                          ]
                        : []),
                    ),
                  ),
                ),
            ),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    // Checks & Expenses by check/ref #, payee name, linked vendor name, or memo.
    db
      .select({
        id: expenses.id,
        reference: expenses.reference,
        payee: sql<string | null>`COALESCE(NULLIF(${expenses.payeeName}, ''), ${vendors.displayName})`,
        total: expenses.total,
        date: expenses.date,
        memo: expenses.memo,
      })
      .from(expenses)
      .leftJoin(vendors, and(eq(vendors.id, expenses.vendorId), eq(vendors.companyId, companyId)))
      .where(
        and(
          eq(expenses.companyId, companyId),
          or(
            ilike(expenses.reference, like),
            ilike(expenses.payeeName, like),
            safeMemoIlike(expenses.memo, like, maskMemos),
            ilike(vendors.displayName, like),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    // Deposits by memo or exact total.
    db
      .select({
        id: deposits.id,
        total: deposits.total,
        date: deposits.date,
        memo: deposits.memo,
      })
      .from(deposits)
      .where(
        and(
          eq(deposits.companyId, companyId),
          or(
            safeMemoIlike(deposits.memo, like, maskMemos),
            ...(amount !== null ? [sql`${deposits.total} = CAST(${amount} AS NUMERIC)`] : []),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    // Transfers by memo or exact amount.
    db
      .select({
        id: transfers.id,
        amount: transfers.amount,
        date: transfers.date,
        memo: transfers.memo,
      })
      .from(transfers)
      .where(
        and(
          eq(transfers.companyId, companyId),
          or(
            safeMemoIlike(transfers.memo, like, maskMemos),
            ...(amount !== null ? [sql`${transfers.amount} = CAST(${amount} AS NUMERIC)`] : []),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    // Bill payments by check/ref #, vendor name, or exact amount.
    db
      .select({
        id: billPayments.id,
        reference: billPayments.reference,
        amount: billPayments.amount,
        date: billPayments.date,
        party: vendors.displayName,
      })
      .from(billPayments)
      .leftJoin(vendors, and(eq(vendors.id, billPayments.vendorId), eq(vendors.companyId, companyId)))
      .where(
        and(
          eq(billPayments.companyId, companyId),
          or(
            ilike(billPayments.reference, like),
            ilike(vendors.displayName, like),
            ...(amount !== null ? [sql`${billPayments.amount} = CAST(${amount} AS NUMERIC)`] : []),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    // Vendor credits by ref #, memo, vendor name, or exact total.
    db
      .select({
        id: vendorCredits.id,
        ref: vendorCredits.refNumber,
        total: vendorCredits.total,
        date: vendorCredits.date,
        party: vendors.displayName,
        memo: vendorCredits.memo,
      })
      .from(vendorCredits)
      .leftJoin(vendors, and(eq(vendors.id, vendorCredits.vendorId), eq(vendors.companyId, companyId)))
      .where(
        and(
          eq(vendorCredits.companyId, companyId),
          or(
            ilike(vendorCredits.refNumber, like),
            safeMemoIlike(vendorCredits.memo, like, maskMemos),
            ilike(vendors.displayName, like),
            ...(amount !== null ? [sql`${vendorCredits.total} = CAST(${amount} AS NUMERIC)`] : []),
          ),
        ),
      )
      .limit(SEARCH_LIMIT),
    // Exact-amount matches only run when the query parses as a money amount.
    amount === null
      ? none
      : db
          .select({
            id: invoices.id,
            num: invoices.invoiceNumber,
            ref: invoices.refNumber,
            total: invoices.total,
            date: invoices.date,
            party: customers.displayName,
          })
          .from(invoices)
          .leftJoin(customers, and(eq(customers.id, invoices.customerId), eq(customers.companyId, companyId)))
          .where(
            and(
              eq(invoices.companyId, companyId),
              sql`${invoices.total} = CAST(${amount} AS NUMERIC)`,
            ),
          )
          .limit(SEARCH_LIMIT),
    amount === null
      ? none
      : db
          .select({
            id: bills.id,
            num: bills.billNumber,
            total: bills.total,
            date: bills.date,
            party: vendors.displayName,
          })
          .from(bills)
          .leftJoin(vendors, and(eq(vendors.id, bills.vendorId), eq(vendors.companyId, companyId)))
          .where(
            and(eq(bills.companyId, companyId), sql`${bills.total} = CAST(${amount} AS NUMERIC)`),
          )
          .limit(SEARCH_LIMIT),
    amount === null
      ? none
      : db
          .select({
            id: expenses.id,
            payee: sql<string | null>`COALESCE(NULLIF(${expenses.payeeName}, ''), ${vendors.displayName})`,
            total: expenses.total,
            reference: expenses.reference,
            date: expenses.date,
            memo: expenses.memo,
          })
          .from(expenses)
          .leftJoin(vendors, and(eq(vendors.id, expenses.vendorId), eq(vendors.companyId, companyId)))
          .where(
            and(
              eq(expenses.companyId, companyId),
              sql`${expenses.total} = CAST(${amount} AS NUMERIC)`,
            ),
          )
          .limit(SEARCH_LIMIT),
  ]);

  const docs = (
    await Promise.all([
      docNumberSearch(db, companyId, like, 'estimate', { table: estimates, id: estimates.id, companyId: estimates.companyId, ref: estimates.refNumber, num: estimates.estimateNumber, total: estimates.total, date: estimates.date }),
      docNumberSearch(db, companyId, like, 'sales_order', { table: salesOrders, id: salesOrders.id, companyId: salesOrders.companyId, ref: salesOrders.refNumber, num: salesOrders.orderNumber, total: salesOrders.total, date: salesOrders.date }),
      docNumberSearch(db, companyId, like, 'sales_receipt', { table: salesReceipts, id: salesReceipts.id, companyId: salesReceipts.companyId, ref: salesReceipts.refNumber, num: salesReceipts.receiptNumber, total: salesReceipts.total, date: salesReceipts.date }),
      docNumberSearch(db, companyId, like, 'credit_memo', { table: creditMemos, id: creditMemos.id, companyId: creditMemos.companyId, ref: creditMemos.refNumber, num: creditMemos.memoNumber, total: creditMemos.total, date: creditMemos.date }),
      docNumberSearch(db, companyId, like, 'purchase_order', { table: purchaseOrders, id: purchaseOrders.id, companyId: purchaseOrders.companyId, ref: purchaseOrders.refNumber, num: purchaseOrders.poNumber, total: purchaseOrders.total, date: purchaseOrders.date }),
      // Exact-amount matches on sales receipts & credit memos.
      ...(amount !== null
        ? [
            db
              .select({
                id: salesReceipts.id,
                num: sql<string>`COALESCE(NULLIF(${salesReceipts.refNumber}, ''), CAST(${salesReceipts.receiptNumber} AS TEXT))`,
                total: salesReceipts.total,
                date: salesReceipts.date,
              })
              .from(salesReceipts)
              .where(and(eq(salesReceipts.companyId, companyId), sql`${salesReceipts.total} = CAST(${amount} AS NUMERIC)`))
              .limit(SEARCH_LIMIT)
              .then((rows: Array<{ id: string; num: string; total: string | null; date: Date | null }>) =>
                rows.map((r) => ({ ...r, kind: 'sales_receipt' as const })),
              ),
            db
              .select({
                id: creditMemos.id,
                num: sql<string>`COALESCE(NULLIF(${creditMemos.refNumber}, ''), CAST(${creditMemos.memoNumber} AS TEXT))`,
                total: creditMemos.total,
                date: creditMemos.date,
              })
              .from(creditMemos)
              .where(and(eq(creditMemos.companyId, companyId), sql`${creditMemos.total} = CAST(${amount} AS NUMERIC)`))
              .limit(SEARCH_LIMIT)
              .then((rows: Array<{ id: string; num: string; total: string | null; date: Date | null }>) =>
                rows.map((r) => ({ ...r, kind: 'credit_memo' as const })),
              ),
          ]
        : []),
    ])
  ).flat();

  const maskRowMemo = <T extends { memo?: string | null }>(rows: T[]): T[] =>
    maskMemos ? rows.map((r) => ({ ...r, memo: showMemo(r.memo) })) : rows;

  return {
    docs,
    cust,
    vend,
    itm,
    inv: maskRowMemo(inv),
    bill: maskRowMemo(bill),
    pay: maskRowMemo(pay),
    emp,
    acct,
    je,
    exp: maskRowMemo(exp),
    dep: maskRowMemo(dep),
    trf: maskRowMemo(trf),
    bp,
    vc: maskRowMemo(vc),
    amtInv: amtInv as SearchHits['amtInv'],
    amtBill: amtBill as SearchHits['amtBill'],
    amtExp: maskRowMemo(amtExp as SearchHits['amtExp']),
  };
}
