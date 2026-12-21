/**
 * Gap audit B029 (F46-04): "Forgot the file password?" on the unlock screen was offered to a
 * teammate connected over the network, though both ways of removing it (the recovery key and an
 * Admin's own sign-in, /api/unlock/admin) refuse anyone but the computer that has the file open.
 * /api/unlock now tells such a caller `recovery: 'host'`, and the screen says to ask there.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest, type NextResponse } from 'next/server';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B029-unlock');
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b029-unlock-secret';
delete process.env.BKA_INTERNAL_TOKEN;
delete process.env.BKA_COMPANY_SEALED;

import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { hashPassword } from '@/lib/auth';
import { REMOTE_ADDR_HEADER } from '@/lib/net/requestInfo';
import { createCompany } from './company';
import { getFileLockStatus, setFilePassword } from './fileLock';
import { POST as unlockPOST } from '@/app/api/unlock/route';
import { POST as adminPOST } from '@/app/api/unlock/admin/route';

let db: DB;

function post(handler: (req: NextRequest) => Promise<NextResponse>, url: string, body: unknown, headers: Record<string, string> = {}) {
  return handler(
    new NextRequest(`http://127.0.0.1${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}
const teammate = { [REMOTE_ADDR_HEADER]: '100.64.0.12' };

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [owner] = await db
    .insert(users)
    .values({ email: 'owner', name: 'Owner', passwordHash: await hashPassword('ownerPass123') })
    .returning();
  await createCompany(db, { name: 'Hosted Co', ownerId: owner.id });
  await setFilePassword(db, 'forgotten-one');
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes it */
  }
});

describe('"Forgot the file password?" for a teammate over the network (gap audit B029, F46-04)', () => {
  it('the unlock screen is told to send a teammate to the computer that has the file open', async () => {
    const res = await post(unlockPOST, '/api/unlock', {}, teammate);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ enabled: true, recovery: 'host' });
    // A wrong password from there gets the same answer.
    const wrong = await post(unlockPOST, '/api/unlock', { password: 'nope' }, teammate);
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ recovery: 'host' });
  });

  it('which is right: the Admin sign-in that removes it refuses a teammate', async () => {
    const res = await post(adminPOST, '/api/unlock/admin', { login: 'owner', password: 'ownerPass123' }, teammate);
    expect(res.status).toBe(403);
    expect((await getFileLockStatus(db)).enabled).toBe(true);
  });

  it('on the computer that has the file open, an Admin is still offered the way to remove it', async () => {
    const res = await post(unlockPOST, '/api/unlock', {});
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ enabled: true, recovery: 'admin' });
  });
});
