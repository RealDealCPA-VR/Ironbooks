/**
 * Portable Company File (QuickBooks Desktop .QBM parity) — `<Company>.bkp`.
 *
 * A single, compressed file holding a complete LOGICAL export of a company file:
 *   bookkeeper-portable.json   manifest (schema + app version, created, company, row counts,
 *                              per-table SHA-256, ledger checksum = trial balance per account,
 *                              cached account balances, file + transaction-log checksums)
 *   checksums.sha256           "<sha256>  <entry>" for every other entry (incl. the manifest)
 *   data/<table>.jsonl         every row of every table (users incl. password hashes,
 *                              preferences, lists, documents, journal, audit trail, …)
 *   files/attachments/…        attachment files stored in the data dir
 *   files/transactions.bktlg   the running transaction log
 *
 * Rows are exported as the database's own text representation of each value (JSON/JSONB
 * columns as native JSON), read and written entirely inside Postgres (`row_to_json` out,
 * `json_populate_recordset` in) — values never pass through JavaScript numbers, so amounts,
 * timestamps and ids round-trip byte-for-byte.
 *
 * `restorePortableCompanyFile` recreates the company in a NEW, empty data directory and then
 * proves the copy is exact: every table's row count and content hash, every account's trial
 * balance and cached balance, the attachment files and the transaction log must match the
 * manifest, and every company's trial balance must balance. On any mismatch the new
 * directory is removed and the restore is refused — a partial or altered file never opens.
 *
 * The session-signing secret (.auth-secret) is deliberately NOT included.
 *
 * A PASSWORD (filecrypto; offered, on by default): the whole file is encrypted under it
 * (electron/fileCrypto.js sealWithPassword) and opening it needs it (unlockPortableBuffer). A
 * portable file of a company file protected with passwords MUST have a password (its copies are
 * protected too) and carries the copy's OWN file key (`file-key.json`, inside the encryption; the
 * original file's key never leaves it), with every slot of the file re-wrapped for it — so the
 * company file restored from it is protected again from its first write, with the same user
 * names, passwords and recovery key. A file without passwords may be saved without one.
 */
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import os from 'node:os';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { MIGRATIONS_FOLDER, closeDb, getDb, latestShippedMigrationAt, resolveDataDir, withDamagedFileAccess, type DB } from '@/lib/db';
import { companies } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { ServiceError, type ServiceContext } from './_base';
import { assertTrialBalanceBalanced } from './ledgerAssert';
import { allowLedgerRewriteRaw } from './posting';
import { TRANSACTION_LOG_FILE, readAllTransactionLog } from './transactionLog';
import { adoptCarriedKey, adoptCopyKey, copyKeyFor, type CarriedCopyKey } from './fileProtection';
import fileCrypto from '@/electron/fileCrypto';
import format from '@/electron/companyFileFormat';
import pkg from '@/package.json';

export const PORTABLE_EXTENSION = 'bkp';
export const PORTABLE_MANIFEST_ENTRY = 'bookkeeper-portable.json';
export const PORTABLE_CHECKSUMS_ENTRY = 'checksums.sha256';
/** Bump when the portable layout changes incompatibly. */
export const PORTABLE_FORMAT_VERSION = 1;
/** The company file's key, only inside a password-protected portable file of a protected file. */
export const PORTABLE_KEY_ENTRY = 'file-key.json';

export const PORTABLE_PASSWORD_MESSAGE = 'This file is protected with a password. Enter the password it was saved with to open it.';
export const PORTABLE_WRONG_PASSWORD_MESSAGE = 'That password does not open this file. Passwords are case-sensitive.';

/** The shortest password a portable or transfer file may be given. */
export const MIN_FILE_PASSWORD = 8;

/**
 * Open a portable or transfer file protected with a password: its plain bytes (the zip the rest
 * of this module reads). A file without a password comes back as it is. FORBIDDEN with
 * details.passwordRequired (and details.wrongPassword when one was given) otherwise.
 */
export async function unlockPortableBuffer(buffer: Buffer, password?: string | null): Promise<Buffer> {
  if (!fileCrypto.isPasswordSealed(buffer)) return buffer;
  if (!password) throw new ServiceError('FORBIDDEN', PORTABLE_PASSWORD_MESSAGE, { passwordRequired: true });
  const plain = await fileCrypto.openWithPassword(buffer, password);
  if (!plain) throw new ServiceError('FORBIDDEN', PORTABLE_WRONG_PASSWORD_MESSAGE, { passwordRequired: true, wrongPassword: true });
  return plain;
}

/** A portable / transfer file's password must be at least MIN_FILE_PASSWORD characters. */
export function assertFilePassword(password: unknown): asserts password is string {
  if (typeof password !== 'string' || password.length < MIN_FILE_PASSWORD) {
    throw new ServiceError('VALIDATION', `Give the file a password of at least ${MIN_FILE_PASSWORD} characters (or choose to save it without one).`);
  }
}

/** Encrypt a finished portable / transfer file under `password` (checked for length here). */
export async function protectPortableBuffer(buffer: Buffer, password: string, kind: 'portable' | 'accountant-copy'): Promise<Buffer> {
  assertFilePassword(password);
  return fileCrypto.sealWithPassword(buffer, password, { kind });
}

/** Desktop company-file manifest (mirrors electron/companyFile.js). */
const COMPANY_FILE_MANIFEST = 'bookkeeper-company.json';
const COMPANY_FILE_SCHEMA = 'bookkeeper-company/v1';

/** Data-dir files carried in the portable file (relative paths; dirs are walked). */
const CARRIED_PATHS = ['attachments', TRANSACTION_LOG_FILE];

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export interface LedgerAccountChecksum {
  code: string;
  name: string;
  debit: string;
  credit: string;
}

export interface CompanyLedgerChecksum {
  companyName: string;
  totalDebit: string;
  totalCredit: string;
  balanced: boolean;
  /** Trial balance per account (accounts with activity). */
  trialBalance: LedgerAccountChecksum[];
  /** Cached accounts.balance per account code (every account). */
  accountBalances: Record<string, string>;
  sha256: string;
}

