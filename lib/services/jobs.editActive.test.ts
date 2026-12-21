/**
 * Gap audit F28-01 / F36-03: a job could be made inactive (DELETE /api/jobs/[id]) but never made
 * active again, and the Jobs screen could not edit a job. PATCH /api/jobs/[id] now takes
 * { isActive: true } (lib/services/jobActivation.ts reactivateJob); making a job inactive stays the
 * DELETE, which needs the right to delete. The edits the Edit Job form sends are checked too.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { companies, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCustomer } from './customers';
import { createJob, deactivateJob, getJob, listJobs } from './jobs';
import { reactivateJob } from './jobActivation';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { DELETE as jobDELETE, PATCH as jobPATCH } from '@/app/api/jobs/[id]/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B004-jobs-edit-active');
let db: DB;
const patch = (id: string, body: unknown) =>
  jobPATCH(
    new NextRequest(`http://localhost/api/jobs/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'jobs-active@test.local', name: 'Pat', passwordHash: 'x' }).returning();
  const [company] = await db.insert(companies).values({ name: 'Job Edit Co', ownerId: user.id }).returning();
  ctx = { db, companyId: company.id, userId: user.id };
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; next run wipes it. */
  }
});

describe('PATCH /api/jobs/[id] { isActive: true }', () => {
  it('makes an inactive job active again, and it is back on the list', async () => {
    const j = await createJob(ctx, { name: 'Kitchen remodel' });
    const del = await jobDELETE(new NextRequest(`http://localhost/api/jobs/${j.id}`, { method: 'DELETE' }), {
      params: Promise.resolve({ id: j.id }),
    });
    expect(del.status).toBe(200);
    expect((await listJobs(ctx)).some((x) => x.id === j.id)).toBe(false);

    const res = await patch(j.id, { isActive: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ isActive: true, status: 'active' });
    expect(await getJob(ctx, j.id)).toMatchObject({ isActive: true, status: 'active' });
    expect((await listJobs(ctx)).some((x) => x.id === j.id)).toBe(true);
  });

  it('can change other fields in the same request', async () => {
    const j = await createJob(ctx, { name: 'Old name' });
    await deactivateJob(ctx, j.id);
    const res = await patch(j.id, { isActive: true, name: 'New name' });
    expect(res.status).toBe(200);
    expect(await getJob(ctx, j.id)).toMatchObject({ isActive: true, name: 'New name' });
  });

  it('does not make a job inactive (that is the DELETE)', async () => {
    const j = await createJob(ctx, { name: 'Stays active' });
    expect((await patch(j.id, { isActive: false })).status).toBe(400);
    expect((await getJob(ctx, j.id)).isActive).toBe(true);
  });

  it('reactivateJob leaves an active job as it is', async () => {
    const j = await createJob(ctx, { name: 'Already active' });
    expect((await reactivateJob(ctx, j.id)).isActive).toBe(true);
  });
});

describe('the Edit Job form body', () => {
  it('renames the job, moves it to a customer and clears the budget and dates', async () => {
    const acme = await createCustomer(ctx, { displayName: 'Acme' });
    const j = await createJob(ctx, {
      name: 'Roof',
      budget: '5000.00',
      startDate: new Date('2026-03-01T00:00:00.000Z'),
      endDate: new Date('2026-04-01T00:00:00.000Z'),
    });
    const res = await patch(j.id, {
      name: 'Roof replacement',
      customerId: acme.id,
      budget: null,
      startDate: null,
      endDate: null,
      jobTypeId: null,
    });
    expect(res.status).toBe(200);
    expect(await getJob(ctx, j.id)).toMatchObject({
      name: 'Roof replacement',
      customerId: acme.id,
      budget: null,
      startDate: null,
      endDate: null,
    });
  });

  it('refuses an end date before the start date', async () => {
    const j = await createJob(ctx, { name: 'Deck' });
    const res = await patch(j.id, { startDate: '2026-05-01', endDate: '2026-04-01' });
    expect(res.status).toBe(400);
  });
});
