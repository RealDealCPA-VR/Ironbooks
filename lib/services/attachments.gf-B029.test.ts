/**
 * Gap audit B029 (F48-10): the Doc Center's By record offered "Other" with no way to pick
 * anything (documents filed as Other have no record list). The document search now takes the
 * record type (GET /api/attachments?all=1&entityType=other), so the screen lists the references
 * that have documents filed as Other, and a limit up to 1000 so older ones are not cut off at 200.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { NextRequest } from 'next/server';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users, companies, customers } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { saveAttachment, searchAttachments } from './attachments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B029-attachments');
let db: DB;
let ctx: ServiceContext;
let prevDataDir: string | undefined;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { GET as attachmentsGET } from '@/app/api/attachments/route';

const REF_A = 'aaaaaaaa-0000-4000-8000-00000000000a';
const REF_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const HELLO = Buffer.from('hello').toString('base64');

async function get(query: string) {
  const res = await attachmentsGET(new NextRequest(`http://localhost/api/attachments?${query}`));
  expect(res.status).toBe(200);
  return (await res.json()) as Array<{ entityType: string | null; entityId: string | null; filename: string }>;
}

describe('documents filed as Other can be listed (gap audit B029, F48-10)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    prevDataDir = process.env.BKA_DATA_DIR;
    process.env.BKA_DATA_DIR = TEST_DIR; // attachments are written under the data dir
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b029@docs.test', name: 'Docs', passwordHash: 'x' }).returning();
    const [c] = await db.insert(companies).values({ name: 'B029 Docs Co', ownerId: u.id }).returning();
    ctx = { db, companyId: c.id, userId: u.id };
    const [cust] = await db.insert(customers).values({ companyId: c.id, displayName: 'Doc Customer' }).returning();
    const doc = (filename: string, entityType: string | null, entityId: string | null) =>
      saveAttachment(ctx, { entityType, entityId, filename, mimeType: 'text/plain', base64: HELLO });
    await doc('lease.txt', 'other', REF_A);
    await doc('amendment.txt', 'other', REF_A);
    await doc('permit.txt', 'other', REF_B);
    await doc('contract.txt', 'customer', cust.id);
    await doc('inbox.txt', null, null);
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    if (prevDataDir === undefined) delete process.env.BKA_DATA_DIR;
    else process.env.BKA_DATA_DIR = prevDataDir;
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes it */
    }
  });

  it('the search can be limited to the documents filed to one record type', async () => {
    const others = await searchAttachments(ctx, { entityType: 'other' });
    expect(others.map((d) => d.filename).sort()).toEqual(['amendment.txt', 'lease.txt', 'permit.txt']);
    expect(new Set(others.map((d) => d.entityId))).toEqual(new Set([REF_A, REF_B]));
    // Without it, every document as before.
    expect(await searchAttachments(ctx, {})).toHaveLength(5);
  });

  it('GET /api/attachments?all=1 passes the record type and the limit on', async () => {
    const others = await get('all=1&entityType=other&limit=1000');
    expect(others.every((d) => d.entityType === 'other')).toBe(true);
    expect(others).toHaveLength(3);
    expect(await get('all=1')).toHaveLength(5);
    expect(await get('all=1&limit=2')).toHaveLength(2);
    // The name search still works alongside it.
    expect((await get('all=1&entityType=other&q=lease')).map((d) => d.filename)).toEqual(['lease.txt']);
  });
});
