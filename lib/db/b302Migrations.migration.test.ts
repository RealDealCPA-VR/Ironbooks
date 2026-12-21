/**
 * drizzle/0104 to 0108 (gap audit 2026-12-20, migration batch B302):
 *
 *  - 0104 estimates.sales_rep_id and job_id (the template's Rep and Project fields);
 *  - 0105 credit_memos.po_number (the template's P.O. Number field);
 *  - 0106 purchase_orders.ship_via and fob (the template's Ship Via and F.O.B. fields);
 *  - 0107 invoice_lines.service_date (the template's Serviced column);
 *  - 0108 a record-locking version on expense_reports (updated_at plus bka_version_expense_reports,
 *    as 0046 did for transfers and expenses), so Undo can check it.
 *
 * A company file at 0103 with a row in each touched table upgrades with the normal migrator,
 * every existing row keeps its values (the new fields empty, the report's version set), the new
 * version moves on change, and running the five migrations again changes nothing.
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
const TAGS = [
  '0104_estimate_rep_job',
  '0105_credit_memo_po_number',
  '0106_purchase_order_shipping',
  '0107_invoice_line_service_date',
  '0108_expense_report_version',
];

const U1 = '11111111-1111-4111-8111-111111111111';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CUST = 'c0000000-0000-4000-8000-000000000001';
const VEND = 'c0000000-0000-4000-8000-000000000002';
const EMP = 'c0000000-0000-4000-8000-000000000003';
const ITEM = 'e0000000-0000-4000-8000-000000000001';
const EST = 'f0000000-0000-4000-8000-000000000001';
const INV = 'f0000000-0000-4000-8000-000000000002';
const INV_LINE = 'f1000000-0000-4000-8000-000000000002';
const CM = 'f0000000-0000-4000-8000-000000000003';
const PO = 'f0000000-0000-4000-8000-000000000004';
const ER = 'f0000000-0000-4000-8000-000000000005';
const REP = 'a7000000-0000-4000-8000-000000000001';
const JOB = 'a8000000-0000-4000-8000-000000000001';

/** A copy of the migrations folder whose journal stops before `idx` (an app of that version). */
function migrationsBefore(idx: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bka-gf-B302-pre${idx}-`));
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
  const rows = await q<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null; character_maximum_length: number | null }>(
    client,
    `SELECT column_name, data_type, is_nullable, column_default, character_maximum_length
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  return Object.fromEntries(
    rows.map((r) => [
      r.column_name,
      {
        type: r.data_type === 'character varying' ? `varchar(${r.character_maximum_length})` : r.data_type,
        nullable: r.is_nullable,
        def: r.column_default,
      },
    ]),
  );
}

describe('0104 to 0108 in the journal', () => {
  it('follow 0103 in order, one entry each, with statement breakpoints and rising times', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }>;
    };
    const idxs = journal.entries.map((e) => e.idx);
    expect(idxs).toEqual([...idxs].sort((a, b) => a - b));
    expect(new Set(idxs).size).toBe(idxs.length);
    expect(new Set(journal.entries.map((e) => e.tag)).size).toBe(idxs.length);
    let prev = journal.entries.find((e) => e.tag === '0103_tax_agency_active')!;
    TAGS.forEach((tag, i) => {
      const entry = journal.entries.find((e) => e.tag === tag);
      expect(entry, tag).toMatchObject({ idx: 104 + i, breakpoints: true });
      expect(entry!.when).toBeGreaterThan(prev.when);
      expect(fs.existsSync(path.join(REAL, `${tag}.sql`))).toBe(true);
      prev = entry!;
    });
  });

  it('match lib/db/schema.ts', () => {
    expect(schema.estimates.salesRepId.name).toBe('sales_rep_id');
    expect(schema.estimates.jobId.name).toBe('job_id');
    expect(schema.creditMemos.poNumber.name).toBe('po_number');
    expect(schema.purchaseOrders.shipVia.name).toBe('ship_via');
    expect(schema.purchaseOrders.fob.name).toBe('fob');
    expect(schema.invoiceLines.serviceDate.name).toBe('service_date');
    expect(schema.expenseReports.updatedAt.name).toBe('updated_at');
    expect(schema.expenseReports.updatedAt.notNull).toBe(true);
  });
});

