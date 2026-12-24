/**
 * Migration 0113 (paycheck work_state + Form 1120-S line 19 -> 20):
 *  - journal entry 113 follows 112 with statement breakpoints and a strictly newer timestamp;
 *  - fresh DB has nullable `paychecks.work_state` varchar(2) matching Drizzle schema;
 *  - upgrading a DB at 0112 backfills `work_state` from state withholding / SDI / SUI lines,
 *    prefers state_withholding over SDI/SUI, leaves non-state checks NULL, and renumbers stored
 *    `1120S:19` account tax_line keys to `1120S:20` without touching other tax lines;
 *  - re-running the migration statements is idempotent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import * as schema from '@/lib/db/schema';
import { latestShippedMigrationAt } from '@/lib/db';

const REAL = path.resolve(process.cwd(), 'drizzle');
const MIGRATION = path.join(REAL, '0113_paycheck_work_state_and_tax_lines.sql');

const U1 = '11111111-1111-4111-8111-111111111113';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa113';
const E1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeee113';
const PC_CA = '10000000-0000-4000-8000-000000000113';
const PC_NY = '20000000-0000-4000-8000-000000000113';
const PC_TX = '30000000-0000-4000-8000-000000000113';
const PC_NONE = '40000000-0000-4000-8000-000000000113';
const ACCT_19 = '50000000-0000-4000-8000-000000000113';
const ACCT_11 = '60000000-0000-4000-8000-000000000113';

function migrationsBefore(idx: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bka-pre${String(idx).padStart(4, '0')}-`));
  fs.mkdirSync(path.join(dir, 'meta'));
  const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8'));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx < idx);
  fs.writeFileSync(path.join(dir, 'meta', '_journal.json'), JSON.stringify(journal));
  for (const e of journal.entries as Array<{ tag: string }>) {
    fs.copyFileSync(path.join(REAL, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  }
  return dir;
}

function statements0113(): string[] {
  return fs
    .readFileSync(MIGRATION, 'utf8')
    .split('--> statement-breakpoint')
    .filter((s) => s.trim());
}

async function memoryDb() {
  const client = new PGlite();
  await client.exec("SET TIME ZONE 'UTC'");
  return { client, db: drizzle(client, { schema }) };
}

describe('migration 0113 — paycheck work_state + 1120S:19 -> 1120S:20', { timeout: 120_000 }, () => {
  it('is registered after 0112 in _journal.json with a newer timestamp and statement breakpoints', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }>;
    };
    const entry = journal.entries.find((e) => e.tag === '0113_paycheck_work_state_and_tax_lines');
    const prev = journal.entries.find((e) => e.idx === 112);
    expect(entry).toMatchObject({ idx: 113, breakpoints: true });
    expect(prev).toBeDefined();
    expect(entry!.when).toBeGreaterThan(prev!.when);
    expect(fs.existsSync(MIGRATION)).toBe(true);
    expect(latestShippedMigrationAt(REAL)).toBeGreaterThanOrEqual(entry!.when);
  });

  describe('fresh database', () => {
    let client: PGlite;
    let db: Awaited<ReturnType<typeof memoryDb>>['db'];

    beforeAll(async () => {
      ({ client, db } = await memoryDb());
      await migrate(db, { migrationsFolder: REAL });
    });

    afterAll(async () => {
      await client.close();
    });

    it('declares nullable paychecks.work_state varchar(2) matching Drizzle schema', async () => {
      const col = (
        await client.query<{ is_nullable: string; character_maximum_length: number }>(
          `SELECT is_nullable, character_maximum_length FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'paychecks' AND column_name = 'work_state'`,
        )
      ).rows[0];
      expect(col).toEqual({ is_nullable: 'YES', character_maximum_length: 2 });
      await expect(db.select().from(schema.paychecks)).resolves.toEqual([]);
    });
  });

  describe('upgrade from 0112', () => {
    let client: PGlite;
    let db: Awaited<ReturnType<typeof memoryDb>>['db'];
    let preDir: string;

    beforeAll(async () => {
      preDir = migrationsBefore(113);
      ({ client, db } = await memoryDb());
      await migrate(db, { migrationsFolder: preDir });
      await client.exec(`
        INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'm113@test.local', 'Owner', 'x');
        INSERT INTO companies (id, name, owner_id) VALUES ('${C1}', 'Mig 113 Co', '${U1}');
        INSERT INTO employees (id, company_id, first_name, last_name, pay_type, pay_rate)
          VALUES ('${E1}', '${C1}', 'Pat', 'Mover', 'salary', '52000.00');
        INSERT INTO paychecks (id, company_id, employee_id, pay_date, gross_pay, net_pay, entry_type) VALUES
          ('${PC_CA}', '${C1}', '${E1}', '2026-03-15', '2000.00', '1500.00', 'paycheck'),
          ('${PC_NY}', '${C1}', '${E1}', '2026-06-15', '2000.00', '1500.00', 'paycheck'),
          ('${PC_TX}', '${C1}', '${E1}', '2026-09-15', '2000.00', '1500.00', 'paycheck'),
          ('${PC_NONE}', '${C1}', '${E1}', '2026-10-15', '2000.00', '1500.00', 'paycheck');
        INSERT INTO paycheck_lines (paycheck_id, kind, name, amount, tax_tracking) VALUES
          ('${PC_CA}', 'tax', 'State Withholding (CA)', '100.00', 'state_withholding'),
          ('${PC_CA}', 'employer_contribution', 'State Unemployment (NV)', '20.00', 'sui'),
          ('${PC_NY}', 'tax', 'State Income Tax (NY)', '120.00', NULL),
          ('${PC_TX}', 'employer_contribution', 'State Unemployment (TX)', '30.00', 'sui'),
          ('${PC_NONE}', 'tax', 'Federal Income Tax', '200.00', 'federal_withholding');
        INSERT INTO accounts (id, company_id, code, name, type, subtype, tax_line) VALUES
          ('${ACCT_19}', '${C1}', '6100', 'Office Supplies', 'expense', 'operating_expenses', '1120S:19'),
          ('${ACCT_11}', '${C1}', '6200', 'Rent', 'expense', 'operating_expenses', '1120S:11');
      `);
      // Upgrade to 0113 via normal migrator.
      await migrate(db, { migrationsFolder: REAL });
    });

    afterAll(async () => {
      await client.close();
      fs.rmSync(preDir, { recursive: true, force: true });
    });

    it('backfills paychecks.work_state from state lines and renumbers 1120S:19 to 1120S:20', async () => {
      const checks = (
        await client.query<{ id: string; work_state: string | null }>(
          `SELECT id, work_state FROM paychecks ORDER BY pay_date`,
        )
      ).rows;
      const byId = Object.fromEntries(checks.map((r) => [r.id, r.work_state]));
      // Prefers state_withholding (CA) over SUI (NV).
      expect(byId[PC_CA]).toBe('CA');
      // Legacy line without tax_tracking still backfills NY.
      expect(byId[PC_NY]).toBe('NY');
      // SUI-only state line backfills TX.
      expect(byId[PC_TX]).toBe('TX');
      // No state lines stays NULL (falls back to employeeWorkState at report time).
      expect(byId[PC_NONE]).toBeNull();

      const accts = (
        await client.query<{ id: string; tax_line: string | null }>(
          `SELECT id, tax_line FROM accounts ORDER BY code`,
        )
      ).rows;
      const acctById = Object.fromEntries(accts.map((r) => [r.id, r.tax_line]));
      expect(acctById[ACCT_19]).toBe('1120S:20');
      expect(acctById[ACCT_11]).toBe('1120S:11');
    });

    it('is idempotent when re-executed', async () => {
      // Simulate a check whose work_state was manually corrected after upgrade.
      await client.query(`UPDATE paychecks SET work_state = 'OR' WHERE id = $1`, [PC_CA]);
      for (const stmt of statements0113()) {
        await client.exec(stmt);
      }
      const [row] = (
        await client.query<{ work_state: string | null }>(`SELECT work_state FROM paychecks WHERE id = $1`, [PC_CA])
      ).rows;
      expect(row.work_state).toBe('OR');
      const [acct] = (
        await client.query<{ tax_line: string | null }>(`SELECT tax_line FROM accounts WHERE id = $1`, [ACCT_19])
      ).rows;
      expect(acct.tax_line).toBe('1120S:20');
    });
  });
});
