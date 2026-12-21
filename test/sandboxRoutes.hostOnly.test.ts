/**
 * "Try it on a copy" is done only at the computer that holds the company file. The switch to the
 * copy is finished by the host's desktop shell, which accepts it only from its own window
 * (electron/main.js sandbox:entered): started from another computer through multi-user hosting,
 * the server would move to the copy while the host's shell kept treating the real file as open,
 * with hosting and menus unchanged. Start, resume, keep and discard from a remote caller are
 * refused with the host-only answer; the same requests from the host's own window still work.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';

const ROOT = path.resolve(process.cwd(), '.bookkeeper-data', `test-gf-B002-sandbox-host-${process.pid}`);
const REAL = path.join(ROOT, 'Host Co.ironbooks');
const SANDBOXES = path.join(ROOT, 'sandboxes');
process.env.BKA_DATA_DIR = REAL;
process.env.BKA_SANDBOX_ROOT = SANDBOXES;

const session = vi.hoisted(() => ({ userId: null as string | null, headers: new Map<string, string>() }));
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return {
    ...actual,
    getSessionUserId: async () => session.userId,
    getSessionInfo: async () => (session.userId ? { userId: session.userId } : null),
  };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => new Headers([...session.headers.entries()]),
}));
function route(method: string, routePath: string) {
  session.headers.set('x-bka-route-path', routePath);
  session.headers.set('x-bka-route-method', method);
}

import { closeDb, getDb, resolveDataDir } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { createCompany } from '@/lib/services/company';
import { switchActiveDataDir } from '@/lib/services/sandbox';
import { REMOTE_ADDR_HEADER } from '@/lib/net/requestInfo';
import { HOST_ONLY_ACTION_MESSAGE } from '@/lib/net/hostOnly';
import { GET as sandboxGET, POST as sandboxPOST } from '@/app/api/sandbox/route';
import { POST as discardPOST } from '@/app/api/sandbox/discard/route';
import { POST as keepPOST } from '@/app/api/sandbox/keep/route';
import { POST as leftoverPOST, DELETE as leftoverDELETE } from '@/app/api/sandbox/leftovers/[id]/route';

/** A request from the host's own window, or (remote) from a teammate through multi-user hosting. */
const req = (url: string, init: { method: string; body?: unknown; remote?: boolean }) =>
  new NextRequest(`http://localhost${url}`, {
    method: init.method,
    headers: { 'content-type': 'application/json', ...(init.remote ? { [REMOTE_ADDR_HEADER]: '100.64.0.9' } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function expectHostOnly(res: Response) {
  expect(res.status).toBe(403);
  const body = await res.json();
  expect(body).toMatchObject({ code: 'FORBIDDEN', error: HOST_ONLY_ACTION_MESSAGE, details: { hostOnly: true } });
}

describe('sandbox routes: only at the computer that holds the company file', () => {
  beforeAll(async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const db = await getDb();
    const [owner] = await db.insert(users).values({ email: 'owner@gf-b002.test', name: 'Owner', passwordHash: 'h1' }).returning();
    await createCompany(db, { name: 'Host Co', ownerId: owner.id });
    session.userId = owner.id;
  }, 180_000);

  afterAll(async () => {
    const active = resolveDataDir();
    switchActiveDataDir(REAL);
    await closeDb(active).catch(() => undefined);
    await closeDb(REAL).catch(() => undefined);
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    delete process.env.BKA_DATA_DIR;
    delete process.env.BKA_SANDBOX_ROOT;
    delete process.env.BKA_SANDBOX;
  });

  it('a remote Admin cannot start a sandbox: nothing is copied and the server stays on the real file', async () => {
    route('POST', '/api/sandbox');
    await expectHostOnly(await sandboxPOST(req('/api/sandbox', { method: 'POST', remote: true })));
    expect(resolveDataDir()).toBe(path.resolve(REAL));
    expect(fs.existsSync(SANDBOXES)).toBe(false);
  });

  it('a remote Admin cannot keep or discard the sandbox the host started; the host can', async () => {
    route('POST', '/api/sandbox');
    const started = await sandboxPOST(req('/api/sandbox', { method: 'POST' }));
    expect(started.status).toBe(201);
    const { dir } = await started.json();
    expect(resolveDataDir()).toBe(path.resolve(dir));

    route('POST', '/api/sandbox/discard');
    await expectHostOnly(await discardPOST(req('/api/sandbox/discard', { method: 'POST', remote: true })));
    route('POST', '/api/sandbox/keep');
    await expectHostOnly(await keepPOST(req('/api/sandbox/keep', { method: 'POST', body: { name: 'Practice' }, remote: true })));
    // Still in the sandbox, and no training file was made next to the real file.
    expect(resolveDataDir()).toBe(path.resolve(dir));
    expect(fs.existsSync(path.join(ROOT, 'Practice.ironbooks'))).toBe(false);

    route('POST', '/api/sandbox/discard');
    const left = await discardPOST(req('/api/sandbox/discard', { method: 'POST' }));
    expect(left.status).toBe(200);
    expect(resolveDataDir()).toBe(path.resolve(REAL));
  }, 180_000);

  it('a remote Admin cannot reopen a left-over copy; the host can, and deleting one is unchanged', async () => {
    route('POST', '/api/sandbox');
    const { dir } = await (await sandboxPOST(req('/api/sandbox', { method: 'POST' }))).json();
    await closeDb(dir);
    switchActiveDataDir(REAL); // as after a server restart
    route('GET', '/api/sandbox');
    const [left] = (await (await sandboxGET()).json()).leftovers as { id: string }[];

    route('POST', '/api/sandbox/leftovers/[id]');
    await expectHostOnly(await leftoverPOST(req(`/api/sandbox/leftovers/${encodeURIComponent(left.id)}`, { method: 'POST', remote: true }), params(left.id)));
    expect(resolveDataDir()).toBe(path.resolve(REAL));

    const resumed = await leftoverPOST(req(`/api/sandbox/leftovers/${encodeURIComponent(left.id)}`, { method: 'POST' }), params(left.id));
    expect(resumed.status).toBe(200);
    expect(resolveDataDir()).toBe(path.resolve(dir));
    await closeDb(dir);
    switchActiveDataDir(REAL);

    // Deleting a copy leaves the server on the real file: nothing for the host's shell to follow.
    route('DELETE', '/api/sandbox/leftovers/[id]');
    const deleted = await leftoverDELETE(req(`/api/sandbox/leftovers/${encodeURIComponent(left.id)}`, { method: 'DELETE', remote: true }), params(left.id));
    expect(deleted.status).toBe(200);
    expect(fs.existsSync(path.dirname(dir))).toBe(false);
  }, 180_000);
});
