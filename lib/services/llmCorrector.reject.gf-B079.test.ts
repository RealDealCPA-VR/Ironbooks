/**
 * Gap audit F30-06: a suggestion for a possible error can be rejected, and a possible error can be
 * dismissed as not a problem (lib/services/llmCorrector.ts rejectCorrection / dismissDetection;
 * POST /api/errors/:id/reject and /dismiss). Before, error_corrections.status was only ever
 * 'pending' or 'applied', so a wrong suggestion or a false finding stayed open until applied.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditLogs, errorCorrections, errorDetections, journalEntries } from '@/lib/db/schema';
import { apiRuleFor } from '@/lib/permissions/routes';
import type { ServiceContext } from './_base';
import { makeTestCompany, type TestCompany } from './testkit.prefs';
import { createManualEntry } from './journal';
import { analyzeError, applyCorrection, dismissDetection, rejectCorrection } from './llmCorrector';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));
import * as rejectRoute from '@/app/api/errors/[id]/reject/route';
import * as dismissRoute from '@/app/api/errors/[id]/dismiss/route';

let t: TestCompany;
let ctx: ServiceContext;
const D = (s: string) => new Date(`${s}T12:00:00Z`);

/** Two identical General Journal entries and a 'duplicate' finding on the second one. */
async function duplicateDetection(date: string, amount: string) {
  const make = () =>
    createManualEntry(ctx, {
      date: D(date),
      description: `Office supplies ${amount}`,
      lines: [
        { accountId: t.acct['6300'], debit: amount },
        { accountId: t.acct['1000'], credit: amount },
      ],
    });
  await make();
  const dup = await make();
  const [det] = await t.db
    .insert(errorDetections)
    .values({ companyId: ctx.companyId, journalEntryId: dup.id, errorType: 'duplicate', severity: 'high', description: 'Possible duplicate' })
    .returning();
  return det;
}

