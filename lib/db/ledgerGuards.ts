/**
 * Ledger guards on EVERY company-file open (and after every restore).
 *
 * The ledger invariants live in the database as `bka_*` triggers and functions
 * (drizzle/0017_team_ledger.sql, drizzle/0025_wave2_foundation.sql, and any later migration that
 * adds a `bka_*` guard). The migrator only runs a migration once, so a company file whose guards
 * were disabled, dropped or replaced offline (PGlite runs as superuser, so raw SQL can do that)
 * would otherwise stay unguarded forever — and could be imported through a full .bka restore.
 *
 * `ensureLedgerGuards` re-runs every guard statement from the migration files (functions are
 * CREATE OR REPLACE'd, triggers dropped and recreated, then ENABLE ALWAYS) in one transaction, so
 * after it returns the guards are exactly the ones this version of the app ships, whatever the
 * file contained. It also switches disabled foreign-key triggers back on and re-adds every
 * foreign key the migrations declare that was dropped, made NOT VALID or given other delete
 * rules offline (journal lines to their entry and account included). It is idempotent and runs
 * on every open (lib/db/index.ts).
 *
 * `checkLedgerHealth` is a company-agnostic SQL check of the books themselves: every posted
 * entry balanced and well-formed, no line on another company's account or a non-posting
 * account, every cached account balance equal to its ledger balance, every guard present and
 * enabled. The open path refuses a file with a damaged ledger (QuickBooks likewise refuses to
 * open a damaged file); restore refuses any problem at all and rolls back.
 *
 * A company file from someone else is a whole database folder, so it can also carry code and
 * settings of its own beyond the ledger tables (examined 2026-12-20, see "A company file from
 * someone else" below): `neutralizeServerConfig` runs before the database starts,
 * `ensureLedgerGuards` removes what Ironbooks does not ship, and `checkLedgerHealth` refuses
 * whatever is left.
 *
 * Dependency-free apart from the database driver, so lib/db/index.ts can use it without pulling
 * in the service layer.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { PGlite } from '@electric-sql/pglite';

/** A raw PGlite client (or transaction) — only query/exec are needed. */
type Raw = Pick<PGlite, 'query' | 'exec'>;

// The docnum_* function and triggers (0025) are re-installed too: they run on every sales
// document, so a file from someone else could otherwise give them a body of its own.
const GUARD_STATEMENT = [
  /^CREATE\s+OR\s+REPLACE\s+FUNCTION\s+(?:bka|docnum)_\w+/i,
  /^DROP\s+TRIGGER\s+IF\s+EXISTS\s+(?:bka|docnum)_\w+/i,
  /^CREATE\s+(CONSTRAINT\s+)?TRIGGER\s+(?:bka|docnum)_\w+/i,
  /^ALTER\s+TABLE\s+\S+\s+ENABLE\s+ALWAYS\s+TRIGGER\s+bka_\w+/i,
];

export interface LedgerGuardPlan {
  /** Guard DDL in migration order (later migrations' redefinitions win). */
  statements: string[];
  /** Every bka_* trigger name the migrations create. */
  triggers: string[];
  /** Every foreign key the migrations declare (deduplicated by table/columns/target). */
  foreignKeys: ForeignKeySpec[];
}

/** A foreign key declared by the migrations. */
export interface ForeignKeySpec {
  /** Constraint name the migration gives it (null = the database picks one). */
  name: string | null;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
  /** pg_constraint.confdeltype / confupdtype codes: a no action, r restrict, c cascade, n set null, d set default. */
  onDelete: string;
  onUpdate: string;
}

const planCache = new Map<string, LedgerGuardPlan>();

/** Drop leading blank / comment lines (comments inside function bodies are kept). */
function stripLeadingComments(chunk: string): string {
  const lines = chunk.split(/\r?\n/);
  while (lines.length && (lines[0].trim() === '' || lines[0].trim().startsWith('--'))) lines.shift();
  return lines.join('\n').trim();
}

/** Migration files in journal order (falls back to sorted file names). */
function migrationFiles(folder: string): string[] {
  const journal = path.join(folder, 'meta', '_journal.json');
  try {
    const entries = (JSON.parse(fs.readFileSync(journal, 'utf8')) as { entries: Array<{ idx: number; tag: string }> })
      .entries
      .slice()
      .sort((a, b) => a.idx - b.idx);
    return entries.map((e) => path.join(folder, `${e.tag}.sql`)).filter((f) => fs.existsSync(f));
  } catch {
    return fs
      .readdirSync(folder)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .map((f) => path.join(folder, f));
  }
}

/** The guard statements shipped in `migrationsFolder` (parsed once per folder). */
export function ledgerGuardPlan(migrationsFolder: string): LedgerGuardPlan {
  const key = path.resolve(migrationsFolder);
  const cached = planCache.get(key);
  if (cached) return cached;
  if (!fs.existsSync(key)) return { statements: [], triggers: [], foreignKeys: [] };
  const statements: string[] = [];
  const triggers = new Set<string>();
  const foreignKeys = new Map<string, ForeignKeySpec>();
  for (const file of migrationFiles(key)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const fk of parseForeignKeys(text)) {
      const k = fkKey(fk);
      if (!foreignKeys.has(k)) foreignKeys.set(k, fk);
    }
    for (const raw of text.split('--> statement-breakpoint')) {
      const stmt = stripLeadingComments(raw);
      if (!stmt || !GUARD_STATEMENT.some((re) => re.test(stmt))) continue;
      statements.push(stmt);
      const created = /^CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+(bka_\w+)/i.exec(stmt);
      if (created) triggers.add(created[1]);
    }
  }
  const plan = {
    statements,
    triggers: [...triggers].sort(),
    foreignKeys: [...foreignKeys.values()].sort((a, b) => fkKey(a).localeCompare(fkKey(b))),
  };
  planCache.set(key, plan);
  return plan;
}

async function rows<T>(db: Raw, text: string): Promise<T[]> {
  const res = await db.query<T>(text);
  return res.rows;
}

/**
 * Re-install every ledger guard from the migration files, force every bka_* trigger to
 * ENABLE ALWAYS, and switch every other disabled trigger (including the database's internal
 * foreign-key triggers) back on. Runs in one transaction: either every guard is (re)installed or nothing changes
 * and the error propagates (the caller must then refuse the file).
 */
