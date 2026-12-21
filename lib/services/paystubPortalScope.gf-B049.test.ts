/**
 * Gap audit 2026-12-20, batch B049 (F59-02): GET /api/payroll/paystub?paycheckId= is answered for
 * two callers, a person signed in to the company and an employee signed in to the self-service
 * portal. The portal branch finds the paycheck by id AND the signed-in employee, so one employee can
 * never print another's pay stub. Until now no test sent one employee's portal cookie with another
 * employee's paycheck id; these do, within one company and across two, and check the person branch
 * stays inside its own company too.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Map<string, string>(),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (n: string) => (h.cookies.has(n) ? { name: n, value: h.cookies.get(n)! } : undefined),
  }),
  headers: async () => new Headers([...h.headers.entries()]),
}));

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B049-paystub-scope');
process.env.BKA_DATA_DIR = TEST_DIR;
process.env.BKA_AUTH_SECRET = 'gf-B049-paystub-scope-secret';

import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { employees, users } from '@/lib/db/schema';
import { createPortalToken, createSessionToken, hashPassword, PORTAL_COOKIE, SESSION_COOKIE } from '@/lib/auth';
import { COMPANY_COOKIE } from '@/lib/context';
import { ROUTE_METHOD_HEADER, ROUTE_PATH_HEADER } from '@/lib/permissions/routes';
import { createCompany } from './company';
import { createEmployee, runPaycheck } from './payroll';
import { GET as paystubGET } from '@/app/api/payroll/paystub/route';

let db: DB;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

interface Person {
  employeeId: string;
  hash: string;
  paycheckId: string;
}
let ann: Person; // company A
let ben: Person; // company A
let cy: Person; // company B
let ownerB: string;
let companyB: string;

const req = (paycheckId: string) => new NextRequest(`http://127.0.0.1/api/payroll/paystub?paycheckId=${paycheckId}`);

/** Signed in to the employee portal as `p` only (no company session). */
async function asPortal(p: Person, paycheckId: string) {
  h.headers.clear();
  h.cookies.clear();
  h.cookies.set(PORTAL_COOKIE, createPortalToken(p.employeeId, p.hash));
  return paystubGET(req(paycheckId));
}

/** Signed in to company B as its owner. */
async function asOwnerB(paycheckId: string) {
  h.headers.clear();
  h.headers.set(ROUTE_PATH_HEADER, '/api/payroll/paystub');
  h.headers.set(ROUTE_METHOD_HEADER, 'GET');
  h.cookies.clear();
  h.cookies.set(SESSION_COOKIE, createSessionToken(ownerB));
  h.cookies.set(COMPANY_COOKIE, companyB);
  return paystubGET(req(paycheckId));
}

async function employeeWithStub(companyId: string, userId: string, first: string, password: string): Promise<Person> {
  const ctx = { db, companyId, userId };
  const emp = await createEmployee(ctx, { firstName: first, lastName: 'Scope', email: `${first.toLowerCase()}@b049.test`, payType: 'hourly', payRate: '20' });
  const hash = await hashPassword(password);
  await db.update(employees).set({ portalPasswordHash: hash }).where(eq(employees.id, emp.id));
  const paycheck = await runPaycheck(ctx, { employeeId: emp.id, payDate: d('2026-03-06'), grossPay: '500.00' });
  return { employeeId: emp.id, hash, paycheckId: paycheck.id };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [a] = await db.insert(users).values({ email: 'owner-a@b049.test', name: 'Owner A', passwordHash: await hashPassword('pass12345') }).returning();
  const [b] = await db.insert(users).values({ email: 'owner-b@b049.test', name: 'Owner B', passwordHash: await hashPassword('pass12345') }).returning();
  const companyA = (await createCompany(db, { name: 'Company A', ownerId: a.id })).id;
  companyB = (await createCompany(db, { name: 'Company B', ownerId: b.id })).id;
  ownerB = b.id;
  ann = await employeeWithStub(companyA, a.id, 'Ann', 'portal-pass-ann');
  ben = await employeeWithStub(companyA, a.id, 'Ben', 'portal-pass-ben');
  cy = await employeeWithStub(companyB, b.id, 'Cy', 'portal-pass-cy');
}, 300_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('pay stub through the employee portal', () => {
  it('an employee prints their own stub', async () => {
    const res = await asPortal(ann, ann.paycheckId);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
  });

  it("an employee cannot print a co-worker's stub (same company): 404, no PDF", async () => {
    const res = await asPortal(ann, ben.paycheckId);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/json/);
    expect(await res.json()).toEqual({ error: 'Paycheck not found.', code: 'NOT_FOUND' });
    // And the other way round.
    expect((await asPortal(ben, ann.paycheckId)).status).toBe(404);
  });

  it("an employee cannot print another company's employee's stub: 404", async () => {
    expect((await asPortal(ann, cy.paycheckId)).status).toBe(404);
    expect((await asPortal(cy, ann.paycheckId)).status).toBe(404);
    // Cy's own stub still prints.
    expect((await asPortal(cy, cy.paycheckId)).status).toBe(200);
  });
});

describe('pay stub for a person signed in to the company', () => {
  it("prints the company's own stubs and not another company's", async () => {
    expect((await asOwnerB(cy.paycheckId)).status).toBe(200);
    const other = await asOwnerB(ann.paycheckId);
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ error: 'Paycheck not found.', code: 'NOT_FOUND' });
  });
});
