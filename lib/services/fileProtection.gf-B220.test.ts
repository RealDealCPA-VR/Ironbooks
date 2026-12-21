/**
 * Gap fix B220 (F45-02, the part B061 left): a file key change asked for on this computer (a
 * password reset, a user deactivated, a challenge answer changed) is noted in the working copy's
 * marker, so a crash before the save no longer loses it. But when ANOTHER computer saved the file
 * before this one reopened it (the conflict question), the sign-in kept this working copy's unsaved
 * changes as an "(unsaved changes)" company file sealed with the company file's own key and slots:
 * the replaced password, the deactivated user and the old challenge answer still opened that copy
 * (their slots are in the file the other computer saved, and the copy shared its key).
 *
 * Now that copy gets a key of its own, wrapped only for the slots the working copy's own books say
 * still open it — also when the other computer changed the key meanwhile.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import nodeCrypto from 'node:crypto';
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
// Three computers, each with its own device secret (challenge slots then go into a challenge set).
const PC_A = nodeCrypto.randomBytes(32).toString('hex');
const PC_B = nodeCrypto.randomBytes(32).toString('hex');
const PC_C = nodeCrypto.randomBytes(32).toString('hex');
process.env.BKA_DEVICE_VAULT = PC_A;

import { getDb, type DB } from '@/lib/db';
import { customers, userSessions } from '@/lib/db/schema';
import { fullAccess } from '@/lib/permissions/model';
import { deviceKeyId } from '@/lib/ai/keyVault';
import { normalizeChallengeAnswer } from '@/lib/challengeQuestions';
import { POST as signupPOST } from '@/app/api/auth/signup/route';
import { POST as loginPOST } from '@/app/api/auth/login/route';
import { POST as challengePOST } from '@/app/api/auth/challenge/route';
import { closeCompanyFile, saveCompanyFile } from './companyFileSave';
import { createCustomer } from './customers';
import { addUser, resetUserPassword, updateUser } from './users';
import { changeFileKey, fileKeyFor, fileKeyRotationPending } from './fileProtection';
import { apiRequest, fileCrypto, fileOpensWith, format, keepCookies, newCompanyFile, openOn, quit, resetLimiters, sessionMod } from './fileProtection.fixture';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-fp-gfB220-'));
const FILE = path.join(ROOT, 'share', 'Copper Kettle.ironbooks');
const PW = 'Kettle-Pass-0001';
const QUESTION = 'Name of your first pet';
const ANSWER = 'pip the gray cat';
const NEW_QUESTION = 'Street you grew up on';
const NEW_ANSWER = 'Larkspur Crescent West';
let db: DB;
let companyId = '';
let admin = '';
let sessionId = '';
let recoveryKey = '';
let bob = '';
let carl = '';
let launches = 0;

const ctx = () => ({ db, companyId, userId: admin, sessionId, role: 'owner' as const, access: fullAccess() });

/** A launch of the app on computer `pc` (its user data is kept between launches), with its device secret. */
function launch(pc: string, device: string, file = FILE) {
  process.env.BKA_DEVICE_VAULT = device;
  resetLimiters();
  return openOn(file, path.join(ROOT, pc), `launch-gfB220-${++launches}`);
}

async function signIn(login: string, password: string) {
  resetLimiters();
  const res = await loginPOST(apiRequest('POST', '/api/auth/login', { email: login, password }));
  keepCookies(res);
  return { status: res.status, body: (await res.json()) as { conflictCopy?: string } };
}

/** The app stops on this computer with work the company file does not have yet. */
async function crashWithUnsavedWork() {
  sessionMod.writeState(path.dirname(process.env.BKA_COMPANY_STATE!), { unsavedSince: new Date().toISOString(), closedCleanly: false });
  await quit();
}

async function addCustomer(name: string) {
  await createCustomer({ db, companyId, userId: admin }, { displayName: name } as Parameters<typeof createCustomer>[1]);
}

async function customerNames(): Promise<string[]> {
  return (await (await getDb()).select({ n: customers.displayName }).from(customers)).map((r) => r.n);
}

const keyCheckOf = (file: string): string => format.readCompanyManifest(file).encryption.keyCheck;

/** The company file's key, as anyone who knows `password` gets it from the file's own slots. */
async function fileKeyWith(login: string, password: string): Promise<Buffer | null> {
  return fileCrypto.unlockWith(format.readCompanyManifest(FILE).encryption, { kind: 'password', login, secret: password });
}