export async function ensureLedgerGuards(client: PGlite, migrationsFolder: string): Promise<void> {
  const plan = ledgerGuardPlan(migrationsFolder);
  if (!plan.statements.length && !plan.foreignKeys.length) return;
  // Settings that change what the app's SQL does are set back for this session (PGlite is one
  // session, so they hold until the file is closed).
  await applySafeSessionSettings(client);
  await client.transaction(async (tx) => {
    // Event triggers first: they would otherwise run on the re-install below.
    await removeForeignObjects(tx, migrationsFolder, ['event trigger']);
    for (const stmt of plan.statements) await tx.exec(stmt);
    // Belt and braces: a guard trigger a migration forgot to ENABLE ALWAYS (or one left in
    // origin/replica/disabled mode) is switched to ALWAYS too.
    const off = await rows<{ tbl: string; tgname: string }>(
      tx,
      `SELECT c.relname AS tbl, t.tgname
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND t.tgname LIKE 'bka\\_%' AND t.tgenabled <> 'A'`,
    );
    for (const r of off) {
      await tx.exec(`ALTER TABLE ${qi(r.tbl)} ENABLE ALWAYS TRIGGER ${qi(r.tgname)}`);
    }
    // `ALTER TABLE ... DISABLE TRIGGER ALL` (the usual offline tampering) also switches off the
    // database's own foreign-key triggers (RI_ConstraintTrigger_*). With those off, a journal line
    // can point at an entry or account that does not exist. Switch every disabled trigger back on
    // (internal ones in disabled or replica-only mode too; PGlite runs as superuser, which
    // enabling internal triggers requires).
    const disabled = await rows<{ nsp: string; tbl: string; tgname: string }>(tx, DISABLED_TRIGGERS_SQL);
    for (const r of disabled) {
      await tx.exec(`ALTER TABLE ${qi(r.nsp)}.${qi(r.tbl)} ENABLE TRIGGER ${qi(r.tgname)}`);
    }
    // A foreign key DROPPED offline leaves no trigger to switch back on: re-add every key the
    // migrations declare (journal lines to their entry and account included). Keys that cannot
    // be re-added because orphan rows exist stay missing and make checkLedgerHealth refuse the file.
    await restoreForeignKeys(tx, migrationsFolder);
    // Triggers added offline to the ledger tables (anything the migrations don't ship) could
    // rewrite postings behind the guards' back: remove them.
    for (const t of await extraLedgerTriggers(<T,>(q: string) => rows<T>(tx, q), migrationsFolder)) {
      console.error(`[db] removing unexpected trigger ${t.tgname} on ${t.tbl}`);
      await tx.exec(`DROP TRIGGER IF EXISTS ${qi(t.tgname)} ON ${qi(t.tbl)}`);
    }
    // Code a company file from someone else brought along anywhere else (triggers on other
    // tables, rules, functions and operators that take over from built-in ones, ...): remove it.
    // What cannot be removed stays, and checkLedgerHealth then refuses the file.
    await removeForeignObjects(tx, migrationsFolder);
  });
}

// ---------------------------------------------------------------------------
// Foreign keys declared by the migrations
// ---------------------------------------------------------------------------

/** Structural identity of a foreign key (names are ignored: inline REFERENCES get database-chosen names). */
function fkKey(fk: Pick<ForeignKeySpec, 'table' | 'columns' | 'refTable' | 'refColumns'>): string {
  return `${fk.table}(${fk.columns.join(',')})->${fk.refTable}(${fk.refColumns.join(',')})`;
}

const ACTION_CODE: Record<string, string> = {
  'no action': 'a',
  restrict: 'r',
  cascade: 'c',
  'set null': 'n',
  'set default': 'd',
};

const ACTION_SQL: Record<string, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

/** `"public"."x"` / `"x"` / `x` → `x`. */
function ident(raw: string): string {
  const parts = raw.trim().split('.');
  return parts[parts.length - 1].trim().replace(/^"|"$/g, '');
}

function identList(raw: string): string[] {
  return raw.split(',').map(ident).filter(Boolean);
}

const IDENT = String.raw`(?:"[^"]+"|\w+)`;
const QUALIFIED = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;
const ACTION_RE = String.raw`(?:NO\s+ACTION|RESTRICT|CASCADE|SET\s+NULL|SET\s+DEFAULT)`;
const REFS = String.raw`REFERENCES\s+(${QUALIFIED})\s*\(([^)]*)\)((?:\s+ON\s+(?:DELETE|UPDATE)\s+${ACTION_RE})*)`;

function actions(tail: string | undefined): { onDelete: string; onUpdate: string } {
  const del = new RegExp(String.raw`ON\s+DELETE\s+(${ACTION_RE})`, 'i').exec(tail ?? '');
  const upd = new RegExp(String.raw`ON\s+UPDATE\s+(${ACTION_RE})`, 'i').exec(tail ?? '');
  const code = (m: RegExpExecArray | null) => (m ? ACTION_CODE[m[1].toLowerCase().replace(/\s+/g, ' ')] : 'a');
  return { onDelete: code(del), onUpdate: code(upd) };
}

