/**
 * Gap audit F42-06: a month closed with the month-end wizard is set back to open when the closing
 * date moves before its period end (lib/services/company.ts setClosingDate). Before, the stored
 * "closed" stayed, so once a later month was closed the reopened month showed as closed again by
 * the earlier person on the earlier day, although its checklist could have been changed meanwhile.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditLogs, monthEndCloses } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { makeTestCompany, type TestCompany } from './testkit.prefs';
import { setClosingDate } from './company';
import { closeMonth, getMonthEndChecklist, listMonthEndCloses, updateMonthEndStep } from './monthEndClose';

const MARCH = '2026-03-31';
const APRIL = '2026-04-30';

let t: TestCompany;
let ctx: ServiceContext;

async function closeWithWizard(periodEnd: string) {
  let c = await getMonthEndChecklist(ctx, periodEnd);
  for (const key of c.outstanding) {
    c = await updateMonthEndStep(ctx, { periodEnd, stepKey: key, action: 'review', note: `Checked ${key}`, version: c.version });
  }
  return closeMonth(ctx, { periodEnd, version: c.version });
}

const rowOf = async (periodEnd: string) =>
  (await t.db.select().from(monthEndCloses).where(and(eq(monthEndCloses.companyId, ctx.companyId), eq(monthEndCloses.periodEnd, periodEnd))))[0];

beforeAll(async () => {
  t = await makeTestCompany('gf-B079-monthend');
  ctx = t.ctx;
});

afterAll(async () => {
  await t.cleanup();
});

describe('a month reopened by moving the closing date back', () => {
  it('is open again, stays open when a later closing date covers it, and its old closer is not shown', async () => {
    const closed = await closeWithWizard(MARCH);
    expect(closed.checklist).toMatchObject({ status: 'closed', closedByName: 'gf-B079-monthend owner' });
    const versionWhileClosed = closed.checklist.version;

    // Moving the date later keeps March closed: the closing date still covers it.
    await setClosingDate(ctx, { closingDate: '2026-04-15' });
    expect((await getMonthEndChecklist(ctx, MARCH)).status).toBe('closed');
    expect((await rowOf(MARCH)).status).toBe('closed');

    // Reopen March by moving the date back before its period end.
    await setClosingDate(ctx, { closingDate: '2026-02-28' });
    const row = await rowOf(MARCH);
    expect(row).toMatchObject({ status: 'open', closedAt: null, closedBy: null });
    const audits = await t.db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'month_end_close'), eq(auditLogs.entityId, row.id)));
    expect(audits.some((a) => (a.newValues as { status?: string; closingDate?: string } | null)?.status === 'open')).toBe(true);
    // A screen that still shows March closed is refused on its next save (its version moved on).
    await expect(
      updateMonthEndStep(ctx, { periodEnd: MARCH, stepKey: 'error_scan', action: 'unreview', version: versionWhileClosed }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    // While reopened, the checklist can be changed.
    const fresh = await getMonthEndChecklist(ctx, MARCH);
    const reviewed = fresh.steps.find((s) => s.reviewed)!;
    const changed = await updateMonthEndStep(ctx, { periodEnd: MARCH, stepKey: reviewed.key, action: 'unreview', version: fresh.version });
    expect(changed.steps.find((s) => s.key === reviewed.key)!.reviewed).toBe(false);

    // A later closing date (here set directly, as Set Closing Date does) covers March again, but
    // March was not closed again: it is not shown as closed by the earlier person.
    await setClosingDate(ctx, { closingDate: APRIL });
    const march = await getMonthEndChecklist(ctx, MARCH);
    expect(march.status).toBe('open');
    expect(march.closedByName).toBeNull();
    expect(march.closedAt).toBeNull();
    expect((await listMonthEndCloses(ctx)).find((h) => h.periodEnd === MARCH)).toMatchObject({ status: 'open', closedByName: null });
  });

  it('clearing the closing date reopens every month the wizard closed', async () => {
    await setClosingDate(ctx, { closingDate: '2026-03-15' });
    await setClosingDate(ctx, { closingDate: null });
    // Close April with the wizard (the closing date is cleared, so nothing is later than it).
    const closed = await closeWithWizard(APRIL);
    expect(closed.checklist.status).toBe('closed');
    await setClosingDate(ctx, { closingDate: null });
    expect((await rowOf(APRIL)).status).toBe('open');
    expect((await getMonthEndChecklist(ctx, APRIL)).status).toBe('open');
  });
});