beforeAll(async () => {
  await newCompanyFile(FILE, 'Copper Kettle');
  await launch('pc-1', PC_A);
  const res = await signupPOST(
    apiRequest('POST', '/api/auth/signup', { name: 'Lena Admin', email: 'lena', password: PW, companyName: 'Copper Kettle', challengeQuestion: QUESTION, challengeAnswer: ANSWER }),
  );
  expect(res.status).toBe(201);
  keepCookies(res);
  const body = await res.json();
  companyId = body.companyId;
  admin = body.id;
  recoveryKey = body.recoveryKey;
  db = await getDb();
  [{ id: sessionId }] = await db.select({ id: userSessions.id }).from(userSessions).where(eq(userSessions.userId, admin));
  bob = (await addUser(ctx(), { name: 'Bob Clerk', login: 'bob', password: 'Bob-Pass-0001', roleKeys: ['ar_clerk'] })).userId;
  carl = (await addUser(ctx(), { name: 'Carl Clerk', login: 'carl', password: 'Carl-Pass-0001', roleKeys: ['ar_clerk'] })).userId;
  expect((await saveCompanyFile({ force: true })).encrypted).toBe(true);
}, 180_000);

afterAll(async () => {
  await quit();
  delete process.env.BKA_DEVICE_VAULT;
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best effort on Windows */
  }
});

