/**
 * Gap audit F59-03: POST /api/condense (Condense Data, which cannot be undone) had no test of its
 * own, though its owner/admin and single-user gate lives in the route. This runs the route with
 * the real gate (lib/services/sessions.ts assertExclusiveAccess) on real sessions; condensePeriod
 * itself is stubbed (it is tested in condense*.test.ts).
 *   - a non-admin is refused on execute; a second person connected refuses it too, until the
 *     admin holds single-user mode;
 *   - a dry run (the preview) is not gated;
 *   - a missing, malformed or impossible beforeDate answers 400 before anything runs
 *     ("2026-02-30" used to roll over to March 2 and condense a day more than asked).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { companies, userCompanies, users } from '@/lib/db/schema';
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

import { POST } from '@/app/api/condense/route';
import { endSession, enterSingleUserMode, exitSingleUserMode, startSession } from './sessions';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B028-condense-route');
let db: DB;
let companyId: string;
let adminId: string;
let clerkId: string;

const ctxFor = (userId: string, sessionId: string, role: ServiceContext['role']): ServiceContext => ({ db, companyId, userId, role, sessionId });
const post = (body: unknown) =>
  POST(new NextRequest('http://localhost/api/condense', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

describe('POST /api/condense: the gate and the date', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [admin] = await db.insert(users).values({ email: 'cd-admin@test.local', name: 'Ada Admin', passwordHash: 'x' }).returning();
    const [clerk] = await db.insert(users).values({ email: 'cd-clerk@test.local', name: 'Carl Clerk', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Condense Co', ownerId: admin.id }).returning();
    await db.insert(userCompanies).values([
      { userId: admin.id, companyId: company.id, role: 'owner' },
      { userId: clerk.id, companyId: company.id, role: 'accountant' },
    ]);
    companyId = company.id;
    adminId = admin.id;
    clerkId = clerk.id;
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });
  beforeEach(() => {
    state.calls.length = 0;
  });

  it.each([[{}], [{ beforeDate: 20260101 }], [{ beforeDate: '2026-1-1' }], [{ beforeDate: '2026-13-01' }], [{ beforeDate: '2026-02-30' }]])(
    'a bad beforeDate (%j) answers 400 and runs nothing',
    async (body) => {
      const admin = await startSession(db, { userId: adminId, companyId });
      state.ctx = ctxFor(adminId, admin.id, 'owner');
      try {
        const res = await post(body);
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe('VALIDATION');
        expect(state.calls).toEqual([]);
      } finally {
        await endSession(db, admin.id);
      }
    },
  );

  it('a non-admin is refused on execute, but may preview', async () => {
    const clerk = await startSession(db, { userId: clerkId, companyId });
    state.ctx = ctxFor(clerkId, clerk.id, 'accountant');
    try {
      const res = await post({ beforeDate: '2026-01-01' });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/Condense Data requires an owner or admin/);
      expect(state.calls).toEqual([]);

      const preview = await post({ beforeDate: '2026-01-01', dryRun: true });
      expect(preview.status).toBe(200);
      expect(state.calls).toEqual([{ beforeDate: new Date('2026-01-01T00:00:00.000Z'), dryRun: true }]);
    } finally {
      await endSession(db, clerk.id);
    }
  });

  it('a second person connected refuses the execute (a dry run still runs) until the admin holds single-user mode', async () => {
    const admin = await startSession(db, { userId: adminId, companyId });
    const clerk = await startSession(db, { userId: clerkId, companyId });
    const adminCtx = ctxFor(adminId, admin.id, 'owner');
    state.ctx = adminCtx;
    try {
      const res = await post({ beforeDate: '2026-01-01' });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/Condense Data needs single-user mode .*Carl Clerk/);
      expect(state.calls).toEqual([]);

      expect((await post({ beforeDate: '2026-01-01', dryRun: true })).status).toBe(200);
      expect(state.calls.map((c) => c.dryRun)).toEqual([true]);

      // The clerk signs out; the admin alone may condense.
      await endSession(db, clerk.id);
      expect((await post({ beforeDate: '2026-01-01' })).status).toBe(200);
      expect(state.calls.map((c) => c.dryRun)).toEqual([true, false]);
      expect(state.calls[1].beforeDate.toISOString()).toBe('2026-01-01T00:00:00.000Z');

      // Single-user mode held by the admin: a clerk who signs in later does not block it.
      await enterSingleUserMode(adminCtx);
      const late = await startSession(db, { userId: clerkId, companyId }).catch(() => null);
      expect((await post({ beforeDate: '2026-01-01' })).status).toBe(200);
      if (late) await endSession(db, late.id);
      await exitSingleUserMode(adminCtx);
    } finally {
      await endSession(db, admin.id);
      await endSession(db, clerk.id).catch(() => undefined);
    }
  });
});