export interface PortableManifest {
  app: 'bookkeeper-ai';
  kind: 'portable';
  formatVersion: number;
  appVersion: string;
  createdAt: string;
  companyName: string;
  companies: Array<{ id: string; name: string }>;
  schemaVersion: { migrations: number; lastMigrationAt: number | null };
  tables: Record<string, { rows: number; columns: string[]; sha256: string }>;
  rowCounts: Record<string, number>;
  ledger: Record<string, CompanyLedgerChecksum>;
  files: Record<string, { bytes: number; sha256: string }>;
  transactionLog: { records: number; headHash: string | null; sha256: string } | null;
}

// ---------------------------------------------------------------------------
// Low-level database access (raw PGlite client — values stay inside Postgres)
// ---------------------------------------------------------------------------

type Queryable = Pick<Transaction, 'query' | 'exec'>;

function rawClient(db: DB): PGlite {
  const client = (db as unknown as { $client?: PGlite }).$client;
  if (!client) throw new ServiceError('INTERNAL', 'Portable file: database client unavailable.');
  return client;
}

const qi = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

interface TableInfo {
  name: string;
  columns: Array<{ name: string; type: string; json: boolean }>;
}

async function listTables(q: Queryable): Promise<TableInfo[]> {
  const res = await q.query<{ table: string; column: string; type: string; generated: string }>(
    `SELECT c.relname AS "table", a.attname AS "column",
            format_type(a.atttypid, a.atttypmod) AS "type", a.attgenerated::text AS "generated"
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
        AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY c.relname, a.attnum`,
  );
  const byName = new Map<string, TableInfo>();
  for (const r of res.rows) {
    if (r.generated && r.generated.trim()) continue; // generated columns are recomputed
    let t = byName.get(r.table);
    if (!t) {
      t = { name: r.table, columns: [] };
      byName.set(r.table, t);
    }
    t.columns.push({ name: r.column, type: r.type, json: r.type === 'json' || r.type === 'jsonb' });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * How a table is written into a file for someone outside the company (OUTSIDER_VIEWS): column
 * values replaced by SQL expressions (in the column's own output form: text, or JSON for a JSON
 * column), every row left out (`none`), or the rows read from another source (`from`, whose
 * columns are qualified by the table's name; `params` for its placeholders).
 */
interface DumpView {
  columns?: Record<string, string>;
  none?: boolean;
  from?: string;
  params?: unknown[];
}

/**
 * Every row of a table as canonical JSON text, deterministically ordered. Non-JSON columns
 * are rendered with Postgres' own text output (exact for numeric/timestamp/uuid/enum/array).
 */
async function dumpTable(q: Queryable, table: TableInfo, columnNames?: string[], view: DumpView = {}): Promise<string[]> {
  if (view.none) return [];
  const cols = columnNames
    ? columnNames.map((n) => table.columns.find((c) => c.name === n) ?? { name: n, type: 'text', json: false })
    : table.columns;
  if (!cols.length) return [];
  const t = qi(table.name);
  const exprs = cols.map((c) => {
    const replaced = view.columns?.[c.name];
    if (replaced) return `${replaced} AS ${qi(c.name)}`;
    return c.json ? `${t}.${qi(c.name)} AS ${qi(c.name)}` : `${t}.${qi(c.name)}::text AS ${qi(c.name)}`;
  });
  const res = await q.query<{ r: string }>(
    `SELECT row_to_json(x)::text AS r FROM (SELECT ${exprs.join(', ')} FROM ${view.from ?? t}) x ORDER BY 1`,
    view.params ?? [],
  );
  return res.rows.map((row) => row.r);
}

async function migrationInfo(q: Queryable): Promise<PortableManifest['schemaVersion']> {
  try {
    const res = await q.query<{ n: number; last: string | number | null }>(
      'SELECT COUNT(*)::int AS n, MAX(created_at) AS last FROM drizzle.__drizzle_migrations',
    );
    const row = res.rows[0];
    return { migrations: row?.n ?? 0, lastMigrationAt: row?.last == null ? null : Number(row.last) };
  } catch {
    return { migrations: 0, lastMigrationAt: null };
  }
}

/** Row count + SHA-256 of every table's canonical dump. */
export async function computeTableDigests(
  db: DB,
): Promise<Record<string, { rows: number; columns: string[]; sha256: string }>> {
  const client = rawClient(db);
  return client.transaction(async (tx) => {
    const out: Record<string, { rows: number; columns: string[]; sha256: string }> = {};
    for (const t of await listTables(tx)) {
      const lines = await dumpTable(tx, t);
      out[t.name] = { rows: lines.length, columns: t.columns.map((c) => c.name), sha256: sha256(lines.join('\n')) };
    }
    return out;
  });
}

/**
 * Trial balance + cached balances per account, for every company, computed inside one
 * Queryable/Transaction snapshot (H1-1) so concurrent writes cannot cause the manifest's
 * ledger checksum to disagree with the dumped tables.
 */
async function computeLedgerChecksumsInTx(q: Queryable): Promise<Record<string, CompanyLedgerChecksum>> {
  const out: Record<string, CompanyLedgerChecksum> = {};
  const cos = await q.query<{ id: string; name: string }>('SELECT id::text AS id, name FROM companies ORDER BY id ASC');
  for (const co of cos.rows) {
    const activity = await q.query<{ code: string; name: string; debit: string; credit: string }>(
      `SELECT a.code, a.name,
              COALESCE(SUM(jl.debit), 0)::text AS debit,
              COALESCE(SUM(jl.credit), 0)::text AS credit
         FROM journal_entry_lines jl
         INNER JOIN journal_entries je ON jl.journal_entry_id = je.id
         INNER JOIN accounts a ON jl.account_id = a.id
        WHERE je.company_id = $1 AND je.status = 'posted'
        GROUP BY jl.account_id, a.code, a.name, a.type`,
      [co.id],
    );
    const trial: LedgerAccountChecksum[] = [];
    let totalDebit = Money.zero();
    let totalCredit = Money.zero();
    for (const a of activity.rows) {
      const net = Money.sub(a.debit, a.credit);
      const debit = net.greaterThan(0) ? net : Money.zero();
      const credit = net.lessThan(0) ? net.negated() : Money.zero();
      if (debit.isZero() && credit.isZero()) continue;
      totalDebit = totalDebit.plus(debit);
      totalCredit = totalCredit.plus(credit);
      trial.push({
        code: a.code,
        name: a.name,
        debit: toAmountString(debit),
        credit: toAmountString(credit),
      });
    }
    trial.sort((x, y) => x.code.localeCompare(y.code));
    assertTrialBalanceBalanced('Trial balance', totalDebit, totalCredit);
    const totalDebitStr = toAmountString(totalDebit);
    const totalCreditStr = toAmountString(totalCredit);

    const accts = await q.query<{ code: string; id: string; balance: string }>(
      'SELECT code, id::text AS id, balance::text AS balance FROM accounts WHERE company_id = $1 ORDER BY code ASC, id ASC',
      [co.id],
    );
    const accountBalances: Record<string, string> = {};
    for (const a of accts.rows) {
      const key = accountBalances[a.code] === undefined ? a.code : `${a.code}#${a.id}`;
      accountBalances[key] = Money.of(a.balance).toFixed(2);
    }
    const body = JSON.stringify({ trial, accountBalances, totalDebit: totalDebitStr, totalCredit: totalCreditStr });
    out[co.id] = {
      companyName: co.name,
      totalDebit: totalDebitStr,
      totalCredit: totalCreditStr,
      balanced: Money.eq(totalDebit, totalCredit),
      trialBalance: trial,
      accountBalances,
      sha256: sha256(body),
    };
  }
  return out;
}

/** Trial balance + cached balances per account, for every company in the database. */
export async function computeLedgerChecksums(db: DB): Promise<Record<string, CompanyLedgerChecksum>> {
  const client = rawClient(db);
  return client.transaction((tx) => computeLedgerChecksumsInTx(tx));
}

/** Parse record count and head hash directly from the transaction-log bytes copied in-snapshot. */
function parseTransactionLogBytes(bytes: Buffer): { records: number; headHash: string | null } {
  const text = bytes.toString('utf8');
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let records = 0;
  let headHash: string | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as { seq?: unknown; hash?: unknown };
      if (rec && typeof rec.seq === 'number' && typeof rec.hash === 'string') {
        records += 1;
        headHash = rec.hash;
      }
    } catch {
      /* malformed line — mirrors readAllTransactionLog */
    }
  }
  return { records, headHash };
}

/** Relative paths (posix) of every carried file under a data dir. */
function carriedFiles(dataDir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const abs = path.join(dataDir, rel);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) walk(path.posix.join(rel, name));
    } else if (st.isFile()) {
      out.push(rel);
    }
  };
  for (const p of CARRIED_PATHS) walk(p);
  return out;
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export interface PortableFileResult {
  buffer: Buffer;
  filename: string;
  manifest: PortableManifest;
}

