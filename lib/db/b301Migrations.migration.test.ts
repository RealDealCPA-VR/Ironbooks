/**
 * drizzle/0100 to 0103 (gap audit 2026-12-20, migration batch B301):
 *
 *  - 0100 units of measure on the ten item-line tables (unit + unit_factor, both nullable);
 *  - 0101 record-locking versions on bank_transactions and reconciliations (updated_at plus a
 *    bka_version_* trigger, as 0046 did for the transaction tables);
 *  - 0102 billable mileage (mileage_logs.item_id, billed_invoice_id and a partial index);
 *  - 0103 tax_agencies.is_active.
 *
 * A company file at 0099 with a row in each touched table upgrades with the normal migrator,
 * every existing row keeps its values (no unit = the base unit, agency active, trip unbilled),
 * the new versions move on change, and running the four migrations again changes nothing.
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
const TAGS = ['0100_uom_document_lines', '0101_bank_versions', '0102_billable_mileage', '0103_tax_agency_active'];
const LINE_TABLES = [
  'estimate_lines',
  'invoice_lines',
  'sales_receipt_lines',
  'credit_memo_lines',
  'sales_order_lines',
  'purchase_order_lines',
  'bill_lines',
  'item_receipt_lines',
  'vendor_credit_lines',
  'expense_lines',
];

const U1 = '11111111-1111-4111-8111-111111111111';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BANK = 'acc00000-0000-4000-8000-000000000001';
const AR = 'acc00000-0000-4000-8000-000000000002';
const BA = 'ba000000-0000-4000-8000-000000000001';
const CUST = 'c0000000-0000-4000-8000-000000000001';
const ITEM = 'e0000000-0000-4000-8000-000000000001';
const INV = 'f0000000-0000-4000-8000-000000000001';
const INV_LINE = 'f1000000-0000-4000-8000-000000000001';
const BT = 'b7000000-0000-4000-8000-000000000001';
const REC = 'ec000000-0000-4000-8000-000000000001';
const TRIP = 'd0000000-0000-4000-8000-000000000001';
const AGENCY = 'a9000000-0000-4000-8000-000000000001';

/** A copy of the migrations folder whose journal stops before `idx` (an app of that version). */
function migrationsBefore(idx: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bka-gf-B301-pre${idx}-`));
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
  const rows = await q<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null; numeric_precision: number | null; numeric_scale: number | null; character_maximum_length: number | null }>(
    client,
    `SELECT column_name, data_type, is_nullable, column_default, numeric_precision, numeric_scale, character_maximum_length
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return Object.fromEntries(
    rows.map((r) => [
      r.column_name,
      {
        type:
          r.data_type === 'numeric'
            ? `numeric(${r.numeric_precision},${r.numeric_scale})`
            : r.data_type === 'character varying'
              ? `varchar(${r.character_maximum_length})`
              : r.data_type,
        nullable: r.is_nullable,
        def: r.column_default,
      },
    ]),
  );
}

describe('0100 to 0103 in the journal', () => {
  it('follow 0099 in order, one entry each, with statement breakpoints and rising times', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }>;
    };
    // The journal skips some old numbers; what matters is no repeat and a strictly rising order.
    const idxs = journal.entries.map((e) => e.idx);
    expect(idxs).toEqual([...idxs].sort((a, b) => a - b));
    expect(new Set(idxs).size).toBe(idxs.length);
    expect(new Set(journal.entries.map((e) => e.tag)).size).toBe(idxs.length);
    let prev = journal.entries.find((e) => e.tag === '0099_bank_rule_conditions')!;
    TAGS.forEach((tag, i) => {
      const entry = journal.entries.find((e) => e.tag === tag);
      expect(entry, tag).toMatchObject({ idx: 100 + i, breakpoints: true });
      expect(entry!.when).toBeGreaterThan(prev.when);
      expect(fs.existsSync(path.join(REAL, `${tag}.sql`))).toBe(true);
      prev = entry!;
    });
  });
});

