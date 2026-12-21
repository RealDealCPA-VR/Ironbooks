/**
 * drizzle/0111 (gap audit 2026-12-20, migration batch B305): bank_transactions.bank_payee, the
 * payee exactly as the bank file gave it, kept when a bank rule renames payee (F30-04, F38-07,
 * REVIEW-TODO B7).
 *
 * A company file at 0110 with staged bank lines upgrades with the normal migrator: every line keeps
 * its values and has no bank payee (its payee may already be a rule's name, so nothing is copied),
 * and running the migration again changes nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from '@/lib/db/schema';

const REAL = path.resolve(process.cwd(), 'drizzle');
const TAG = '0111_bank_payee';

const U1 = '11111111-1111-4111-8111-111111111111';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GL = 'c0000000-0000-4000-8000-000000000001';
const BA = 'c0000000-0000-4000-8000-000000000002';
const T1 = 'f0000000-0000-4000-8000-000000000001';
const T2 = 'f0000000-0000-4000-8000-000000000002';

/** A copy of the migrations folder whose journal stops before `idx` (an app of that version). */
function migrationsBefore(idx: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bka-gf-B305-pre${idx}-`));
  fs.mkdirSync(path.join(dir, 'meta'));
  const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8'));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < idx);
  fs.writeFileSync(path.join(dir, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const e of journal.entries as Array<{ tag: string }>) {
    fs.copyFileSync(path.join(REAL, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  }
  return dir;
}

async function q<T = Record<string, unknown>>(client: PGlite, text: string, params: unknown[] = []): Promise<T[]> {
  return (await client.query<T>(text, params)).rows;
}

async function bankColumns(client: PGlite): Promise<Record<string, { type: string; len: number | null; nullable: string; def: string | null }>> {
  const rows = await q<{ column_name: string; data_type: string; character_maximum_length: number | null; is_nullable: string; column_default: string | null }>(
    client,
    `SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'bank_transactions'`,
  );
  return Object.fromEntries(
    rows.map((r) => [r.column_name, { type: r.data_type, len: r.character_maximum_length, nullable: r.is_nullable, def: r.column_default }]),
  );
}

describe('0111 in the journal', () => {
  it('follows 0110 in order, with statement breakpoints and a later time', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }>;
    };
    const idxs = journal.entries.map((e) => e.idx);
    expect(idxs).toEqual([...idxs].sort((a, b) => a - b));
    expect(new Set(idxs).size).toBe(idxs.length);
    expect(new Set(journal.entries.map((e) => e.tag)).size).toBe(idxs.length);
    const prev = journal.entries.find((e) => e.tag === '0110_file_type_unused_values')!;
    const entry = journal.entries.find((e) => e.tag === TAG);
    expect(entry).toMatchObject({ idx: 111, breakpoints: true });
    expect(entry!.when).toBeGreaterThan(prev.when);
    expect(fs.existsSync(path.join(REAL, `${TAG}.sql`))).toBe(true);
  });

  it('matches lib/db/schema.ts', () => {
    expect(schema.bankTransactions.bankPayee.name).toBe('bank_payee');
    expect(schema.bankTransactions.bankPayee.notNull).toBe(false);
    expect(schema.bankTransactions.bankPayee.hasDefault).toBe(false);
    expect(schema.bankTransactions.bankPayee.getSQLType()).toBe('varchar(255)');
  });
});

describe('a company file at 0110 upgraded to 0111', () => {
  let client: PGlite;
  let oldFolder: string;

  beforeAll(async () => {
    client = new PGlite();
    await client.exec("SET TIME ZONE 'UTC'");
    oldFolder = migrationsBefore(111);
    await migrate(drizzle(client, { schema }), { migrationsFolder: oldFolder });
    expect(Object.keys(await bankColumns(client))).not.toContain('bank_payee');
    await client.exec(`
      INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'owner@gf305.test', 'Owner', 'x');
      INSERT INTO companies (id, name, owner_id) VALUES ('${C1}', 'Upgrade Co', '${U1}');
      INSERT INTO accounts (id, company_id, code, name, type, subtype) VALUES ('${GL}', '${C1}', '1000', 'Checking', 'asset', 'checking');
      INSERT INTO bank_accounts (id, company_id, account_id, bank_name, account_number) VALUES ('${BA}', '${C1}', '${GL}', 'Old Bank', '****1111');
      INSERT INTO bank_transactions (id, company_id, bank_account_id, fit_id, date, description, payee, amount)
        VALUES ('${T1}', '${C1}', '${BA}', 'fit-1', '2026-03-02', 'POS PURCHASE 4411', 'Blue Bottle Coffee', '-6.50'),
               ('${T2}', '${C1}', '${BA}', 'fit-2', '2026-03-03', 'DEPOSIT', NULL, '120.00');
    `);

    // What happens when a person installs this version: the normal migrator.
    await migrate(drizzle(client, { schema }), { migrationsFolder: REAL });
  });
  afterAll(async () => {
    await client.close();
    fs.rmSync(oldFolder, { recursive: true, force: true });
  });

  it('adds a nullable varchar(255) with no default, and every line keeps its values with no bank payee', async () => {
    expect((await bankColumns(client)).bank_payee).toEqual({ type: 'character varying', len: 255, nullable: 'YES', def: null });
    expect(await q(client, `SELECT id, description, payee, bank_payee, amount, matched FROM bank_transactions ORDER BY fit_id`)).toEqual([
      { id: T1, description: 'POS PURCHASE 4411', payee: 'Blue Bottle Coffee', bank_payee: null, amount: '-6.50', matched: false },
      { id: T2, description: 'DEPOSIT', payee: null, bank_payee: null, amount: '120.00', matched: false },
    ]);
  });

  it('takes a bank payee on a new line, and running 0111 again changes nothing', async () => {
    await client.query(
      `INSERT INTO bank_transactions (company_id, bank_account_id, fit_id, date, payee, bank_payee, amount)
       VALUES ($1, $2, 'fit-3', '2026-03-04', 'Red Rooster Stationers', 'SQ *RED ROOSTER #12', '-42.00')`,
      [C1, BA],
    );
    const snapshot = async () =>
      JSON.stringify([await q(client, `SELECT * FROM bank_transactions ORDER BY fit_id`), await bankColumns(client)]);
    const before = await snapshot();
    await client.exec(fs.readFileSync(path.join(REAL, `${TAG}.sql`), 'utf8'));
    expect(await snapshot()).toBe(before);
    const [row] = await q(client, `SELECT payee, bank_payee FROM bank_transactions WHERE fit_id = 'fit-3'`);
    expect(row).toEqual({ payee: 'Red Rooster Stationers', bank_payee: 'SQ *RED ROOSTER #12' });
  });
});
