/**
 * "Into the Open Company" from File > Open or Restore Company, through the real route handlers: the
 * desktop shell names the chosen backup with a ticket (electron/localFileTicket.js) instead of
 * handing the page its bytes, and the Back Up and Restore page sends that ticket for the preview and
 * the restore. The server reads the backup from disk (lib/net/localFile.ts), so a backup larger than
 * one request may carry (256 MB) is no longer cut off. Session mocked as in
 * security1.backupRoutes.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Map<string, string>(),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (h.cookies.has(n) ? { name: n, value: h.cookies.get(n)! } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
  headers: async () => new Headers([...h.headers.entries()]),
}));

const ROOT = path.resolve(process.cwd(), '.bookkeeper-data', `test-gf-B002-backup-local-${process.pid}`);
const TEST_DIR = path.join(ROOT, 'company');
const BACKUP_DIR = path.join(ROOT, 'backups');
const CHOSEN = path.join(ROOT, 'usb drive', 'Bakery backup.bka');
const SECRET = 'gf-b002-backup-ticket-key';
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_BACKUP_DIR = BACKUP_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b002-backup-local-secret';
process.env.BKA_FILE_TICKET_SECRET = SECRET;

import { getDb, closeDb } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { createSessionToken, hashPassword, SESSION_COOKIE } from '@/lib/auth';
import { COMPANY_COOKIE } from '@/lib/context';
import { ROUTE_METHOD_HEADER, ROUTE_PATH_HEADER } from '@/lib/permissions/routes';
import { LOCAL_FILE_HEADER } from '@/lib/net/requestBody';
import { createCompany } from './company';
import { runVersionedBackup, stopBackupScheduler } from './backupSchedule';
import { POST as previewPOST } from '@/app/api/backups/preview/route';
import { POST as restorePOST } from '@/app/api/backup/route';

const ticketLib = createRequire(import.meta.url)('../../electron/localFileTicket.js') as {
  makeTicket: (secret: string, filePath: string) => string;
};

let companyId: string;
let ownerId: string;

function as(routePath: string) {
  h.headers.clear();
  h.headers.set(ROUTE_PATH_HEADER, routePath);
  h.headers.set(ROUTE_METHOD_HEADER, 'POST');
  h.cookies.clear();
  h.cookies.set(SESSION_COOKIE, createSessionToken(ownerId));
  h.cookies.set(COMPANY_COOKIE, companyId);
}
const withTicket = (url: string, ticket: string) =>
  new NextRequest(`http://127.0.0.1${url}`, { method: 'POST', headers: { [LOCAL_FILE_HEADER]: ticket } });

describe('a backup chosen in the File menu, restored into the open company file', () => {
  beforeAll(async () => {
    stopBackupScheduler();
    fs.rmSync(ROOT, { recursive: true, force: true });
    const db = await getDb(TEST_DIR);
    const [owner] = await db
      .insert(users)
      .values({ email: 'owner@gf-b002-local.local', name: 'Ola Owner', passwordHash: await hashPassword('ownerpass123') })
      .returning();
    ownerId = owner.id;
    companyId = (await createCompany(db, { name: 'Local Bakery', ownerId })).id;
    const made = await runVersionedBackup('manual', { dataDir: TEST_DIR, force: true });
    if (made.status !== 'created' || !made.record.path) throw new Error('no backup was made');
    fs.mkdirSync(path.dirname(CHOSEN), { recursive: true });
    fs.copyFileSync(made.record.path, CHOSEN);
  }, 180_000);

  afterAll(async () => {
    stopBackupScheduler();
    await closeDb(TEST_DIR).catch(() => undefined);
    delete process.env.BKA_FILE_TICKET_SECRET;
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('previews and restores it from disk by the ticket, with no bytes in the request', async () => {
    const ticket = ticketLib.makeTicket(SECRET, CHOSEN);
    as('/api/backups/preview');
    const preview = await previewPOST(withTicket('/api/backups/preview', ticket));
    const shown = await preview.json();
    expect(preview.status, JSON.stringify(shown)).toBe(200);
    expect(JSON.stringify(shown)).toContain('Local Bakery');

    as('/api/backup');
    const restored = await restorePOST(withTicket('/api/backup', ticket));
    expect(restored.status, JSON.stringify(await restored.clone().json())).toBe(200);
  }, 180_000);

  it('a ticket the shell did not sign is refused, and nothing is restored', async () => {
    as('/api/backup');
    const forged = await restorePOST(withTicket('/api/backup', ticketLib.makeTicket('not-this-launch', CHOSEN)));
    expect(forged.status).toBe(400);
    expect((await forged.json()).error).toMatch(/Choose it again/);
  }, 60_000);
});
