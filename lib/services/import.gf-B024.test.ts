/**
 * Gap audit F38-05: a bank file line the database refused was left out of the import with only a
 * count to show for it ("1 errors"): nobody could see which line or why. The summary now returns
 * each refused line (its place in the file, date, description, amount and the reason), and the
 * same is kept in file_imports.error_log. The place is counted over the whole file: it used to be
 * counted over the lines left after duplicates were taken out, so it named the wrong line.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B024-import-errors');
process.env.BKA_DATA_DIR = TEST_DIR;

import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, bankAccounts, bankTransactions, fileImports, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importTransactions } from './import';

let db: DB;
let ctx: ServiceContext;
let bankAccountId: string;

/** numeric(15,2) holds 13 digits before the point: this amount reads fine but cannot be stored. */
const TOO_BIG = '99999999999999.00';

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b024-import.local', name: 'Owner', passwordHash: 'x' }).returning();
  const companyId = (await createCompany(db, { name: 'Import Errors B024', ownerId: u.id })).id;
  ctx = { db, companyId, userId: u.id } as ServiceContext;
  const [checking] = await db.select().from(accounts).where(eq(accounts.code, '1000'));
  bankAccountId = (await db.insert(bankAccounts).values({ companyId, accountId: checking.id, bankName: 'First', accountNumber: '1111' }).returning())[0].id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const rows = (list: Array<[string, string, string]>) => list.map(([date, description, amount]) => ({ date, description, amount }));

describe('lines the database refuses during a bank import', () => {
  it('are returned with the summary, each with its place in the file, its date, text, amount and reason', async () => {
    const summary = await importTransactions(ctx, {
      bankAccountId,
      fileType: 'rows',
      content: '',
      rows: rows([
        ['2026-11-02', 'Coffee', '-4.50'],
        ['2026-11-04', 'Wire with a typo', TOO_BIG],
        ['2026-11-05', 'Rent', '-1200.00'],
      ]),
      filename: 'november.pdf',
      skipAutoPost: true,
    });
    expect(summary).toMatchObject({ parsed: 3, imported: 2, skippedDupes: 0, errors: 1 });
    expect(summary.errorRows).toEqual([
      { line: 2, date: '2026-11-04', description: 'Wire with a typo', amount: TOO_BIG, error: expect.stringMatching(/^That amount is too large/) },
    ]);
    // The same is kept with the import.
    const [stored] = await db.select().from(fileImports).where(eq(fileImports.id, summary.fileImportId));
    expect(stored.errorLog).toEqual(summary.errorRows);
    expect(stored.failedTransactions).toBe(1);
    // The other two lines are in the feed.
    const staged = await db.select().from(bankTransactions).where(eq(bankTransactions.fileImportId, summary.fileImportId));
    expect(staged.map((t) => t.description).sort()).toEqual(['Coffee', 'Rent']);
  });

  it('name the line by its place in the whole file, duplicates counted', async () => {
    // Imported again: the first and third lines are duplicates now; the refused one is still the
    // second line of the file (it was named "line 1" when only the lines left were counted).
    const again = await importTransactions(ctx, {
      bankAccountId,
      fileType: 'rows',
      content: '',
      rows: rows([
        ['2026-11-02', 'Coffee', '-4.50'],
        ['2026-11-04', 'Wire with a typo', TOO_BIG],
        ['2026-11-05', 'Rent', '-1200.00'],
      ]),
      skipAutoPost: true,
    });
    expect(again).toMatchObject({ imported: 0, skippedDupes: 2, errors: 1 });
    expect(again.errorRows?.map((r) => r.line)).toEqual([2]);
  });

  it('an import with nothing refused has no error rows', async () => {
    const ok = await importTransactions(ctx, {
      bankAccountId,
      fileType: 'rows',
      content: '',
      rows: rows([['2026-11-09', 'Deposit', '300.00']]),
      skipAutoPost: true,
    });
    expect(ok.errors).toBe(0);
    expect(ok).not.toHaveProperty('errorRows');
  });
});
