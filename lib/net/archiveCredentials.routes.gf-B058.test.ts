/**
 * Gap audit F59-05: wrong passwords on a protected backup, a backup history version and an
 * Accountant's Copy transfer file are rate-limited like sign-in (lib/net/archiveCredentials.ts),
 * but no test went past one wrong attempt. This runs the three routes, as a request makes them:
 *
 *   POST /api/backups/preview        a backup protected with another company file's passwords
 *   POST /api/backups/restore        the same backup as a version from the backup history
 *   POST /api/accountant-copy/open   a transfer file protected with a password
 *
 * Five wrong tries from one address end in rateLimited (even the right password is then refused),
 * a right one in between clears the count, and the lock stays with that address.
 *
 * The password checks are the real ones (sealedArchives.unsealArchive through
 * backup.openBackupBuffer; portableFile.unlockPortableBuffer). Only what follows a backup's
 * unlock is stubbed: reading its books in a temporary folder (preview) and swapping them in
 * (restore), which backupPreview / backup tests cover. Who may call is stubbed too (an Admin of
 * the file, single-user mode): those gates have their own tests.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { NextRequest } from 'next/server';

process.env.BKA_TEST_FAST_KDF = '1';

const { state } = vi.hoisted(() => ({ state: { backup: Buffer.alloc(0), emptyDir: '', previewed: 0, restored: 0 } }));

vi.mock('@/lib/context', () => ({
  getServerContext: vi.fn(async () => ({ db: null, companyId: 'co-gf-b058', userId: 'u-gf-b058', role: 'owner' })),
}));
vi.mock('@/lib/services/access', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireFileAdmin: vi.fn(async () => undefined),
}));
vi.mock('@/lib/services/sessions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  assertExclusiveAccess: vi.fn(async () => undefined),
}));
vi.mock('@/lib/services/backupSchedule', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readBackupVersion: vi.fn(() => state.backup),
}));
vi.mock('@/lib/services/backup', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/services/backup')>();
  return {
    ...real,
    // The real unlock (the first thing restoreBackup does), then a stand-in for the swap.
    restoreBackup: vi.fn(async (buffer: Buffer, _target: unknown, opts: { credentials?: never } = {}) => {
      await real.openBackupBuffer(buffer, { credentials: opts.credentials, dataDir: state.emptyDir });
      state.restored += 1;
      return { restored: true };
    }),
  };
});
vi.mock('@/lib/services/backupPreview', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const { openBackupBuffer } = await vi.importActual<typeof import('@/lib/services/backup')>('@/lib/services/backup');
  return {
    ...real,
    // The real unlock (the first thing previewBackup does), then a stand-in for the summary.
    previewBackup: vi.fn(async (buffer: Buffer, opts: { credentials?: never } = {}) => {
      await openBackupBuffer(buffer, { credentials: opts.credentials, dataDir: state.emptyDir });
      state.previewed += 1;
      return { companies: [] };
    }),
  };
});

import { POST as previewPOST } from '@/app/api/backups/preview/route';
import { POST as restorePOST } from '@/app/api/backups/restore/route';
import { POST as openCopyPOST } from '@/app/api/accountant-copy/open/route';
import { LAUNCH_PASS_ENV } from './launchPass';
import { PROXY_SECRET_ENV } from './loopbackHost';
import { LOGIN_HEADER, PASSWORD_HEADER, RECOVERY_KEY_HEADER } from './archiveCredentials';
import { PORTABLE_CHECKSUMS_ENTRY, PORTABLE_MANIFEST_ENTRY } from '@/lib/services/portableFile';
import { TRANSFER_ENTRY } from '@/lib/services/accountantCopy/format';

const require = createRequire(import.meta.url);
const format = require('../../electron/companyFileFormat.js');
const fileCrypto = require('../../electron/fileCrypto.js');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-gf-b058-archive-limit-'));
const pw = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const TEAMMATE = '100.64.0.58';
let recoveryKey = '';
let transfer = Buffer.alloc(0);

type Hdrs = Record<string, string>;
const otto = (password: string): Hdrs => ({ [LOGIN_HEADER]: 'otto', [PASSWORD_HEADER]: pw(password) });
const fromTeammate = (h: Hdrs): Hdrs => ({ ...h, 'x-bka-remote-addr': TEAMMATE });

function request(url: string, body: Uint8Array | string, headers: Hdrs): NextRequest {
  const h: Hdrs = { host: '127.0.0.1', ...headers };
  if (typeof body === 'string') h['content-type'] = 'application/json';
  return new NextRequest(`http://127.0.0.1${url}`, { method: 'POST', headers: h, body: body as BodyInit });
}
const preview = (h: Hdrs) => previewPOST(request('/api/backups/preview', new Uint8Array(state.backup), h));
const restore = (h: Hdrs) => restorePOST(request('/api/backups/restore', JSON.stringify({ id: 'gf-b058-version' }), h));
const openCopy = (h: Hdrs) => openCopyPOST(request('/api/accountant-copy/open?inspect=1', new Uint8Array(transfer), h));

async function answer(res: Response): Promise<{ status: number; details: Record<string, unknown> }> {
  const body = (await res.json()) as { details?: Record<string, unknown> };
  return { status: res.status, details: body.details ?? {} };
}

/** A wrong try: refused for the password itself, not (yet) for too many tries. */
async function expectWrong(res: Promise<Response>, flag: 'wrongCredentials' | 'wrongPassword') {
  const a = await answer(await res);
  expect(a.status).toBe(403);
  expect(a.details[flag]).toBe(true);
  expect(a.details.rateLimited).toBeUndefined();
}

