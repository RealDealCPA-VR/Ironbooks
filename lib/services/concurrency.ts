/**
 * Optimistic concurrency for multi-user mode.
 *
 * Several people can have the same record open at once: invoices, bills, journal entries,
 * customers, vendors, items, estimates, sales orders, sales receipts, credit memos, purchase
 * orders, checks/expenses, deposits, transfers, payments, bill payments, vendor credits, item
 * receipts, paychecks, employees, accounts and expense reports (QB Enterprise record locking). The record's `updated_at` is its version: the UI sends the version it loaded
 * (header `x-expected-updated-at`, attached automatically by lib/client.ts) and the save is
 * refused with 409 CONFLICT if someone else saved in between:
 *
 *   "This record was changed by Dana at Jun 3, 2026, 2:14 PM. Reload to see the latest."
 *
 * Usage in a route (minimal edit — wrap the existing service call):
 *
 *   const updated = await withVersionCheck(ctx, 'invoice', id, expectedVersion(req),
 *     (c) => updateInvoice(c, id, parsed.data));
 *
 * The check, the save and the version bump run in ONE transaction (PGlite serializes
 * transactions), so two simultaneous saves can never both pass. Requests that send no version
 * (older pages, scripts) skip the check — last write wins, exactly as before.
 */
import { and, desc, eq } from 'drizzle-orm';
import {
  agents,
  accounts,
  auditLogs,
  bankAccounts,
  bankTransactions,
  billPayments,
  bills,
  creditMemos,
  customers,
  deposits,
  employees,
  estimates,
  expenseReports,
  expenses,
  invoices,
  itemReceipts,
  items,
  journalEntries,
  paychecks,
  paymentsReceived,
  purchaseOrders,
  reconciliations,
  salesOrders,
  salesReceipts,
  transfers,
  users,
  vendorCredits,
  vendors,
} from '@/lib/db/schema';
import { type ServiceContext, ServiceError, inTransaction } from './_base';

/** Request header carrying the version (ISO updatedAt) the client last loaded. */
export const EXPECTED_VERSION_HEADER = 'x-expected-updated-at';

/**
 * Every record type with record locking. Keys are the audit-trail entity types (used to name who
 * changed the record). Migration 0046 gives the transaction tables an updated_at that a
 * bka_version_* trigger moves on every change (edit, void, payment applied, print, ...).
 */
const TABLES = {
  invoice: invoices,
  bill: bills,
  journal_entry: journalEntries,
  customer: customers,
  vendor: vendors,
  item: items,
  estimate: estimates,
  sales_order: salesOrders,
  sales_receipt: salesReceipts,
  credit_memo: creditMemos,
  purchase_order: purchaseOrders,
  expense: expenses,
  deposit: deposits,
  transfer: transfers,
  payment_received: paymentsReceived,
  bill_payment: billPayments,
  vendor_credit: vendorCredits,
  item_receipt: itemReceipts,
  paycheck: paychecks,
  employee: employees,
  account: accounts,
  // 0108: expense reports (Undo checks that the report did not change after the action).
  expense_report: expenseReports,
} as const;

export type VersionedEntity = keyof typeof TABLES;

/** All record types with record locking. */
export const VERSIONED_ENTITIES = Object.keys(TABLES) as VersionedEntity[];

const LABELS: Record<VersionedEntity, string> = {
  invoice: 'invoice',
  bill: 'bill',
  journal_entry: 'journal entry',
  customer: 'customer',
  vendor: 'vendor',
  item: 'item',
  estimate: 'estimate',
  sales_order: 'sales order',
  sales_receipt: 'sales receipt',
  credit_memo: 'credit memo',
  purchase_order: 'purchase order',
  expense: 'check',
  deposit: 'deposit',
  transfer: 'transfer',
  payment_received: 'payment',
  bill_payment: 'bill payment',
  vendor_credit: 'vendor credit',
  item_receipt: 'item receipt',
  paycheck: 'paycheck',
  employee: 'employee',
  account: 'account',
  expense_report: 'expense report',
};

/**
 * Bank feed lines and reconciliations carry a version too (0101: updated_at moved by a
 * bka_version_* trigger on every change), so the banking routes and the agent's banking tools can
 * refuse a change made on top of a copy someone else changed since. They are kept out of TABLES on
 * purpose: a person's Banking and Reconcile windows send no version (lib/client.ts
 * VERSIONED_RESOURCES), the agent bridge's staleness key reads TABLES with a company_id of each
 * table, and a reconciliation has none of its own (it belongs to the company through its bank
 * account).
 */
