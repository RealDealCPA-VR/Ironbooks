/**
 * Gap audit F46-05: "Forgot the file password?" (POST /api/unlock/admin) took only the 6-digit
 * authenticator code, while sign-in also takes one of the person's one-time recovery codes. An
 * Admin with two-step sign-in who lost the authenticator app and forgot the file password of a
 * file without passwords had no way in. A recovery code now works here too, once.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B048-unlock-recovery');
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b048-unlock-recovery-secret';
delete process.env.BKA_INTERNAL_TOKEN;
delete process.env.BKA_COMPANY_SEALED;

import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { hashPassword } from '@/lib/auth';
import { generateSecret } from '@/lib/totp';
import { createCompany } from './company';
import { getFileLockStatus, setFilePassword } from './fileLock';
import { issueRecoveryCodes, recoveryCodesLeft } from './recoveryCodes';
import { POST as adminPOST } from '@/app/api/unlock/admin/route';

let db: DB;
let ownerId = '';
let codes: string[] = [];

const adminUnlock = (body: unknown) =>
  adminPOST(
    new NextRequest('http://127.0.0.1/api/unlock/admin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

const freshLimiter = () => {
  (globalThis as unknown as { __bkaLoginLimiter?: unknown }).__bkaLoginLimiter = undefined;
};

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [owner] = await db
    .insert(users)
    .values({ email: 'owner', name: 'Owner', passwordHash: await hashPassword('ownerPass123'), totpEnabled: true, totpSecret: generateSecret() })
    .returning();
  ownerId = owner.id;
  await createCompany(db, { name: 'Lost Phone Co', ownerId: owner.id });
  codes = await issueRecoveryCodes(db, owner.id);
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('Admin unlock with a two-factor recovery code', () => {
  it('a recovery code removes the forgotten file password, and is used up', async () => {
    freshLimiter();
    await setFilePassword(db, 'forgotten-one');
    expect(await (await adminUnlock({ login: 'owner', password: 'ownerPass123' })).json()).toEqual({ requires2fa: true });

    const res = await adminUnlock({ login: 'owner', password: 'ownerPass123', totp: codes[0] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
    expect((await getFileLockStatus(db)).enabled).toBe(false);
    expect(await recoveryCodesLeft(db, ownerId)).toBe(codes.length - 1);
  });

  it('the same recovery code does not work twice', async () => {
    freshLimiter();
    await setFilePassword(db, 'another-one');
    const res = await adminUnlock({ login: 'owner', password: 'ownerPass123', totp: codes[0] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: 'Invalid authentication code.', code: 'FORBIDDEN' });
    expect((await getFileLockStatus(db)).enabled).toBe(true);
  });

  it('typed in lower case without the dash, another code works as it does at sign-in', async () => {
    freshLimiter();
    const typed = codes[1].replace('-', '').toLowerCase();
    const res = await adminUnlock({ login: 'owner', password: 'ownerPass123', totp: typed });
    expect(res.status).toBe(200);
    expect((await getFileLockStatus(db)).enabled).toBe(false);
  });

  it('a made-up recovery code is refused with the usual message', async () => {
    freshLimiter();
    await setFilePassword(db, 'third-one');
    const res = await adminUnlock({ login: 'owner', password: 'ownerPass123', totp: 'ABCDE-12345' });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Invalid authentication code.');
    expect((await getFileLockStatus(db)).enabled).toBe(true);
    expect(await recoveryCodesLeft(db, ownerId)).toBe(codes.length - 2);
  });
});