describe('the "(unsaved changes)" copy of a working copy that was waiting for a file key change', () => {
  it('gets a key of its own: the replaced password, the deactivated user and the old answer do not open it', async () => {
    // On this computer: Bob's password is reset, Carl is deactivated, Lena changes her challenge
    // answer and a customer is added. The app stops before the save that changes the file key.
    resetLimiters();
    await resetUserPassword(ctx(), bob, 'Bob-Pass-0002');
    await updateUser(ctx(), carl, { isActive: false });
    const changed = await challengePOST(apiRequest('POST', '/api/auth/challenge', { currentPassword: PW, question: NEW_QUESTION, answer: NEW_ANSWER }));
    expect(changed.status).toBe(200);
    expect((await changed.json()).opensFile).toBe(true);
    await addCustomer('Unsaved on this computer');
    expect(fileKeyRotationPending()).toBe(true);
    await crashWithUnsavedWork();

    // Meanwhile another computer opens the file (it has Bob's old password, Carl active and Lena's
    // old answer), adds a customer and saves it.
    expect((await launch('pc-2', PC_B)).sealed).toBe('extract');
    expect((await signIn('lena', PW)).status).toBe(200);
    db = await getDb();
    await addCustomer('From the other computer');
    expect((await closeCompanyFile()).workingCopyRemoved).toBe(true);
    await quit();

    // This computer opens the file again: the conflict question, then the sign-in keeps the
    // unsaved work as a separate protected company file.
    const one = await launch('pc-1', PC_A);
    expect(one.plan).toBe('conflict');
    expect(one.sealed).toBe('conflict');
    const signedIn = await signIn('lena', PW);
    expect(signedIn.status).toBe(200);
    const copy = signedIn.body.conflictCopy!;
    expect(copy).toMatch(/unsaved changes/);
    expect(format.isSealedManifest(format.readCompanyManifest(copy))).toBe(true);
    expect(fs.readFileSync(copy).includes(Buffer.from('Unsaved on this computer'))).toBe(false);
    // The working copy is the other computer's save now, and nothing waits on it any more.
    expect(await customerNames()).toEqual(expect.arrayContaining(['From the other computer']));
    expect(fileKeyRotationPending()).toBe(false);

    // The copy has a key of its own (never the company file's).
    expect(keyCheckOf(copy)).not.toBe(keyCheckOf(FILE));
    expect(fileCrypto.keyCheckOf(fileKeyFor()!)).toBe(keyCheckOf(FILE));
    // Everyone the unsaved books still allow opens it; the replaced and removed secrets do not.
    expect(await fileOpensWith(copy, 'password', PW, 'lena')).toBe(true);
    expect(await fileOpensWith(copy, 'password', 'Bob-Pass-0002', 'bob')).toBe(true);
    expect(await fileOpensWith(copy, 'recovery', fileCrypto.normalizeRecoveryKey(recoveryKey))).toBe(true);
    expect(await fileOpensWith(copy, 'password', 'Bob-Pass-0001', 'bob')).toBe(false);
    expect(await fileOpensWith(copy, 'password', 'Carl-Pass-0001', 'carl')).toBe(false);
    // Not even through the company file: Bob's old password still opens THAT (the other computer
    // never had the reset), but the key it gives opens nothing in the copy.
    const viaFile = await fileKeyWith('bob', 'Bob-Pass-0001');
    expect(viaFile).toBeTruthy();
    await expect(format.extractCompanyFile(copy, path.join(ROOT, 'bob-tries'), { fileKey: viaFile })).rejects.toMatchObject({ code: 'TAMPERED' });

    // The challenge answers: in a challenge set (never in plain text), with the new answer only,
    // and the other computer's entry kept beside this one's.
    const enc = format.readCompanyManifest(copy).encryption;
    expect(enc.slots.some((s: { kind: string }) => s.kind === 'challenge')).toBe(false);
    const set = fileCrypto.challengeSetOf(enc);
    expect(set.devices.map((d: { id: string }) => d.id).sort()).toEqual([deviceKeyId(PC_A), deviceKeyId(PC_B)].sort());
    const readable = fileCrypto.openChallengeSet(set, { secret: PC_A, keyId: deviceKeyId(PC_A) });
    const answerOpens = async (answer: string) =>
      Boolean(await fileCrypto.unlockWith({ ...enc, slots: readable }, { kind: 'challenge', login: 'lena', secret: normalizeChallengeAnswer(answer) }));
    expect(await answerOpens(NEW_ANSWER)).toBe(true);
    expect(await answerOpens(ANSWER)).toBe(false);

    // The copy opens elsewhere with Bob's new password, and holds the unsaved work.
    await quit();
    expect((await launch('pc-3', PC_C, copy)).sealed).toBe('extract');
    expect((await signIn('bob', 'Bob-Pass-0002')).status).toBe(200);
    expect(await customerNames()).toEqual(expect.arrayContaining(['Unsaved on this computer']));
    await quit();
  }, 400_000);

  it('another computer changed the key too: the copy still gets its own, with the slots both files share', async () => {
    // A fourth computer opens the file, resets Bob's password and stops before saving.
    expect((await launch('pc-4', PC_A)).sealed).toBe('extract');
    expect((await signIn('lena', PW)).status).toBe(200);
    db = await getDb();
    resetLimiters();
    await resetUserPassword(ctx(), bob, 'Bob-Pass-0003');
    await addCustomer('Unsaved on the fourth computer');
    expect(fileKeyRotationPending()).toBe(true);
    await crashWithUnsavedWork();

    // The other computer changes the file key (Company > Security) and saves. (Its own working
    // folder: a closed company file is never reopened by the same server, which stops after it.)
    expect((await launch('pc-6', PC_B)).sealed).toBe('extract');
    expect((await signIn('lena', PW)).status).toBe(200);
    db = await getDb();
    const before = keyCheckOf(FILE);
    expect((await changeFileKey({ db, userId: admin }, { password: PW })).rotated).toBe(true);
    expect((await closeCompanyFile()).workingCopyRemoved).toBe(true);
    expect(keyCheckOf(FILE)).not.toBe(before);
    await quit();

    const four = await launch('pc-4', PC_A);
    expect(four.sealed).toBe('conflict');
    const signedIn = await signIn('lena', PW);
    expect(signedIn.status).toBe(200);
    const copy = signedIn.body.conflictCopy!;
    expect(copy).toMatch(/unsaved changes/);
    expect(keyCheckOf(copy)).not.toBe(keyCheckOf(FILE));
    // Carl's password and the recovery key are the same slots in both files (re-wrapped by the key
    // change there): they open the copy. Lena's slot was re-made there (Change the File Key re-makes
    // the Admin's own) for the same password both books hold: it opens the copy too.
    expect(await fileOpensWith(copy, 'password', 'Carl-Pass-0001', 'carl')).toBe(true);
    expect(await fileOpensWith(copy, 'recovery', fileCrypto.normalizeRecoveryKey(recoveryKey))).toBe(true);
    expect(await fileOpensWith(copy, 'password', PW, 'lena')).toBe(true);
    // Bob's password on the company file was replaced here: it does not open the copy. His new one
    // was made for the key before the other computer's change, which can't vouch for it: left out.
    expect(await fileOpensWith(copy, 'password', 'Bob-Pass-0001', 'bob')).toBe(false);
    expect(await fileOpensWith(copy, 'password', 'Bob-Pass-0003', 'bob')).toBe(false);
    const viaFile = await fileKeyWith('bob', 'Bob-Pass-0001');
    expect(viaFile).toBeTruthy();
    await expect(format.extractCompanyFile(copy, path.join(ROOT, 'bob-tries-2'), { fileKey: viaFile })).rejects.toMatchObject({ code: 'TAMPERED' });
    // The company file's books read for that are not left behind in plain text.
    expect(fs.readdirSync(four.workDir).filter((n) => n.includes('unsaved-read'))).toEqual([]);

    // It opens with Lena's password and holds the unsaved work.
    await quit();
    expect((await launch('pc-5', PC_C, copy)).sealed).toBe('extract');
    expect((await signIn('lena', PW)).status).toBe(200);
    expect(await customerNames()).toEqual(expect.arrayContaining(['Unsaved on the fourth computer']));
    await quit();
  }, 400_000);
});