/** Filesystem-safe company file name (keeps spaces; strips path/reserved characters). */
export function portableFilename(companyName: string): string {
  const base = companyName.replace(/[\\/:*?"<>|\u0000-\u001F]/g, '-').replace(/\s+/g, ' ').trim() || 'Company';
  return `${base.slice(0, 120)}.${PORTABLE_EXTENSION}`;
}

/**
 * Tables of the company FILE's own secrets (lib/ai/keyVault.ts: the vault secret that sealed the
 * AI provider keys and the Send Forms mail password before they moved to each computer, and still
 * does in a file protected with passwords). A file handed to someone outside the company leaves
 * them out (`omitFileSecrets` / `outsider`), so the sealed values in it can't be opened anywhere.
 */
export const FILE_SECRET_TABLES = ['file_secrets'] as const;

/** A user who may sign in (fileProtection.ts activeUserIds): an active membership, or an owner with none. */
const ACTIVE_USER_SQL = `(EXISTS (SELECT 1 FROM "user_companies" uc WHERE uc."user_id" = "users"."id" AND uc."is_active" IS NOT FALSE)
  OR (NOT EXISTS (SELECT 1 FROM "user_companies" uc WHERE uc."user_id" = "users"."id")
      AND EXISTS (SELECT 1 FROM "companies" co WHERE co."owner_id" = "users"."id")))`;

/**
 * What a copy for someone OUTSIDE the company (Accountant's Copy, Period Copy: `outsider`) carries
 * of the client's credentials (security plan 1.3). The recipient restores it as a new company file
 * and signs in there with a user name and password FROM THIS FILE (the client gives the accountant
 * one, usually the External Accountant user), the file password when the file has one, and the
 * closing date password to change a closed period. So those stay, and only those:
 *   - kept: active users' password hashes (sign-in), the company-file password and the closing date
 *     password (inside companies.settings: opening the copy, and the closing date rule that still
 *     applies in it), the users' names, roles and "must change password" flags;
 *   - blanked: deactivated users' password hashes (they can't sign in anyway: '' never matches),
 *     two-factor secrets and recovery codes (two-factor is off for the copy's users: the secret is
 *     the client's second factor itself), challenge questions and answers, password-reset tokens,
 *     challenge lockout counters, employees' portal passwords, and the sealed AI provider keys and
 *     mail password (ciphertext of the client's keys, useless to the recipient);
 *   - left out: sign-in sessions, phone receipt-upload tokens, agents (with their policies, requests
 *     and standing permissions), earlier password hashes, the file's own secrets, and the key slots
 *     of this file's key (a copy of a protected file carries its own re-wrapped ones instead:
 *     createPortableCompanyFile).
 * The owner's own backups and portable file are not changed by this. Importing the accountant's
 * changes (.ibcx) never carries users, employees' logins or settings back, so nothing blanked here
 * can reach the client's file (lib/services/accountantCopy/format.ts).
 */
const OUTSIDER_VIEWS: Record<string, DumpView> = {
  users: {
    columns: {
      password_hash: `CASE WHEN ${ACTIVE_USER_SQL} THEN "users"."password_hash" ELSE '' END`,
      reset_token: 'NULL',
      reset_expires: 'NULL',
      totp_secret: 'NULL',
      totp_enabled: `'false'`,
      totp_recovery_codes: 'NULL::jsonb',
      totp_last_step: 'NULL',
      challenge_question: 'NULL',
      challenge_answer_hash: 'NULL',
      challenge_failed_attempts: `'0'`,
      challenge_lockouts: `'0'`,
      challenge_locked_until: 'NULL',
    },
  },
  employees: { columns: { portal_password_hash: 'NULL' } },
  ai_settings: {
    columns: {
      providers: `CASE WHEN jsonb_typeof("ai_settings"."providers") = 'array' THEN COALESCE((
          SELECT jsonb_agg(CASE WHEN jsonb_typeof(e.p) = 'object' AND (e.p -> 'apiKeyEnc') IS NOT NULL
                                THEN jsonb_set(e.p, '{apiKeyEnc}', 'null'::jsonb) ELSE e.p END ORDER BY e.i)
            FROM jsonb_array_elements("ai_settings"."providers") WITH ORDINALITY AS e(p, i)), '[]'::jsonb)
        ELSE "ai_settings"."providers" END`,
    },
  },
  company_email_settings: { columns: { password_enc: 'NULL' } },
  user_sessions: { none: true },
  receipt_upload_tokens: { none: true },
  agents: { none: true },
  agent_requests: { none: true },
  agent_policies: { none: true },
  agent_permission_requests: { none: true },
  agent_grants: { none: true },
  password_history: { none: true },
  file_secrets: { none: true },
  file_key_slots: { none: true },
};

/** Columns and tables OUTSIDER_VIEWS rewrites (tests check that every one exists). */
export const OUTSIDER_SCRUBBED = Object.fromEntries(
  Object.entries(OUTSIDER_VIEWS).map(([table, v]) => [table, v.none ? null : Object.keys(v.columns ?? {})]),
) as Record<string, string[] | null>;

/**
 * Build `<Company>.bkp` for the company file (data directory) behind `ctx`.
 * Includes users with password hashes, so it requires the owner or an admin.
 *
 * `omitFileSecrets` (prefsperms, review 5 leftover): for the Accountant's Copy and the Period Copy,
 * which go to an outside accountant, auditor or lender — the file's vault secret stays home, so the
 * client's AI provider keys and mail server password can't be recovered from the transfer file.
 * The owner's own portable file keeps it (a restore on a new computer keeps those working).
 */
export async function createPortableCompanyFile(
  ctx: ServiceContext,
  opts: {
    dataDir?: string;
    /** Encrypt the whole file under this password (and carry a protected file's key inside). */
    password?: string | null;
    /** Carry a protected file's key without sealing here (the caller seals the final file). */
    carryFileKey?: boolean;
    /** Leave the file's own secret tables out (Accountant's Copy / Period Copy). */
    omitFileSecrets?: boolean;
    /**
     * A copy for someone outside the company (Accountant's Copy / Period Copy): only the sign-in
     * material the recipient needs, nothing else of the client's credentials (OUTSIDER_VIEWS);
     * implies omitFileSecrets.
     */
    outsider?: boolean;
  } = {},
): Promise<PortableFileResult> {
  if (opts.password != null) assertFilePassword(opts.password);
  if (ctx.role && ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new ServiceError(
      'FORBIDDEN',
      'Only the company owner or an admin can create a portable company file (it contains every user and password).',
    );
  }
  const dataDir = resolveDataDir(opts.dataDir);
  const db = ctx.db;
  const client = rawClient(db);
  const [current] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, ctx.companyId));
  if (!current) throw new ServiceError('NOT_FOUND', 'Company not found');

  const zip = new AdmZip();
  const checksums: Array<[string, string]> = [];
  const add = (entry: string, data: Buffer) => {
    zip.addFile(entry, data);
    checksums.push([sha256(data), entry]);
  };

  const outsider = opts.outsider === true;
  const carryKey = Boolean(opts.password || opts.carryFileKey);
  // A copy for outsiders of a protected file: its own key and re-wrapped slots are made first, so
  // the copy's tables hold those slots (and that key check) — never the slots of this file's key.
  const outsiderKey = outsider && carryKey ? await copyKeyFor(db, dataDir, ctx.userId ?? null, { outsider: true }) : null;
  const views: Record<string, DumpView> = outsider ? { ...OUTSIDER_VIEWS } : {};
  if (outsiderKey) {
    views.file_key_slots = {
      from: `"file_key_slots" JOIN json_to_recordset($1::json) AS c(id uuid, slot jsonb) ON c.id = "file_key_slots"."id"`,
      columns: { slot: 'c.slot' },
      params: [JSON.stringify(outsiderKey.slots.map((s) => ({ id: s.id, slot: s.slot })))],
    };
    views.file_protection = { columns: { key_check: '$1::text', previous_key_check: 'NULL' }, params: [outsiderKey.keyCheck] };
  }

  // One snapshot: the PGlite transaction holds the connection, so no other request can
  // commit between table dumps, ledger checksums, and carried files/transaction-log capture (H1-1).
  const snapshot = await client.transaction(async (tx) => {
    const tables: PortableManifest['tables'] = {};
    for (const t of await listTables(tx)) {
      const omit = (opts.omitFileSecrets === true || outsider) && (FILE_SECRET_TABLES as readonly string[]).includes(t.name);
      const lines = omit ? [] : await dumpTable(tx, t, undefined, views[t.name]);
      const text = lines.join('\n');
      tables[t.name] = { rows: lines.length, columns: t.columns.map((c) => c.name), sha256: sha256(text) };
      add(`data/${t.name}.jsonl`, Buffer.from(text, 'utf8'));
    }
    const schemaVersion = await migrationInfo(tx);
    const cos = await tx.query<{ id: string; name: string }>('SELECT id::text AS id, name FROM companies ORDER BY name, id');
    const ledger = await computeLedgerChecksumsInTx(tx);
    // Files are copied while the connection is held, so the log cannot grow mid-copy.
    const files: PortableManifest['files'] = {};
    let tlogBytes: Buffer | null = null;
    for (const rel of carriedFiles(dataDir)) {
      const bytes = fs.readFileSync(path.join(dataDir, rel));
      files[rel] = { bytes: bytes.length, sha256: sha256(bytes) };
      add(`files/${rel}`, bytes);
      if (rel === TRANSACTION_LOG_FILE) tlogBytes = bytes;
    }
    const tlog = files[TRANSACTION_LOG_FILE];
    let transactionLog: PortableManifest['transactionLog'] = null;
    if (tlog && tlogBytes) {
      const parsed = parseTransactionLogBytes(tlogBytes);
      transactionLog = { records: parsed.records, headHash: parsed.headHash, sha256: tlog.sha256 };
    }
    return { tables, schemaVersion, companies: cos.rows, files, ledger, transactionLog };
  });

  const manifest: PortableManifest = {
    app: 'bookkeeper-ai',
    kind: 'portable',
    formatVersion: PORTABLE_FORMAT_VERSION,
    appVersion: process.env.BKA_APP_VERSION || pkg.version,
    createdAt: new Date().toISOString(),
    companyName: current.name,
    companies: snapshot.companies,
    schemaVersion: snapshot.schemaVersion,
    tables: snapshot.tables,
    rowCounts: Object.fromEntries(Object.entries(snapshot.tables).map(([k, v]) => [k, v.rows])),
    ledger: snapshot.ledger,
    files: snapshot.files,
    transactionLog: snapshot.transactionLog,
  };
  add(PORTABLE_MANIFEST_ENTRY, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  // A protected company file: the copy gets its OWN file key, with every slot that opens this
  // file re-wrapped for it (same user names, passwords and recovery key) — carried only inside an
  // encrypted portable / transfer file. This file's own key never leaves it.
  if (carryKey) {
    const carried = outsider ? outsiderKey : await copyKeyFor(db, dataDir, ctx.userId ?? null);
    if (carried) add(PORTABLE_KEY_ENTRY, Buffer.from(JSON.stringify(carried), 'utf8'));
  }
  zip.addFile(
    PORTABLE_CHECKSUMS_ENTRY,
    Buffer.from(checksums.map(([h, e]) => `${h}  ${e}`).join('\n') + '\n', 'utf8'),
  );

  const plain = zip.toBuffer();
  const buffer = opts.password ? await protectPortableBuffer(plain, opts.password, 'portable') : plain;
  return { buffer, filename: portableFilename(current.name), manifest };
}

// ---------------------------------------------------------------------------
// Read / validate
// ---------------------------------------------------------------------------

const notPortable = (detail: string) =>
  new ServiceError('VALIDATION', `Not an Ironbooks portable company file (${detail}).`);

interface OpenedPortable {
  zip: AdmZip;
  manifest: PortableManifest;
}

/**
 * Open a .bkp buffer and verify its integrity: the manifest identifies a supported portable
 * file, and EVERY entry listed in checksums.sha256 is present and matches its SHA-256 (so a
 * truncated download or an edited row is refused before anything is written).
 */
export function openPortableFile(buffer: Buffer): OpenedPortable {
  // Protected with a password: unlockPortableBuffer first (the routes do, with the password given).
  if (fileCrypto.isPasswordSealed(buffer)) throw new ServiceError('FORBIDDEN', PORTABLE_PASSWORD_MESSAGE, { passwordRequired: true });
  let zip: AdmZip;
  try {
    zip = new AdmZip(buffer);
    zip.getEntries();
  } catch {
    throw notPortable('could not read the file');
  }
  // A small crafted file must not unpack into gigabytes: every entry's declared size is capped
  // (adm-zip stops inflating at it), and so is their total (electron/companyFileFormat.js).
  try {
    format.checkSizes(zip.getEntries().map((e) => ({ name: e.entryName, size: e.header.size })));
  } catch {
    throw notPortable('it unpacks to more than any company file can hold');
  }
  const manifestEntry = zip.getEntry(PORTABLE_MANIFEST_ENTRY);
  const sumsEntry = zip.getEntry(PORTABLE_CHECKSUMS_ENTRY);
  if (!manifestEntry || !sumsEntry) {
    if (zip.getEntry('bookkeeper-manifest.json')) {
      throw new ServiceError('VALIDATION', 'This is a backup (.bka), not a portable company file. Restore it from Backup & Restore.');
    }
    throw notPortable('manifest is missing');
  }
  let manifest: PortableManifest;
  try {
    manifest = JSON.parse(zip.readAsText(manifestEntry));
  } catch {
    throw notPortable('manifest is unreadable');
  }
  if (manifest.app !== 'bookkeeper-ai' || manifest.kind !== 'portable') {
    throw notPortable('manifest does not identify a portable company file');
  }
  if (typeof manifest.formatVersion !== 'number' || manifest.formatVersion > PORTABLE_FORMAT_VERSION) {
    throw new ServiceError(
      'VALIDATION',
      'This portable company file was created by a newer version of Ironbooks. Update the app, then open it.',
    );
  }

  const listed = new Map<string, string>();
  for (const line of zip.readAsText(sumsEntry).split('\n')) {
    const m = line.match(/^([0-9a-f]{64}) {2}(.+)$/);
    if (m) listed.set(m[2], m[1]);
  }
  if (!listed.has(PORTABLE_MANIFEST_ENTRY)) throw notPortable('checksum list is incomplete');
  for (const [entryName, expected] of listed) {
    const entry = zip.getEntry(entryName);
    if (!entry) {
      throw new ServiceError('VALIDATION', `The portable file is damaged: "${entryName}" is missing. Nothing was restored.`);
    }
    let data: Buffer;
    try {
      data = entry.getData();
    } catch {
      throw new ServiceError('VALIDATION', `The portable file is damaged: "${entryName}" cannot be read. Nothing was restored.`);
    }
    if (sha256(data) !== expected) {
      throw new ServiceError(
        'VALIDATION',
        `The portable file failed its integrity check ("${entryName}" does not match its checksum). Nothing was restored.`,
      );
    }
  }
  // Every table and file the manifest promises must be covered by a verified checksum.
  for (const t of Object.keys(manifest.tables ?? {})) {
    if (!listed.has(`data/${t}.jsonl`)) throw notPortable(`table "${t}" is not covered by a checksum`);
  }
  for (const f of Object.keys(manifest.files ?? {})) {
    carriedRelative(f); // refuse anything that is not an attachment or the transaction log
    if (!listed.has(`files/${f}`)) throw notPortable(`file "${f}" is not covered by a checksum`);
  }
  return { zip, manifest };
}

/** Manifest summary for the UI ("You are about to open … created … N entries"). */
export function readPortableManifest(buffer: Buffer): PortableManifest {
  return openPortableFile(buffer).manifest;
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

export interface PortableRestoreResult {
  dataDir: string;
  /** The restored books are protected with passwords and their file key is known here (filecrypto). */
  protected?: boolean;
  companyName: string;
  companies: Array<{ id: string; name: string }>;
  rowCounts: Record<string, number>;
  verified: {
    tables: number;
    rows: number;
    files: number;
    ledgersBalanced: boolean;
    transactionLogRecords: number;
  };
}

/**
 * A database at the layout of an OLDER file: only the migrations up to the one the file was made
 * with (its manifest's schemaVersion), so its rows load exactly as they were, and the newer
 * migrations then run over them on the first normal open (getDb). Building it at this app's layout
 * instead would skip the newer migrations' data steps for those rows (0066_r5_banking links old
 * transfers to their entries, …) and wipe the defaults they seed for existing companies.
 */
async function stagingAtLayout(dir: string, lastMigrationAt: number): Promise<PGlite> {
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; when: number }>;
  };
  const upTo = journal.entries.filter((e) => Number(e.when) <= lastMigrationAt);
  const subset = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-layout-'));
  try {
    fs.mkdirSync(path.join(subset, 'meta'), { recursive: true });
    fs.writeFileSync(path.join(subset, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: upTo }));
    for (const e of upTo) fs.copyFileSync(path.join(MIGRATIONS_FOLDER, `${e.tag}.sql`), path.join(subset, `${e.tag}.sql`));
    fs.mkdirSync(dir, { recursive: true });
    const client = new PGlite(dir);
    try {
      await client.exec("SET TIME ZONE 'UTC'");
      await migrate(drizzle(client), { migrationsFolder: subset });
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
    return client;
  } finally {
    fs.rmSync(subset, { recursive: true, force: true });
  }
}

