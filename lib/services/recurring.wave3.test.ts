/**
 * Wave 3 review regressions for memorized transactions:
 *  - A2b-1: Overdue memorized transactions no longer silently discard missed dates — `recordRun`,
 *    `runDue`, `runTemplateNow`, and `runGroup` return `skippedDates`, persist them on the
 *    template, surface them in Reminders, and allow entering each missed date (without advancing
 *    `nextRunDate`) or dismissing them.
 *  - A2b-2: `runTemplateNow` and `runGroup` accept `expectedNextRunDate` / `expectedNextRunDates`
 *    and refuse with `CONFLICT` under the row lock when `nextRunDate` already moved.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, expenses, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { trialBalance } from './reports';
import {
  createTemplate,
  getTemplate,
  runDue,
  runGroup,
  runTemplateNow,
  templateSkippedDates,
  updateTemplate,
} from './recurring';
import { getReminders } from './reminders';
import { runRecurringSchema, updateRecurringTemplateSchema } from '@/lib/validation/recurring';
import { zodToJsonSchema } from '@/lib/agent/jsonSchema';

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { POST as runPOST } from '@/app/api/recurring/run/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-recurring-wave3');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : null);

async function mkExpenseTemplate(opts: {
  name: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  nextRunDate: string;
  mode?: 'automatic' | 'remind' | 'never';
  groupName?: string;
  remaining?: number | null;
}) {
  return createTemplate(ctx, {
    name: opts.name,
    docType: 'expense',
    frequency: opts.frequency,
    nextRunDate: day(opts.nextRunDate),
    mode: opts.mode ?? 'automatic',
    groupName: opts.groupName ?? null,
    remaining: opts.remaining ?? null,
    template: {
      payeeName: 'Wave3 Vendor',
      method: 'cash',
      memo: opts.name,
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6400'], amount: '10.00' }],
    },
  });
}

async function postedDates(memo: string) {
  const rows = await db
    .select({ date: expenses.date })
    .from(expenses)
    .where(and(eq(expenses.companyId, ctx.companyId), eq(expenses.memo, memo)));
  return rows.map((r) => iso(new Date(r.date as unknown as string))!).sort();
}

describe('Wave 3 memorized transactions (A2b-1 & A2b-2)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db
      .insert(users)
      .values({ email: 'wave3@recurring.test', name: 'Wave3', passwordHash: 'x' })
      .returning();
    const company = await createCompany(db, { name: 'Wave3 Recurring Co', ownerId: user.id });
    ctx = { db, companyId: company.id, userId: user.id };
    for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) {
      acct[r.code] = r.id;
    }
  }, 120_000);

  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows handle release */
    }
  });

  it('A2b-1: weekly template overdue by 4 periods returns skippedDates, persists them, surfaces in Reminders, and lets user enter missed dates without moving nextRunDate', async () => {
    const tpl = await mkExpenseTemplate({
      name: 'Weekly payroll entry',
      frequency: 'weekly',
      nextRunDate: '2026-12-01',
    });

    const res = await runDue(ctx, day('2026-12-23'));
    expect(res.failed).toEqual([]);
    const gen = res.generated.filter((g) => g.templateId === tpl.id);
    expect(gen).toHaveLength(1);
    expect(gen[0].skippedDates).toEqual(['2026-12-08', '2026-12-15', '2026-12-22']);
    expect(res.skippedDates.find((s) => s.templateId === tpl.id)).toMatchObject({
      templateId: tpl.id,
      templateName: 'Weekly payroll entry',
      docType: 'expense',
      dates: ['2026-12-08', '2026-12-15', '2026-12-22'],
    });
    const after = await getTemplate(ctx, tpl.id);
    expect(iso(after.nextRunDate)).toBe('2026-12-29');
    expect(templateSkippedDates(after.template as Record<string, unknown>)).toEqual([
      '2026-12-08',
      '2026-12-15',
      '2026-12-22',
    ]);

    // Reminders surfaces the skipped dates even when nextRunDate (Dec 29) is outside a 2-day window.
    const reminders = await getReminders(ctx, { today: '2026-12-23' });
    const memSection = reminders.sections.find((s) => s.key === 'memorizedTransactionsDue');
    const skipReminder = memSection?.items.find((i) => i.id === `${tpl.id}:skipped`);
    expect(skipReminder).toBeTruthy();
    expect(skipReminder?.label).toMatch(/3 missed dates skipped.*2026-12-08/);

    // Enter one missed date via the HTTP route: posts Dec 8, keeps nextRunDate at Dec 29, removes Dec 8 from skippedDates.
    const missedRes = await runPOST(
      new NextRequest('http://localhost/api/recurring/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: tpl.id, date: '2026-12-08', enterMissedDate: true }),
      }),
    );
    expect(missedRes.status).toBe(200);
    const afterMissed = await getTemplate(ctx, tpl.id);
    expect(iso(afterMissed.nextRunDate)).toBe('2026-12-29');
    expect(templateSkippedDates(afterMissed.template as Record<string, unknown>)).toEqual([
      '2026-12-15',
      '2026-12-22',
    ]);
    expect(await postedDates('Weekly payroll entry')).toEqual(['2026-12-01', '2026-12-08']);

    // Entering the SAME missed date a second time refuses with 409 CONFLICT.
    const dupMissedRes = await runPOST(
      new NextRequest('http://localhost/api/recurring/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: tpl.id, date: '2026-12-08', enterMissedDate: true }),
      }),
    );
    expect(dupMissedRes.status).toBe(409);

    // Dismissing clears the remaining skipped dates and removes the Reminders item.
    await updateTemplate(ctx, tpl.id, { clearSkippedDates: true });
    expect(templateSkippedDates((await getTemplate(ctx, tpl.id)).template as Record<string, unknown>)).toEqual([]);
    const remindersAfter = await getReminders(ctx, { today: '2026-12-23' });
    const memAfter = remindersAfter.sections.find((s) => s.key === 'memorizedTransactionsDue');
    expect(memAfter?.items.find((i) => i.id === `${tpl.id}:skipped`)).toBeUndefined();
  });

  it('A2b-1: daily template due Saturday and opened Monday enters Saturday and Monday and reports Sunday as skipped', async () => {
    const tpl = await mkExpenseTemplate({
      name: 'Daily sweep',
      frequency: 'daily',
      nextRunDate: '2026-12-05', // Saturday
    });
    const res = await runDue(ctx, day('2026-12-07')); // Monday
    expect(res.failed).toEqual([]);
    expect(await postedDates('Daily sweep')).toEqual(['2026-12-05', '2026-12-07']);
    expect(res.skippedDates.find((s) => s.templateId === tpl.id)?.dates).toEqual(['2026-12-06']);
    expect(iso((await getTemplate(ctx, tpl.id)).nextRunDate)).toBe('2026-12-08');
  });

  it('A2b-1: remaining=1 reports no skipped dates when the final entry finishes the template', async () => {
    const tpl = await mkExpenseTemplate({
      name: 'Final loan payment',
      frequency: 'monthly',
      nextRunDate: '2026-01-01',
      remaining: 1,
    });
    const res = await runDue(ctx, day('2026-05-15'));
    expect(res.generated.filter((g) => g.templateId === tpl.id)).toHaveLength(1);
    expect(res.skippedDates.find((s) => s.templateId === tpl.id)).toBeUndefined();
    const done = await getTemplate(ctx, tpl.id);
    expect(done.isActive).toBe(false);
    expect(templateSkippedDates(done.template as Record<string, unknown>)).toEqual([]);
  });

  it('A2b-1: runTemplateNow and runGroup report skippedDates for overdue templates', async () => {
    const solo = await mkExpenseTemplate({
      name: 'Overdue solo',
      frequency: 'monthly',
      nextRunDate: '2020-01-01',
      mode: 'remind',
    });
    const doc = await runTemplateNow(ctx, solo.id);
    expect(doc.skippedDates.length).toBeGreaterThan(0);
    expect(doc.skippedDates[0]).toBe('2020-02-01');

    const grouped = await mkExpenseTemplate({
      name: 'Overdue grouped',
      frequency: 'monthly',
      nextRunDate: '2020-06-01',
      mode: 'never',
      groupName: 'OverdueBatch',
    });
    const gRes = await runGroup(ctx, 'OverdueBatch');
    expect(gRes.generated).toHaveLength(1);
    expect(gRes.skippedDates).toHaveLength(1);
    expect(gRes.skippedDates[0].templateId).toBe(grouped.id);
    expect(gRes.skippedDates[0].dates[0]).toBe('2020-07-01');
  });

  it('A2b-2: runTemplateNow refuses with CONFLICT (409) when expectedNextRunDate is stale', async () => {
    const tpl = await mkExpenseTemplate({
      name: 'Monthly rent stale',
      frequency: 'monthly',
      nextRunDate: '2027-01-01',
      mode: 'automatic',
    });
    // Background run enters Jan 1 and advances nextRunDate to Feb 1.
    const dueRes = await runDue(ctx, day('2027-01-01'));
    expect(dueRes.generated.some((g) => g.templateId === tpl.id)).toBe(true);
    expect(iso((await getTemplate(ctx, tpl.id)).nextRunDate)).toBe('2027-02-01');

    // Stale screen still showing 2027-01-01 clicks Enter Now -> refused with CONFLICT (409).
    await expect(
      runTemplateNow(ctx, tpl.id, undefined, { expectedNextRunDate: '2027-01-01' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const httpRes = await runPOST(
      new NextRequest('http://localhost/api/recurring/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: tpl.id, expectedNextRunDate: '2027-01-01' }),
      }),
    );
    expect(httpRes.status).toBe(409);
    // Still only 1 expense posted, and nextRunDate is still Feb 1 (not bumped to Mar 1!).
    expect(await postedDates('Monthly rent stale')).toEqual(['2027-01-01']);
    expect(iso((await getTemplate(ctx, tpl.id)).nextRunDate)).toBe('2027-02-01');

    // After refreshing the screen (expectedNextRunDate = '2027-02-01'), Enter Now succeeds.
    const okRes = await runPOST(
      new NextRequest('http://localhost/api/recurring/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: tpl.id, expectedNextRunDate: '2027-02-01' }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(iso((await getTemplate(ctx, tpl.id)).nextRunDate)).toBe('2027-03-01');
  });

  it('A2b-2: runGroup refuses with CONFLICT (409) when expectedNextRunDates is stale and posts nothing', async () => {
    const a = await mkExpenseTemplate({
      name: 'Group item A',
      frequency: 'monthly',
      nextRunDate: '2027-04-01',
      mode: 'never',
      groupName: 'StaleGroup',
    });
    const b = await mkExpenseTemplate({
      name: 'Group item B',
      frequency: 'monthly',
      nextRunDate: '2027-04-01',
      mode: 'never',
      groupName: 'StaleGroup',
    });
    // Another user already ran item A, moving it to 2027-05-01.
    await runTemplateNow(ctx, a.id, day('2027-04-01'));
    expect(iso((await getTemplate(ctx, a.id)).nextRunDate)).toBe('2027-05-01');

    // Stale screen clicks Enter Group with both expected at 2027-04-01 -> 409 CONFLICT, B not posted!
    const httpRes = await runPOST(
      new NextRequest('http://localhost/api/recurring/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          group: 'StaleGroup',
          expectedNextRunDates: { [a.id]: '2027-04-01', [b.id]: '2027-04-01' },
        }),
      }),
    );
    expect(httpRes.status).toBe(409);
    expect(await postedDates('Group item B')).toEqual([]);

    // Refreshed screen sends current dates -> group enters cleanly.
    const okRes = await runPOST(
      new NextRequest('http://localhost/api/recurring/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          group: 'StaleGroup',
          expectedNextRunDates: { [a.id]: '2027-05-01', [b.id]: '2027-04-01' },
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await postedDates('Group item B')).toHaveLength(1);
  });

  it('runRecurringSchema and updateRecurringTemplateSchema describe every top-level field', () => {
    for (const schema of [runRecurringSchema, updateRecurringTemplateSchema]) {
      const json = zodToJsonSchema(schema) as { properties?: Record<string, { description?: string }> };
      const props = json.properties ?? {};
      expect(Object.keys(props).length).toBeGreaterThan(0);
      for (const [k, v] of Object.entries(props)) {
        expect(v.description?.trim(), `missing description on ${k}`).toBeTruthy();
      }
    }
  });

  it('books stay balanced after all wave 3 recurring entries', async () => {
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });
});
