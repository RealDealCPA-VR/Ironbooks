/**
 * Conversion Assistant: the 1.8.13 import fixes, Phase 6 (_vr_tmp/IMPORT-FIX-PLAN.md).
 *
 *   - POST /api/conversion refuses a request that is too large before reading it, an upload that
 *     is not base64, an empty file, a 13th file and two files of one name, each in plain words;
 *   - a rehearsal makes the checks the database only makes when a transaction commits, so a
 *     conversion that Convert would refuse at the very end is refused by Rehearse too.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { journalEntries, users } from '@/lib/db/schema';
import { ServiceError, type ServiceContext } from '../_base';
import { createCompany } from '../company';
import { conversionSampleFiles } from '@/test/fixtures/conversionSample';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));

/**
 * The report card is built last, inside the conversion's transaction. With `unbalance` on, a line
 * is then added to the opening entry, straight in the database: the books are in a state no
 * service leaves them in, which the database refuses only at COMMIT (drizzle/0017, BK001).
 */
const plant = vi.hoisted(() => ({ unbalance: false }));
vi.mock('./reportCard', async (original) => {
  const real = await original<typeof import('./reportCard')>();
  const { journalEntries: entries, journalEntryLines: lines } = await import('@/lib/db/schema');
  const { and, eq: equals, like } = await import('drizzle-orm');
  const buildReportCard: typeof real.buildReportCard = async (ctx, input) => {
    const card = await real.buildReportCard(ctx, input);
    if (plant.unbalance) {
      const [entry] = await ctx.db
        .select({ id: entries.id })
        .from(entries)
        .where(and(equals(entries.companyId, ctx.companyId), like(entries.sourceRef, 'qbtb:open:%')));
      const [line] = await ctx.db.select({ accountId: lines.accountId }).from(lines).where(equals(lines.journalEntryId, entry.id)).limit(1);
      await ctx.db.insert(lines).values({ journalEntryId: entry.id, accountId: line.accountId, debit: '1.00' });
    }
    return card;
  };
  return { ...real, buildReportCard };
});

import { POST } from '@/app/api/conversion/route';
import { runConversion, type ConversionFile } from './run';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-conversion-route');
const enc = (s: string) => new TextEncoder().encode(s);
const SAMPLE = conversionSampleFiles();
const FILES: ConversionFile[] = SAMPLE.map((f) => ({ name: f.name, bytes: enc(f.text) }));
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const upload = (name: string) => ({ name, data: b64(SAMPLE.find((f) => f.name === name)!.text) });

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Import Fix Route Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

/** A request as the route reads it: its headers, then its JSON body. */
function request(body: unknown, headers: Record<string, string> = {}) {
  const json = vi.fn(async () => body);
  const req = { headers: new Headers({ 'content-type': 'application/json', ...headers }), json, nextUrl: new URL('http://localhost/api/conversion') };
  return { req: req as never, json };
}

