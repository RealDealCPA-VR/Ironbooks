/**
 * Gap audit B205 (F42-12, follow-up of B029): the Year-End Close screen listed no years already
 * closed and started on the browser's calendar year minus one, so a running year (or the wrong year
 * for a June 30 fiscal year end) could be sent and was only refused by the server. GET
 * /api/year-end-close now answers the posted closing entries and the most recent fiscal year that
 * has ended, by the same rule the close itself applies.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies } from '@/lib/db/schema';
import { apiRuleFor } from '@/lib/permissions/routes';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { postJournalEntry, voidJournalEntry } from './posting';
import { yearEndClose, yearEndCloseStatus } from './fiscalClose';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B205-yearend');
let db: DB;
let ctx: ServiceContext;
let prevDataDir: string | undefined;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { GET as yearEndGET } from '@/app/api/year-end-close/route';

/** Pretend it is noon UTC on `day` (the same calendar day in every US and European time zone). */
function setToday(day: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day}T12:00:00.000Z`));
}

/** A company of its own with a chart, a fiscal year end and one sale per given day. */
async function newCompany(name: string, fiscalYearEnd: string | null, sales: string[]): Promise<Record<string, string>> {
  const [c] = await db.insert(companies).values({ name, ownerId: ctx.userId! }).returning();
  ctx = { ...ctx, companyId: c.id };
  if (fiscalYearEnd) {
    await db.update(companies).set({ settings: { fiscalYearEnd } as never }).where(eq(companies.id, c.id));
  }
  const acct: Record<string, string> = {};
  acct['1000'] = (await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })).id;
  acct['3900'] = (await createAccount(ctx, { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' })).id;
  acct['4000'] = (await createAccount(ctx, { code: '4000', name: 'Sales', type: 'revenue', subtype: 'sales' })).id;
  for (const day of sales) {
    await postJournalEntry(ctx, {
      date: new Date(`${day}T00:00:00.000Z`),
      description: `Sale ${day}`,
      lines: [
        { accountId: acct['1000'], debit: '100.00' },
        { accountId: acct['4000'], credit: '100.00' },
      ],
    });
  }
  return acct;
}

describe('Year-End Close status: years closed and the last year ended (gap audit B205, F42-12)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    prevDataDir = process.env.BKA_DATA_DIR;
    // yearEndClose writes a safety copy of the "active" data dir: keep it inside the test folder.
    process.env.BKA_DATA_DIR = TEST_DIR;
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b205@close.test', name: 'Closer', passwordHash: 'x' }).returning();
    ctx = { db, companyId: '', userId: u.id };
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

  it('a calendar-year company: no years closed, the last year ended and the running year', async () => {
    await newCompany('B205 Calendar Co', null, ['2025-05-01', '2026-03-10']);
    setToday('2026-12-31');
    const s = await yearEndCloseStatus(ctx);
    expect(s).toEqual({
      today: '2026-12-31',
      fiscalYearEnd: '12-31',
      lastEndedFiscalYear: 2025,
      runningFiscalYear: { fiscalYear: 2026, endsOn: '2026-12-31', closableFrom: '2027-01-01' },
      closedYears: [],
    });
    // The same rule as the close: the year the status calls running is refused, the last ended is not.
    await expect(yearEndClose(ctx, { fiscalYear: s.runningFiscalYear.fiscalYear })).rejects.toMatchObject({ code: 'VALIDATION' });

    setToday('2027-01-01');
    const next = await yearEndCloseStatus(ctx);
    expect(next.lastEndedFiscalYear).toBe(2026);
    expect(next.runningFiscalYear).toEqual({ fiscalYear: 2027, endsOn: '2027-12-31', closableFrom: '2028-01-01' });
  });

  it('lists each posted closing entry, newest year first, and leaves out a voided one', async () => {
    setToday('2027-01-01');
    const c2025 = await yearEndClose(ctx, { fiscalYear: 2025 });
    const c2026 = await yearEndClose(ctx, { fiscalYear: 2026 });
    let s = await yearEndCloseStatus(ctx);
    expect(s.closedYears).toEqual([
      { fiscalYear: 2026, entryId: c2026.entry.id, entryNumber: c2026.entry.entryNumber, date: '2026-12-31', reference: 'CLOSE-2026' },
      { fiscalYear: 2025, entryId: c2025.entry.id, entryNumber: c2025.entry.entryNumber, date: '2025-12-31', reference: 'CLOSE-2025' },
    ]);

    await voidJournalEntry(ctx, c2026.entry.id);
    s = await yearEndCloseStatus(ctx);
    expect(s.closedYears.map((c) => c.fiscalYear)).toEqual([2025]);
  });

  it('follows a June 30 fiscal year end', async () => {
    await newCompany('B205 June Co', '06-30', ['2027-02-01']);
    setToday('2027-06-30');
    const before = await yearEndCloseStatus(ctx);
    expect(before.fiscalYearEnd).toBe('06-30');
    expect(before.lastEndedFiscalYear).toBe(2026);
    expect(before.runningFiscalYear).toEqual({ fiscalYear: 2027, endsOn: '2027-06-30', closableFrom: '2027-07-01' });

    setToday('2027-07-01');
    const after = await yearEndCloseStatus(ctx);
    expect(after.lastEndedFiscalYear).toBe(2027);
    expect(after.runningFiscalYear).toEqual({ fiscalYear: 2028, endsOn: '2028-06-30', closableFrom: '2028-07-01' });
    // In December the browser's "this year minus one" would be 2026; the year to close is 2027.
    setToday('2027-12-20');
    expect((await yearEndCloseStatus(ctx)).lastEndedFiscalYear).toBe(2027);
    const closed = await yearEndClose(ctx, { fiscalYear: 2027 });
    expect((await yearEndCloseStatus(ctx)).closedYears).toEqual([
      { fiscalYear: 2027, entryId: closed.entry.id, entryNumber: closed.entry.entryNumber, date: '2027-06-30', reference: 'CLOSE-2027' },
    ]);
  });

  it('GET /api/year-end-close answers the status, and needs Year-End Close (Closing) view access', async () => {
    setToday('2027-12-20');
    const res = await yearEndGET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { lastEndedFiscalYear: number; closedYears: { fiscalYear: number }[] };
    expect(body.lastEndedFiscalYear).toBe(2027);
    expect(body.closedYears.map((c) => c.fiscalYear)).toEqual([2027]);

    expect(apiRuleFor('/api/year-end-close', 'GET')).toEqual({ area: 'closing', action: 'view' });
    expect(apiRuleFor('/api/year-end-close', 'POST')).toEqual({ area: 'closing', action: 'modify' });
  });
});
