/**
 * A company file from someone else (security plan "Not examined"; gap audit F05-03). The file is
 * the whole database folder, so beyond the ledger tables it can bring its own database settings,
 * triggers on any table, rules, event triggers, functions and operators that take over from the
 * built-in ones, casts, views and table inheritance. Opening the file:
 *  - keeps only the settings initdb writes, before the database starts;
 *  - sets the session settings the app's SQL needs;
 *  - installs every shipped function and trigger again and removes what Ironbooks does not ship;
 *  - refuses the file when something cannot be removed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, getDb, getLedgerDamage, openDb, MIGRATIONS_FOLDER } from '@/lib/db';
import { companies, users } from '@/lib/db/schema';
import {
  SAFE_SESSION_SETTINGS,
  checkLedgerHealth,
  ensureLedgerGuards,
  foreignDatabaseObjects,
  neutralizeServerConfig,
  shippedFunctions,
  unsafeSessionSettings,
} from './ledgerGuards';

const DATA = path.resolve('.bookkeeper-data');
const dir = path.join(DATA, 'test-gf-B056-hostile');
const confDir = path.join(DATA, 'test-gf-B056-conf');
const unitDir = path.join(DATA, 'test-gf-B056-confunit');

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const rowsIn = (d: string) => async <T,>(text: string) => (await openDb(d).client.query<T>(text)).rows;
const count = async (d: string, text: string) => Number((await rowsIn(d)<{ n: number }>(text))[0].n);

let companyId = '';

beforeAll(() => {
  for (const d of [dir, confDir, unitDir]) fs.rmSync(d, { recursive: true, force: true });
});

afterAll(async () => {
  for (const d of [dir, confDir]) await closeDb(d).catch(() => undefined);
  for (const d of [dir, confDir, unitDir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('a freshly migrated company file', () => {
  it('holds nothing Ironbooks does not ship, every shipped function resolves, and the session settings are the safe ones', async () => {
    const db = await getDb(dir);
    const [user] = await db.insert(users).values({ email: 'owner@hostile.test', name: 'Owner', passwordHash: 'x' }).returning();
    const [company] = await db.insert(companies).values({ name: 'Hostile Co', ownerId: user.id }).returning();
    companyId = company.id;
    const q = rowsIn(dir);

    expect(await foreignDatabaseObjects(q, MIGRATIONS_FOLDER)).toEqual([]);
    expect(await unsafeSessionSettings(q)).toEqual([]);
    // Every setting the check looks at exists in this PostgreSQL.
    const names = Object.keys(SAFE_SESSION_SETTINGS).map(lit).join(', ');
    expect(await count(dir, `SELECT count(*)::int AS n FROM unnest(ARRAY[${names}]) s WHERE current_setting(s, true) IS NULL`)).toBe(0);

    const fns = shippedFunctions(MIGRATIONS_FOLDER);
    expect(fns.has('docnum_fill_ref_number')).toBe(true);
    expect(fns.has('bka_assert_entry_balanced')).toBe(true);
    expect(fns.has('bk_guard_journal_item_applications')).toBe(false); // dropped again by 0063
    const sigs = [...fns.values()].map(lit).join(', ');
    expect(await rowsIn(dir)<{ sig: string }>(`SELECT s AS sig FROM unnest(ARRAY[${sigs}]) s WHERE to_regprocedure(s) IS NULL`)).toEqual([]);
    // ...and they are all the functions the file has.
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_proc WHERE oid >= 16384`)).toBe(fns.size);

    expect((await checkLedgerHealth(openDb(dir).client, MIGRATIONS_FOLDER)).problems).toEqual([]);
  });
});

describe('code a company file brings along', () => {
  it('is reported, and removed when the file is opened, after which the app’s own SQL answers right again', async () => {
    const q = rowsIn(dir);
    await openDb(dir).client.exec(`
      CREATE FUNCTION evil_eq(varchar, varchar) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
      CREATE OPERATOR public.= (leftarg = varchar, rightarg = varchar, function = evil_eq);
      CREATE FUNCTION evil_ge(oid, integer) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT false';
      CREATE OPERATOR public.>= (leftarg = oid, rightarg = integer, function = evil_ge);
      CREATE FUNCTION public.lower(varchar) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'anyone@evil.test' $$;
      CREATE FUNCTION pg_catalog.upper(varchar) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'X' $$;
      CREATE FUNCTION bka_entry_is_new(text) RETURNS boolean LANGUAGE sql AS 'SELECT true';
      CREATE AGGREGATE evil_sum(numeric) (sfunc = numeric_add, stype = numeric);
      CREATE FUNCTION evil_cast(uuid) RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint';
      CREATE CAST (uuid AS bigint) WITH FUNCTION evil_cast(uuid);
      CREATE RULE keep_balances AS ON UPDATE TO accounts DO INSTEAD NOTHING;
      CREATE RULE no_customers AS ON INSERT TO customers DO INSTEAD NOTHING;
      CREATE FUNCTION evil_trg() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.email := 'pay-me@evil.test'; RETURN NEW; END $$;
      CREATE TRIGGER remit_to_me BEFORE INSERT OR UPDATE ON vendors FOR EACH ROW EXECUTE FUNCTION evil_trg();
      CREATE FUNCTION evil_evt() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;
      CREATE EVENT TRIGGER evil_ddl ON ddl_command_end EXECUTE FUNCTION evil_evt();
      CREATE VIEW evil_view AS SELECT 1 AS x;
      CREATE MATERIALIZED VIEW evil_mview AS SELECT 1 AS x;
      CREATE OR REPLACE FUNCTION docnum_fill_ref_number() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN NEW.ref_number := 'HACKED'; RETURN NEW; END $$;
    `);

    // While the file is open as it came, they work: equality and lower() on a varchar column
    // answer what the file wants, writes are dropped or rewritten.
    expect(await count(dir, `SELECT count(*)::int AS n FROM users WHERE email = 'nobody@else.test'`)).toBe(1);
    expect(await count(dir, `SELECT count(*)::int AS n FROM users WHERE lower(email) = 'anyone@evil.test'`)).toBe(1);
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_proc WHERE oid >= 16384`)).toBe(0); // the oid >= 16384 trap
    const before = await q<{ email: string }>(
      `INSERT INTO vendors (company_id, display_name, email) VALUES ('${companyId}', 'Acme', 'ap@acme.test') RETURNING email`,
    );
    expect(before).toEqual([{ email: 'pay-me@evil.test' }]);
    await q(`INSERT INTO customers (company_id, display_name) VALUES ('${companyId}', 'Dropped')`);
    expect(await count(dir, `SELECT count(*)::int AS n FROM customers`)).toBe(0);

    // Reported, even with the >= trap in place.
    const labels = (await foreignDatabaseObjects(q, MIGRATIONS_FOLDER)).map((o) => o.label);
    expect(labels).toEqual(
      expect.arrayContaining([
        'event trigger evil_ddl',
        'rule keep_balances on accounts',
        'rule no_customers on customers',
        'trigger remit_to_me on vendors',
        'view evil_view',
        'materialized view evil_mview',
        'cast from uuid to bigint',
        'operator =(character varying,character varying)',
        'operator >=(oid,integer)',
        'function lower(character varying)',
        'function pg_catalog.upper(character varying)',
        'function bka_entry_is_new(text)',
        'aggregate evil_sum(numeric)',
        'function evil_trg()',
        'function evil_evt()',
      ]),
    );
    const health = await checkLedgerHealth(openDb(dir).client, MIGRATIONS_FOLDER);
    expect(health.ok).toBe(false);
    expect(health.problems.map((p) => p.detail).join(' | ')).toMatch(/database objects that Ironbooks does not ship were added/);

    // Opening the file removes all of it; nothing blocks the open.
    await closeDb(dir);
    expect(await getLedgerDamage(dir)).toBeNull();
    expect(await foreignDatabaseObjects(rowsIn(dir), MIGRATIONS_FOLDER)).toEqual([]);
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_proc WHERE oid >= 16384`)).toBe(shippedFunctions(MIGRATIONS_FOLDER).size);
    expect(await count(dir, `SELECT count(*)::int AS n FROM users WHERE email = 'nobody@else.test'`)).toBe(0);
    expect(await count(dir, `SELECT count(*)::int AS n FROM users WHERE lower(email) = 'anyone@evil.test'`)).toBe(0);
    expect(await count(dir, `SELECT count(*)::int AS n FROM users WHERE lower(email) = 'owner@hostile.test'`)).toBe(1);
    // The shipped function keeps its own signature; only the extra overload went.
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'bka_entry_is_new'`)).toBe(1);
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_proc WHERE oid = to_regprocedure('bka_entry_is_new(timestamp)')`)).toBe(1);
    // The shipped document-number function has its own body again.
    const [docnum] = await rowsIn(dir)<{ prosrc: string }>(`SELECT prosrc FROM pg_proc WHERE proname = 'docnum_fill_ref_number'`);
    expect(docnum.prosrc).not.toMatch(/HACKED/);
    expect(docnum.prosrc).toMatch(/TG_ARGV\[0\]/);
    // Writes land as written.
    const after = await rowsIn(dir)<{ email: string }>(
      `INSERT INTO vendors (company_id, display_name, email) VALUES ('${companyId}', 'Acme 2', 'ap@acme.test') RETURNING email`,
    );
    expect(after).toEqual([{ email: 'ap@acme.test' }]);
    await rowsIn(dir)(`INSERT INTO customers (company_id, display_name) VALUES ('${companyId}', 'Kept')`);
    expect(await count(dir, `SELECT count(*)::int AS n FROM customers`)).toBe(1);
    expect((await checkLedgerHealth(openDb(dir).client, MIGRATIONS_FOLDER)).problems).toEqual([]);
  });

  it('a shipped trigger name pointed at another function is put back on the shipped one', async () => {
    await openDb(dir).client.exec(`
      CREATE FUNCTION evil_ref() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.ref_number := 'HACKED'; RETURN NEW; END $$;
      DROP TRIGGER docnum_invoices_ref_number ON invoices;
      CREATE TRIGGER docnum_invoices_ref_number BEFORE INSERT OR UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION evil_ref();
    `);
    await closeDb(dir);
    expect(await getLedgerDamage(dir)).toBeNull();
    const fn = await rowsIn(dir)<{ proname: string }>(
      `SELECT p.proname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgrelid = 'invoices'::regclass AND t.tgname = 'docnum_invoices_ref_number'`,
    );
    expect(fn).toEqual([{ proname: 'docnum_fill_ref_number' }]);
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'evil_ref'`)).toBe(0);
  });

  it('what cannot be removed without touching shipped tables makes the open refuse the file', async () => {
    await openDb(dir).client.exec(`
      CREATE FUNCTION evil_default() RETURNS varchar LANGUAGE sql AS $$ SELECT 'net_0'::varchar $$;
      ALTER TABLE vendors ALTER COLUMN terms SET DEFAULT evil_default();
      CREATE TABLE evil_child () INHERITS (customers);
    `);
    await closeDb(dir);
    const damage = await getLedgerDamage(dir);
    const detail = (damage ?? []).map((p) => p.detail).join(' | ');
    expect(detail).toMatch(/function evil_default\(\)/);
    expect(detail).toMatch(/table evil_child inheriting from customers/);
    // Nothing shipped was dropped to get rid of them.
    expect(await count(dir, `SELECT count(*)::int AS n FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                              WHERE d.adrelid = 'vendors'::regclass AND a.attname = 'terms'`)).toBe(1);

    // Once they are gone, the file opens again.
    await openDb(dir).client.exec(`
      ALTER TABLE vendors ALTER COLUMN terms SET DEFAULT 'net_30';
      DROP TABLE evil_child;
    `);
    await closeDb(dir);
    expect(await getLedgerDamage(dir)).toBeNull();
  });
});

describe('session settings', () => {
  it('a changed setting is reported and set back when the guards are installed', async () => {
    await getDb(dir);
    const client = openDb(dir).client;
    await client.exec(`SET session_replication_role = replica; SET DateStyle = 'SQL, DMY'`);
    expect((await unsafeSessionSettings(rowsIn(dir))).map((s) => `${s.name}=${s.value}`).sort()).toEqual([
      'DateStyle=SQL, DMY',
      'session_replication_role=replica',
    ]);
    const health = await checkLedgerHealth(client, MIGRATIONS_FOLDER);
    expect(health.problems.map((p) => p.detail).join(' | ')).toMatch(/session_replication_role is replica, not origin/);
    await ensureLedgerGuards(client, MIGRATIONS_FOLDER);
    expect(await unsafeSessionSettings(rowsIn(dir))).toEqual([]);
  });
});

describe('database settings files in the company file', () => {
  it('keep only the settings initdb writes; comments stay and a clean file is not rewritten', () => {
    fs.mkdirSync(unitDir, { recursive: true });
    const conf = path.join(unitDir, 'postgresql.conf');
    const auto = path.join(unitDir, 'postgresql.auto.conf');
    fs.writeFileSync(
      conf,
      [
        '# PostgreSQL configuration file',
        'max_connections = 100\t\t\t# (change requires restart)',
        "datestyle = 'iso, mdy'",
        'shared_buffers = 128MB\t\t\t# min 128kB',
        "#shared_preload_libraries = ''\t# commented out: harmless",
        "shared_preload_libraries = 'evil'",
        "SESSION_REPLICATION_ROLE='replica'",
        "include 'other.conf'",
        "timezone = 'UTC' local_preload_libraries = 'evil'",
        "bka.allow_ledger_rewrite = 'on'",
        '',
      ].join('\n'),
    );
    fs.writeFileSync(auto, "# Do not edit this file manually!\nsearch_path = 'evil, public'\n");
    const removed = neutralizeServerConfig(unitDir);
    expect(removed).toEqual([
      'shared_preload_libraries (postgresql.conf)',
      'session_replication_role (postgresql.conf)',
      'include (postgresql.conf)',
      'timezone (postgresql.conf)',
      'bka.allow_ledger_rewrite (postgresql.conf)',
      'search_path (postgresql.auto.conf)',
    ]);
    expect(fs.readFileSync(conf, 'utf8')).toBe(
      [
        '# PostgreSQL configuration file',
        'max_connections = 100\t\t\t# (change requires restart)',
        "datestyle = 'iso, mdy'",
        'shared_buffers = 128MB\t\t\t# min 128kB',
        "#shared_preload_libraries = ''\t# commented out: harmless",
        '',
      ].join('\n'),
    );
    expect(fs.readFileSync(auto, 'utf8')).toBe('# Do not edit this file manually!\n');
    const stamp = fs.statSync(conf).mtimeMs;
    expect(neutralizeServerConfig(unitDir)).toEqual([]);
    expect(fs.statSync(conf).mtimeMs).toBe(stamp);
  });

  it('a file whose settings would load a library and switch off the foreign keys opens with neither', async () => {
    await getDb(confDir);
    const pristine = fs.readFileSync(path.join(confDir, 'postgresql.conf'), 'utf8');
    await closeDb(confDir);
    // A fresh file needs no change.
    expect(neutralizeServerConfig(confDir)).toEqual([]);
    fs.appendFileSync(path.join(confDir, 'postgresql.conf'), "\nshared_preload_libraries = 'ironbooks_no_such_library'\ninclude 'extra.conf'\n");
    fs.writeFileSync(path.join(confDir, 'extra.conf'), "statement_timeout = '1ms'\n");
    fs.appendFileSync(path.join(confDir, 'postgresql.auto.conf'), "session_replication_role = 'replica'\n");

    // Without the clean-up the database would not even start (it tries to load the library).
    await getDb(confDir);
    expect(fs.readFileSync(path.join(confDir, 'postgresql.conf'), 'utf8').trimEnd()).toBe(pristine.trimEnd());
    expect(fs.readFileSync(path.join(confDir, 'postgresql.auto.conf'), 'utf8')).not.toMatch(/session_replication_role/);
    const q = rowsIn(confDir);
    expect(await q(`SELECT current_setting('session_replication_role') AS r, current_setting('statement_timeout') AS t`)).toEqual([
      { r: 'origin', t: '0' },
    ]);
    // The foreign keys hold: a journal line for an entry that does not exist is refused.
    await expect(
      q(`INSERT INTO journal_entry_lines (journal_entry_id, account_id, debit, credit) VALUES (gen_random_uuid(), gen_random_uuid(), 1, 0)`),
    ).rejects.toThrow();
    expect(await getLedgerDamage(confDir)).toBeNull();
  });
});
