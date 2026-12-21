/**
 * Gap fix B061 (F45-02): a file key change asked for when a secret stops opening the file (a
 * password reset here) used to be held in this server's memory only. If the app stopped before the
 * next save, the reopened working copy (which holds the new password) was saved with the OLD key,
 * so an older copy of the file and the replaced password still opened everything saved afterwards.
 * The request is now noted in the working copy's protection marker too, and the first save after
 * the reopen makes the change.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';

vi.mock('next/headers', () => {
  const g = globalThis as typeof globalThis & { __fpJar?: { cookies: Map<string, string>; headers: Map<string, string> } };
  const j = (g.__fpJar ??= { cookies: new Map(), headers: new Map() });
  return {
    cookies: async () => ({ get: (n: string) => (j.cookies.has(n) ? { name: n, value: j.cookies.get(n)! } : undefined) }),
    headers: async () => new Headers([...j.headers.entries()]),
  };
});

process.env.BKA_TEST_FAST_KDF = '1';
delete process.env.BKA_AUTH_SECRET;
process.env.BKA_OFFLINE = '1';

import { getDb, resolveDataDir, type DB } from '@/lib/db';
import { userSessions } from '@/lib/db/schema';
import { fullAccess } from '@/lib/permissions/model';
import { POST as signupPOST } from '@/app/api/auth/signup/route';
import { POST as loginPOST } from '@/app/api/auth/login/route';
import { saveCompanyFile } from './companyFileSave';
import { addUser, resetUserPassword } from './users';
import { PROTECTED_MARKER, fileKeyFor, fileKeyRotationPending, requestFileKeyRotation } from './fileProtection';
import { apiRequest, fileCrypto, fileOpensWith, format, keepCookies, newCompanyFile, openOn, quit, resetLimiters } from './fileProtection.fixture';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-fp-gfB061-'));
const SHARE = path.join(ROOT, 'share');
const FILE = path.join(SHARE, 'Brass Lantern.ironbooks');
const PC = path.join(ROOT, 'pc');
const PW = 'Lantern-Pass-01';
let db: DB;
let companyId = '';
let admin = '';
let sessionId = '';

const ctx = () => ({ db, companyId, userId: admin, sessionId, role: 'owner' as const, access: fullAccess() });
const marker = () => JSON.parse(fs.readFileSync(path.join(resolveDataDir(), PROTECTED_MARKER), 'utf8'));

beforeAll(async () => {
  await newCompanyFile(FILE, 'Brass Lantern');
  await openOn(FILE, PC, 'launch-gfB061-1');
  const res = await signupPOST(
    apiRequest('POST', '/api/auth/signup', { name: 'Lena Admin', email: 'lena', password: PW, companyName: 'Brass Lantern', challengeQuestion: 'Name of your first pet', challengeAnswer: 'Pip' }),
  );
  expect(res.status).toBe(201);
  keepCookies(res);
  const body = await res.json();
  companyId = body.companyId;
  admin = body.id;
  db = await getDb();
  [{ id: sessionId }] = await db.select({ id: userSessions.id }).from(userSessions).where(eq(userSessions.userId, admin));
  expect((await saveCompanyFile({ force: true })).encrypted).toBe(true);
}, 180_000);

afterAll(async () => {
  await quit();
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe('a file key change asked for just before the app stops is made after the reopen', () => {
  it('a password reset, then a crash before the save: the first save after the reopen changes the key', async () => {
    const bob = (await addUser(ctx(), { name: 'Bob Clerk', login: 'bob', password: 'Bob-Pass-0001', roleKeys: ['ar_clerk'] })).userId;
    await saveCompanyFile({ force: true });
    expect(await fileOpensWith(FILE, 'password', 'Bob-Pass-0001', 'bob')).toBe(true);
    // Bob keeps a copy of the file as it is today.
    const oldCopy = path.join(ROOT, 'usb', 'Brass Lantern (old copy).ironbooks');
    fs.mkdirSync(path.dirname(oldCopy), { recursive: true });
    fs.copyFileSync(FILE, oldCopy);
    const oldKey = fileKeyFor()!;

    resetLimiters();
    await resetUserPassword(ctx(), bob, 'Bob-Pass-0002');
    expect(fileKeyRotationPending()).toBe(true);
    // Noted beside the working copy, with the key it is still sealed with (never the key itself).
    expect(marker()).toEqual({ keyCheck: fileCrypto.keyCheckOf(oldKey), rotate: true });

    // The app stops before any save: everything held in memory is gone.
    await quit();
    expect(fileKeyFor()).toBeNull();

    // Opened again on the same computer: the working copy (with Bob's new password) is reused.
    const opened = await openOn(FILE, PC, 'launch-gfB061-2');
    expect(opened.sealed).toBe('key');
    resetLimiters();
    const signIn = await loginPOST(apiRequest('POST', '/api/auth/login', { email: 'lena', password: PW }));
    expect(signIn.status).toBe(200);
    keepCookies(signIn);
    db = await getDb();
    // The sign-in kept the request (same key), and the next save makes the change.
    expect(fileKeyRotationPending()).toBe(true);
    await saveCompanyFile({ force: true });
    expect(fileKeyRotationPending()).toBe(false);
    const newKey = fileKeyFor()!;
    expect(newKey.equals(oldKey)).toBe(false);
    expect(format.readCompanyManifest(FILE).encryption.keyCheck).toBe(fileCrypto.keyCheckOf(newKey));
    expect(marker()).toEqual({ keyCheck: fileCrypto.keyCheckOf(newKey) });

    // Everyone still allowed in opens the file; the old password does not.
    expect(await fileOpensWith(FILE, 'password', PW, 'lena')).toBe(true);
    expect(await fileOpensWith(FILE, 'password', 'Bob-Pass-0002', 'bob')).toBe(true);
    expect(await fileOpensWith(FILE, 'password', 'Bob-Pass-0001', 'bob')).toBe(false);
    // The old copy still gives Bob's OLD password the OLD key — which opens nothing saved since.
    const bobsOldKey = await fileCrypto.unlockWith(format.readCompanyManifest(oldCopy).encryption, { kind: 'password', login: 'bob', secret: 'Bob-Pass-0001' });
    expect(bobsOldKey?.equals(oldKey)).toBe(true);
    const out = path.join(ROOT, 'bob-tries');
    await expect(format.extractCompanyFile(FILE, out, { fileKey: bobsOldKey })).rejects.toMatchObject({ code: 'TAMPERED' });
  }, 180_000);

  it('a folder without passwords gets no marker from a key change request', () => {
    const plain = fs.mkdtempSync(path.join(ROOT, 'plain-'));
    requestFileKeyRotation(plain);
    expect(fs.readdirSync(plain)).toEqual([]);
  });
});
