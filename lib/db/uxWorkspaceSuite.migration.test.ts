/**
 * Migration 0114 (UX Workspace Suite — review_tickmarks, split_templates, companies.accent_color):
 *  - journal entry 114 follows 113 with statement breakpoints and a strictly newer timestamp;
 *  - fresh DB creates review_tickmarks, split_templates, indexes, ON DELETE CASCADE company FKs,
 *    and nullable companies.accent_color matching lib/db/schema.ts and ledgerGuards foreignKeyGaps;
 *  - unique constraint on review_tickmarks(company_id, entity_type, entity_key) enforces one row
 *    per entity per company and supports upsert;
 *  - deleting a company cascades to its review_tickmarks and split_templates without affecting
 *    other companies;
 *  - companies.accent_color round-trips cleanly (null -> hex -> null);
 *  - upgrading a DB at 0113 -> 0114 preserves existing companies and adds the new schema;
 *  - re-running every migration statement is idempotent.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import * as schema from '@/lib/db/schema';
import { companies, reviewTickmarks, splitTemplates } from '@/lib/db/schema';
import { latestShippedMigrationAt } from '@/lib/db';
import { foreignKeyGaps } from '@/lib/db/ledgerGuards';
import type { SplitTemplateLine } from '@/lib/types/uxSuite';

const REAL = path.resolve(process.cwd(), 'drizzle');
const MIGRATION = path.join(REAL, '0114_ux_workspace_suite.sql');

const U1 = '11111111-1111-4111-8111-111111111114';
const C1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa114';
const C2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb114';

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

function statements0114(): string[] {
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

async function columns(client: PGlite, table: string): Promise<string[]> {
  const res = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY column_name`,
    [table],
  );
  return res.rows.map((r) => r.column_name);
}

describe('migration 0114 — UX Workspace Suite', { timeout: 120_000 }, () => {
  it('is registered after 0113 in _journal.json with a newer timestamp and statement breakpoints', () => {
    const journal = JSON.parse(fs.readFileSync(path.join(REAL, 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; when: number; tag: string; breakpoints: boolean }>;
    };
    const entry = journal.entries.find((e) => e.tag === '0114_ux_workspace_suite');
    const prev = journal.entries.find((e) => e.idx === 113);
    expect(entry).toMatchObject({ idx: 114, breakpoints: true });
    expect(prev).toBeDefined();
    expect(entry!.when).toBeGreaterThan(prev!.when);
    expect(fs.existsSync(MIGRATION)).toBe(true);
    expect(latestShippedMigrationAt(REAL)).toBeGreaterThanOrEqual(entry!.when);

    const older = migrationsBefore(114);
    try {
      expect(latestShippedMigrationAt(older)).toBe(prev!.when);
    } finally {
      fs.rmSync(older, { recursive: true, force: true });
    }
  });

  describe('fresh database', () => {
    let client: PGlite;
    let db: Awaited<ReturnType<typeof memoryDb>>['db'];

    beforeAll(async () => {
      ({ client, db } = await memoryDb());
      await migrate(db, { migrationsFolder: REAL });
      await client.exec(`
        INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'm114@test.local', 'Owner', 'x');
        INSERT INTO companies (id, name, owner_id) VALUES
          ('${C1}', 'Alpha Suite Co', '${U1}'),
          ('${C2}', 'Beta Suite Co', '${U1}');
      `);
    });

    afterAll(async () => {
      await client.close();
    });

    it('creates review_tickmarks, split_templates, indexes, cascade FKs, and companies.accent_color matching Drizzle schema', async () => {
      expect(await columns(client, 'review_tickmarks')).toEqual([
        'client_answer',
        'client_question',
        'company_id',
        'created_at',
        'entity_key',
        'entity_type',
        'id',
        'note',
        'status',
        'updated_at',
        'updated_by',
      ]);
      expect(await columns(client, 'split_templates')).toEqual([
        'company_id',
        'created_at',
        'description',
        'id',
        'is_active',
        'lines_json',
        'mode',
        'name',
        'updated_at',
      ]);

      const accentCol = (
        await client.query<{ data_type: string; is_nullable: string }>(
          `SELECT data_type, is_nullable FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'companies' AND column_name = 'accent_color'`,
        )
      ).rows[0];
      expect(accentCol).toEqual({ data_type: 'text', is_nullable: 'YES' });

      const idx = (
        await client.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef FROM pg_indexes
            WHERE tablename IN ('review_tickmarks', 'split_templates')
            ORDER BY indexname`,
        )
      ).rows;
      const byName = new Map(idx.map((r) => [r.indexname, r.indexdef]));
      expect(byName.get('review_tickmarks_company_entity_uq')).toMatch(
        /UNIQUE.*\(company_id, entity_type, entity_key\)/,
      );
      expect(byName.get('review_tickmarks_company_status_idx')).toMatch(/\(company_id, status\)/);
      expect(byName.get('split_templates_company_active_idx')).toMatch(/\(company_id, is_active\)/);

      const fks = (
        await client.query<{ tbl: string; def: string }>(
          `SELECT conrelid::regclass::text AS tbl, pg_get_constraintdef(oid) AS def
             FROM pg_constraint
            WHERE contype = 'f' AND conrelid::regclass::text IN ('review_tickmarks', 'split_templates')
            ORDER BY 1`,
        )
      ).rows;
      expect(fks).toEqual([
        { tbl: 'review_tickmarks', def: 'FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE' },
        { tbl: 'split_templates', def: 'FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE' },
      ]);

      // Drizzle schema selects succeed with every declared column.
      await expect(db.select().from(reviewTickmarks)).resolves.toEqual([]);
      await expect(db.select().from(splitTemplates)).resolves.toEqual([]);
      expect((await db.select().from(companies)).length).toBe(2);

      // Ledger guards' FK parser matches the live database with zero gaps.
      expect(await foreignKeyGaps(async (text) => (await client.query(text)).rows as never, REAL)).toEqual([]);
    });

    it('enforces uniqueness on review_tickmarks(company_id, entity_type, entity_key) and supports upsert', async () => {
      const [inserted] = await db
        .insert(reviewTickmarks)
        .values({
          companyId: C1,
          entityType: 'journal_line',
          entityKey: 'line-001',
          status: 'needs_client',
          note: 'Confirm invoice attachment',
          clientQuestion: 'Is this travel or meals?',
          updatedBy: 'CPA Jane',
        })
        .returning();

      expect(inserted).toMatchObject({
        companyId: C1,
        entityType: 'journal_line',
        entityKey: 'line-001',
        status: 'needs_client',
        note: 'Confirm invoice attachment',
        clientQuestion: 'Is this travel or meals?',
        clientAnswer: null,
        updatedBy: 'CPA Jane',
      });
      expect(inserted.createdAt).toBeInstanceOf(Date);
      expect(inserted.updatedAt).toBeInstanceOf(Date);

      // Duplicate (company_id, entity_type, entity_key) fails.
      await expect(
        db.insert(reviewTickmarks).values({
          companyId: C1,
          entityType: 'journal_line',
          entityKey: 'line-001',
          status: 'reviewed',
        }),
      ).rejects.toThrow();

      // Same entity_key with different entity_type or different company_id succeeds.
      await expect(
        db.insert(reviewTickmarks).values({
          companyId: C1,
          entityType: 'journal_entry',
          entityKey: 'line-001',
          status: 'reviewed',
        }),
      ).resolves.toBeDefined();
      await expect(
        db.insert(reviewTickmarks).values({
          companyId: C2,
          entityType: 'journal_line',
          entityKey: 'line-001',
          status: 'adjusted',
        }),
      ).resolves.toBeDefined();

      // Upsert on conflict updates cleanly.
      const [upserted] = await db
        .insert(reviewTickmarks)
        .values({
          companyId: C1,
          entityType: 'journal_line',
          entityKey: 'line-001',
          status: 'reviewed',
          clientAnswer: 'Client confirmed meals',
        })
        .onConflictDoUpdate({
          target: [reviewTickmarks.companyId, reviewTickmarks.entityType, reviewTickmarks.entityKey],
          set: { status: 'reviewed', clientAnswer: 'Client confirmed meals', updatedAt: new Date() },
        })
        .returning();
      expect(upserted.id).toBe(inserted.id);
      expect(upserted.status).toBe('reviewed');
      expect(upserted.clientAnswer).toBe('Client confirmed meals');
    });

    it('round-trips split_templates with defaults and companies.accent_color', async () => {
      const lines: SplitTemplateLine[] = [
        { accountId: 'acct-rent', percent: 60, memo: 'Office space' },
        { accountId: 'acct-warehouse', percent: 40, memo: 'Warehouse share' },
      ];
      const [tpl] = await db
        .insert(splitTemplates)
        .values({
          companyId: C1,
          name: 'Monthly Rent 60/40',
          description: 'Standard HQ / warehouse split',
          linesJson: JSON.stringify(lines),
        })
        .returning();
      expect(tpl).toMatchObject({
        companyId: C1,
        name: 'Monthly Rent 60/40',
        mode: 'percent',
        isActive: true,
      });
      expect(JSON.parse(tpl.linesJson)).toEqual(lines);

      await db.insert(splitTemplates).values({
        companyId: C2,
        name: 'Beta Fixed Split',
        mode: 'fixed',
        linesJson: JSON.stringify([{ accountId: 'acct-util', amount: '125.00' }]),
        isActive: false,
      });

      // companies.accent_color round-trip: null -> hex -> null
      const [before] = await db.select().from(companies).where(eq(companies.id, C1));
      expect(before.accentColor).toBeNull();

      await db.update(companies).set({ accentColor: '#0f766e' }).where(eq(companies.id, C1));
      const [colored] = await db.select().from(companies).where(eq(companies.id, C1));
      expect(colored.accentColor).toBe('#0f766e');

      await db.update(companies).set({ accentColor: null }).where(eq(companies.id, C1));
      const [cleared] = await db.select().from(companies).where(eq(companies.id, C1));
      expect(cleared.accentColor).toBeNull();
    });

    it('cascades deletes on company deletion to review_tickmarks and split_templates', async () => {
      // Confirm C1 and C2 both currently have rows in both tables.
      expect((await db.select().from(reviewTickmarks).where(eq(reviewTickmarks.companyId, C1))).length).toBeGreaterThan(0);
      expect((await db.select().from(splitTemplates).where(eq(splitTemplates.companyId, C1))).length).toBeGreaterThan(0);
      expect((await db.select().from(reviewTickmarks).where(eq(reviewTickmarks.companyId, C2))).length).toBe(1);
      expect((await db.select().from(splitTemplates).where(eq(splitTemplates.companyId, C2))).length).toBe(1);

      // Delete C1 and verify cascade removes C1 rows while keeping C2 rows intact.
      await db.delete(companies).where(eq(companies.id, C1));

      expect(await db.select().from(reviewTickmarks).where(eq(reviewTickmarks.companyId, C1))).toEqual([]);
      expect(await db.select().from(splitTemplates).where(eq(splitTemplates.companyId, C1))).toEqual([]);
      expect(await db.select().from(reviewTickmarks).where(eq(reviewTickmarks.companyId, C2))).toHaveLength(1);
      expect(await db.select().from(splitTemplates).where(eq(splitTemplates.companyId, C2))).toHaveLength(1);
    });
  });

  describe('upgrade from 0113 to 0114', () => {
    let client: PGlite;
    let db: Awaited<ReturnType<typeof memoryDb>>['db'];
    let preDir: string;

    beforeAll(async () => {
      preDir = migrationsBefore(114);
      ({ client, db } = await memoryDb());
      await migrate(db, { migrationsFolder: preDir });

      // Before 0114: new tables and accent_color column do not exist.
      expect(await columns(client, 'review_tickmarks')).toEqual([]);
      expect(await columns(client, 'split_templates')).toEqual([]);
      expect(await columns(client, 'companies')).not.toContain('accent_color');

      await client.exec(`
        INSERT INTO users (id, email, name, password_hash) VALUES ('${U1}', 'upgrade114@test.local', 'Owner', 'x');
        INSERT INTO companies (id, name, owner_id) VALUES ('${C1}', 'Legacy Co', '${U1}');
      `);

      // Upgrade via standard migrator.
      await migrate(db, { migrationsFolder: REAL });
    });

    afterAll(async () => {
      await client.close();
      fs.rmSync(preDir, { recursive: true, force: true });
    });

    it('preserves existing company rows with null accent_color and enables the new tables', async () => {
      const [co] = await db.select().from(companies).where(eq(companies.id, C1));
      expect(co.name).toBe('Legacy Co');
      expect(co.accentColor).toBeNull();

      await db.update(companies).set({ accentColor: '#1d4ed8' }).where(eq(companies.id, C1));
      await db.insert(reviewTickmarks).values({
        companyId: C1,
        entityType: 'report_row',
        entityKey: 'pnl:6400',
        status: 'reviewed',
        note: 'Tied to lease schedule',
      });
      await db.insert(splitTemplates).values({
        companyId: C1,
        name: 'Utilities Split',
        mode: 'percent',
        linesJson: JSON.stringify([{ accountId: 'a1', percent: 50 }, { accountId: 'a2', percent: 50 }]),
      });

      expect((await db.select().from(companies).where(eq(companies.id, C1)))[0].accentColor).toBe('#1d4ed8');
      expect(await db.select().from(reviewTickmarks)).toHaveLength(1);
      expect(await db.select().from(splitTemplates)).toHaveLength(1);
    });

    it('is idempotent when re-executed', async () => {
      for (const stmt of statements0114()) {
        await client.exec(stmt);
      }
      expect((await db.select().from(companies).where(eq(companies.id, C1)))[0].accentColor).toBe('#1d4ed8');
      expect(await db.select().from(reviewTickmarks)).toHaveLength(1);
      expect(await db.select().from(splitTemplates)).toHaveLength(1);
    });
  });
});