async function expectLocked(res: Promise<Response>) {
  const a = await answer(await res);
  expect(a.status).toBe(403);
  expect(a.details.rateLimited).toBe(true);
  expect(a.details.retryAfterMs).toBeGreaterThan(0);
}

function resetLimiters(): void {
  (globalThis as unknown as { __bkaLoginLimiter?: unknown }).__bkaLoginLimiter = undefined;
}

/** A minimal Accountant's Copy transfer file: the two manifests and their checksums. */
function transferZip(): Buffer {
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  const portable = Buffer.from(
    JSON.stringify({ app: 'bookkeeper-ai', kind: 'portable', formatVersion: 1, appVersion: '0.0.0-test', tables: {}, files: {}, rowCounts: { journal_entries: 0, users: 1 } }),
  );
  const copy = Buffer.from(
    JSON.stringify({ app: 'ironbooks', kind: 'accountant-copy', formatVersion: 3, copyId: 'copy-gf-b058', companyId: 'co-gf-b058', companyName: 'Juniper Lane', dividingDate: '2026-06-30', createdAt: '2026-12-20T00:00:00.000Z', createdBy: null }),
  );
  const zip = new AdmZip();
  zip.addFile(PORTABLE_MANIFEST_ENTRY, portable);
  zip.addFile(TRANSFER_ENTRY, copy);
  zip.addFile(PORTABLE_CHECKSUMS_ENTRY, Buffer.from(`${sha(portable)}  ${PORTABLE_MANIFEST_ENTRY}\n${sha(copy)}  ${TRANSFER_ENTRY}\n`));
  return zip.toBuffer();
}

beforeAll(async () => {
  // The app's own window on this computer ('local'), or a teammate through the multi-user proxy.
  delete process.env[LAUNCH_PASS_ENV];
  delete process.env[PROXY_SECRET_ENV];
  state.emptyDir = path.join(ROOT, 'this-file');
  fs.mkdirSync(state.emptyDir, { recursive: true });

  // A backup of another protected company file: opens with otto's password or its recovery key.
  const otherKey = fileCrypto.generateFileKey();
  const lookupSalt = fileCrypto.newLookupSalt();
  recoveryKey = fileCrypto.generateRecoveryKey();
  const slots = [
    await fileCrypto.makeSlot({ kind: 'password', secret: 'Otto-Pass-77', fileKey: otherKey, tag: fileCrypto.lookupTag(lookupSalt, 'otto') }),
    await fileCrypto.makeSlot({ kind: 'recovery', secret: fileCrypto.normalizeRecoveryKey(recoveryKey), fileKey: otherKey }),
  ];
  state.backup = format.buildBackupArchive({
    backupManifest: { app: 'bookkeeper-ai', formatVersion: 2, kind: 'full', companyName: 'Other Co', createdAt: new Date().toISOString() },
    entries: [{ name: 'PG_VERSION', data: Buffer.from('17\n') }],
    protection: { fileKey: otherKey, keyCheck: fileCrypto.keyCheckOf(otherKey), lookupSalt, slots },
  });
  transfer = await fileCrypto.sealWithPassword(transferZip(), 'Transfer-Pw-2026', { kind: 'transfer' });
}, 60_000);

