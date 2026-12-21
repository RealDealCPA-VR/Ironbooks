/**
 * Gap audit F46-10: sign-in and setting up the file's first Admin ask for a "User name", but two
 * server messages still spoke of an email address ("Email and password are required.", "An account
 * with that email already exists."), and they reach the screen as written.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B048-auth-messages');
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-b048-auth-messages-secret';
delete process.env.BKA_INTERNAL_TOKEN;
delete process.env.BKA_COMPANY_SEALED;

import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { POST as loginPOST } from '@/app/api/auth/login/route';
import { POST as signupPOST } from '@/app/api/auth/signup/route';

let db: DB;

const post = (handler: (req: NextRequest) => Promise<Response>, url: string, body: unknown) =>
  handler(
    new NextRequest(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('sign-in and first-Admin messages speak of the user name', () => {
  it('sign-in without a user name or password asks for both by their screen names', async () => {
    const res = await post(loginPOST, 'http://127.0.0.1/api/auth/login', { password: 'x' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('Enter your user name and password.');
    expect(body.error).not.toMatch(/email/i);
  });

  it('setting up the Admin with a user name already in the file says "user name", not "email"', async () => {
    // A seeded demo user (sentinel hash 'dev') leaves sign-up open but holds the login "admin".
    await db.insert(users).values({ email: 'admin', name: 'Demo', passwordHash: 'dev' });
    const res = await post(signupPOST, 'http://127.0.0.1/api/auth/signup', {
      name: 'First Owner',
      email: 'Admin',
      password: 'harbor42',
      companyName: 'Names Co',
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('A user with that user name already exists in this company file. Choose another user name.');
  });
});