const entryCount = async () => (await t.db.select({ id: journalEntries.id }).from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).length;
const post = (url: string, body?: string) => new Request(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeAll(async () => {
  t = await makeTestCompany('gf-B079-errors');
  ctx = t.ctx;
  routeCtx = ctx;
}, 180_000);

afterAll(async () => {
  await t.cleanup();
});

describe('rejecting a suggestion', () => {
  it('marks it rejected so it can no longer be applied; the possible error stays open', async () => {
    const det = await duplicateDetection('2026-03-10', '75.00');
    const suggestion = await analyzeError(ctx, det.id); // no AI set up: the rules-based suggestion
    expect(suggestion.status).toBe('pending');

    const rejected = await rejectCorrection(ctx, suggestion.id, { detectionId: det.id });
    expect(rejected).toMatchObject({ id: suggestion.id, status: 'rejected', reviewedBy: ctx.userId });
    const [d] = await t.db.select().from(errorDetections).where(eq(errorDetections.id, det.id));
    expect(d.resolvedAt).toBeNull();

    const before = await entryCount();
    await expect(applyCorrection(ctx, suggestion.id, { approved: true })).rejects.toThrow(/rejected/);
    expect(await entryCount()).toBe(before);
    await expect(rejectCorrection(ctx, suggestion.id)).rejects.toThrow(/already been rejected/);

    const audits = await t.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'error_correction'), eq(auditLogs.entityId, suggestion.id)));
    expect(audits.map((a) => (a.newValues as { status?: string }).status)).toContain('rejected');

    // A new suggestion can still be asked for, and applied.
    const again = await analyzeError(ctx, det.id);
    expect((await applyCorrection(ctx, again.id, { approved: true })).status).toBe('applied');
  });

  it('refuses an applied suggestion, and one named under another possible error', async () => {
    const det = await duplicateDetection('2026-03-11', '80.00');
    const other = await duplicateDetection('2026-03-12', '81.00');
    const s = await analyzeError(ctx, det.id);
    await expect(rejectCorrection(ctx, s.id, { detectionId: other.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await applyCorrection(ctx, s.id, { approved: true });
    await expect(rejectCorrection(ctx, s.id)).rejects.toThrow(/already been applied/);
    await expect(rejectCorrection(ctx, '00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('dismissing a possible error as not a problem', () => {
  it('rejects every pending suggestion, keeps the dismissal with its reason, resolves the error and posts nothing', async () => {
    const det = await duplicateDetection('2026-04-01', '90.00');
    const s1 = await analyzeError(ctx, det.id);
    const s2 = await analyzeError(ctx, det.id);
    const before = await entryCount();

    const r = await dismissDetection(ctx, det.id, { reason: '  Two separate orders on the same day  ' });
    expect(r.detection.resolvedAt).not.toBeNull();
    expect(r.rejected.sort()).toEqual([s1.id, s2.id].sort());
    expect(r.dismissal).toMatchObject({
      errorDetectionId: det.id,
      suggestedBy: 'user',
      correctionType: 'dismiss',
      status: 'rejected',
      reviewedBy: ctx.userId,
      correctionData: { action: 'dismiss', changes: { reason: 'Two separate orders on the same day' } },
    });
    expect(await entryCount()).toBe(before);
    const rows = await t.db.select().from(errorCorrections).where(eq(errorCorrections.errorDetectionId, det.id));
    expect(rows.every((x) => x.status === 'rejected')).toBe(true);
    await expect(applyCorrection(ctx, s1.id, { approved: true })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(dismissDetection(ctx, det.id)).rejects.toThrow(/already resolved/);

    const [audit] = await t.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'error_detection'), eq(auditLogs.entityId, det.id)));
    expect(audit.newValues).toMatchObject({ dismissed: true, reason: 'Two separate orders on the same day' });
  });

  it('works without a suggestion or a reason; refuses an unbalanced entry and an overlong reason', async () => {
    const det = await duplicateDetection('2026-04-02', '91.00');
    await expect(dismissDetection(ctx, det.id, { reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'VALIDATION' });
    const r = await dismissDetection(ctx, det.id);
    expect(r.rejected).toEqual([]);
    expect(r.dismissal.correctionData).toMatchObject({ reasoning: 'Marked as not a problem.' });

    const [unbalanced] = await t.db
      .insert(errorDetections)
      .values({ companyId: ctx.companyId, errorType: 'unbalanced', severity: 'critical', description: 'Unbalanced journal entry' })
      .returning();
    await expect(dismissDetection(ctx, unbalanced.id)).rejects.toThrow(/cannot be dismissed/);
    const [still] = await t.db.select().from(errorDetections).where(eq(errorDetections.id, unbalanced.id));
    expect(still.resolvedAt).toBeNull();
  });
});

describe('the routes', () => {
  it('are mapped like apply (Accounting: modify)', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(apiRuleFor(`/api/errors/${id}/reject`, 'POST')).toEqual({ area: 'accounting', action: 'modify' });
    expect(apiRuleFor(`/api/errors/${id}/dismiss`, 'POST')).toEqual({ area: 'accounting', action: 'modify' });
  });

  it('POST /api/errors/:id/reject and /dismiss', async () => {
    const det = await duplicateDetection('2026-05-01', '95.00');
    const s = await analyzeError(ctx, det.id);
    expect((await rejectRoute.POST(post(`/api/errors/${det.id}/reject`, '{}'), params(det.id))).status).toBe(400);
    expect((await rejectRoute.POST(post(`/api/errors/${det.id}/reject`, 'not json'), params(det.id))).status).toBe(400);
    const ok = await rejectRoute.POST(post(`/api/errors/${det.id}/reject`, JSON.stringify({ correctionId: s.id })), params(det.id));
    expect(ok.status).toBe(200);
    expect((await ok.json()).correction.status).toBe('rejected');
    expect((await rejectRoute.POST(post(`/api/errors/${det.id}/reject`, JSON.stringify({ correctionId: s.id })), params(det.id))).status).toBe(400);

    expect((await dismissRoute.POST(post(`/api/errors/${det.id}/dismiss`, 'not json'), params(det.id))).status).toBe(400);
    expect((await dismissRoute.POST(post(`/api/errors/${det.id}/dismiss`, JSON.stringify({ reason: 7 })), params(det.id))).status).toBe(400);
    const dismissed = await dismissRoute.POST(post(`/api/errors/${det.id}/dismiss`), params(det.id)); // no body: no reason
    expect(dismissed.status).toBe(200);
    expect((await dismissed.json()).detection.resolvedAt).toBeTruthy();
    expect((await dismissRoute.POST(post(`/api/errors/${det.id}/dismiss`), params(det.id))).status).toBe(400);
  });
});
