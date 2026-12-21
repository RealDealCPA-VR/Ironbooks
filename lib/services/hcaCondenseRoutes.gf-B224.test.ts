/**
 * Gap audit F32-02 (batch B224): POST /api/condense and POST /api/currencies/home-currency-adjustment
 * now check their body with a described schema (lib/validation/condense.ts condenseSchema,
 * lib/validation/currencies.ts homeCurrencyAdjustmentSchema), so agents read what each field is.
 * The schema is checked after each route's own checks and must refuse nothing the route took:
 *   - the route's own messages still answer first;
 *   - condense runs a preview only for dryRun exactly true (dryRun "yes" still condenses for real);
 *   - the home currency adjustment previews on any truthy preview, ignores a rate for the home
 *     currency whatever it is, and leaves a foreign rate that is not a number to the service's own
 *     message.
 * The real routes run against a throwaway company file; getServerContext is stubbed, and
 * condensePeriod is too (it is tested in condense*.test.ts; the route's gate is real).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { currencies, homeCurrencyAdjustments, users } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import type { ServiceContext } from './_base';

const { state } = vi.hoisted(() => ({
  state: { ctx: null as unknown, calls: [] as Array<{ beforeDate: Date; dryRun: boolean }> },
}));

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => state.ctx) }));
vi.mock('@/lib/services/condense', () => ({
  condensePeriod: vi.fn(async (_ctx: unknown, opts: { beforeDate: Date; dryRun: boolean }) => {
    state.calls.push(opts);
    return { dryRun: opts.dryRun, entriesRemoved: 0 };
  }),
}));

import { POST as condensePOST } from '@/app/api/condense/route';
import { POST as hcaPOST } from '@/app/api/currencies/home-currency-adjustment/route';
import { createCompany } from './company';
import { endSession, startSession } from './sessions';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B224-hca-condense');
let db: DB;
let companyId: string;
let ownerId: string;

const post = (handler: (req: NextRequest) => Promise<Response>, url: string, body: unknown) =>
  handler(
    new NextRequest(`http://localhost${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [owner] = await db.insert(users).values({ email: 'gf-b224@test.local', name: 'Olive Owner', passwordHash: 'x' }).returning();
  ownerId = owner.id;
  companyId = (await createCompany(db, { name: 'B224 Co', ownerId })).id;
  await db.insert(currencies).values([
    { companyId, code: 'USD', name: 'US Dollar', rateToBase: '1', isBase: true },
    { companyId, code: 'EUR', name: 'Euro', rateToBase: '1.10', isBase: false },
  ]);
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle. */
  }
});

beforeEach(() => {
  state.calls.length = 0;
});

describe('POST /api/condense with its body schema', () => {
  it("still answers a missing date with the route's own message", async () => {
    state.ctx = { db, companyId, userId: ownerId, role: 'owner' } satisfies ServiceContext;
    const res = await post(condensePOST, '/api/condense', { dryRun: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('beforeDate (YYYY-MM-DD) is required.');
    expect(state.calls).toEqual([]);
  });

  it('previews only for dryRun true, and condenses for any other dryRun, as before', async () => {
    const session = await startSession(db, { userId: ownerId, companyId });
    state.ctx = { db, companyId, userId: ownerId, role: 'owner', sessionId: session.id } satisfies ServiceContext;
    try {
      expect((await post(condensePOST, '/api/condense', { beforeDate: '2026-01-01', dryRun: true })).status).toBe(200);
      expect((await post(condensePOST, '/api/condense', { beforeDate: '2026-01-01', dryRun: 'yes', note: 'x' })).status).toBe(200);
      expect(state.calls.map((c) => c.dryRun)).toEqual([true, false]);
      expect(state.calls[1].beforeDate.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      await endSession(db, session.id);
    }
  });
});

describe('POST /api/currencies/home-currency-adjustment with its body schema', () => {
  const url = '/api/currencies/home-currency-adjustment';
  beforeEach(() => {
    state.ctx = { db, companyId, userId: ownerId, role: 'owner' } satisfies ServiceContext;
  });

  it("still answers a missing date and a memo that is not text with the route's own messages", async () => {
    const noDate = await post(hcaPOST, url, { preview: true });
    expect(noDate.status).toBe(400);
    expect((await noDate.json()).error).toBe('Pick the date of the adjustment.');
    const badMemo = await post(hcaPOST, url, { date: '2026-03-31', memo: 5 });
    expect(badMemo.status).toBe(400);
    expect((await badMemo.json()).error).toBe('The memo must be text.');
  });

  it('previews on any truthy preview and ignores a home-currency rate of any type, as before', async () => {
    const res = await post(hcaPOST, url, { date: '2026-03-31', rates: { USD: true, EUR: '1.12', GBP: '' }, preview: 'yes', updateCurrencyList: 0 });
    expect(res.status).toBe(200);
    const preview = (await res.json()) as { homeCurrency: string; rates: Record<string, string>; lines: unknown[] };
    expect(preview.homeCurrency).toBe('USD');
    expect(preview.rates.EUR).toBe('1.12000000');
    expect(preview.lines).toEqual([]);
    // A preview writes nothing.
    expect(await db.select().from(homeCurrencyAdjustments).where(eq(homeCurrencyAdjustments.companyId, companyId))).toEqual([]);
  });

  it("leaves a foreign rate that is not a number to the service's own message", async () => {
    const res = await post(hcaPOST, url, { date: '2026-03-31', rates: { EUR: true }, preview: true });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('The EUR rate is not a number.');
  });

  it('posting with nothing to revalue still answers with the service message', async () => {
    const res = await post(hcaPOST, url, { date: '2026-03-31', rates: { EUR: '1.12' }, memo: null });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Nothing to adjust: every foreign-currency balance is already at these rates.');
  });
});
