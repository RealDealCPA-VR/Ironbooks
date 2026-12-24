/**
 * Gap audit F30-08: every bank file import wrote a file_imports row (counts, status, the lines it
 * left out and why) that nothing ever read. listFileImports is the Import history behind
 * GET /api/import/history and the Banking screen's Import history window.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B021-import-history');
process.env.BKA_DATA_DIR = TEST_DIR;

import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, bankAccounts, fileImports, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { importTransactions, listFileImports } from './import';

let db: DB;
let ctx: ServiceContext;
let other: ServiceContext;
let bankAccountId: string;

/** numeric(15,2) holds 13 digits before the point: this amount reads fine but cannot be stored. */
const TOO_BIG = '99999999999999.00';

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@gf-b021-import.local', name: 'Pat Owner', passwordHash: 'x' }).returning();
  const companyId = (await createCompany(db, { name: 'Import History B021', ownerId: u.id })).id;
  ctx = { db, companyId, userId: u.id } as ServiceContext;
  const [checking] = await db.select().from(accounts).where(and(eq(accounts.companyId, companyId), eq(accounts.code, '1000')));
  bankAccountId = (await db.insert(bankAccounts).values({ companyId, accountId: checking.id, bankName: 'First Bank', accountNumber: '1111' }).returning())[0].id;
  const otherId = (await createCompany(db, { name: 'Someone Else B021', ownerId: u.id })).id;
  other = { db, companyId: otherId, userId: u.id } as ServiceContext;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

const rows = (list: Array<[string, string, string]>) => list.map(([date, description, amount]) => ({ date, description, amount }));
const NOVEMBER = rows([
  ['2026-11-02', 'Coffee', '-4.50'],
  ['2026-11-04', 'Wire with a typo', TOO_BIG],
  ['2026-11-05', 'Rent', '-1200.00'],
]);

describe('Import history (listFileImports)', () => {
  it('is empty before anything is imported', async () => {
    expect(await listFileImports(ctx)).toEqual([]);
  });

  it('lists an import with its counts, account, who imported it and the lines it left out', async () => {
    const summary = await importTransactions(ctx, { bankAccountId, fileType: 'rows', content: '', rows: NOVEMBER, filename: 'november.pdf', skipAutoPost: true });
    const [h] = await listFileImports(ctx);
    expect(h).toMatchObject({
      id: summary.fileImportId,
      filename: 'november.pdf',
      fileType: 'csv',
      status: 'completed',
      total: 3,
      imported: 2,
      duplicates: 0,
      failed: 1,
      fileError: null,
      importedBy: 'Pat Owner',
      bankAccount: { id: bankAccountId, bankName: 'First Bank', accountName: expect.any(String) },
    });
    expect(h.errorRows).toEqual([
      { line: 2, date: '2026-11-04', description: 'Wire with a typo', amount: TOO_BIG, error: expect.stringMatching(/^That amount is too large/) },
    ]);
    expect(h.completedAt).not.toBeNull();
  });

  it('counts the duplicates of a file imported again, and lists the newest first', async () => {
    const again = await importTransactions(ctx, { bankAccountId, fileType: 'rows', content: '', rows: NOVEMBER, filename: 'november-again.pdf', skipAutoPost: true });
    const list = await listFileImports(ctx);
    expect(list.map((r) => r.filename)).toEqual(['november-again.pdf', 'november.pdf']);
    expect(list[0]).toMatchObject({ id: again.fileImportId, total: 3, imported: 0, duplicates: 2, failed: 1 });
    // file_imports.bank_account_id records the target account even when nothing new is staged.
    expect(list[0].bankAccount).toMatchObject({ id: bankAccountId, bankName: 'First Bank', accountName: expect.any(String) });
  });

  it('keeps a file that could not be read, with the reason', async () => {
    await expect(
      importTransactions(ctx, { bankAccountId, fileType: 'csv', content: 'Date,Amount\n', filename: 'broken.csv', skipAutoPost: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    const [h] = await listFileImports(ctx);
    expect(h).toMatchObject({
      filename: 'broken.csv',
      status: 'failed',
      total: 0,
      imported: 0,
      duplicates: 0,
      failed: 0,
      bankAccount: { id: bankAccountId, bankName: 'First Bank', accountName: expect.any(String) },
      errorRows: [],
    });
    expect(h.fileError).toMatch(/csvMapping is required/);
  });

  it('honours the limit and shows only this company', async () => {
    expect((await listFileImports(ctx, { limit: 1 })).map((r) => r.filename)).toEqual(['broken.csv']);
    expect(await listFileImports(ctx, { limit: 0 })).toHaveLength(3); // not a usable limit: the default
    expect(await listFileImports(other)).toEqual([]);
    // Rows of this company are still there for the other one's id: only the company filter hides them.
    expect((await db.select().from(fileImports).where(eq(fileImports.companyId, ctx.companyId))).length).toBe(3);
  });
});
