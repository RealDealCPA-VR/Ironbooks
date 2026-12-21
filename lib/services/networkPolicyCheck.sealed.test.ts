/**
 * The desktop shell's launch-time update check on a company file protected with passwords (the
 * default for new files). Such a file starts sealed: its books, and the Privacy & Network settings
 * in them, are not open until someone signs in. GET /api/network-policy/check used to open the
 * database anyway, which a sealed file refuses (403), and the shell read that as "not allowed"
 * until its next check four hours later. Now the shell is told the file is sealed, and asks again
 * at the sign-in (electron/updateChecks.js policyFromAnswer; test/updateChecks.test.ts). Once the
 * file is open the answer is the company's own setting, as before.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ headers: new Map<string, string>() }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => new Headers([...h.headers.entries()]),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', `test-gf-B002-update-sealed-${process.pid}`);
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b002-update-sealed-secret';
process.env.BKA_INTERNAL_TOKEN = 'gf-b002-internal-token';

import { getDb, closeDb } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { ROUTE_METHOD_HEADER, ROUTE_PATH_HEADER } from '@/lib/permissions/routes';
import { createCompany } from './company';
import { GET as policyGET } from '@/app/api/network-policy/check/route';

const updateChecks = createRequire(import.meta.url)('../../electron/updateChecks.js') as {
  policyFromAnswer: (ok: boolean, body: unknown) => { allowed: boolean; reason: string; afterSignIn: boolean };
};

const FEED = encodeURIComponent('https://github.com/x/y/releases');
function shellRequest(internal = true) {
  const url = `/api/network-policy/check?purpose=updates&url=${FEED}`;
  h.headers.clear();
  h.headers.set(ROUTE_PATH_HEADER, '/api/network-policy/check');
  h.headers.set(ROUTE_METHOD_HEADER, 'GET');
  h.headers.set('host', '127.0.0.1');
  return new NextRequest(`http://127.0.0.1${url}`, {
    headers: { host: '127.0.0.1', ...(internal ? { 'x-bka-internal': 'gf-b002-internal-token' } : {}) },
  });
}

describe("the shell's update-check question on a protected company file", () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    const db = await getDb(TEST_DIR);
    const [owner] = await db.insert(users).values({ email: 'owner@gf-b002.local', name: 'Owner', passwordHash: 'h' }).returning();
    await createCompany(db, { name: 'Sealed Co', ownerId: owner.id });
  }, 180_000);
  afterAll(async () => {
    delete process.env.BKA_COMPANY_SEALED;
    delete process.env.BKA_INTERNAL_TOKEN;
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('before anyone signs in: says the file is sealed, and the shell waits for the sign-in', async () => {
    process.env.BKA_COMPANY_SEALED = 'extract';
    try {
      const res = await policyGET(shellRequest());
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ allowed: false, sealed: true });
      expect(body.reason).toMatch(/protected with passwords/);
      expect(updateChecks.policyFromAnswer(res.ok, body)).toMatchObject({ allowed: false, afterSignIn: true });
      // Only the shell (its per-launch token) is answered this way.
      const other = await policyGET(shellRequest(false));
      expect(other.status).toBeGreaterThanOrEqual(400);
      expect(updateChecks.policyFromAnswer(other.ok, null)).toMatchObject({ allowed: false, afterSignIn: false });
    } finally {
      delete process.env.BKA_COMPANY_SEALED;
    }
  });

  it("once the books are open: the company's own setting decides, as before", async () => {
    const res = await policyGET(shellRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.sealed).toBeUndefined();
    expect(body.allowed).toBe(true);
    expect(updateChecks.policyFromAnswer(res.ok, body)).toEqual({ allowed: true, reason: '', afterSignIn: false });
  });
});