/** Is `lastMigrationAt` exactly one of this app's migrations (`when` in its drizzle journal)? */
function knownLayout(lastMigrationAt: number): boolean {
  try {
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as { entries?: Array<{ when?: unknown }> };
    return (journal.entries ?? []).some((e) => Number(e.when) === lastMigrationAt);
  } catch {
    return false;
  }
}

function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch {
    return true; // missing
  }
}

/**
 * Safe relative path inside the data dir for a carried file. Only the transaction log and files
 * under attachments/ are accepted; anything else (.auth-secret, PGlite internals, traversal,
 * absolute paths) is refused so a crafted file cannot plant files in the company folder.
 */
function carriedRelative(rel: string): string {
  const norm = path.posix.normalize(String(rel).replace(/\\/g, '/'));
  if (
    norm.startsWith('../') ||
    norm === '..' ||
    path.posix.isAbsolute(norm) ||
    /^[a-zA-Z]:/.test(norm) ||
    norm.includes('\u0000')
  ) {
    throw notPortable(`unsafe file path "${rel}"`);
  }
  const parts = norm.split('/');
  const allowed =
    norm === TRANSACTION_LOG_FILE ||
    (parts[0] === 'attachments' && parts.length > 1 && parts.every((p) => p !== '' && p !== '.' && p !== '..'));
  if (!allowed) throw notPortable(`file "${rel}" is not part of a company file`);
  return norm;
}