describe('a company file at 0103 upgraded to 0108', () => {
  let client: PGlite;
  let oldFolder: string;

  beforeAll(async () => {
    client = new PGlite();
    await client.exec("SET TIME ZONE 'UTC'");
    const db = drizzle(client, { schema });
    oldFolder = migrationsBefore(104);
    await migrate(db, { migrationsFolder: oldFolder });
    expect(Object.keys(await columns(client, 'estimates'))).not.toContain('sales_rep_id');
    expect(Object.keys(await columns(client, 'expense_reports'))).not.toContain('updated_at');

    await client.exec(`
      INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'owner@gf302.test', 'Owner', 'x');
      INSERT INTO companies (id, name, owner_id) VALUES ('${C1}', 'Upgrade Co', '${U1}');
      INSERT INTO customers (id, company_id, display_name) VALUES ('${CUST}', '${C1}', 'Old Customer');
      INSERT INTO vendors (id, company_id, display_name) VALUES ('${VEND}', '${C1}', 'Old Vendor');
      INSERT INTO employees (id, company_id, first_name, last_name) VALUES ('${EMP}', '${C1}', 'Pat', 'Old');
      INSERT INTO sales_reps (id, company_id, name) VALUES ('${REP}', '${C1}', 'Rita Rep');
      INSERT INTO jobs (id, company_id, customer_id, name) VALUES ('${JOB}', '${C1}', '${CUST}', 'Kitchen');
      INSERT INTO items (id, company_id, name) VALUES ('${ITEM}', '${C1}', 'Labor');
      INSERT INTO estimates (id, company_id, customer_id, estimate_number, date, total) VALUES ('${EST}', '${C1}', '${CUST}', 7, '2026-03-01', '120.00');
      INSERT INTO invoices (id, company_id, customer_id, invoice_number, date) VALUES ('${INV}', '${C1}', '${CUST}', 1, '2026-03-02');
      INSERT INTO invoice_lines (id, invoice_id, item_id, quantity, rate, amount) VALUES ('${INV_LINE}', '${INV}', '${ITEM}', '2', '60', '120.00');
      INSERT INTO credit_memos (id, company_id, customer_id, memo_number, date, total) VALUES ('${CM}', '${C1}', '${CUST}', 3, '2026-03-03', '20.00');
      INSERT INTO purchase_orders (id, company_id, vendor_id, po_number, date, total) VALUES ('${PO}', '${C1}', '${VEND}', 9, '2026-03-04', '50.00');
      INSERT INTO expense_reports (id, company_id, employee_id, title, status, total) VALUES ('${ER}', '${C1}', '${EMP}', 'March trip', 'submitted', '45.00');
    `);

    // What happens when a person installs this version: the normal migrator.
    await migrate(db, { migrationsFolder: REAL });
  });
  afterAll(async () => {
    await client.close();
    fs.rmSync(oldFolder, { recursive: true, force: true });
  });

  it('0104: an estimate has a nullable rep and job; an old estimate has neither, and both are real foreign keys', async () => {
    const cols = await columns(client, 'estimates');
    expect(cols.sales_rep_id).toMatchObject({ type: 'uuid', nullable: 'YES', def: null });
    expect(cols.job_id).toMatchObject({ type: 'uuid', nullable: 'YES', def: null });
    const [est] = await q(client, `SELECT estimate_number, total, sales_rep_id, job_id FROM estimates WHERE id = $1`, [EST]);
    expect(est).toEqual({ estimate_number: 7, total: '120.00', sales_rep_id: null, job_id: null });
    await expect(
      client.query(`UPDATE estimates SET sales_rep_id = $1 WHERE id = $2`, ['a7000000-0000-4000-8000-0000000000ff', EST]),
    ).rejects.toThrow(/foreign key/);
    await client.query(`UPDATE estimates SET sales_rep_id = $1, job_id = $2 WHERE id = $3`, [REP, JOB, EST]);
    const [after] = await q(client, `SELECT sales_rep_id, job_id FROM estimates WHERE id = $1`, [EST]);
    expect(after).toEqual({ sales_rep_id: REP, job_id: JOB });
  });

  it('0105 and 0106: a credit memo has a P.O. number and a purchase order Ship Via and F.O.B., empty on old rows', async () => {
    expect((await columns(client, 'credit_memos')).po_number).toMatchObject({ type: 'varchar(100)', nullable: 'YES', def: null });
    const po = await columns(client, 'purchase_orders');
    expect(po.ship_via).toMatchObject({ type: 'varchar(100)', nullable: 'YES', def: null });
    expect(po.fob).toMatchObject({ type: 'varchar(100)', nullable: 'YES', def: null });
    expect(await q(client, `SELECT total, po_number FROM credit_memos WHERE id = $1`, [CM])).toEqual([{ total: '20.00', po_number: null }]);
    expect(await q(client, `SELECT total, ship_via, fob FROM purchase_orders WHERE id = $1`, [PO])).toEqual([
      { total: '50.00', ship_via: null, fob: null },
    ]);
  });

  it('0107: an invoice line has a nullable service date, empty on an old line', async () => {
    expect((await columns(client, 'invoice_lines')).service_date).toMatchObject({
      type: 'timestamp without time zone',
      nullable: 'YES',
      def: null,
    });
    const [line] = await q(client, `SELECT quantity, amount, service_date FROM invoice_lines WHERE id = $1`, [INV_LINE]);
    expect(line).toEqual({ quantity: '2.0000', amount: '120.00', service_date: null });
  });

  it('0108: an expense report gets a version that moves on every change', async () => {
    expect((await columns(client, 'expense_reports')).updated_at).toMatchObject({ type: 'timestamp without time zone', nullable: 'NO' });
    const trig = await q(
      client,
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'expense_reports'::regclass AND NOT tgisinternal AND tgname = 'bka_version_expense_reports'`,
    );
    expect(trig.length).toBe(1);
    const before = (await q<{ updated_at: Date }>(client, `SELECT updated_at FROM expense_reports WHERE id = $1`, [ER]))[0].updated_at;
    expect(before).toBeInstanceOf(Date);
    await client.query(`UPDATE expense_reports SET status = 'approved' WHERE id = $1`, [ER]);
    const after = (await q<{ updated_at: Date; total: string; title: string }>(client, `SELECT updated_at, total, title FROM expense_reports WHERE id = $1`, [ER]))[0];
    expect(after.updated_at.getTime()).toBeGreaterThan(before.getTime());
    expect(after).toMatchObject({ total: '45.00', title: 'March trip' });
    // A new report gets a version too.
    await client.query(`INSERT INTO expense_reports (company_id, employee_id, title) VALUES ($1, $2, 'April')`, [C1, EMP]);
    const [april] = await q<{ updated_at: Date | null }>(client, `SELECT updated_at FROM expense_reports WHERE title = 'April'`);
    expect(april.updated_at).toBeInstanceOf(Date);
  });

  it('declares every foreign key the migrations name, and running the five again changes nothing', async () => {
    expect(await foreignKeyGaps(async (text) => (await client.query(text)).rows as never, REAL)).toEqual([]);
    const snapshot = async () =>
      JSON.stringify([
        await q(client, `SELECT * FROM estimates ORDER BY id`),
        await q(client, `SELECT * FROM credit_memos ORDER BY id`),
        await q(client, `SELECT * FROM purchase_orders ORDER BY id`),
        await q(client, `SELECT * FROM invoice_lines ORDER BY id`),
        await q(client, `SELECT * FROM expense_reports ORDER BY id`),
        await q(client, `SELECT tgname FROM pg_trigger WHERE tgname LIKE 'bka_version_%' ORDER BY tgname`),
      ]);
    const before = await snapshot();
    for (const tag of TAGS) for (const stmt of statementsOf(tag)) await client.exec(stmt);
    expect(await snapshot()).toBe(before);
  });
});