export type BankVersionedEntity = 'bank_transaction' | 'reconciliation';

/** Every record type a save can name its version for. */
export type LockedEntity = VersionedEntity | BankVersionedEntity;

const BANK_LABELS: Record<BankVersionedEntity, string> = {
  bank_transaction: 'bank feed line',
  reconciliation: 'reconciliation',
};

function isBankEntity(entity: LockedEntity): entity is BankVersionedEntity {
  return entity === 'bank_transaction' || entity === 'reconciliation';
}

function labelOf(entity: LockedEntity): string {
  return isBankEntity(entity) ? BANK_LABELS[entity] : LABELS[entity];
}

/**
 * The record field carrying the version. Accounts use editedAt: their updated_at also moves when
 * a posting changes the cached balance, which must not make an open account form stale. Items
 * likewise (0067): every sale / receipt writes their quantity on hand and average cost.
 */
export function versionField(entity: LockedEntity): 'updatedAt' | 'editedAt' {
  return entity === 'account' || entity === 'item' ? 'editedAt' : 'updatedAt';
}

/** Parse the expected version from a request (header), or null when absent/invalid. */
export function expectedVersion(req: { headers: { get(name: string): string | null } }): Date | null {
  return parseVersion(req.headers.get(EXPECTED_VERSION_HEADER));
}

export function parseVersion(v: string | Date | null | undefined): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

/** Every versioned table has id / company_id and a version column; drizzle only needs the column objects. */
function table(entity: VersionedEntity) {
  const t = TABLES[entity] as unknown as typeof customers;
  const col = (TABLES[entity] as unknown as Record<string, typeof customers.updatedAt>)[versionField(entity)];
  return { t, col };
}

async function loadVersion(ctx: ServiceContext, entity: LockedEntity, id: string): Promise<{ updatedAt: Date } | null> {
  if (entity === 'bank_transaction') {
    const [row] = await ctx.db
      .select({ updatedAt: bankTransactions.updatedAt })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.id, id), eq(bankTransactions.companyId, ctx.companyId)));
    return row ?? null;
  }
  if (entity === 'reconciliation') {
    const [row] = await ctx.db
      .select({ updatedAt: reconciliations.updatedAt })
      .from(reconciliations)
      .innerJoin(bankAccounts, eq(bankAccounts.id, reconciliations.bankAccountId))
      .where(and(eq(reconciliations.id, id), eq(bankAccounts.companyId, ctx.companyId)));
    return row ?? null;
  }
  const { t, col } = table(entity);
  const [row] = await ctx.db
    .select({ updatedAt: col })
    .from(t)
    .where(and(eq(t.id, id), eq(t.companyId, ctx.companyId)));
  return row ?? null;
}

/**
 * Who last changed the record: the newest audit-trail entry for it (every mutation writes one).
 * The time shown is the record's own updated_at, which the services set from the app clock.
 */
async function lastChangedBy(ctx: ServiceContext, entity: LockedEntity, id: string): Promise<string | null> {
  const [row] = await ctx.db
    .select({ userName: users.name, agentName: agents.name })
    .from(auditLogs)
    .leftJoin(users, eq(users.id, auditLogs.userId))
    .leftJoin(agents, eq(agents.id, auditLogs.agentId))
    .where(
      and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityId, id), eq(auditLogs.entityType, entity)),
    )
    .orderBy(desc(auditLogs.createdAt))
    .limit(1);
  // A change an agent made is named as the agent's (AGENT_ACCESS.md).
  if (row?.agentName) return `${row.agentName} (agent)`;
  return row?.userName ?? null;
}

function formatWhen(d: Date): string {
  try {
    return d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return d.toISOString();
  }
}

/** The record's current version (null when it does not exist in this company). */
export async function currentVersion(ctx: ServiceContext, entity: LockedEntity, id: string): Promise<Date | null> {
  return (await loadVersion(ctx, entity, id))?.updatedAt ?? null;
}

/**
 * Throw CONFLICT (409) unless the record's current version equals `expected`. Versions are
 * compared at millisecond precision (what JSON round-trips). NOT_FOUND if the record is gone.
 */
