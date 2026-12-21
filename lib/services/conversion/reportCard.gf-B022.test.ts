/**
 * Gap audit F43-08: a section of the QuickBooks lists file that Ironbooks reads but does not
 * bring in (qbImport.ts counts.deferred) was named only on the Import from QuickBooks screen. In
 * a conversion it was dropped without a line on the report card. It is now listed under "Left out
 * or worth a look" (card.skipped) with how many rows were left out and why.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { conversionSampleFiles, sampleListsIif } from '@/test/fixtures/conversionSample';
import { runConversion, type ConversionFile } from './run';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B022-card');
const enc = (s: string) => new TextEncoder().encode(s);
/** QuickBooks' time activities, a list section Ironbooks does not import. */
const TIMEACT = ['!TIMEACT\tDATE\tJOB\tEMP\tITEM\tDURATION\tNOTE', 'TIMEACT\t03/04/2024\tAcme Corp\tPat Lee\tLabor\t2:30\tSite visit', 'TIMEACT\t03/05/2024\tAcme Corp\tPat Lee\tLabor\t1:00\tCall', ''].join('\n');
const files = (lists: string): ConversionFile[] =>
  conversionSampleFiles().map((f) => ({ name: f.name, bytes: enc(f.name === 'Lists.IIF' ? lists : f.text) }));

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Card Deferred Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

describe('Conversion report card: lists the file holds that were not brought in', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b022-card@test.local', name: 'Card', passwordHash: 'x' }).returning();
    userId = user.id;
  }, 180_000);

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('a section that is not supported yet is a line under "Left out or worth a look", with its row count', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, files(sampleListsIif() + TIMEACT), { rehearse: true });
    const lists = r.card.skipped.filter((s) => s.name === 'TIMEACT');
    expect(lists).toHaveLength(1);
    expect(lists[0].message).toBe('Read from the file, not added: 2 rows. This IIF section is not supported yet.');
    // The step it came from is named, like the step's other notes.
    expect(lists[0].step).toBe(r.steps.find((s) => s.key === 'lists')!.label);
    // The step itself read the section and left it out (what the card now reports).
    expect(r.steps.find((s) => s.key === 'lists')!.lists!.deferred.map((x) => [x.list, x.count])).toEqual([['TIMEACT', 2]]);
    // It is a note, not a difference: the books still match QuickBooks.
    expect(r.card.matches).toBe(true);
  });

  it('without such a section the card says nothing of the kind', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, files(sampleListsIif()), { rehearse: true });
    expect(r.card.skipped.filter((s) => /Read from the file, not added/.test(s.message))).toEqual([]);
  });
});
