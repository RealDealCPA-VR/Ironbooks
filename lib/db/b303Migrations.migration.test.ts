/**
 * drizzle/0109 and 0110 (gap audit 2026-12-20, migration batch B303):
 *
 *  - 0109 time_entries.vendor_id and other_name_id: time recorded for a vendor (subcontractor) or
 *    an other name, so their billing rate level prices the hours (F49-06);
 *  - 0110 file_imports.file_type loses 'qbx' and 'iif', which nothing ever stored (F30-08). The
 *    enum is rebuilt, since Postgres cannot drop an enum value.
 *
 * A company file at 0108 with time entries and bank file imports upgrades with the normal
 * migrator, every existing row keeps its values, and running the migrations again changes
 * nothing. A file edited outside the app with a 'qbx' import still upgrades.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from '@/lib/db/schema';
import { foreignKeyGaps } from '@/lib/db/ledgerGuards';

const REAL = path.resolve(process.cwd(), 'drizzle');
const TAGS = ['0109_time_entry_vendor_other_name', '0110_file_type_unused_values'];

const U1 = '11111111-1111-4111-8111-111111111111';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CUST = 'c0000000-0000-4000-8000-000000000001';
const VEND = 'c0000000-0000-4000-8000-000000000002';
const EMP = 'c0000000-0000-4000-8000-000000000003';
const OTHER = 'c0000000-0000-4000-8000-000000000004';
const TIME = 'f0000000-0000-4000-8000-000000000001';
const IMP_QBO = 'f2000000-0000-4000-8000-000000000001';
const IMP_OFX = 'f2000000-0000-4000-8000-000000000002';
const IMP_CSV = 'f2000000-0000-4000-8000-000000000003';

/** A copy of the migrations folder whose journal stops before `idx` (an app of that version). */
function migrationsBefore(idx: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bka-gf-B303-pre${idx}-`));
  fs.mkdirSync(path.join(dir, 'meta'));
  const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8'));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < idx);
  fs.writeFileSync(path.join(dir, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const e of journal.entries as Array<{ tag: string }>) {
    fs.copyFileSync(path.join(REAL, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  }
  return dir;
}

function statementsOf(tag: string): string[] {
  return fs
    .readFileSync(path.join(REAL, `${tag}.sql`), 'utf8')
    .split('--> statement-breakpoint')
    .filter((s) => s.trim());
}

async function q<T = Record<string, unknown>>(client: PGlite, text: string, params: unknown[] = []): Promise<T[]> {
  return (await client.query<T>(text, params)).rows;
}

async function columns(client: PGlite, table: string): Promise<Record<string, { type: string; nullable: string; def: string | null }>> {
  const rows = await q<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    client,
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return Object.fromEntries(rows.map((r) => [r.column_name, { type: r.data_type, nullable: r.is_nullable, def: r.column_default }]));
}

async function fileTypeValues(client: PGlite): Promise<string[]> {
  return (
    await q<{ v: string }>(
      client,
      `SELECT e.enumlabel AS v FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'file_type' ORDER BY e.enumsortorder`,
    )
  ).map((r) => r.v);
}

/** A database at `idx - 1` with the owner, company and names every test needs. */
async function oldFile(idx: number): Promise<{ client: PGlite; folder: string }> {
  const client = new PGlite();
  await client.exec("SET TIME ZONE 'UTC'");
  const folder = migrationsBefore(idx);
  await migrate(drizzle(client, { schema }), { migrationsFolder: folder });
  await client.exec(`
    INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'owner@gf303.test', 'Owner', 'x');
    INSERT INTO companies (id, name, owner_id) VALUES ('${C1}', 'Upgrade Co', '${U1}');
  `);
  return { client, folder };
}

describe('0109 and 0110 in the journal', () => {
  it('follow 0108 in order, one entry each, with statement breakpoints and rising times', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }>;
    };
    const idxs = journal.entries.map((e) => e.idx);
    expect(idxs).toEqual([...idxs].sort((a, b) => a - b));
    expect(new Set(idxs).size).toBe(idxs.length);
    expect(new Set(journal.entries.map((e) => e.tag)).size).toBe(idxs.length);
    let prev = journal.entries.find((e) => e.tag === '0108_expense_report_version')!;
    TAGS.forEach((tag, i) => {
      const entry = journal.entries.find((e) => e.tag === tag);
      expect(entry, tag).toMatchObject({ idx: 109 + i, breakpoints: true });
      expect(entry!.when).toBeGreaterThan(prev.when);
      expect(fs.existsSync(path.join(REAL, `${tag}.sql`))).toBe(true);
      prev = entry!;
    });
  });

  it('match lib/db/schema.ts', () => {
    expect(schema.timeEntries.vendorId.name).toBe('vendor_id');
    expect(schema.timeEntries.vendorId.notNull).toBe(false);
    expect(schema.timeEntries.otherNameId.name).toBe('other_name_id');
    expect(schema.timeEntries.otherNameId.notNull).toBe(false);
    expect(schema.fileTypeEnum.enumValues).toEqual(['qbo', 'ofx', 'csv']);
  });
});

describe('a company file at 0108 upgraded to 0110', () => {
  let client: PGlite;
  let oldFolder: string;

  beforeAll(async () => {
    ({ client, folder: oldFolder } = await oldFile(109));
    expect(Object.keys(await columns(client, 'time_entries'))).not.toContain('vendor_id');
    expect(await fileTypeValues(client)).toEqual(['qbo', 'qbx', 'iif', 'ofx', 'csv']);
    await client.exec(`
      INSERT INTO customers (id, company_id, display_name) VALUES ('${CUST}', '${C1}', 'Old Customer');
      INSERT INTO vendors (id, company_id, display_name) VALUES ('${VEND}', '${C1}', 'Sub Co');
      INSERT INTO employees (id, company_id, first_name, last_name) VALUES ('${EMP}', '${C1}', 'Pat', 'Old');
      INSERT INTO other_names (id, company_id, name) VALUES ('${OTHER}', '${C1}', 'Owner Draw');
      INSERT INTO time_entries (id, company_id, employee_id, customer_id, date, hours, rate)
        VALUES ('${TIME}', '${C1}', '${EMP}', '${CUST}', '2026-03-01', '2.50', '80.00');
      INSERT INTO file_imports (id, company_id, filename, file_type, status, total_transactions, uploaded_by)
        VALUES ('${IMP_QBO}', '${C1}', 'march.qbo', 'qbo', 'completed', 4, '${U1}'),
               ('${IMP_OFX}', '${C1}', 'april.ofx', 'ofx', 'failed', 0, '${U1}'),
               ('${IMP_CSV}', '${C1}', 'may.csv', 'csv', 'completed', 9, '${U1}');
    `);

    // What happens when a person installs this version: the normal migrator.
    await migrate(drizzle(client, { schema }), { migrationsFolder: REAL });
  });
  afterAll(async () => {
    await client.close();
    fs.rmSync(oldFolder, { recursive: true, force: true });
  });

  it('0109: a time entry has a nullable vendor and other name; an old entry keeps its employee and has neither', async () => {
    const cols = await columns(client, 'time_entries');
    expect(cols.vendor_id).toMatchObject({ type: 'uuid', nullable: 'YES', def: null });
    expect(cols.other_name_id).toMatchObject({ type: 'uuid', nullable: 'YES', def: null });
    const [row] = await q(client, `SELECT employee_id, vendor_id, other_name_id, hours, rate FROM time_entries WHERE id = $1`, [TIME]);
    expect(row).toEqual({ employee_id: EMP, vendor_id: null, other_name_id: null, hours: '2.50', rate: '80.00' });
  });

  it('0109: both columns are real foreign keys', async () => {
    await expect(
      client.query(`UPDATE time_entries SET vendor_id = $1 WHERE id = $2`, ['c0000000-0000-4000-8000-0000000000ff', TIME]),
    ).rejects.toThrow(/foreign key/);
    await expect(
      client.query(`UPDATE time_entries SET other_name_id = $1 WHERE id = $2`, ['c0000000-0000-4000-8000-0000000000ff', TIME]),
    ).rejects.toThrow(/foreign key/);
    await client.query(
      `INSERT INTO time_entries (company_id, vendor_id, customer_id, date, hours) VALUES ($1, $2, $3, '2026-03-02', '1.00')`,
      [C1, VEND, CUST],
    );
    await client.query(`INSERT INTO time_entries (company_id, other_name_id, date, hours) VALUES ($1, $2, '2026-03-03', '1.00')`, [C1, OTHER]);
    const named = await q<{ vendor_id: string | null; other_name_id: string | null }>(
      client,
      `SELECT vendor_id, other_name_id FROM time_entries WHERE employee_id IS NULL ORDER BY date`,
    );
    expect(named).toEqual([
      { vendor_id: VEND, other_name_id: null },
      { vendor_id: null, other_name_id: OTHER },
    ]);
    // A vendor with time recorded cannot be removed from under it.
    await expect(client.query(`DELETE FROM vendors WHERE id = $1`, [VEND])).rejects.toThrow(/foreign key/);
  });

  it('0110: file_type keeps only qbo, ofx and csv, and every import keeps its type', async () => {
    expect(await fileTypeValues(client)).toEqual(['qbo', 'ofx', 'csv']);
    expect(await q(client, `SELECT typname FROM pg_type WHERE typname = 'file_type_old'`)).toEqual([]);
    expect(await q(client, `SELECT id, filename, file_type::text AS file_type, status::text AS status, total_transactions FROM file_imports ORDER BY filename`)).toEqual([
      { id: IMP_OFX, filename: 'april.ofx', file_type: 'ofx', status: 'failed', total_transactions: 0 },
      { id: IMP_QBO, filename: 'march.qbo', file_type: 'qbo', status: 'completed', total_transactions: 4 },
      { id: IMP_CSV, filename: 'may.csv', file_type: 'csv', status: 'completed', total_transactions: 9 },
    ]);
    // The column uses the new type, and the dropped values are refused.
    const [col] = await q<{ udt_name: string }>(
      client,
      `SELECT udt_name FROM information_schema.columns WHERE table_name = 'file_imports' AND column_name = 'file_type'`,
    );
    expect(col.udt_name).toBe('file_type');
    await expect(
      client.query(`INSERT INTO file_imports (company_id, filename, file_type, uploaded_by) VALUES ($1, 'x.qbx', 'qbx', $2)`, [C1, U1]),
    ).rejects.toThrow(/invalid input value for enum/);
    await client.query(`INSERT INTO file_imports (company_id, filename, file_type, uploaded_by) VALUES ($1, 'june.ofx', 'ofx', $2)`, [C1, U1]);
  });

  it('declares every foreign key the migrations name, and running the two again changes nothing', async () => {
    expect(await foreignKeyGaps(async (text) => (await client.query(text)).rows as never, REAL)).toEqual([]);
    const snapshot = async () =>
      JSON.stringify([
        await q(client, `SELECT * FROM time_entries ORDER BY id`),
        await q(client, `SELECT id, file_type::text AS t FROM file_imports ORDER BY id`),
        await fileTypeValues(client),
        await q(client, `SELECT conname FROM pg_constraint WHERE conrelid = 'time_entries'::regclass AND contype = 'f' ORDER BY conname`),
      ]);
    const before = await snapshot();
    for (const tag of TAGS) for (const stmt of statementsOf(tag)) await client.exec(stmt);
    expect(await snapshot()).toBe(before);
  });
});

describe('a file edited outside the app', () => {
  it("still upgrades when an import says 'qbx': the row is kept, as csv", async () => {
    const { client, folder } = await oldFile(110);
    try {
      await client.query(
        `INSERT INTO file_imports (id, company_id, filename, file_type, uploaded_by) VALUES ($1, $2, 'odd.qbx', 'qbx', $3)`,
        [IMP_QBO, C1, U1],
      );
      await migrate(drizzle(client, { schema }), { migrationsFolder: REAL });
      expect(await q(client, `SELECT filename, file_type::text AS t FROM file_imports`)).toEqual([{ filename: 'odd.qbx', t: 'csv' }]);
      expect(await fileTypeValues(client)).toEqual(['qbo', 'ofx', 'csv']);
    } finally {
      await client.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});