/** Split a CREATE TABLE body at top-level commas. */
function splitTopLevel(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let cur = '';
  for (const ch of body) {
    if (ch === '"') quoted = !quoted;
    if (!quoted) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (ch === ',' && depth === 0) {
        out.push(cur);
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * Every foreign key a migration file declares, in any of the forms the migrations use:
 * table-level `[CONSTRAINT n] FOREIGN KEY (...) REFERENCES ...` inside CREATE TABLE, an inline
 * column `REFERENCES t(c)`, `ALTER TABLE t ADD [CONSTRAINT n] FOREIGN KEY ...` (also inside DO
 * blocks), and `ALTER TABLE t ADD COLUMN c ... REFERENCES t(c)`. lib/db/ledgerGuards.test.ts
 * checks the result equals the keys a freshly migrated database actually has.
 */
export function parseForeignKeys(sqlText: string): ForeignKeySpec[] {
  const text = sqlText.replace(/--[^\n]*/g, ' ');
  const found: ForeignKeySpec[] = [];
  let m: RegExpExecArray | null;

  // CREATE TABLE bodies.
  const create = new RegExp(String.raw`CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(${QUALIFIED})\s*\(`, 'gi');
  const tableLevel = new RegExp(String.raw`^(?:CONSTRAINT\s+(${IDENT})\s+)?FOREIGN\s+KEY\s*\(([^)]*)\)\s*${REFS}`, 'i');
  const inline = new RegExp(String.raw`^(${IDENT})\s[\s\S]*?${REFS}`, 'i');
  while ((m = create.exec(text))) {
    const table = ident(m[1]);
    let depth = 1;
    let quoted = false;
    let i = create.lastIndex;
    for (; i < text.length && depth > 0; i++) {
      const ch = text[i];
      if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === '(') depth++;
      else if (!quoted && ch === ')') depth--;
    }
    for (const raw of splitTopLevel(text.slice(create.lastIndex, i - 1))) {
      const item = raw.trim();
      const t = tableLevel.exec(item);
      if (t) {
        found.push({
          name: t[1] ? ident(t[1]) : null,
          table,
          columns: identList(t[2]),
          refTable: ident(t[3]),
          refColumns: identList(t[4]),
          ...actions(t[5]),
        });
        continue;
      }
      if (/^(?:CONSTRAINT|PRIMARY|UNIQUE|CHECK|EXCLUDE)\b/i.test(item)) continue;
      const c = inline.exec(item);
      if (c) {
        found.push({
          name: null,
          table,
          columns: [ident(c[1])],
          refTable: ident(c[2]),
          refColumns: identList(c[3]),
          ...actions(c[4]),
        });
      }
    }
  }

  // ALTER TABLE t ADD [CONSTRAINT n] FOREIGN KEY ...
  const addFk = new RegExp(
    String.raw`ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(${QUALIFIED})\s+ADD\s+(?:CONSTRAINT\s+(${IDENT})\s+)?FOREIGN\s+KEY\s*\(([^)]*)\)\s*${REFS}`,
    'gi',
  );
  while ((m = addFk.exec(text))) {
    found.push({
      name: m[2] ? ident(m[2]) : null,
      table: ident(m[1]),
      columns: identList(m[3]),
      refTable: ident(m[4]),
      refColumns: identList(m[5]),
      ...actions(m[6]),
    });
  }

  // ALTER TABLE t ADD COLUMN [IF NOT EXISTS] c type ... REFERENCES ...
  const addCol = new RegExp(
    String.raw`ALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(${QUALIFIED})\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?(${IDENT})\s[^;]*?${REFS}`,
    'gi',
  );
  while ((m = addCol.exec(text))) {
    found.push({
      name: null,
      table: ident(m[1]),
      columns: [ident(m[2])],
      refTable: ident(m[3]),
      refColumns: identList(m[4]),
      ...actions(m[5]),
    });
  }
  return found;
}

interface ActualForeignKey {
  conname: string;
  tbl: string;
  cols: string;
  ref: string;
  refcols: string;
  convalidated: boolean;
  confdeltype: string;
  confupdtype: string;
}

const ACTUAL_FKS_SQL = `
  SELECT c.conname, tc.relname AS tbl, rc.relname AS ref, c.convalidated,
         c.confdeltype::text AS confdeltype, c.confupdtype::text AS confupdtype,
         (SELECT string_agg(a.attname::text, ',' ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum) AS cols,
         (SELECT string_agg(a.attname::text, ',' ORDER BY k.ord)
            FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.attnum) AS refcols
    FROM pg_constraint c
    JOIN pg_class tc ON tc.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = tc.relnamespace
    JOIN pg_class rc ON rc.oid = c.confrelid
   WHERE c.contype = 'f' AND n.nspname = 'public'`;

export interface ForeignKeyGap {
  spec: ForeignKeySpec;
  /**
   * missing: no such key; unvalidated: present but NOT VALID; altered: present with other
   * ON DELETE/UPDATE rules; extra: the declared key is there, but an undeclared look-alike on the
   * same columns and target with other rules (e.g. an added ON DELETE CASCADE) sits next to it.
   */
  state: 'missing' | 'unvalidated' | 'altered' | 'extra';
  /** Existing constraints on the same columns and target. */
  existing: ActualForeignKey[];
}

/** Run a raw query and return its rows (lets raw PGlite and drizzle callers share the check). */
export type RowQuery = <T>(text: string) => Promise<T[]>;

/**
 * Foreign keys the migrations declare that this database does not enforce exactly as declared
 * (missing, NOT VALID, or with other ON DELETE / ON UPDATE rules). Only keys whose table and
 * target both exist are considered.
 */
export async function foreignKeyGaps(query: RowQuery, migrationsFolder: string): Promise<ForeignKeyGap[]> {
  const expected = ledgerGuardPlan(migrationsFolder).foreignKeys;
  if (!expected.length) return [];
  const actual = await query<ActualForeignKey>(ACTUAL_FKS_SQL);
  const tables = new Set(
    (
      await query<{ relname: string }>(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
      )
    ).map((r) => r.relname),
  );
  const byKey = new Map<string, ActualForeignKey[]>();
  for (const a of actual) {
    const k = fkKey({ table: a.tbl, columns: a.cols.split(','), refTable: a.ref, refColumns: a.refcols.split(',') });
    byKey.set(k, [...(byKey.get(k) ?? []), a]);
  }
  const gaps: ForeignKeyGap[] = [];
  for (const spec of expected) {
    if (!tables.has(spec.table) || !tables.has(spec.refTable)) continue;
    const same = byKey.get(fkKey(spec)) ?? [];
    const exact = same.filter((a) => a.confdeltype === spec.onDelete && a.confupdtype === spec.onUpdate);
    if (exact.some((a) => a.convalidated)) {
      // The declared key is enforced, but a second key on the same link with other rules would
      // still fire (an extra ON DELETE CASCADE deletes rows the declared key protects).
      if (exact.length < same.length) gaps.push({ spec, state: 'extra', existing: same.filter((a) => !exact.includes(a)) });
      continue;
    }
    gaps.push({ spec, state: exact.length ? 'unvalidated' : same.length ? 'altered' : 'missing', existing: same });
  }
  return gaps;
}

/** Plain-language summary of foreign-key gaps (null when there are none). */
export function describeForeignKeyGaps(gaps: ForeignKeyGap[]): string | null {
  if (!gaps.length) return null;
  const label = (g: ForeignKeyGap) =>
    `${g.spec.table}.${g.spec.columns.join('+')} to ${g.spec.refTable}${g.state === 'extra' ? ' (an extra link with other delete rules was added)' : ''}`;
  const ledgerFirst = [
    ...gaps.filter((g) => g.spec.table === 'journal_entry_lines'),
    ...gaps.filter((g) => g.spec.table !== 'journal_entry_lines'),
  ];
  return `${gaps.length} link${gaps.length === 1 ? '' : 's'} between records ${
    gaps.length === 1 ? 'is' : 'are'
  } not enforced, so a record could point at one that does not exist (${sample(ledgerFirst.map(label))}).`;
}

function lit(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * Put back every foreign key the migrations declare that is missing, NOT VALID, or carries other
 * ON DELETE / ON UPDATE rules. Each fix runs in its own savepoint: a key that cannot be re-added
 * (orphan rows exist) is left missing, and checkLedgerHealth then reports it, plus the orphans,
 * so the file is refused instead of opened half-guarded.
 */
async function restoreForeignKeys(tx: Raw, migrationsFolder: string): Promise<void> {
  const gaps = await foreignKeyGaps(<T,>(t: string) => rows<T>(tx, t), migrationsFolder);
  let n = 0;
  for (const gap of gaps) {
    const { spec } = gap;
    const sp = `bka_fk_${++n}`;
    await tx.exec(`SAVEPOINT ${sp}`);
    try {
      if (gap.state === 'extra') {
        // Keep the declared key; drop only the undeclared look-alikes with other rules.
        for (const e of gap.existing) await tx.exec(`ALTER TABLE ${qi(spec.table)} DROP CONSTRAINT ${qi(e.conname)}`);
      } else if (gap.state === 'unvalidated') {
        for (const e of gap.existing) {
          if (e.convalidated || e.confdeltype !== spec.onDelete || e.confupdtype !== spec.onUpdate) continue;
          await tx.exec(`ALTER TABLE ${qi(spec.table)} VALIDATE CONSTRAINT ${qi(e.conname)}`);
        }
      } else {
        // Drop look-alikes with other rules (e.g. ON DELETE CASCADE slipped in), then add the declared key.
        for (const e of gap.existing) await tx.exec(`ALTER TABLE ${qi(spec.table)} DROP CONSTRAINT ${qi(e.conname)}`);
        let name = '';
        if (spec.name) {
          const [taken] = await rows<{ n: number }>(
            tx,
            `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = ${lit(spec.name)}`,
          );
          if (!Number(taken?.n ?? 0)) name = `CONSTRAINT ${qi(spec.name)} `;
        }
        await tx.exec(
          `ALTER TABLE ${qi(spec.table)} ADD ${name}FOREIGN KEY (${spec.columns.map(qi).join(', ')}) ` +
            `REFERENCES ${qi(spec.refTable)} (${spec.refColumns.map(qi).join(', ')}) ` +
            `ON DELETE ${ACTION_SQL[spec.onDelete]} ON UPDATE ${ACTION_SQL[spec.onUpdate]}`,
        );
      }
      await tx.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      await tx.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      await tx.exec(`RELEASE SAVEPOINT ${sp}`);
      console.error(`[db] could not restore the record link ${fkKey(spec)}:`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * The ledger tables: the only triggers allowed on them are the bka_* guards the migrations ship.
 * (Other tables carry app triggers such as docnum_*; those aren't ledger-critical.)
 */
export const LEDGER_TABLES = ['journal_entries', 'journal_entry_lines', 'accounts', 'journal_item_applications'] as const;

const triggerNameCache = new Map<string, Set<string>>();

/**
 * Every trigger any migration creates, as `table.trigger` pairs (bka_* guards and others, e.g.
 * the docnum_* triggers). Keyed by table as well as name: a trigger that
 * borrows a shipped trigger's name but sits on a different table is still an unexpected trigger.
 */
export function migrationTriggerNames(migrationsFolder: string): Set<string> {
  const key = path.resolve(migrationsFolder);
  const cached = triggerNameCache.get(key);
  if (cached) return cached;
  const names = new Set<string>();
  if (fs.existsSync(key)) {
    const re =
      /CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+("(?:[^"]|"")+"|\w+)[\s\S]*?\bON\s+(?:ONLY\s+)?(?:(?:"public"|public)\.)?("(?:[^"]|"")+"|\w+)/gi;
    for (const file of migrationFiles(key)) {
      const text = fs.readFileSync(file, 'utf8').replace(/--[^\n]*/g, ' ');
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) names.add(triggerKey(sqlIdent(m[2]), sqlIdent(m[1])));
    }
  }
  triggerNameCache.set(key, names);
  return names;
}

/**
 * The name Postgres stores for an identifier as written in SQL: unquoted names fold to lower
 * case, quoted names are kept exactly (with "" unescaped). Quoted names are case-sensitive, so
 * "BKA_JEL_BALANCED" is a different trigger from bka_jel_balanced.
 */
function sqlIdent(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/""/g, '"');
  return raw.toLowerCase();
}

/** Exact, case-sensitive `table.trigger` key; names from pg_catalog are compared as stored. */
function triggerKey(table: string, trigger: string): string {
  return `${table}.${trigger}`;
}

/** Non-internal triggers on the ledger tables that no migration creates (added offline). */
export async function extraLedgerTriggers(
  query: RowQuery,
  migrationsFolder: string,
): Promise<Array<{ tbl: string; tgname: string }>> {
  const known = migrationTriggerNames(migrationsFolder);
  if (!known.size) return []; // no migrations folder: nothing to compare against
  const found = await query<{ tbl: string; tgname: string }>(
    `SELECT c.relname AS tbl, t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname = 'public'
        AND c.relname IN (${LEDGER_TABLES.map((x) => `'${x}'`).join(', ')})
      ORDER BY c.relname, t.tgname`,
  );
  return found.filter((t) => !known.has(triggerKey(t.tbl, t.tgname)));
}

// ---------------------------------------------------------------------------
// A company file from someone else: code and settings beyond the ledger tables
// ---------------------------------------------------------------------------
//
// Examined 2026-12-20 on PGlite 0.5.1 (PostgreSQL 18.3), which runs every statement as a superuser
// with allow_system_table_mods on. A company file is the whole database folder, so a file made by
// someone else can carry, besides its data (each item below was tried on a real database):
//  - Settings in postgresql.conf and postgresql.auto.conf, and files they include, which PGlite
//    reads at start: session_replication_role = replica switches off every foreign key, and
//    shared/session/local_preload_libraries make it load a library from a path in the folder.
//    PGlite pins search_path on its command line and ignores ALTER DATABASE / ROLE ... SET.
//    -> neutralizeServerConfig keeps only the settings initdb writes, before the database starts,
//       and SAFE_SESSION_SETTINGS are set again on every open.
//  - Triggers on any table, rules (DO INSTEAD NOTHING on accounts silently drops the balance
//    updates) and event triggers (they run on the guards' own re-install). -> removed.
//  - Functions, operators and casts the app's own SQL picks instead of the built-in ones: a
//    public.lower(varchar), or an = operator for varchar, is a closer match than the built-in text
//    one for every varchar column, so `email = $1` and `lower(email) = ...` answered what the file
//    wanted. Also in the pg_catalog schema itself. -> removed.
//  - New bodies for the functions Ironbooks ships: docnum_fill_ref_number runs on every sales
//    document. -> every shipped function and trigger is installed again (GUARD_STATEMENT).
//  - Views, table inheritance (a child table's rows show in the parent's reads, and the parent's
//    triggers don't fire for them), extensions, languages, operator classes, text search and
//    foreign-data objects. -> views removed; the rest is reported, so the file is refused.
// Not covered (needs a reference copy of the catalog to compare with): built-in catalog rows
// edited in place (UPDATE pg_proc ... works as superuser), and column defaults, checks or index
// expressions of shipped tables changed to other built-in expressions (set_config in a default).

/**
 * Objects with an id below this were made by initdb (FirstNormalObjectId); the rest were added.
 * An oid literal, so `oid >= ...` is the built-in >=(oid, oid) (see the note further down).
 */
const FIRST_ADDED_OID = `'16384'::oid`;

/**
 * The settings PGlite's initdb writes into postgresql.conf: memory, write-ahead log, time zone and
 * locale. None of them changes what the app's SQL means (DateStyle is set again per session).
 */
const INITDB_SETTINGS: ReadonlySet<string> = new Set([
  'max_connections',
  'shared_buffers',
  'dynamic_shared_memory_type',
  'max_wal_size',
  'min_wal_size',
  'log_file_mode',
  'log_timezone',
  'timezone',
  'datestyle',
  'lc_messages',
  'lc_monetary',
  'lc_numeric',
  'lc_time',
  'default_text_search_config',
  'autovacuum_worker_slots',
]);

/** One setting per line as Postgres reads it: name, optional =, one value, optional comment. */
const SETTING_LINE = /^([A-Za-z_][\w.$]*)\s*=?\s*(?:'(?:[^'\\\n]|\\.|'')*'|[^\s#']+)\s*(?:#.*)?$/;

/**
 * Run BEFORE the database starts on `dataDir`: keep only the settings initdb writes in
 * postgresql.conf, and none in postgresql.auto.conf (only ALTER SYSTEM writes there, and Ironbooks
 * never runs it). Every other setting and every include directive is removed; comments and blank
 * lines stay, so a file Ironbooks made is never rewritten. Returns what was removed. Throws when a
 * file that needs changing cannot be written: the database must not start with it.
 */
export function neutralizeServerConfig(dataDir: string): string[] {
  const removed: string[] = [];
  const files: Array<[string, ReadonlySet<string>]> = [
    ['postgresql.conf', INITDB_SETTINGS],
    ['postgresql.auto.conf', new Set()],
  ];
  for (const [name, allowed] of files) {
    const file = path.join(dataDir, name);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // not there (a new company): nothing to read
    }
    // Postgres reads one setting per line; split the same way, keeping each line's ending.
    const lines = text.split(/(?<=\n)/);
    const kept = lines.filter((line) => {
      const body = line.trim();
      if (!body || body.startsWith('#')) return true;
      // Kept only as `name [=] value [# comment]`: nothing else may ride along on the line.
      const m = SETTING_LINE.exec(body);
      if (m && allowed.has(m[1].toLowerCase())) return true;
      removed.push(`${(m?.[1] ?? /^[A-Za-z_][\w.$]*/.exec(body)?.[0] ?? body.slice(0, 40)).toLowerCase()} (${name})`);
      return false;
    });
    if (kept.length !== lines.length) fs.writeFileSync(file, kept.join(''));
  }
  if (removed.length) {
    console.error(`[db] removed database settings the company file brought along: ${removed.join(', ')}`);
  }
  return removed;
}

/**
 * Session settings that change what the app's SQL does, with the value it needs. A company file's
 * own configuration could set any of them; they are set again on every open (ensureLedgerGuards)
 * and checkLedgerHealth refuses a session where one differs.
 */
export const SAFE_SESSION_SETTINGS: Readonly<Record<string, string>> = {
  // replica switches off every foreign key and every trigger not marked ENABLE ALWAYS.
  session_replication_role: 'origin',
  // off makes a backslash in a string literal an escape character.
  standard_conforming_strings: 'on',
  // on makes every save fail.
  default_transaction_read_only: 'off',
  // Another schema first would put its tables and functions in place of the app's.
  search_path: 'public',
  // Dates, intervals and bytes are read back in these formats.
  DateStyle: 'ISO, MDY',
  IntervalStyle: 'postgres',
  bytea_output: 'hex',
};

// The queries below run while added functions and operators may still be in the file, and an
// added one that matches better than the built-in one is the one Postgres picks (a public
// >=(oid, integer) would answer `oid >= 16384`). So every function is named with pg_catalog and
// every comparison has the exact argument types of a built-in operator ('16384'::oid, not 16384).

async function applySafeSessionSettings(db: Raw): Promise<void> {
  for (const [name, value] of Object.entries(SAFE_SESSION_SETTINGS)) {
    await db.query('SELECT pg_catalog.set_config($1::text, $2::text, false)', [name, value]);
  }
  // Ironbooks ships no event trigger: none may run for the rest of the session (PostgreSQL 17+).
  await db.query(
    `SELECT pg_catalog.set_config('event_triggers'::text, 'off'::text, false)
      WHERE pg_catalog.current_setting('event_triggers'::text, true) IS NOT NULL`,
  );
}

/** Session settings that differ from SAFE_SESSION_SETTINGS. */
export async function unsafeSessionSettings(
  query: RowQuery,
): Promise<Array<{ name: string; value: string; expected: string }>> {
  const names = Object.keys(SAFE_SESSION_SETTINGS);
  const current = await query<{ name: string; value: string | null }>(
    `SELECT n AS name, pg_catalog.current_setting(n, true) AS value
       FROM pg_catalog.unnest(ARRAY[${names.map(lit).join(', ')}]::text[]) AS n`,
  );
  return current
    .filter((r) => r.value !== null && r.value !== SAFE_SESSION_SETTINGS[r.name])
    .map((r) => ({ name: r.name, value: r.value ?? '', expected: SAFE_SESSION_SETTINGS[r.name] }));
}

export type ForeignObjectKind =
  | 'event trigger'
  | 'rule'
  | 'trigger'
  | 'view'
  | 'cast'
  | 'operator'
  | 'aggregate'
  | 'function'
  | 'other';

/** A database object Ironbooks does not ship. */
export interface ForeignObject {
  kind: ForeignObjectKind;
  /** Plain description, e.g. "rule keep_balances on accounts". */
  label: string;
  /** The statement that removes it; null when it is only reported (the file is then refused). */
  drop: string | null;
}

/** Removal order: whatever calls a function goes before the function. */
const REMOVAL_ORDER: ForeignObjectKind[] = ['event trigger', 'rule', 'trigger', 'view', 'cast', 'operator', 'aggregate', 'function'];

const shippedFunctionCache = new Map<string, Map<string, string>>();

/** The text between the parenthesis at `open` and its match. */
function parenthesized(text: string, open: number): string {
  let depth = 0;
  let quoted = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '(') depth++;
    else if (!quoted && ch === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Argument types of a CREATE FUNCTION parameter list, as a call signature names them. */
function argTypes(params: string): string[] {
  const out: string[] = [];
  for (const raw of splitTopLevel(params)) {
    let words = raw
      .replace(/\s*(?:\bDEFAULT\b|=)[\s\S]*$/i, '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!words.length) continue;
    const mode = words[0].toUpperCase();
    if (mode === 'OUT') continue; // not part of the signature
    if (mode === 'IN' || mode === 'INOUT' || mode === 'VARIADIC') words = words.slice(1);
    // The migrations name every parameter: `p_entry uuid`.
    out.push(words.length > 1 ? words.slice(1).join(' ') : words[0]);
  }
  return out;
}

/**
 * Every function the migrations leave in place, as name -> `public."name"(type, ...)`, the
 * signature to_regprocedure resolves. A later DROP FUNCTION takes it out again.
 * lib/db/ledgerGuards.hostile.test.ts checks every one resolves on a freshly migrated database.
 */
export function shippedFunctions(migrationsFolder: string): Map<string, string> {
  const key = path.resolve(migrationsFolder);
  const cached = shippedFunctionCache.get(key);
  if (cached) return cached;
  const out = new Map<string, string>();
  if (fs.existsSync(key)) {
    const re =
      /\b(?:(CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION)|DROP\s+FUNCTION(?:\s+IF\s+EXISTS)?)\s+(?:(?:"public"|public)\s*\.\s*)?("(?:[^"]|"")+"|\w+)/gi;
    for (const file of migrationFiles(key)) {
      const text = fs.readFileSync(file, 'utf8').replace(/--[^\n]*/g, ' ');
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        const name = sqlIdent(m[2]);
        if (!m[1]) {
          out.delete(name);
          continue;
        }
        const open = text.indexOf('(', re.lastIndex);
        if (open < 0 || text.slice(re.lastIndex, open).trim()) continue;
        out.set(name, `public.${qi(name)}(${argTypes(parenthesized(text, open)).join(', ')})`);
      }
    }
  }
  shippedFunctionCache.set(key, out);
  return out;
}

/** `name`, or `schema.name` outside public, for messages. */
function shown(nsp: string, name: string): string {
  return nsp === 'public' ? name : `${nsp}.${name}`;
}

/** Added objects of kinds Ironbooks never ships and that are only reported (not removed). */
const OTHER_ADDED_OBJECTS_SQL = `
  SELECT label FROM (
    SELECT pg_catalog.pg_describe_object(o.classid, o.objid, 0) AS label FROM (
      SELECT 'pg_extension'::regclass::oid AS classid, oid AS objid FROM pg_extension WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_language'::regclass::oid, oid FROM pg_language WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_am'::regclass::oid, oid FROM pg_am WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_opclass'::regclass::oid, oid FROM pg_opclass WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_opfamily'::regclass::oid, oid FROM pg_opfamily WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_conversion'::regclass::oid, oid FROM pg_conversion WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_collation'::regclass::oid, oid FROM pg_collation WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_ts_config'::regclass::oid, oid FROM pg_ts_config WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_ts_dict'::regclass::oid, oid FROM pg_ts_dict WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_ts_parser'::regclass::oid, oid FROM pg_ts_parser WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_ts_template'::regclass::oid, oid FROM pg_ts_template WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_foreign_data_wrapper'::regclass::oid, oid FROM pg_foreign_data_wrapper WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_foreign_server'::regclass::oid, oid FROM pg_foreign_server WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_publication'::regclass::oid, oid FROM pg_publication WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_transform'::regclass::oid, oid FROM pg_transform WHERE oid >= ${FIRST_ADDED_OID}
      UNION ALL SELECT 'pg_class'::regclass::oid, oid FROM pg_class WHERE oid >= ${FIRST_ADDED_OID} AND relkind = 'f'
    ) o
    UNION ALL
    SELECT pg_catalog.format('table %s inheriting from %s'::text, inhrelid::regclass, inhparent::regclass) FROM pg_inherits
  ) x
  ORDER BY label`;

/**
 * Database objects this file holds that Ironbooks does not ship: event triggers, rules, triggers
 * on tables other than the ledger tables (those are extraLedgerTriggers), internal triggers that
 * call an added function, views, casts, operators, functions anywhere (an extra overload of a
 * shipped name included), and the reported-only kinds in OTHER_ADDED_OBJECTS_SQL. Read-only.
 */
export async function foreignDatabaseObjects(query: RowQuery, migrationsFolder: string): Promise<ForeignObject[]> {
  const knownTriggers = migrationTriggerNames(migrationsFolder);
  const functions = shippedFunctions(migrationsFolder);
  if (!knownTriggers.size && !functions.size) return []; // no migrations folder: nothing to compare against
  const found: ForeignObject[] = [];

  for (const r of await query<{ evtname: string }>(`SELECT evtname FROM pg_event_trigger ORDER BY evtname`)) {
    found.push({ kind: 'event trigger', label: `event trigger ${r.evtname}`, drop: `DROP EVENT TRIGGER IF EXISTS ${qi(r.evtname)}` });
  }

  for (const r of await query<{ nsp: string; tbl: string; rulename: string }>(
    `SELECT n.nspname AS nsp, c.relname AS tbl, r.rulename
       FROM pg_rewrite r
       JOIN pg_class c ON c.oid = r.ev_class
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE r.oid >= ${FIRST_ADDED_OID} AND r.rulename <> '_RETURN'::name
      ORDER BY 1, 2, 3`,
  )) {
    found.push({
      kind: 'rule',
      label: `rule ${r.rulename} on ${shown(r.nsp, r.tbl)}`,
      drop: `DROP RULE IF EXISTS ${qi(r.rulename)} ON ${qi(r.nsp)}.${qi(r.tbl)}`,
    });
  }

  for (const t of await query<{ nsp: string; tbl: string; tgname: string; internal: boolean }>(
    `SELECT n.nspname AS nsp, c.relname AS tbl, t.tgname, t.tgisinternal AS internal
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (NOT t.tgisinternal
             AND NOT (n.nspname = 'public'::name AND c.relname IN (${LEDGER_TABLES.map((x) => `${lit(x)}::name`).join(', ')})))
         OR (t.tgisinternal AND t.tgfoid >= ${FIRST_ADDED_OID})
      ORDER BY 1, 2, 3`,
  )) {
    if (!t.internal && t.nsp === 'public' && knownTriggers.has(triggerKey(t.tbl, t.tgname))) continue;
    found.push({
      kind: 'trigger',
      label: `trigger ${t.tgname} on ${shown(t.nsp, t.tbl)}`,
      drop: `DROP TRIGGER IF EXISTS ${qi(t.tgname)} ON ${qi(t.nsp)}.${qi(t.tbl)}`,
    });
  }

  for (const v of await query<{ nsp: string; relname: string; relkind: string }>(
    `SELECT n.nspname AS nsp, c.relname, c.relkind::text AS relkind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid >= ${FIRST_ADDED_OID} AND c.relkind IN ('v'::"char", 'm'::"char")
      ORDER BY 1, 2`,
  )) {
    const materialized = v.relkind === 'm';
    found.push({
      kind: 'view',
      label: `${materialized ? 'materialized view' : 'view'} ${shown(v.nsp, v.relname)}`,
      drop: `DROP ${materialized ? 'MATERIALIZED VIEW' : 'VIEW'} IF EXISTS ${qi(v.nsp)}.${qi(v.relname)}`,
    });
  }

  for (const c of await query<{ src: string; tgt: string }>(
    `SELECT pg_catalog.format_type(castsource, NULL::integer) AS src, pg_catalog.format_type(casttarget, NULL::integer) AS tgt
       FROM pg_cast WHERE oid >= ${FIRST_ADDED_OID} ORDER BY 1, 2`,
  )) {
    found.push({ kind: 'cast', label: `cast from ${c.src} to ${c.tgt}`, drop: `DROP CAST IF EXISTS (${c.src} AS ${c.tgt})` });
  }

  for (const o of await query<{ label: string; target: string }>(
    `SELECT o.oid::regoperator::text AS label,
            pg_catalog.format('%I.%s (%s, %s)'::text, n.nspname, o.oprname,
                   coalesce(pg_catalog.format_type(nullif(o.oprleft, '0'::oid), NULL::integer), 'NONE'::text),
                   coalesce(pg_catalog.format_type(nullif(o.oprright, '0'::oid), NULL::integer), 'NONE'::text)) AS target
       FROM pg_operator o JOIN pg_namespace n ON n.oid = o.oprnamespace
      WHERE o.oid >= ${FIRST_ADDED_OID}
      ORDER BY 1`,
  )) {
    found.push({ kind: 'operator', label: `operator ${o.label}`, drop: `DROP OPERATOR IF EXISTS ${o.target}` });
  }

  // A shipped name whose signature does not resolve (its function is missing) is left alone:
  // checkLedgerHealth reports a missing guard, and the next open installs it again.
  const shipped = [...functions].map(([name, sig]) => `(${lit(name)}, ${lit(sig)})`);
  for (const f of await query<{ nsp: string; proname: string; args: string; kind: string }>(
    `WITH shipped(name, sig) AS (VALUES ${shipped.length ? shipped.join(', ') : '(NULL::text, NULL::text)'}),
          resolved AS (SELECT name::name AS name, pg_catalog.to_regprocedure(sig::text)::oid AS fn FROM shipped)
     SELECT n.nspname AS nsp, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, p.prokind::text AS kind
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.oid >= ${FIRST_ADDED_OID}
        AND NOT EXISTS (SELECT 1 FROM resolved r WHERE r.fn = p.oid)
        AND NOT (n.nspname = 'public'::name AND EXISTS (SELECT 1 FROM resolved r WHERE r.name = p.proname AND r.fn IS NULL))
      ORDER BY 1, 2, 3`,
  )) {
    const word = f.kind === 'a' ? 'aggregate' : f.kind === 'p' ? 'procedure' : 'function';
    found.push({
      kind: f.kind === 'a' ? 'aggregate' : 'function',
      label: `${word} ${shown(f.nsp, f.proname)}(${f.args})`,
      drop: `DROP ${word.toUpperCase()} IF EXISTS ${qi(f.nsp)}.${qi(f.proname)}(${f.args})`,
    });
  }

  for (const o of await query<{ label: string }>(OTHER_ADDED_OBJECTS_SQL)) {
    found.push({ kind: 'other', label: o.label, drop: null });
  }
  return found;
}

/**
 * Remove the foreign objects that can be removed (only `kinds`, when given), each in its own
 * savepoint: one that cannot be removed (something Ironbooks ships depends on it) stays, and
 * checkLedgerHealth then refuses the file.
 */
async function removeForeignObjects(tx: Raw, migrationsFolder: string, kinds?: ForeignObjectKind[]): Promise<void> {
  const todo = (await foreignDatabaseObjects(<T,>(q: string) => rows<T>(tx, q), migrationsFolder))
    .filter((o) => o.drop && (!kinds || kinds.includes(o.kind)))
    .sort((a, b) => REMOVAL_ORDER.indexOf(a.kind) - REMOVAL_ORDER.indexOf(b.kind));
  let n = 0;
  for (const o of todo) {
    const sp = `bka_foreign_${++n}`;
    await tx.exec(`SAVEPOINT ${sp}`);
    try {
      await tx.exec(o.drop!);
      await tx.exec(`RELEASE SAVEPOINT ${sp}`);
      console.error(`[db] removed ${o.label}, which Ironbooks does not ship`);
    } catch (err) {
      await tx.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      await tx.exec(`RELEASE SAVEPOINT ${sp}`);
      console.error(`[db] could not remove ${o.label}:`, err instanceof Error ? err.message : err);
    }
  }
}

function qi(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Triggers on this file's own tables that are switched off: any trigger in disabled mode ('D'),
 * plus internal (foreign-key) triggers in replica-only mode ('R'), which never fire normally.
 */
const DISABLED_TRIGGERS_SQL = `
  SELECT n.nspname AS nsp, c.relname AS tbl, t.tgname, t.tgisinternal
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND n.nspname NOT LIKE 'pg\\_%'
     AND (t.tgenabled = 'D' OR (t.tgisinternal AND t.tgenabled = 'R'))
   ORDER BY n.nspname, c.relname, t.tgname`;

export type LedgerProblemKind =
  | 'guards'
  | 'unbalanced_entries'
  | 'cross_company'
  | 'orphan_lines'
  | 'non_posting'
  | 'cached_balances';

export interface LedgerProblem {
  kind: LedgerProblemKind;
  /** Plain-language description. */
  detail: string;
}

export interface LedgerHealth {
  ok: boolean;
  problems: LedgerProblem[];
}

function sample(list: string[], n = 3): string {
  return list.slice(0, n).join(', ') + (list.length > n ? ` and ${list.length - n} more` : '');
}

/**
 * Company-agnostic check of the whole ledger in this database. Read-only.
 * `expectedTriggers` defaults to every bka_* trigger the migrations create.
 */
export async function checkLedgerHealth(
  db: Raw,
  migrationsFolder: string,
  opts: { includeCachedBalances?: boolean } = {},
): Promise<LedgerHealth> {
  const problems: LedgerProblem[] = [];

  // (1) Guards present and ENABLE ALWAYS.
  const expected = ledgerGuardPlan(migrationsFolder).triggers;
  const active = new Set(
    (
      await rows<{ tgname: string }>(
        db,
        `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'A' AND tgname LIKE 'bka\\_%'`,
      )
    ).map((r) => r.tgname),
  );
  const missing = expected.filter((t) => !active.has(t));
  if (missing.length) {
    problems.push({
      kind: 'guards',
      detail: `${missing.length} ledger safety check${missing.length === 1 ? ' is' : 's are'} missing or turned off (${sample(missing)}).`,
    });
  }

  // (1b) No trigger switched off — including the database's own foreign-key triggers, which
  //      DISABLE TRIGGER ALL turns off along with the ledger guards.
  const disabled = await rows<{ tbl: string; tgname: string; tgisinternal: boolean }>(db, DISABLED_TRIGGERS_SQL);
  if (disabled.length) {
    const fk = disabled.filter((d) => d.tgisinternal).length;
    problems.push({
      kind: 'guards',
      detail: `${disabled.length} database safety trigger${disabled.length === 1 ? ' is' : 's are'} turned off${
        fk ? ` (${fk} of them enforce links between records, such as journal lines to their entries)` : ''
      }.`,
    });
  }

  // (1c) Every foreign key the migrations declare is present, validated and unaltered. A key
  //      dropped offline leaves no trigger behind, so (1b) cannot see it.
  const fkDetail = describeForeignKeyGaps(
    await foreignKeyGaps(<T,>(t: string) => rows<T>(db, t), migrationsFolder),
  );
  if (fkDetail) problems.push({ kind: 'guards', detail: fkDetail });

  // (1d) No triggers on the ledger tables other than the shipped guards.
  const extra = await extraLedgerTriggers(<T,>(t: string) => rows<T>(db, t), migrationsFolder);
  if (extra.length) {
    problems.push({
      kind: 'guards',
      detail: `${extra.length} unexpected database trigger${extra.length === 1 ? ' was' : 's were'} added to the ledger tables outside Ironbooks (${sample(
        extra.map((t) => `${t.tgname} on ${t.tbl}`),
      )}).`,
    });
  }

  // (1e) No other code Ironbooks does not ship (a company file from someone else): triggers on
  //      other tables, rules, event triggers, views, functions, operators, casts, inheritance, ...
  const foreign = await foreignDatabaseObjects(<T,>(t: string) => rows<T>(db, t), migrationsFolder);
  if (foreign.length) {
    problems.push({
      kind: 'guards',
      detail: `${foreign.length} database object${
        foreign.length === 1 ? ' that Ironbooks does not ship was' : 's that Ironbooks does not ship were'
      } added to the company file outside Ironbooks (${sample(foreign.map((o) => o.label))}).`,
    });
  }

  // (1f) The session runs with the settings the app's SQL needs (a file's own configuration
  //      could have changed them: replica mode switches off every foreign key).
  const unsafe = await unsafeSessionSettings(<T,>(t: string) => rows<T>(db, t));
  if (unsafe.length) {
    problems.push({
      kind: 'guards',
      detail: `The database runs with changed settings (${sample(unsafe.map((s) => `${s.name} is ${s.value}, not ${s.expected}`))}).`,
    });
  }

  // (2) Every posted entry: at least two lines, each with exactly one positive side of at most
  //     2 decimals, and debits = credits (mirrors bka_assert_entry_balanced).
  const unbalanced = await rows<{ entry_number: number; debit: string; credit: string }>(
    db,
    `SELECT e.entry_number, coalesce(sum(l.debit), 0)::text AS debit, coalesce(sum(l.credit), 0)::text AS credit
       FROM journal_entries e
       LEFT JOIN journal_entry_lines l ON l.journal_entry_id = e.id
      WHERE e.status = 'posted'
      GROUP BY e.id, e.entry_number
     HAVING count(l.id) < 2
         OR coalesce(sum(l.debit), 0) <> coalesce(sum(l.credit), 0)
         OR count(l.id) FILTER (WHERE NOT (
              ((coalesce(l.debit, 0) > 0 AND coalesce(l.credit, 0) = 0)
                OR (coalesce(l.credit, 0) > 0 AND coalesce(l.debit, 0) = 0))
              AND coalesce(l.debit, 0) = round(coalesce(l.debit, 0), 2)
              AND coalesce(l.credit, 0) = round(coalesce(l.credit, 0), 2))) > 0
      ORDER BY e.entry_number
      LIMIT 50`,
  );
  if (unbalanced.length) {
    problems.push({
      kind: 'unbalanced_entries',
      detail: `${unbalanced.length === 50 ? 'At least 50' : unbalanced.length} posted journal entr${unbalanced.length === 1 ? 'y is' : 'ies are'} out of balance or malformed (${sample(
        unbalanced.map((u) => `#${u.entry_number}: debits ${u.debit}, credits ${u.credit}`),
      )}), so the trial balance does not balance.`,
    });
  }

  // (3) No line on another company's account.
  const [cross] = await rows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE a.company_id IS DISTINCT FROM e.company_id`,
  );
  if (Number(cross?.n ?? 0) > 0) {
    problems.push({
      kind: 'cross_company',
      detail: `${cross.n} journal line${Number(cross.n) === 1 ? '' : 's'} point at an account that belongs to another company.`,
    });
  }

  // (3b) No orphan lines: every line belongs to an existing entry and an existing account. The
  //      foreign keys normally make this impossible, but a file edited with its triggers off can
  //      carry them — amounts that move account balances yet appear on no entry or report.
  const [orphan] = await rows<{ no_entry: number; no_account: number }>(
    db,
    `SELECT count(*) FILTER (WHERE e.id IS NULL)::int AS no_entry,
            count(*) FILTER (WHERE a.id IS NULL)::int AS no_account
       FROM journal_entry_lines l
       LEFT JOIN journal_entries e ON e.id = l.journal_entry_id
       LEFT JOIN accounts a ON a.id = l.account_id
      WHERE e.id IS NULL OR a.id IS NULL`,
  );
  const noEntry = Number(orphan?.no_entry ?? 0);
  const noAccount = Number(orphan?.no_account ?? 0);
  if (noEntry || noAccount) {
    const parts = [
      noEntry && `${noEntry} journal line${noEntry === 1 ? ' belongs' : 's belong'} to a journal entry that does not exist`,
      noAccount && `${noAccount} journal line${noAccount === 1 ? ' is' : 's are'} on an account that does not exist`,
    ].filter(Boolean);
    problems.push({ kind: 'orphan_lines', detail: `${parts.join(', and ')}.` });
  }

  // (4) No posted amount on a non-posting account.
  const [np] = await rows<{ n: number }>(
    db,
    `SELECT count(*)::int AS n
       FROM journal_entry_lines l
       JOIN journal_entries e ON e.id = l.journal_entry_id AND e.status = 'posted'
       JOIN accounts a ON a.id = l.account_id
      WHERE a.subtype::text = 'non_posting'`,
  );
  if (Number(np?.n ?? 0) > 0) {
    problems.push({
      kind: 'non_posting',
      detail: `${np.n} posted journal line${Number(np.n) === 1 ? ' is' : 's are'} on a non-posting account (estimates or purchase orders).`,
    });
  }

  // (5) Cached account balances equal the ledger.
  if (opts.includeCachedBalances !== false) {
    const drift = await rows<{ code: string; balance: string; ledger: string }>(
      db,
      `WITH ledger AS (
         SELECT l.account_id,
                sum(coalesce(l.debit, 0) - coalesce(l.credit, 0)) AS net
           FROM journal_entry_lines l
           JOIN journal_entries e ON e.id = l.journal_entry_id AND e.status = 'posted'
          GROUP BY l.account_id)
       SELECT a.code, a.balance::text AS balance,
              (CASE WHEN a.type::text IN ('asset', 'expense') THEN coalesce(g.net, 0) ELSE -coalesce(g.net, 0) END)::text AS ledger
         FROM accounts a
         LEFT JOIN ledger g ON g.account_id = a.id
        WHERE a.balance IS DISTINCT FROM
              (CASE WHEN a.type::text IN ('asset', 'expense') THEN coalesce(g.net, 0) ELSE -coalesce(g.net, 0) END)
        ORDER BY a.code
        LIMIT 50`,
    );
    if (drift.length) {
      problems.push({
        kind: 'cached_balances',
        detail: `${drift.length === 50 ? 'At least 50' : drift.length} account balance${drift.length === 1 ? ' does' : 's do'} not match the ledger (${sample(
          drift.map((d) => `account ${d.code}: shows ${d.balance}, ledger ${d.ledger}`),
        )}).`,
      });
    }
  }

  return { ok: problems.length === 0, problems };
}

/** Problems that make a file unsafe to open (cached-balance drift is repairable with Rebuild Data). */
export const OPEN_BLOCKING: ReadonlySet<LedgerProblemKind> = new Set([
  'guards',
  'unbalanced_entries',
  'cross_company',
  'orphan_lines',
  'non_posting',
]);