beforeEach(() => {
  resetLimiters();
  state.previewed = 0;
  state.restored = 0;
});

afterAll(() => {
  resetLimiters();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('wrong passwords on protected backups and transfer files are limited like sign-in', () => {
  it('POST /api/backups/preview: five wrong tries lock it, a right one in between clears the count', async () => {
    for (let i = 0; i < 4; i++) await expectWrong(preview(otto('Wrong-Pass-0')), 'wrongCredentials');
    expect((await preview(otto('Otto-Pass-77'))).status).toBe(200);
    expect(state.previewed).toBe(1);
    // Cleared: five more wrong tries are each only wrong. Without the clear the first of them (the
    // fifth wrong in all) would have locked it, and the second would answer rateLimited.
    for (let i = 0; i < 5; i++) await expectWrong(preview(otto('Wrong-Pass-1')), 'wrongCredentials');
    // Five in a row: locked, and the right password is refused too, without opening the backup.
    await expectLocked(preview(otto('Otto-Pass-77')));
    expect(state.previewed).toBe(1);
    // The lock is this address's: a teammate with the right password still gets in.
    expect((await preview(fromTeammate(otto('Otto-Pass-77')))).status).toBe(200);
    expect(state.previewed).toBe(2);
  });

  it('POST /api/backups/restore: the same, for a version from the backup history', async () => {
    for (let i = 0; i < 4; i++) await expectWrong(restore(otto('Wrong-Pass-0')), 'wrongCredentials');
    expect((await restore(otto('Otto-Pass-77'))).status).toBe(200);
    expect(state.restored).toBe(1);
    for (let i = 0; i < 5; i++) await expectWrong(restore(otto('Wrong-Pass-1')), 'wrongCredentials');
    await expectLocked(restore(otto('Otto-Pass-77')));
    expect(state.restored).toBe(1);
  });

  it('a wrong recovery key counts as well, and a teammate is locked out of it on their own', async () => {
    const wrongKey = { [RECOVERY_KEY_HEADER]: fileCrypto.generateRecoveryKey() as string };
    for (let i = 0; i < 5; i++) await expectWrong(restore(fromTeammate(wrongKey)), 'wrongCredentials');
    await expectLocked(restore(fromTeammate({ [RECOVERY_KEY_HEADER]: recoveryKey })));
    expect(state.restored).toBe(0);
    // The person at this computer is not locked out by the teammate's tries.
    expect((await restore({ [RECOVERY_KEY_HEADER]: recoveryKey })).status).toBe(200);
    expect(state.restored).toBe(1);
  });

  it("POST /api/accountant-copy/open: five wrong passwords lock it, a right one in between clears the count", async () => {
    for (let i = 0; i < 4; i++) await expectWrong(openCopy({ [PASSWORD_HEADER]: pw('Wrong-Pass-0') }), 'wrongPassword');
    const ok = await openCopy({ [PASSWORD_HEADER]: pw('Transfer-Pw-2026') });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { companyName: string }).companyName).toBe('Juniper Lane');
    for (let i = 0; i < 5; i++) await expectWrong(openCopy({ [PASSWORD_HEADER]: pw('Wrong-Pass-1') }), 'wrongPassword');
    await expectLocked(openCopy({ [PASSWORD_HEADER]: pw('Transfer-Pw-2026') }));
    // Another address is counted on its own.
    expect((await openCopy(fromTeammate({ [PASSWORD_HEADER]: pw('Transfer-Pw-2026') }))).status).toBe(200);
  });
});
