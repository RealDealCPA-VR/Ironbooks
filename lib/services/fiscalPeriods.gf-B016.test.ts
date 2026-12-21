/**
 * Gap audit F42-07: a reopened fiscal period can be closed again from its row (the same row, not a
 * second one for the same dates) or removed from the list; a closed period cannot be removed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { auditLogs, users, companies } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { postJournalEntry } from './posting';
import { closePeriod, listPeriods, removePeriod, reopenPeriod } from './fiscalPeriods';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B016-fiscal');
let ctx: ServiceContext;
let db: DB;
const acct: Record<string, string> = {};

const entryOn = (date: string) => ({
  date: new Date(date),
  description: 'Test entry',
  lines: [
    { accountId: acct.cash, debit: '10.00' },
    { accountId: acct.sales, credit: '10.00' },
  ],
});

describe('reopened fiscal periods: close again, remove', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'fp16@t.local', name: 'FP', passwordHash: 'x' }).returning();
    const [c] = await db.insert(companies).values({ name: 'FP16 Co', ownerId: u.id }).returning();
    ctx = { db, companyId: c.id, userId: u.id };
    acct.cash = (await createAccount(ctx, { code: '1000', name: 'Cash', type: 'asset', subtype: 'checking' })).id;
    acct.sales = (await createAccount(ctx, { code: '4000', name: 'Sales', type: 'revenue', subtype: 'sales' })).id;
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('closing the dates of a reopened period closes that row again; no second row is added', async () => {
    const first = await closePeriod(ctx, { periodStart: new Date('2025-01-01'), periodEnd: new Date('2025-01-31') });
    await reopenPeriod(ctx, first.id);
    await expect(postJournalEntry(ctx, entryOn('2025-01-10'))).resolves.toBeTruthy();

    const again = await closePeriod(ctx, { periodStart: new Date('2025-01-01'), periodEnd: new Date('2025-01-31') });
    expect(again.id).toBe(first.id);
    expect(again.isClosed).toBe(true);
    expect(again.closedAt).toBeTruthy();
    const rows = await listPeriods(ctx);
    expect(rows).toHaveLength(1);
    expect(rows[0].isClosed).toBe(true);
    // Locked again.
    await expect(postJournalEntry(ctx, entryOn('2025-01-12'))).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    // Closing the same dates while closed is still refused as an overlap.
    await expect(closePeriod(ctx, { periodStart: new Date('2025-01-01'), periodEnd: new Date('2025-01-31') })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('different dates still add a period of their own', async () => {
    const feb = await closePeriod(ctx, { periodStart: new Date('2025-02-01'), periodEnd: new Date('2025-02-28') });
    await reopenPeriod(ctx, feb.id);
    const half = await closePeriod(ctx, { periodStart: new Date('2025-02-01'), periodEnd: new Date('2025-02-14') });
    expect(half.id).not.toBe(feb.id);
    expect((await listPeriods(ctx)).filter((p) => p.id === feb.id || p.id === half.id).map((p) => p.isClosed).sort()).toEqual([false, true]);
  });

  it('a reopened period can be removed (and the removal is audited); a closed one cannot', async () => {
    const mar = await closePeriod(ctx, { periodStart: new Date('2025-03-01'), periodEnd: new Date('2025-03-31') });
    await expect(removePeriod(ctx, mar.id)).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await listPeriods(ctx)).some((p) => p.id === mar.id)).toBe(true);

    await reopenPeriod(ctx, mar.id);
    await expect(removePeriod(ctx, mar.id)).resolves.toEqual({ id: mar.id, deleted: true });
    expect((await listPeriods(ctx)).some((p) => p.id === mar.id)).toBe(false);
    const audits = await db
      .select({ action: auditLogs.action })
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, 'fiscal_period'), eq(auditLogs.entityId, mar.id)));
    expect(audits.map((a) => a.action)).toContain('delete');
    await expect(removePeriod(ctx, mar.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('another company cannot remove the period', async () => {
    const apr = await closePeriod(ctx, { periodStart: new Date('2025-04-01'), periodEnd: new Date('2025-04-30') });
    await reopenPeriod(ctx, apr.id);
    const [c2] = await db.insert(companies).values({ name: 'Other Co', ownerId: ctx.userId! }).returning();
    await expect(removePeriod({ ...ctx, companyId: c2.id }, apr.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await listPeriods(ctx)).some((p) => p.id === apr.id)).toBe(true);
  });
});
