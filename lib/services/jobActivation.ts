/**
 * Make an inactive job active again — the inverse of deactivateJob (lib/services/jobs.ts), for the
 * Jobs list's "Show inactive" view (gap audit F28-01 / F36-03). Without it a job made inactive
 * could never come back. Kept beside jobs.ts rather than in it only because that file was being
 * changed by another fix at the same time; it belongs with deactivateJob.
 */
import { and, eq } from 'drizzle-orm';
import { jobs } from '@/lib/db/schema';
import { type ServiceContext, inTransaction, writeAudit } from './_base';
import { getJob } from './jobs';

export async function reactivateJob(ctx: ServiceContext, id: string) {
  const existing = await getJob(ctx, id);
  if (existing.isActive && existing.status !== 'inactive') return existing;
  return inTransaction(ctx, async (tx) => {
    const [updated] = await tx.db
      .update(jobs)
      .set({ isActive: true, status: 'active' })
      .where(and(eq(jobs.id, id), eq(jobs.companyId, tx.companyId)))
      .returning();
    await writeAudit(tx, {
      action: 'update',
      entityType: 'job',
      entityId: id,
      oldValues: { isActive: existing.isActive, status: existing.status },
      newValues: { isActive: true, status: 'active' },
    });
    return updated;
  });
}