const JSON_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Agent access is given at one computer to the books as they are (lib/services/agents.ts), so
 * restored books start with none, and what the agents were waiting on goes with it: a request not
 * yet carried out is cancelled (nothing runs for them in this copy) and standing permission ends.
 * Run by every restore: the portable file here and a full backup (lib/services/backup.ts), so a
 * request answered after the copy was made never comes back as waiting, and an agent proposal an
 * older copy's upgrade turned into a request (drizzle/0097) is never approved in it. Policies stay:
 * they are only settings of agents that no longer have access. Each table is checked first, as
 * books from before the agents existed have none of them.
 */
export async function endAgentAccessInRestoredBooks(db: DB): Promise<void> {
  await rawClient(db).exec(
    `DO $$ BEGIN
       IF to_regclass('agents') IS NOT NULL THEN
         UPDATE agents SET revoked_at = now() WHERE revoked_at IS NULL;
       END IF;
       IF to_regclass('agent_permission_requests') IS NOT NULL THEN
         UPDATE agent_permission_requests SET status = 'cancelled', decided_at = COALESCE(decided_at, now())
          WHERE status IN ('pending', 'approved');
       END IF;
       IF to_regclass('agent_grants') IS NOT NULL THEN
         UPDATE agent_grants SET revoked_at = now() WHERE revoked_at IS NULL;
       END IF;
     END $$;`,
  );
}