export async function assertCurrentVersion(
  ctx: ServiceContext,
  entity: LockedEntity,
  id: string,
  expected: Date | string | null | undefined,
): Promise<void> {
  const want = parseVersion(expected);
  if (!want) return;
  const row = await loadVersion(ctx, entity, id);
  const label = labelOf(entity);
  if (!row) throw new ServiceError('NOT_FOUND', `${label[0].toUpperCase()}${label.slice(1)} not found`);
  if (row.updatedAt.getTime() === want.getTime()) return;

  const changedBy = await lastChangedBy(ctx, entity, id);
  const at = row.updatedAt;
  const by = changedBy ?? 'another user';
  throw new ServiceError(
    'CONFLICT',
    `This record was changed by ${by} at ${formatWhen(at)}. Reload to see the latest.`,
    {
      staleVersion: true,
      entity,
      id,
      currentUpdatedAt: row.updatedAt.toISOString(),
      changedBy,
      changedAt: at.toISOString(),
    },
  );
}

/**
 * Run `fn` (the existing service call) under an optimistic-concurrency check. Without an
 * expected version this is a plain pass-through. With one, the check + save + version bump
 * share a transaction; the bump guarantees the version moves even if the service did not
 * touch updated_at (or did within the same millisecond).
 */
export async function withVersionCheck<T>(
  ctx: ServiceContext,
  entity: LockedEntity,
  id: string,
  expected: Date | string | null | undefined,
  fn: (ctx: ServiceContext) => Promise<T>,
): Promise<T> {
  const want = parseVersion(expected);
  if (!want) return fn(ctx);
  return inTransaction(ctx, async (tx) => {
    await assertCurrentVersion(tx, entity, id, want);
    const result = await fn(tx);
    const version = await bumpVersion(tx, entity, id, want);
    // The client caches the version in the returned record as its next expected version, so
    // it must be the bumped one — otherwise the user's next save is a false 409 naming themselves.
    return version ? withReturnedVersion(result, id, version, versionField(entity)) : result;
  });
}

/** The record's version after the save (bumped when the service didn't move it forward). */
async function bumpVersion(
  ctx: ServiceContext,
  entity: LockedEntity,
  id: string,
  previous: Date,
): Promise<Date | null> {
  const row = await loadVersion(ctx, entity, id);
  if (!row) return null;
  const floor = Math.max(previous.getTime(), row.updatedAt.getTime());
  if (row.updatedAt.getTime() > previous.getTime() && row.updatedAt.getTime() <= Date.now()) return row.updatedAt;
  const next = new Date(Math.max(Date.now(), floor + 1));
  if (entity === 'bank_transaction') {
    await ctx.db
      .update(bankTransactions)
      .set({ updatedAt: next })
      .where(and(eq(bankTransactions.id, id), eq(bankTransactions.companyId, ctx.companyId)));
    return next;
  }
  if (entity === 'reconciliation') {
    // loadVersion found it through a bank account of this company, so its id alone names it.
    await ctx.db.update(reconciliations).set({ updatedAt: next }).where(eq(reconciliations.id, id));
    return next;
  }
  const { t } = table(entity);
  await ctx.db
    .update(t)
    .set({ [versionField(entity)]: next } as never)
    .where(and(eq(t.id, id), eq(t.companyId, ctx.companyId)));
  return next;
}

/**
 * Patch `updatedAt` on the record the service returned — top level ({ id, updatedAt, ... }) or
 * one level down for wrapped results ({ invoice: {...} }, { entry: {...} }). Returns a shallow
 * copy; anything without a matching record is passed through untouched.
 */
function withReturnedVersion<T>(
  result: T,
  id: string,
  version: Date,
  field: 'updatedAt' | 'editedAt' = 'updatedAt',
): T {
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
  const patch = (rec: Record<string, unknown>) =>
    field in rec && (rec.id === undefined || rec.id === id) ? { ...rec, [field]: version } : null;
  if (!isRecord(result)) return result;
  const top = patch(result);
  if (top) return top as T;
  const out: Record<string, unknown> = { ...result };
  let changed = false;
  for (const [k, v] of Object.entries(result)) {
    if (isRecord(v) && v.id === id) {
      const p = patch(v);
      if (p) {
        out[k] = p;
        changed = true;
      }
    }
  }
  return (changed ? out : result) as T;
}
