/**
 * Gap audit B029 (F42-12): year-end close used to run for a fiscal year that had not ended yet,
 * zeroing only the months so far and leaving the rest of the year outside the close. It is now
 * refused until the company's today is past the year's last day (the route answers 400 with the
 * reason, which the Year-End Close screen shows).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, journalEntries } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { postJournalEntry } from './posting';
import { yearEndClose } from './fiscalClose';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B029-yearend');
let db: DB;
let ctx: ServiceContext;
let prevDataDir: string | undefined;
const acct: Record<string, string> = {};
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { POST as yearEndPOST } from '@/app/api/year-end-close/route';

/** Pretend it is noon UTC on `day` (the same calendar day in every US and European time zone). */
function setToday(day: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day}T12:00:00.000Z`));
}

async function setYearEnd(fiscalYearEnd: string) {
  const [row] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  await db.update(companies).set({ settings: { ...(row.settings ?? {}), fiscalYearEnd } as never }).where(eq(companies.id, ctx.companyId));
}

async function sale(day: string, amount: string) {
  await postJournalEntry(ctx, {
    date: new Date(`${day}T00:00:00.000Z`),
    description: `Sale ${day}`,
    lines: [
      { accountId: acct['1000'], debit: amount },
      { accountId: acct['4000'], credit: amount },
    ],
  });
}

async function closingEntries(fiscalYear: number) {
  return db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.sourceRef, `fiscal-close:${fiscalYear}`)));
}

describe('year-end close of a fiscal year that has not ended (gap audit B029, F42-12)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    prevDataDir = process.env.BKA_DATA_DIR;
    // yearEndClose writes a safety copy of the "active" data dir: keep it inside the test folder.
    process.env.BKA_DATA_DIR = TEST_DIR;
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b029@close.test', name: 'Closer', passwordHash: 'x' }).returning();
    const [c] = await db.insert(companies).values({ name: 'B029 Close Co', ownerId: u.id }).returning();
    ctx = { db, companyId: c.id, userId: u.id };
    acct['1000'] = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })).id;
    acct['3900'] = (await createAccount(ctx, { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' })).id;
    acct['4000'] = (await createAccount(ctx, { code: '4000', name: 'Sales', type: 'revenue', subtype: 'sales' })).id;
    await sale('2026-03-10', '100.00');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    vi.useRealTimers();
    await closeDb(TEST_DIR);
    if (prevDataDir === undefined) delete process.env.BKA_DATA_DIR;
    else process.env.BKA_DATA_DIR = prevDataDir;
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('refuses a calendar year still running, also on its last day, and posts nothing', async () => {
    setToday('2026-07-15');
    await expect(yearEndClose(ctx, { fiscalYear: 2026 })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Fiscal year 2026 ends on 2026-12-31 and has not ended yet\. Close it on or after 2027-01-01/),
    });
    setToday('2026-12-31');
    await expect(yearEndClose(ctx, { fiscalYear: 2026 })).rejects.toMatchObject({ code: 'VALIDATION' });
    // A year further ahead is refused the same way.
    await expect(yearEndClose(ctx, { fiscalYear: 2027 })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(await closingEntries(2026)).toHaveLength(0);
  });

  it('the Year-End Close route answers 400 with the reason the screen shows', async () => {
    setToday('2026-11-30');
    const res = await yearEndPOST(
      new NextRequest('http://localhost/api/year-end-close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fiscalYear: 2026 }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.code).toBe('VALIDATION');
    expect(body.error).toMatch(/has not ended yet/);
    expect(await closingEntries(2026)).toHaveLength(0);
  });

  it('closes the year once its last day has passed', async () => {
    setToday('2027-01-01');
    const result = await yearEndClose(ctx, { fiscalYear: 2026 });
    expect(result.netIncome).toBe('100.00');
    expect(await closingEntries(2026)).toHaveLength(1);
  });

  it('follows the company fiscal year end (June 30)', async () => {
    // A company of its own: the calendar-year close above would sit inside its fiscal 2027.
    const [c] = await db.insert(companies).values({ name: 'B029 June Co', ownerId: ctx.userId! }).returning();
    ctx = { ...ctx, companyId: c.id };
    acct['1000'] = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })).id;
    await createAccount(ctx, { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' });
    acct['4000'] = (await createAccount(ctx, { code: '4000', name: 'Sales', type: 'revenue', subtype: 'sales' })).id;
    await setYearEnd('06-30');
    await sale('2027-02-01', '50.00'); // fiscal 2027: 2026-07-01 .. 2027-06-30
    setToday('2027-06-30');
    await expect(yearEndClose(ctx, { fiscalYear: 2027 })).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Fiscal year 2027 ends on 2027-06-30 and has not ended yet\. Close it on or after 2027-07-01/),
    });
    setToday('2027-07-01');
    const result = await yearEndClose(ctx, { fiscalYear: 2027 });
    expect(result.netIncome).toBe('50.00');
    expect(result.entry.date.toISOString().slice(0, 10)).toBe('2027-06-30');
  });
});