/**
 * Recreate the company file from a .bkp into `targetDir`, which must not exist or be empty.
 * Verifies checksums before writing, then verifies the restored database against the manifest
 * (row counts + content hashes per table, ledger checksums, balanced trial balance, carried
 * files, transaction log). Any mismatch removes the new directory and throws VALIDATION.
 */
export async function restorePortableCompanyFile(
  buffer: Buffer,
  targetDir: string,
): Promise<PortableRestoreResult> {
  const { zip, manifest } = openPortableFile(buffer);
  const dir = path.resolve(targetDir);
  if (!isEmptyDir(dir)) {
    throw new ServiceError('CONFLICT', 'The destination folder is not empty. Choose a new location for the restored company file.');
  }
  const createdDir = !fs.existsSync(dir);

  // An older file is loaded into a database at its own layout first (stagingAtLayout).
  let staging: PGlite | null = null;
  const cleanup = async () => {
    if (staging) {
      await staging.close().catch(() => undefined);
      staging = null;
    }
    await closeDb(dir).catch(() => undefined);
    try {
      if (createdDir) fs.rmSync(dir, { recursive: true, force: true });
      else for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  };
  const fail = async (message: string): Promise<never> => {
    await cleanup();
    throw new ServiceError('VALIDATION', message);
  };

  const shipped = latestShippedMigrationAt();
  const fileAt = manifest.schemaVersion?.lastMigrationAt ?? null;
  if (fileAt != null && shipped != null && fileAt > shipped) {
    return fail(
      'This portable company file was created by a newer version of Ironbooks (its database layout is newer than this app). Update the app, then open it.',
    );
  }
  // Made by an older version: load it at its own layout, migrate it forward afterwards.
  const older = fileAt != null && shipped != null && fileAt < shipped;
  // That layout must be one this app knows (a step of its own migrations): anything else (a test
  // or custom build) can't be rebuilt here, and is said so plainly.
  if (older && !knownLayout(fileAt)) {
    return fail(
      'This portable company file uses a database layout this version of Ironbooks does not know (it may come from a test or custom build). Open it with the version of Ironbooks that made it, or ask for a new copy made with an official version.',
    );
  }

  let db: DB | null = null;
  let client: PGlite;
  try {
    if (older) {
      staging = await stagingAtLayout(dir, fileAt);
      client = staging;
    } else {
      db = await getDb(dir); // creates the database and applies this app's migrations
      client = rawClient(db);
    }
  } catch (err) {
    return fail(`Could not create the company database: ${(err as Error).message}`);
  }

  try {
    const target = await migrationInfo(client);
    if (fileAt != null && (target.lastMigrationAt == null || fileAt > target.lastMigrationAt)) {
      return await fail(
        'This portable company file was created by a newer version of Ironbooks (its database layout is newer than this app). Update the app, then open it.',
      );
    }

    // --- Load every table (FK checks deferred via replica role; the source was consistent). ---
    let accountRowsText: string[] = [];
    const loadError = await client.transaction(async (tx) => {
      const targetTables = new Map((await listTables(tx)).map((t) => [t.name, t]));
      for (const [name, info] of Object.entries(manifest.tables)) {
        const t = targetTables.get(name);
        if (!t) return `table "${name}" does not exist in this version of the app`;
        const missing = info.columns.filter((c) => !t.columns.some((tc) => tc.name === c));
        if (missing.length) return `table "${name}" is missing column(s) ${missing.join(', ')} in this version of the app`;
      }
      await tx.exec('SET LOCAL session_replication_role = replica');
      // The ledger guards (drizzle/0017_team_ledger.sql) fire ALWAYS, even in replica mode.
      // Re-inserting the file's posted ledger is a sanctioned rewrite; every restored posted
      // entry is still verified balanced at COMMIT.
      await allowLedgerRewriteRaw(tx, 'restore');
      if (targetTables.size) {
        // A brand-new database is empty apart from migration seed rows; the file's own copies replace them.
        await tx.exec(`TRUNCATE ${[...targetTables.keys()].map(qi).join(', ')}`);
      }
      for (const [name, info] of Object.entries(manifest.tables)) {
        if (!info.rows) continue;
        const text = zip.readAsText(`data/${name}.jsonl`, 'utf8');
        const lines = text ? text.split('\n') : [];
        if (lines.length !== info.rows) return `table "${name}" has ${lines.length} rows, expected ${info.rows}`;
        const colList = info.columns.map(qi).join(', ');
        // accounts.balance is derived from the ledger: accounts are created at zero (the
        // guard refuses anything else) and their cached balance/updated_at are put back after
        // every table is loaded (the guard accepts it only if it equals the ledger value).
        const selectList =
          name === 'accounts'
            ? info.columns.map((c) => (c === 'balance' ? `0 AS ${qi(c)}` : qi(c))).join(', ')
            : colList;
        if (name === 'accounts') accountRowsText = lines;
        let batch: string[] = [];
        let bytes = 0;
        const flush = async () => {
          if (!batch.length) return;
          await tx.query(
            `INSERT INTO ${qi(name)} (${colList}) SELECT ${selectList} FROM json_populate_recordset(NULL::${qi(name)}, $1::text::json)`,
            [`[${batch.join(',')}]`],
          );
          batch = [];
          bytes = 0;
        };
        for (const line of lines) {
          batch.push(line);
          bytes += line.length;
          if (bytes >= JSON_CHUNK_BYTES) await flush();
        }
        await flush();
      }
      if (accountRowsText.length) {
        const setCols = ['balance', 'updated_at'].filter((c) => manifest.tables.accounts?.columns.includes(c));
        if (setCols.length) {
          for (let i = 0; i < accountRowsText.length; i += 500) {
            await tx.query(
              `UPDATE accounts a SET ${setCols.map((c) => `${qi(c)} = r.${qi(c)}`).join(', ')}
                 FROM json_populate_recordset(NULL::accounts, $1::text::json) r WHERE a.id = r.id`,
              [`[${accountRowsText.slice(i, i + 500).join(',')}]`],
            );
          }
        }
      }
      // Advance any serial/identity sequences past the restored ids.
      const seqs = await tx.query<{ tbl: string; col: string; seq: string }>(
        `SELECT c.relname AS tbl, a.attname AS col, pg_get_serial_sequence(quote_ident(c.relname), a.attname) AS seq
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid
          WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
            AND pg_get_serial_sequence(quote_ident(c.relname), a.attname) IS NOT NULL`,
      );
      for (const s of seqs.rows) {
        await tx.query(
          `SELECT setval($1, COALESCE((SELECT MAX(${qi(s.col)}) FROM ${qi(s.tbl)}), 1), (SELECT MAX(${qi(s.col)}) FROM ${qi(s.tbl)}) IS NOT NULL)`,
          [s.seq],
        );
      }
      return null;
    });
    if (loadError) return await fail(`The portable file cannot be opened: ${loadError}.`);

    // --- Carried files (attachments, transaction log). ---
    for (const [rel, info] of Object.entries(manifest.files ?? {})) {
      const safe = carriedRelative(rel);
      const bytes = zip.getEntry(`files/${rel}`)!.getData();
      if (bytes.length !== info.bytes || sha256(bytes) !== info.sha256) {
        return await fail(`The portable file is damaged: "${rel}" does not match its checksum.`);
      }
      const out = path.join(dir, ...safe.split('/'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, bytes);
    }

    // --- Prove the copy is exact. ---
    const verifyError = await client.transaction(async (tx) => {
      const targetTables = new Map((await listTables(tx)).map((t) => [t.name, t]));
      for (const [name, info] of Object.entries(manifest.tables)) {
        const lines = await dumpTable(tx, targetTables.get(name)!, info.columns);
        if (lines.length !== info.rows) return `table "${name}" restored ${lines.length} rows, expected ${info.rows}`;
        if (sha256(lines.join('\n')) !== info.sha256) return `table "${name}" content does not match the original`;
      }
      return null;
    });
    if (verifyError) return await fail(`Restore refused — verification failed: ${verifyError}. Nothing was kept.`);

    // An older file, loaded and proven exact at its own layout: now the newer migrations run over
    // its rows (their data steps included), exactly as on a file that was opened every day since.
    if (staging) {
      const st = staging as PGlite;
      staging = null;
      await st.close();
      db = await withDamagedFileAccess(() => getDb(dir));
      client = rawClient(db);
    }
    if (!db) throw new ServiceError('INTERNAL', 'Portable file: database unavailable.');

    const ledger = await computeLedgerChecksums(db);
    for (const [companyId, expected] of Object.entries(manifest.ledger ?? {})) {
      const got = ledger[companyId];
      if (!got || got.sha256 !== expected.sha256) {
        return await fail(
          `Restore refused — the trial balance of "${expected.companyName}" does not match the original. Nothing was kept.`,
        );
      }
    }
    const unbalanced = Object.values(ledger).find((l) => !l.balanced);
    if (unbalanced) {
      return await fail(`Restore refused — the trial balance of "${unbalanced.companyName}" is out of balance. Nothing was kept.`);
    }

    let tlogRecords = 0;
    if (manifest.transactionLog) {
      const parsed = readAllTransactionLog(dir);
      tlogRecords = parsed.records.length;
      const last = parsed.records[parsed.records.length - 1];
      if (tlogRecords !== manifest.transactionLog.records || (last?.hash ?? null) !== manifest.transactionLog.headHash) {
        return await fail('Restore refused — the transaction log does not match the original. Nothing was kept.');
      }
    }

    // Multi-user hosting state is per running file, not part of the books: a restored copy never
    // inherits the original's signed-in sessions or a single-user-mode lock (both verified above
    // as exact copies, then reset here).
    await client.exec(
      `UPDATE user_sessions SET ended_at = now(), end_reason = 'expired' WHERE ended_at IS NULL;
       DELETE FROM single_user_mode;`,
    );
    // A restored copy starts with no agent access, and nothing the agents were waiting on runs in it.
    await endAgentAccessInRestoredBooks(db);

    // Make the folder a self-describing desktop company file.
    fs.writeFileSync(
      path.join(dir, COMPANY_FILE_MANIFEST),
      JSON.stringify(
        {
          schema: COMPANY_FILE_SCHEMA,
          name: manifest.companyName,
          createdAt: new Date().toISOString(),
          restoredFromPortable: { createdAt: manifest.createdAt, appVersion: manifest.appVersion },
        },
        null,
        2,
      ),
      'utf8',
    );

    // The copy's own key carried inside a password-protected portable file (copyKeyFor): the
    // restored books are protected again from their first write, opened by the same user names,
    // passwords and recovery key as the file they were copied from. (Files made by the first
    // protected version carried the original key itself: still adopted.)
    let keyAdopted = false;
    const keyEntry = zip.getEntry(PORTABLE_KEY_ENTRY);
    if (keyEntry) {
      try {
        const k = JSON.parse(zip.readAsText(keyEntry)) as { v?: number; fileKey?: string };
        if (k.v === 2) {
          keyAdopted = await adoptCopyKey(db, dir, k as CarriedCopyKey);
        } else {
          const key = typeof k.fileKey === 'string' ? Buffer.from(k.fileKey, 'base64') : null;
          keyAdopted = Boolean(key && key.length === 32 && (await adoptCarriedKey(db, dir, key)));
        }
      } catch {
        keyAdopted = false;
      }
    }

    await closeDb(dir);
    return {
      dataDir: dir,
      ...(keyAdopted ? { protected: true } : {}),
      companyName: manifest.companyName,
      companies: manifest.companies,
      rowCounts: manifest.rowCounts,
      verified: {
        tables: Object.keys(manifest.tables).length,
        rows: Object.values(manifest.rowCounts).reduce((a, b) => a + b, 0),
        files: Object.keys(manifest.files ?? {}).length,
        ledgersBalanced: true,
        transactionLogRecords: tlogRecords,
      },
    };
  } catch (err) {
    if (err instanceof ServiceError) {
      // fail() already cleaned up; any other ServiceError must not leave a half-restored folder.
      await cleanup();
      throw err;
    }
    const code = (err as { code?: unknown })?.code;
    if (code === 'BK001' || code === 'BK002' || code === 'BK003') {
      // The database's own ledger guards rejected the file's ledger (unbalanced entry or a cached
      // balance that does not match the journal) — the trial balance cannot be the original.
      return fail(
        `Restore refused — the trial balance of the file's ledger does not match the original (${(err as Error).message}). Nothing was kept.`,
      );
    }
    return fail(`The portable file could not be restored: ${(err as Error).message}. Nothing was kept.`);
  }
}

/**
 * Default destination for a restore requested from the browser UI: a new sibling folder of
 * the active company file, e.g. `<parent>/Acme Corp (restored 2026-10-10 1405).ironbooks`.
 */
export function defaultPortableRestoreDir(companyName: string, activeDataDir?: string): string {
  const parent = path.dirname(resolveDataDir(activeDataDir));
  const safe = companyName.replace(/[\\/:*?"<>|\u0000-\u001F]/g, '-').trim() || 'Company';
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '');
  let candidate = path.join(parent, `${safe} (restored ${stamp}).ironbooks`);
  for (let i = 2; !isEmptyDir(candidate); i++) {
    candidate = path.join(parent, `${safe} (restored ${stamp} ${i}).ironbooks`);
  }
  return candidate;
}