describe('a company file at 0099 upgraded to 0103', () => {
  let client: PGlite;
  let oldFolder: string;

  beforeAll(async () => {
    client = new PGlite();
    await client.exec("SET TIME ZONE 'UTC'");
    const db = drizzle(client, { schema });
    oldFolder = migrationsBefore(100);
    await migrate(db, { migrationsFolder: oldFolder });
    expect(Object.keys(await columns(client, 'invoice_lines'))).not.toContain('unit');
    expect(Object.keys(await columns(client, 'bank_transactions'))).not.toContain('updated_at');

    await client.exec(`
      INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'owner@gf301.test', 'Owner', 'x');
      INSERT INTO companies (id, name, owner_id) VALUES ('${C1}', 'Upgrade Co', '${U1}');
      INSERT INTO accounts (id, company_id, code, name, type, subtype) VALUES
        ('${BANK}', '${C1}', '1000', 'Checking', 'asset', 'checking'),
        ('${AR}', '${C1}', '1100', 'Accounts Receivable', 'asset', 'accounts_receivable');
      INSERT INTO bank_accounts (id, company_id, account_id, bank_name, account_number) VALUES ('${BA}', '${C1}', '${BANK}', 'First Bank', '0001');
      INSERT INTO customers (id, company_id, display_name) VALUES ('${CUST}', '${C1}', 'Old Customer');
      INSERT INTO items (id, company_id, name) VALUES ('${ITEM}', '${C1}', 'Widget');
      INSERT INTO invoices (id, company_id, customer_id, invoice_number, date) VALUES ('${INV}', '${C1}', '${CUST}', 1, '2026-03-01');
      INSERT INTO invoice_lines (id, invoice_id, item_id, quantity, rate, amount) VALUES ('${INV_LINE}', '${INV}', '${ITEM}', '24', '2.5', '60.00');
      INSERT INTO bank_transactions (id, company_id, bank_account_id, date, description, amount) VALUES ('${BT}', '${C1}', '${BA}', '2026-03-02', 'Deposit', '60.00');
      INSERT INTO reconciliations (id, bank_account_id, statement_date, statement_balance, created_by) VALUES ('${REC}', '${BA}', '2026-03-31', '60.00', '${U1}');
      INSERT INTO mileage_logs (id, company_id, customer_id, date, miles, billable) VALUES ('${TRIP}', '${C1}', '${CUST}', '2026-03-03', '12.5', true);
      INSERT INTO tax_agencies (id, company_id, name) VALUES ('${AGENCY}', '${C1}', 'State Board');
    `);

    // What happens when a person installs this version: the normal migrator.
    await migrate(db, { migrationsFolder: REAL });
  });
  afterAll(async () => {
    await client.close();
    fs.rmSync(oldFolder, { recursive: true, force: true });
  });

  it('0100: every item-line table has a nullable unit and unit factor, and an old line has neither (the base unit)', async () => {
    for (const t of LINE_TABLES) {
      const cols = await columns(client, t);
      expect(cols.unit, t).toMatchObject({ type: 'varchar(50)', nullable: 'YES', def: null });
      expect(cols.unit_factor, t).toMatchObject({ type: 'numeric(18,6)', nullable: 'YES', def: null });
    }
    const [line] = await q(client, `SELECT quantity, rate, amount, unit, unit_factor FROM invoice_lines WHERE id = $1`, [INV_LINE]);
    expect(line).toEqual({ quantity: '24.0000', rate: '2.5000', amount: '60.00', unit: null, unit_factor: null });
  });

  it('0101: bank lines and reconciliations get a version that moves on every change', async () => {
    for (const t of ['bank_transactions', 'reconciliations']) {
      expect((await columns(client, t)).updated_at, t).toMatchObject({ type: 'timestamp without time zone', nullable: 'NO' });
      const trig = await q(client, `SELECT tgname FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal AND tgname = $2`, [t, `bka_version_${t}`]);
      expect(trig.length, t).toBe(1);
    }
    const before = (await q<{ updated_at: Date }>(client, `SELECT updated_at FROM bank_transactions WHERE id = $1`, [BT]))[0].updated_at;
    expect(before).toBeInstanceOf(Date);
    await client.query(`UPDATE bank_transactions SET excluded = true WHERE id = $1`, [BT]);
    const after = (await q<{ updated_at: Date; amount: string }>(client, `SELECT updated_at, amount FROM bank_transactions WHERE id = $1`, [BT]))[0];
    expect(after.updated_at.getTime()).toBeGreaterThan(before.getTime());
    expect(after.amount).toBe('60.00');

    const rec0 = (await q<{ updated_at: Date }>(client, `SELECT updated_at FROM reconciliations WHERE id = $1`, [REC]))[0].updated_at;
    await client.query(`UPDATE reconciliations SET statement_balance = '61.00' WHERE id = $1`, [REC]);
    const rec1 = (await q<{ updated_at: Date }>(client, `SELECT updated_at FROM reconciliations WHERE id = $1`, [REC]))[0].updated_at;
    expect(rec1.getTime()).toBeGreaterThan(rec0.getTime());
  });

  it('0102: an old trip stays billable and unbilled, with no item, and the unbilled-trip index is there', async () => {
    const [trip] = await q(client, `SELECT billable, item_id, billed_invoice_id, miles FROM mileage_logs WHERE id = $1`, [TRIP]);
    expect(trip).toEqual({ billable: true, item_id: null, billed_invoice_id: null, miles: '12.50' });
    const idx = await q<{ indexdef: string }>(client, `SELECT indexdef FROM pg_indexes WHERE indexname = 'mileage_logs_billable_idx'`);
    expect(idx.length).toBe(1);
    expect(idx[0].indexdef).toMatch(/billed_invoice_id IS NULL/);
    // The two links are real foreign keys: a trip cannot name an item or invoice that does not exist.
    await expect(
      client.query(`UPDATE mileage_logs SET billed_invoice_id = $1 WHERE id = $2`, ['f0000000-0000-4000-8000-0000000000ff', TRIP]),
    ).rejects.toThrow(/foreign key/);
    await client.query(`UPDATE mileage_logs SET item_id = $1, billed_invoice_id = $2 WHERE id = $3`, [ITEM, INV, TRIP]);
  });

  it('0103: an existing agency is active, and a new one is active unless told otherwise', async () => {
    const [agency] = await q(client, `SELECT is_active FROM tax_agencies WHERE id = $1`, [AGENCY]);
    expect(agency).toEqual({ is_active: true });
    await client.query(`INSERT INTO tax_agencies (company_id, name) VALUES ($1, 'County')`, [C1]);
    const [county] = await q(client, `SELECT is_active FROM tax_agencies WHERE name = 'County'`);
    expect(county).toEqual({ is_active: true });
  });

  it('declares every foreign key the migrations name, and running the four again changes nothing', async () => {
    expect(await foreignKeyGaps(async (text) => (await client.query(text)).rows as never, REAL)).toEqual([]);
    const snapshot = async () =>
      JSON.stringify([
        await q(client, `SELECT * FROM invoice_lines ORDER BY id`),
        await q(client, `SELECT * FROM bank_transactions ORDER BY id`),
        await q(client, `SELECT * FROM reconciliations ORDER BY id`),
        await q(client, `SELECT * FROM mileage_logs ORDER BY id`),
        await q(client, `SELECT * FROM tax_agencies ORDER BY id`),
        await q(client, `SELECT tgname FROM pg_trigger WHERE tgname LIKE 'bka_version_%' ORDER BY tgname`),
      ]);
    const before = await snapshot();
    for (const tag of TAGS) for (const stmt of statementsOf(tag)) await client.exec(stmt);
    expect(await snapshot()).toBe(before);
  });
});