async function post(body: unknown, headers: Record<string, string> = {}) {
  const res = await POST(request(body, headers).req);
  return { status: res.status, body: (await res.json()) as { error?: string; code?: string; files?: Array<{ name: string; kind: string }> } };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'importfix-conv-route@test.local', name: 'Fix', passwordHash: 'x' }).returning();
  userId = user.id;
  routeCtx = await newCompany();
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('POST /api/conversion: what it refuses before doing anything', () => {
  it('a request larger than the import routes accept is refused before its body is read', async () => {
    const { req, json } = request({ action: 'plan', files: [upload('Trial Balance.csv')] }, { 'content-length': String(90 * 1024 * 1024) });
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'The files are larger than 60 MB together.', code: 'VALIDATION' });
    expect(json).not.toHaveBeenCalled();
  });

  it('an upload that is not base64 is refused by name, instead of being read as some other file', async () => {
    const bad = await post({ action: 'plan', files: [{ name: 'Trial Balance.csv', data: 'this is *not* base64 !!' }] });
    expect([bad.status, bad.body.error]).toEqual([400, '"Trial Balance.csv" did not arrive whole, so it can\'t be read. Add the file again.']);
    expect(bad.body.code).toBe('VALIDATION');
    // Cut short in the middle of a group of four.
    const cut = await post({ action: 'plan', files: [{ name: 'Trial Balance.csv', data: upload('Trial Balance.csv').data.slice(0, 41) }] });
    expect([cut.status, cut.body.error]).toEqual([400, '"Trial Balance.csv" did not arrive whole, so it can\'t be read. Add the file again.']);

    // A good one is read as before, also with line breaks in it, with a "data:" prefix, and in
    // the URL-safe alphabet (1.8.12 read all of these; the other import routes do too).
    const good = upload('Trial Balance.csv');
    const urlSafe = good.data.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    for (const data of [good.data, good.data.replace(/(.{76})/g, '$1\r\n'), `data:text/csv;base64,${good.data}`, urlSafe]) {
      const ok = await post({ action: 'plan', files: [{ name: good.name, data }] });
      expect([ok.status, ok.body.files?.map((f) => f.kind)]).toEqual([200, ['trial-balance']]);
    }
  });

  it('an empty file and a 13th file are refused in plain words', async () => {
    const empty = await post({ action: 'plan', files: [upload('Trial Balance.csv'), { name: 'Empty.csv', data: '' }] });
    expect([empty.status, empty.body.error]).toEqual([400, '"Empty.csv" is empty. Remove it, then export it from QuickBooks again.']);
    // A browser reads a file of 0 bytes as "data:".
    const emptyUrl = await post({ action: 'plan', files: [upload('Trial Balance.csv'), { name: 'Empty.csv', data: 'data:' }] });
    expect([emptyUrl.status, emptyUrl.body.error]).toEqual([400, '"Empty.csv" is empty. Remove it, then export it from QuickBooks again.']);
    const many = await post({ action: 'plan', files: Array.from({ length: 13 }, (_, i) => ({ name: `File ${i + 1}.csv`, data: b64('x') })) });
    expect([many.status, many.body.error]).toEqual([400, 'That is 13 files; a conversion takes 12 at most. Remove the ones it does not need.']);
    // Twelve are still read.
    const twelve = await post({ action: 'plan', files: Array.from({ length: 12 }, (_, i) => ({ name: `File ${i + 1}.csv`, data: b64('x') })) });
    expect(twelve.status).toBe(200);
  });

  it('two files with the same name are refused, instead of the first being used for both', async () => {
    const twice = await post({ action: 'plan', files: [upload('Trial Balance.csv'), { name: 'Trial Balance.csv', data: upload('Open Invoices.csv').data }] });
    expect([twice.status, twice.body.error]).toEqual([400, 'Two of the files are named "Trial Balance.csv". Rename one of them, or leave it out, then try again.']);
  });
});

describe('a rehearsal makes the checks the database makes at COMMIT', () => {
  const entryCount = async (ctx: ServiceContext) =>
    (await db.select({ n: sql<number>`count(*)::int` }).from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId)))[0].n;
  /** The entry's number is not the same from one attempt to the next. */
  const words = (e: unknown) => (e instanceof Error ? e.message.replace(/#\d+/, '#N') : `no error: ${JSON.stringify(Object.keys(e as object))}`);

  it('a conversion that Convert would refuse at the very end is refused by Rehearse too, in the same words', async () => {
    const ctx = await newCompany();
    plant.unbalance = true;
    let convert: unknown;
    let rehearse: unknown;
    try {
      convert = await runConversion(ctx, FILES).catch((e: unknown) => e);
      rehearse = await runConversion(ctx, FILES, { rehearse: true }).catch((e: unknown) => e);
    } finally {
      plant.unbalance = false;
    }
    // Convert: the database refuses the unbalanced entry when the transaction commits.
    expect(convert).toBeInstanceOf(ServiceError);
    expect((convert as ServiceError).code).toBe('UNBALANCED');
    expect(words(convert)).toMatch(/posted journal entry #N is out of balance/);
    // Rehearse: 1.8.12 never committed, so it said the rehearsal worked.
    expect(words(rehearse)).toBe(words(convert));
    expect(rehearse).toBeInstanceOf(ServiceError);
    expect((rehearse as ServiceError).code).toBe('UNBALANCED');
    expect(await entryCount(ctx)).toBe(0);
  });

  it('a clean rehearsal still goes through and saves nothing', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, FILES, { rehearse: true });
    expect(r.rehearsal).toBe(true);
    expect(r.card.matches).toBe(true);
    expect(r.runId).toBeNull();
    expect(await entryCount(ctx)).toBe(0);
  });
});
