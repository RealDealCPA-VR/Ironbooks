/**
 * Estimate expiration helpers.
 *
 * expireOverdueEstimates — bulk-sets status='rejected' on estimates that
 *   are still open/draft/accepted, have an expirationDate before `asOf`, and
 *   have NOT been converted to an invoice (convertedInvoiceId IS NULL).
 *
 * The Estimates Follow-up screen (app/estimates-followup/page.tsx) works out which estimates
 * expire soon from the estimate list itself; the server-side list that nothing called was removed.
 *
 * It does not touch the GL; estimates carry no journal impact until converted to an invoice.
 */
import { and, eq, isNull, lt, inArray, sql } from 'drizzle-orm';
import { estimates } from '@/lib/db/schema';
import { type ServiceContext, inTransaction, writeAudit } from './_base';

/** Statuses that can still expire (not already terminal). */
// Not 'accepted': the customer said yes — expiring it rejected work under way (convert and
// progress invoicing then refused it).
const EXPIRABLE_STATUSES = ['draft', 'open'] as const;

/**
 * Mark every estimate whose expirationDate < asOf and status is still
 * draft/open/accepted and has not been converted as status='rejected'.
 *
 * Returns the count of rows updated.
 */
export async function expireOverdueEstimates(
  ctx: ServiceContext,
  asOf: Date,
): Promise<number> {
  // Find candidates first so we can write audit rows.
  const candidates = await ctx.db
    .select({ id: estimates.id, status: estimates.status })
    .from(estimates)
    .where(
      and(
        eq(estimates.companyId, ctx.companyId),
        inArray(estimates.status, [...EXPIRABLE_STATUSES]),
        isNull(estimates.convertedInvoiceId),
        // expirationDate is set AND strictly before asOf
        sql`${estimates.expirationDate} IS NOT NULL`,
        lt(estimates.expirationDate, asOf),
      ),
    );

  if (candidates.length === 0) return 0;

  const ids = candidates.map((r) => r.id);

  // Re-checked in the update (an estimate converted or accepted meanwhile stays as it is), in one
  // transaction with its audit rows.
  return inTransaction(ctx, async (tx) => {
  const expired = await tx.db
    .update(estimates)
    .set({ status: 'rejected', updatedAt: new Date() })
    .where(
      and(
        eq(estimates.companyId, tx.companyId),
        inArray(estimates.id, ids),
        inArray(estimates.status, [...EXPIRABLE_STATUSES]),
        isNull(estimates.convertedInvoiceId),
      ),
    )
    .returning({ id: estimates.id });
  const done = new Set(expired.map((r) => r.id));

  // Write one audit row per expired estimate.
  for (const row of candidates.filter((r) => done.has(r.id))) {
    await writeAudit(tx, {
      action: 'update',
      entityType: 'estimate',
      entityId: row.id,
      oldValues: { status: row.status },
      newValues: { status: 'rejected', reason: 'auto-expired' },
    });
  }

  return done.size;
  });
}
