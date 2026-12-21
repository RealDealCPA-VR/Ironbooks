/**
 * Gap fix B215 (F34-10): GET /api/sessions ("Who is logged in") now answers from the service
 * function whoIsLoggedIn, which replaced listSessionsForAdmin (a helper nothing called: the route
 * did the admin filter inline). The route must still show an owner/admin every session of the
 * company's members, and anyone else only their own session plus the head count.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, type DB } from '@/lib/db';
import { companies, userCompanies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { endSession, startSession } from './sessions';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { GET } from '@/app/api/sessions/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B215-sessions');
let db: DB;
let companyId: string;
let adminId: string;
let clerkId: string;
let outsiderId: string;

interface SessionsBody {
  isAdmin: boolean;
  currentSessionId: string | null;
  sessions: Array<{ id: string; userEmail: string; isCurrent: boolean }>;
  connectedCount: number;
}

async function get(as: ServiceContext): Promise<SessionsBody> {
  ctx = as;
  const res = await GET();
  expect(res.status).toBe(200);
  return (await res.json()) as SessionsBody;
}

describe('GET /api/sessions (whoIsLoggedIn)', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);
    const [admin] = await db.insert(users).values({ email: 'admin@b215.local', name: 'Ada Admin', passwordHash: 'x' }).returning();
    const [clerk] = await db.insert(users).values({ email: 'clerk@b215.local', name: 'Carl Clerk', passwordHash: 'x' }).returning();
    const [outsider] = await db.insert(users).values({ email: 'other@b215.local', name: 'Olga Other', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'B215 Co', ownerId: admin.id }).returning();
    const [other] = await db.insert(companies).values({ name: 'B215 Other', ownerId: outsider.id }).returning();
    await db.insert(userCompanies).values([
      { userId: admin.id, companyId: company.id, role: 'owner' },
      { userId: clerk.id, companyId: company.id, role: 'accountant' },
      { userId: outsider.id, companyId: other.id, role: 'owner' },
    ]);
    companyId = company.id;
    adminId = admin.id;
    clerkId = clerk.id;
    outsiderId = outsider.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("shows an admin everyone in the company, anyone else only their own session", async () => {
    const a = await startSession(db, { userId: adminId, companyId });
    const c = await startSession(db, { userId: clerkId, companyId, remoteAddr: '100.70.9.9', viaHost: true });
    const o = await startSession(db, { userId: outsiderId });

    const admin = await get({ db, companyId, userId: adminId, role: 'owner', sessionId: a.id });
    expect(admin.isAdmin).toBe(true);
    expect(admin.sessions.map((s) => s.id).sort()).toEqual([a.id, c.id].sort());
    expect(admin.sessions.find((s) => s.id === a.id)?.isCurrent).toBe(true);
    expect(admin.connectedCount).toBe(2); // the other company's user is not counted
    expect(admin.sessions.map((s) => s.userEmail)).not.toContain('other@b215.local');

    const clerk = await get({ db, companyId, userId: clerkId, role: 'accountant', sessionId: c.id });
    expect(clerk.isAdmin).toBe(false);
    expect(clerk.currentSessionId).toBe(c.id);
    expect(clerk.sessions.map((s) => s.id)).toEqual([c.id]);
    expect(clerk.connectedCount).toBe(2);

    for (const s of [a, c, o]) await endSession(db, s.id);
    expect((await get({ db, companyId, userId: clerkId, role: 'accountant', sessionId: c.id })).connectedCount).toBe(0);
  });
});
