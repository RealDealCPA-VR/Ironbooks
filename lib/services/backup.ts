/**
 * Backup/restore service for a company data directory.
 *
 * An Ironbooks backup (.bka) is a zip archive of the PGlite data directory plus a
 * `bookkeeper-manifest.json` entry identifying the archive as an Ironbooks backup.
 *
 * adm-zip operates entirely in memory, keeping the backup path simple and
 * portable across Electron / Next dev / CI.
 *
 * A company file protected with passwords (lib/services/fileProtection.ts) is backed up the same
 * way it is saved: encrypted with its file key, with its key slots in the backup's plain manifest
 * (electron/companyFileFormat.js buildBackupArchive) — every backup, automatic or downloaded,
 * every safety copy made before a restore / condense / year-end close, every condense archive and
 * every per-company backup. A protected backup restores without a question into the file it came
 * from; anywhere else it needs a user name and password from that file, or its recovery key
 * (lib/services/sealedArchives.ts).
 */
import AdmZip from 'adm-zip';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import format from '@/electron/companyFileFormat';
import session from '@/electron/companySession';
import { eq, getTableColumns, getTableName } from 'drizzle-orm';
import {
  resolveDataDir,
  closeDb,
  getDb,
  openDb,
  withDamagedFileAccess,
  MIGRATIONS_FOLDER,
  NewerCompanyFileError,
  latestShippedMigrationAt,
  type DB,
} from '@/lib/db';
import { checkLedgerHealth } from '@/lib/db/ledgerGuards';
import { LOCK_FILE } from '@/lib/db/dirLock';
import { withPlannerStats } from '@/lib/db/plannerStats';
import { booksInBalance, verifyIntegrity } from './integrity';
import {
  accounts, assemblyComponents, attachments, auditLogs, bankAccounts, bankTransactions,
  billLines, billPaymentApplications, billPayments, bills, budgetLines, budgets, classes,
  companies, companyRoles, creditMemoLines, creditMemos, currencies, customerPrices, customers,
  depositLines, deposits, depreciationEntries, employees, errorCorrections, errorDetections,
  estimateLines, estimates, expenseLines, expenseReportLines, expenseReports, expenses,
  fileImports, fiscalPeriods, fixedAssets, inventoryLayers, invoiceLines, invoices, items,
  jobs, journalEntries, journalEntryLines, locations, memorizedReports, mileageLogs,
  paycheckLines, paychecks, paymentApplications, paymentsReceived, purchaseOrderLines,
  purchaseOrders, reconciliationChanges, reconciliationItems, reconciliations, recurringTemplates, salesOrderLines,
  salesOrders, salesReceiptLines, salesReceipts, salesReps, taxAgencies, taxRateComponents,
  taxRates, timeEntries, transactionRules, transfers, userCompanies, vendorCreditLines,
  vendorCredits, vendors,
  // team inventory (Advanced Inventory)
  inventoryBins, inventoryLineDetails, inventoryLots, inventoryMovements, inventorySites,
  inventoryTransferLines, inventoryTransfers, itemReceiptLines, itemReceipts, itemSiteSettings,
  landedCostAllocationLines, landedCostAllocations, pendingBuilds,
  // wave2 sales
  bouncedChecks, collectionNotes, creditApplications,
  // team ledger fix: General Journal A/R / A/P applications (0037)
  journalItemApplications,
  // wave2 purchases
  checkPrintSettings, loanPayments, loans,
  // p1 purchases: Sales Tax Payment / Liability / refund check documents
  paymentChecks,
  // wave2 accountant
  clientReviewTasks, listChangeReviews, salesTaxLineLinks, workingTbNotes,
  // wave2 payroll
  payrollStateSettings, workersCompCodes,
  // p1 fx
  homeCurrencyAdjustments, vendorCreditApplications, paymentFxReliefs,
  // month-end close
  monthEndCloses,
  // wave2 lists + other company-scoped tables (company restore coverage)
  billingRateLevelItems, billingRateLevels, customerMessages, customerTypes, entityNotes,
  formTemplates, itemReceiptBillLines, jobTypes, leads, letterTemplates, listSeeds,
  memorizedReportGroups, otherNames, payRuns, paymentMethods, paymentTerms, payrollItems,
  priceLevelItems, priceLevels, priceRules, qbGlImports, conversionRuns, receiptScans, reportSchedules, commentedReports,
  salesTaxCodes, shipViaMethods, todoItems, todos, uomSetUnits, uomSets, vehicles, vendorTypes,
  // salesar: Billing Groups (C6)
  billingGroupMembers, billingGroups,
  // ux workspace suite (0114): Review Tickmarks & Split Templates
  reviewTickmarks, splitTemplates,
} from '@/lib/db/schema';
import { ServiceError, type ServiceContext } from './_base';
import { cloneAttachmentFileForRestore, normalizeStoragePath, safeAttachmentPath } from './attachments';
import { allowLedgerRewrite } from './posting';
import { agentLabel, logTransaction, resetTransactionLogCache } from './transactionLog';
import { BACKUP_HISTORY_FILE, BACKUP_SETTINGS_FILE, markPruned, readBackupHistory, recordBackup } from './backupHistory';
import { beginRestore } from './restoreState';
import {
  PROTECTED_MARKER,
  cachedSealProtection,
  carryProtectionIntoRestore,
  isMarkedProtected,
  protectionForDir,
  snapshotProtection,
  type SealProtection,
} from './fileProtection';
import { backupManifestOf, sealedHeadOf, unsealArchive, writeUnsealedEntries, type ArchiveCredentials } from './sealedArchives';
import { currentFingerprint } from './backupFingerprint';
import { APP_VERSION } from '@/lib/appVersion';
import {
  BACKUP_OUTSIDE_SETTINGS_NOTICE,
  companyBackupMadeHere,
  companyBackupProof,
  holdBackupOutsideSettings,
  type CompanyBackupProof,
} from '@/lib/net/fileTrust';
import { UnstartableBooksError, dataDirProblem } from './workingCopyRecovery';
import type { EffectiveAccess } from '@/lib/permissions/model';
import { isMaskedValue, isSensitiveKey, maskSensitive, stripSecrets } from '@/lib/permissions/mask';

/** Name of the manifest entry embedded at the root of every .bka archive. */
export const BACKUP_MANIFEST_ENTRY = 'bookkeeper-manifest.json';
/** Name of the JSON data entry inside a per-company .bka archive. */
export const COMPANY_DATA_ENTRY = 'company-data.json';
/** Bump when the backup layout changes incompatibly. */
export const BACKUP_FORMAT_VERSION = 1;
/**
 * A protected (encrypted) backup's manifest says 2 (electron/companyFileFormat.js
 * BACKUP_FORMAT_VERSION): Ironbooks 1.6 refuses it as "made by a newer version" instead of
 * failing on its encrypted contents. Backups of files without passwords stay at 1.
 */
export const SEALED_BACKUP_FORMAT_VERSION = 2;

/** 'full' = zip of the whole PGlite data dir (all companies); 'company' = one company's rows as JSON. */
export type BackupKind = 'full' | 'company';

interface BackupManifest {
  app: string;
  formatVersion: number;
  /** Absent on legacy archives — treated as 'full'. */
  kind?: BackupKind;
  companyName: string | null;
  createdAt: string;
  /** Ironbooks version that made the backup (absent on backups made before it was stamped). */
  appVersion?: string;
  /**
   * The database layout it holds: `when` of the newest migration of the app that made it. A
   * backup from a newer layout is refused (this version would drop what it does not know).
   */
  dbSchemaAt?: number;
  /**
   * Per-company archives only: true when SSNs / tax IDs or account numbers were masked because
   * the exporting user lacked the sensitive-data flags. Those fields restore as empty.
   */
  redacted?: boolean;
}

// ---------------------------------------------------------------------------
// createBackup
// ---------------------------------------------------------------------------

/**
 * Files at the root of a company data dir that identify/secure THIS file location and must
 * never travel inside a backup: `.auth-secret` (HMAC key that signs session + unlock cookies)
 * and `.file-id` (the company-file id session tokens are bound to; lib/auth.ts). A restore
 * keeps the target directory's own copies, so sessions stay bound to the file they were
 * issued for.
 */
export const FILE_LOCAL_SECRETS = [
  '.auth-secret',
  '.file-id',
  // Sandbox / training-file marker (lib/services/sandboxState.ts SANDBOX_MARKER): a backup made
  // in a sandbox must never turn the real file into a "sandbox" when restored there.
  '.ironbooks-sandbox.json',
  // "These books are protected" (lib/services/fileProtection.ts): the database's own protection
  // record is what travels; a restore keeps this location's marker and settles it afterwards.
  PROTECTED_MARKER,
];

/**
 * Every root file that belongs to THIS file location rather than its data: the secrets above plus
 * the backup history and automatic-backup settings (backupHistory.ts). None of them travel inside
 * a backup, and a restore keeps the current copies — so "Last backup" never jumps back to the
 * restored copy's age and the schedule survives a restore.
 */
// The open-file lock (lib/db/dirLock.ts) is this location's too: a backup never carries it, so a
// restore on another PC is not refused as "open elsewhere".
export const FILE_LOCAL_FILES = [...FILE_LOCAL_SECRETS, BACKUP_HISTORY_FILE, BACKUP_SETTINGS_FILE, LOCK_FILE];

export interface BackupResult {
  buffer: Buffer;
  filename: string;
  /** The company file is protected with passwords: the backup is encrypted the same way. */
  encrypted?: boolean;
}

/**
 * Zip the entire company data directory into an in-memory Buffer.
 *
 * @param companyName  Optional name embedded in the filename for clarity.
 * @param dataDir      Optional path override; defaults to the active company
 *                     data dir via resolveDataDir().
 * @param opts.protection  The folder's protection (lib/services/fileProtection.ts protectionForDir;
 *                     null = a file without passwords). When omitted, the slot set of the
 *                     folder's last save is used — a protected folder whose key is not known
 *                     here is refused, never backed up in plain text.
 * @returns { buffer, filename } — filename is 'ironbooks-backup-<slug>.bka'.
 */
export function createBackup(
  companyName?: string,
  dataDir?: string,
  opts: { protection?: SealProtection | null; dbSchemaAt?: number | null } = {},
): BackupResult {
  const dir = resolveDataDir(dataDir);

  if (!fs.existsSync(dir)) {
    throw new Error(`Data directory not found: ${dir}`);
  }
  // A backup of books that would not start could never be restored — and the automatic ones
  // would rotate good older backups out. Refused (lib/services/workingCopyRecovery.ts).
  const damaged = dataDirProblem(dir) ?? (fs.existsSync(path.join(dir, 'PG_VERSION')) ? null : 'it has no database');
  if (damaged) throw new UnstartableBooksError(damaged, 'backup');

  const protection = opts.protection !== undefined ? opts.protection : cachedSealProtection(dir);
  if (protection) {
    // Encrypted like the company file: the backup manifest's listing fields and the key slots stay
    // readable, everything else (the database, attachments, the transaction log) is sealed.
    const manifest: BackupManifest = {
      app: 'bookkeeper-ai',
      formatVersion: SEALED_BACKUP_FORMAT_VERSION,
      kind: 'full',
      companyName: companyName ?? null,
      createdAt: new Date().toISOString(),
      appVersion: APP_VERSION,
      ...schemaStamp(opts.dbSchemaAt),
    };
    const entries = format.snapshotDir(dir).filter((e: { name: string }) => !FILE_LOCAL_FILES.includes(e.name));
    return {
      buffer: format.buildBackupArchive({ backupManifest: manifest, entries, protection }),
      filename: buildBackupFilename('ironbooks-backup', companyName),
      encrypted: true,
    };
  }

  const zip = new AdmZip();
  // addLocalFolder adds all files/dirs recursively under dir into the root of
  // the zip, preserving the internal directory tree — EXCEPT the per-file
  // secrets (FILE_LOCAL_SECRETS): a backup may be downloaded by any role with
  // File Utilities, and the session signing secret would let them forge an
  // Admin session.
  zip.addLocalFolder(dir, '', (p: string) => !FILE_LOCAL_FILES.includes(p.replace(/\\/g, '/')));

  // Embed a manifest so restoreBackup can verify the archive is really a
  // Ironbooks backup (and reject backups from a newer, incompatible format).
  const manifest: BackupManifest = {
    app: 'bookkeeper-ai',
    formatVersion: BACKUP_FORMAT_VERSION,
    kind: 'full',
    companyName: companyName ?? null,
    createdAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    ...schemaStamp(opts.dbSchemaAt),
  };
  zip.addFile(BACKUP_MANIFEST_ENTRY, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

  return { buffer: zip.toBuffer(), filename: buildBackupFilename('ironbooks-backup', companyName) };
}

/**
 * The database layout of a backup, for its manifest: `known` when the caller measured the
 * database (the pre-upgrade safety copy holds books in the layout from BEFORE the upgrade, which
 * the version used before must be able to restore), else the newest migration this app ships.
 */
function schemaStamp(known?: number | null): { dbSchemaAt?: number } {
  if (typeof known === 'number' && Number.isFinite(known) && known > 0) return { dbSchemaAt: known };
  const at = latestShippedMigrationAt();
  return at === null ? {} : { dbSchemaAt: at };
}

/** Refuse a backup made with a newer database layout than this app knows. */
function refuseNewerBackup(manifest: Partial<BackupManifest>): void {
  const known = latestShippedMigrationAt();
  if (known !== null && typeof manifest.dbSchemaAt === 'number' && manifest.dbSchemaAt > known) {
    throw new ServiceError(
      'VALIDATION',
      'This backup was made with a newer version of Ironbooks, so this version cannot restore it. Update Ironbooks (Help > Check for Updates), then restore it again.',
    );
  }
}

/** Build a timestamped, slugged .bka filename. */
function buildBackupFilename(prefix: string, companyName?: string | null): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19); // e.g. 2026-06-06T12-00-00
  const slug = companyName
    ? `-${companyName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
    : '';
  return `${prefix}${slug}-${ts}.bka`;
}

// ---------------------------------------------------------------------------
// Pre-operation safety backups (backup-before-destructive)
// ---------------------------------------------------------------------------

/** How many pre-op .bka files to keep (oldest beyond this are pruned). */
export const PRE_OP_BACKUP_KEEP = 5;

/**
 * Directory where pre-op backups are written: a sibling of the company data
 * dir (NOT inside it, so backups never recursively include older backups).
 * e.g. `.bookkeeper-data/default` -> `.bookkeeper-data/pre-op-backups`.
 */
export function preOpBackupDir(dataDir?: string): string {
  const dir = resolveDataDir(dataDir);
  return path.join(path.dirname(dir), 'pre-op-backups');
}

/** Plain-language reason shown in the backup history for a pre-operation safety copy. */
function preOpNote(label: string): string {
  const known: Record<string, string> = {
    restore: 'Safety copy made before restoring a backup',
    'restore-company': 'Safety copy made before restoring a company',
    condense: 'Safety copy made before condensing old detail',
    'year-end-close': 'Safety copy made before closing the year',
  };
  return known[label] ?? `Safety copy made before: ${label}`;
}

export interface PreOpBackupResult {
  path: string;
  filename: string;
}

/**
 * Write `data` to `target` so a power cut never leaves a half-written file under that name, and
 * the file is on the disk before anything relies on it (a rotation deleting an older backup):
 * written to `<target>.partial`, flushed, then renamed into place.
 */
export function writeFileDurablyAs(target: string, data: Buffer | Uint8Array): void {
  const tmp = `${target}.partial`;
  try {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, data);
      try {
        fs.fsyncSync(fd);
      } catch {
        /* a file system without flush support: written all the same */
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }
}

/** Monotonic suffix so two pre-op backups in the same millisecond never collide. */
let preOpSeq = 0;

/** Parse the sortable numeric key out of a pre-op filename (Date.now() + sequence). */
function preOpSortKey(filename: string): number {
  const m = filename.match(/-(\d{13})-(\d{1,6})\.bka$/);
  return m ? Number(m[1]) * 1_000_000 + Number(m[2]) : 0;
}

/**
 * Which company folder a pre-op copy belongs to, in its file name: older-format company folders
 * share one pre-op folder (they all live under userData/companies), and each folder's keep-N
 * rotation only ever counts — and removes — its own copies.
 */
export function preOpFolderTag(dataDir?: string): string {
  const abs = path.resolve(resolveDataDir(dataDir));
  const key = process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs;
  return createHash('sha256').update(key).digest('hex').slice(0, 8);
}

/**
 * Backup-before-destructive: write a rotating pre-op .bka snapshot of the
 * company data directory, keeping only the newest PRE_OP_BACKUP_KEEP files.
 *
 * Called at the start of every destructive operation (full restore, company
 * restore, condense; year-end close belongs to another module). Always-on —
 * there is no settings toggle.
 *
 * @param _ctx     ServiceContext when available (API paths); null for raw
 *                 file-level operations like restoreBackup. Currently unused
 *                 beyond the signature contract — the snapshot is file-level.
 * @param label    Operation label embedded in the filename (e.g. 'restore', 'condense').
 * @param dataDir  Optional data-dir override; defaults to the active dir.
 * @param protection  The folder's protection (protectionForDir); omitted: the slot set of its last
 *                 save. A safety copy of a protected file is encrypted like the file.
 * @param opts.dbSchemaAt  The layout the books are in (their newest applied migration), when the
 *                 caller measured it: the copy made before an upgrade is stamped with the layout
 *                 from before it, so the version used before can restore it.
 * @returns the written file's path/filename, or null when the data dir does
 *          not exist yet (nothing to protect — e.g. first run).
 */
export function ensurePreOpBackup(
  _ctx: Pick<ServiceContext, 'companyId'> | null,
  label: string,
  dataDir?: string,
  protection?: SealProtection | null,
  opts: { dbSchemaAt?: number | null } = {},
): PreOpBackupResult | null {
  const dir = resolveDataDir(dataDir);
  if (!fs.existsSync(dir)) return null;

  const { buffer } = createBackup(undefined, dir, {
    ...(protection === undefined ? {} : { protection }),
    ...(opts.dbSchemaAt != null ? { dbSchemaAt: opts.dbSchemaAt } : {}),
  });

  const outDir = preOpBackupDir(dataDir);
  fs.mkdirSync(outDir, { recursive: true });
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'op';
  const tag = preOpFolderTag(dir);
  preOpSeq = (preOpSeq + 1) % 1_000_000;
  const filename = `preop-${slug}-${tag}-${Date.now()}-${preOpSeq}.bka`;
  const outPath = path.join(outDir, filename);
  // On the disk, complete, before it is named as a safety copy — and before the rotation below
  // removes an older one.
  writeFileDurablyAs(outPath, buffer);
  recordBackup(
    {
      source: 'pre-op',
      kind: 'full',
      filename,
      path: outPath,
      sizeBytes: buffer.byteLength,
      fingerprint: currentFingerprint(dir),
      note: preOpNote(label),
    },
    dir,
  );

  // Rotate: keep only the newest PRE_OP_BACKUP_KEEP pre-op backups OF THIS COMPANY FOLDER (the
  // folder may be shared with other company folders — their copies are never counted or touched).
  // Copies made before the folder tag existed carry no tag: they are left alone.
  try {
    const mine = fs
      .readdirSync(outDir)
      .filter((f) => f.startsWith('preop-') && f.endsWith('.bka') && f.includes(`-${tag}-`))
      .sort((a, b) => preOpSortKey(b) - preOpSortKey(a));
    const removed: string[] = [];
    for (const stale of mine.slice(PRE_OP_BACKUP_KEEP)) {
      fs.rmSync(path.join(outDir, stale), { force: true });
      removed.push(stale);
    }
    if (removed.length) {
      // The history must not keep offering a safety copy that is gone.
      const gone = new Set(removed.map((f) => path.resolve(outDir, f)));
      const ids = readBackupHistory(dir)
        .filter((r) => r.source === 'pre-op' && !r.prunedAt && r.path && gone.has(path.resolve(r.path)))
        .map((r) => r.id);
      if (ids.length) markPruned(ids, dir);
    }
  } catch {
    /* pruning is best-effort — a leftover file is harmless */
  }

  return { path: outPath, filename };
}

// ---------------------------------------------------------------------------
// restoreBackup
// ---------------------------------------------------------------------------

/**
 * Keep the books a restore replaced when no safety backup of them could be made: in the working
 * folder of the open company file (an encrypted company file when they are protected), else next
 * to the company folder. Returns where they went.
 */
async function keepReplacedBooks(dir: string, from: string, protection: SealProtection | null): Promise<string> {
  const st = process.env.BKA_COMPANY_STATE ? path.resolve(path.dirname(process.env.BKA_COMPANY_STATE)) : null;
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (st && same(path.resolve(path.join(st, 'data')), path.resolve(dir))) {
    return session.keepDamagedCopy(st, from, { protection: protection ?? undefined, prefix: 'books before restore ', what: 'before restore' });
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = `${dir} before restore ${stamp}`;
  await format.renameWithRetry(from, target);
  return target;
}

export interface RestoreResult {
  restored: true;
  /**
   * Plain-language notes about the restored file that do not block the restore (the books
   * balance), e.g. the A/R control account not matching open invoices. Fix with Verify Data /
   * Rebuild Data.
   */
  notices?: string[];
}

const notABackup = (detail: string) =>
  new ServiceError('VALIDATION', `Not an Ironbooks backup file (${detail}).`);

/** The refusals of a full backup's manifest: not ours, a newer layout, a one-company backup. */
function checkFullBackupManifest(manifest: Partial<BackupManifest>, maxFormatVersion: number): void {
  if (manifest.app !== 'bookkeeper-ai') {
    throw notABackup('manifest does not identify an Ironbooks backup');
  }
  if (typeof manifest.formatVersion !== 'number' || manifest.formatVersion > maxFormatVersion) {
    throw new ServiceError(
      'VALIDATION',
      'This backup was created by a newer version of Ironbooks. Update the app, then restore.',
    );
  }
  refuseNewerBackup(manifest);
  if (manifest.kind === 'company') {
    throw new ServiceError(
      'VALIDATION',
      'This is a single-company backup. Use "Restore Company" instead of the full restore.',
    );
  }
}

/** A full backup, validated (and decrypted when it is protected) and ready to be written out. */
export interface OpenedBackup {
  /** Write the backup's files into `dir` (a new folder). */
  extractTo(dir: string): void;
  /** The key a protected backup opened with; null for a backup without passwords. */
  key: Buffer | null;
  /** Its manifest (null for a pre-manifest archive). */
  manifest: Partial<BackupManifest> | null;
}

/**
 * Validate a full backup WITHOUT touching any data dir: a backup without passwords as before
 * (validateBackupZip), a protected one by decrypting and verifying every entry in memory — with
 * this file's own key, or the `credentials` of the file it was made from (sealedArchives.ts).
 */
export async function openBackupBuffer(
  buffer: Buffer,
  opts: { credentials?: ArchiveCredentials | null; dataDir?: string } = {},
): Promise<OpenedBackup> {
  if (sealedHeadOf(buffer)) {
    const u = await unsealArchive(buffer, opts.credentials ?? null, resolveDataDir(opts.dataDir));
    const manifest = backupManifestOf(u) as Partial<BackupManifest> | null;
    if (manifest) checkFullBackupManifest(manifest, SEALED_BACKUP_FORMAT_VERSION);
    if (!u.entries.some((e) => e.name === 'PG_VERSION')) throw notABackup('archive does not contain an Ironbooks company file');
    return { key: u.key, manifest, extractTo: (dir) => writeUnsealedEntries(u.entries, dir) };
  }
  const zip = validateBackupZip(buffer);
  let manifest: Partial<BackupManifest> | null = null;
  const entry = zip.getEntry(BACKUP_MANIFEST_ENTRY);
  if (entry) {
    try {
      manifest = JSON.parse(zip.readAsText(entry));
    } catch {
      manifest = null;
    }
  }
  return {
    key: null,
    manifest,
    extractTo: (dir) => {
      // The names a company file may hold (format.safeEntryName): never "x:y" (an alternate data
      // stream of x), a Windows device name ("CON", "nul.txt") or a name ending in a space. No
      // backup the app made has one; a crafted entry is left out rather than written.
      for (const name of zip.getEntries().map((e) => e.entryName)) {
        if (!format.safeEntryName(name)) zip.deleteEntry(name);
      }
      zip.extractAllTo(dir, /* overwrite */ true);
    },
  };
}

/**
 * A small crafted archive must not unpack into gigabytes: every entry's declared size is capped
 * (adm-zip stops inflating at it), and so are their total and its ratio to the bytes stored
 * (electron/companyFileFormat.js). Run before any entry of a backup without passwords is read.
 */
function checkBackupZipSizes(zip: AdmZip): void {
  try {
    format.checkSizes(zip.getEntries().map((e) => ({ name: e.entryName, size: e.header.size, csize: e.header.compressedSize })));
  } catch {
    throw notABackup('it unpacks to more than any company file can hold');
  }
}

/**
 * Parse + validate a candidate .bka buffer WITHOUT touching the data dir.
 * Accepts archives with a valid manifest, or (for pre-manifest .bka files)
 * archives whose entry list looks like a PGlite data directory. A protected (encrypted) backup
 * is opened with openBackupBuffer instead.
 */
export function validateBackupZip(buffer: Buffer): AdmZip {
  if (sealedHeadOf(buffer)) {
    throw new ServiceError('VALIDATION', 'This backup is protected with passwords; it is opened with the company file’s passwords.', { protected: true });
  }
  let zip: AdmZip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    throw notABackup('could not read zip archive');
  }

  let entryNames: string[];
  try {
    entryNames = zip.getEntries().map((e) => e.entryName.replace(/\\/g, '/'));
  } catch {
    throw notABackup('could not read zip archive');
  }
  checkBackupZipSizes(zip);
  if (!entryNames.length) throw notABackup('archive is empty');

  const manifestEntry = zip.getEntry(BACKUP_MANIFEST_ENTRY);
  if (manifestEntry) {
    let manifest: Partial<BackupManifest>;
    try {
      manifest = JSON.parse(zip.readAsText(manifestEntry));
    } catch {
      throw notABackup('manifest is unreadable');
    }
    checkFullBackupManifest(manifest, BACKUP_FORMAT_VERSION);
    return zip;
  }

  // Backward compat: pre-manifest .bka files are a bare PGlite data dir zip.
  const looksLikePglite =
    entryNames.includes('PG_VERSION') &&
    entryNames.some((n) => n.startsWith('base/') || n === 'global/pg_control');
  if (!looksLikePglite) {
    throw notABackup('archive does not contain an Ironbooks company file');
  }
  return zip;
}

/**
 * Verify a just-restored company file (QB Verify Data, run before the file goes live):
 *  - every ledger guard re-installed and ENABLE ALWAYS (getDb re-asserts them on open);
 *  - every posted entry balanced and well-formed, no line on another company's or a
 *    non-posting account, every cached account balance equal to the ledger;
 *  - per company: trial balance, accrual and cash-basis balance sheets balance (booksInBalance).
 * Returns plain-language problems (empty = the books are sound).
 */
export async function verifyRestoredBooks(dir: string): Promise<string[]> {
  const db = await withDamagedFileAccess(() => getDb(dir));
  const health = await checkLedgerHealth(openDb(dir).client, MIGRATIONS_FOLDER);
  const problems = health.problems.map((p) => p.detail);
  if (problems.length) return problems;

  const rows = await db.select({ id: companies.id, name: companies.name }).from(companies);
  for (const company of rows) {
    const status = await booksInBalance({ db, companyId: company.id, userId: null });
    if (status.inBalance) continue;
    const failed = [
      !status.trialBalance.ok && `trial balance (${status.trialBalance.detail})`,
      !status.balanceSheet.ok && `balance sheet (${status.balanceSheet.detail})`,
      !status.cashBasisBalanceSheet.ok && `cash-basis balance sheet (${status.cashBasisBalanceSheet.detail})`,
      !status.accountBalances.ok && `account balances (${status.accountBalances.detail})`,
      !status.guards.ok && `ledger safety checks (${status.guards.detail})`,
    ].filter(Boolean);
    problems.push(`In "${company.name}" these do not balance: ${failed.join('; ')}.`);
  }
  return problems;
}

/**
 * Verify Data findings on a restored file that passed verifyRestoredBooks (so the books balance)
 * but still disagree somewhere, e.g. the A/R control account vs open invoice balances. These do
 * not block the restore — Rebuild Data is the QuickBooks-style fix — but the user is told.
 */
export async function restoredBookNotices(dir: string): Promise<string[]> {
  const db = await withDamagedFileAccess(() => getDb(dir));
  const notices: string[] = [];
  const rows = await db.select({ id: companies.id, name: companies.name }).from(companies);
  for (const company of rows) {
    const result = await verifyIntegrity({ db, companyId: company.id, userId: null });
    for (const check of result.checks) {
      if (!check.ok) {
        notices.push(
          `In "${company.name}": ${check.name} — ${check.detail} Run Verify Data, then Rebuild Data (File > Utilities) to fix it.`,
        );
      }
    }
  }
  return notices;
}

/**
 * Restore a .bka backup into the target data directory.
 *
 * Safety properties:
 *  1. The archive is validated (manifest / PGlite markers) BEFORE the data dir is touched —
 *     a junk or wrong file fails with VALIDATION and leaves the company file intact.
 *  2. The zip is extracted to a sibling temp directory first, never merged over live files.
 *  3. The live PGlite handle for the target dir is closed (flushed + released) before the
 *     swap, so the open WASM instance cannot write stale state over the restored files.
 *  4. The swap is atomic-ish: the current dir is renamed aside, the restored dir is renamed
 *     into place, and on failure the original dir is rolled back. No stale files (e.g. old
 *     pg_wal segments) survive into the restored dir.
 *
 *  5. Before the restored file goes live it is opened, its ledger guards are re-installed
 *     (ENABLE ALWAYS) and its books are verified (verifyRestoredBooks). A file with damaged
 *     books — e.g. guards turned off offline and an entry altered — is refused with a
 *     VALIDATION error and the original directory is rolled back untouched.
 *
 * After this resolves, the restored file has been verified and closed; the next getDb() reopens
 * it — no process restart is required.
 *
 * Passwords (lib/services/fileProtection.ts): a protected backup is decrypted — every entry
 * verified — before anything is written; one made with another key needs `credentials` from the
 * file it came from. The restored books stay protected: a protected backup brings its own key and
 * slots (the file is saved with that key from now on), and a backup made before the file was
 * protected gets the file's current protection copied in.
 *
 * @param buffer     The raw bytes of a .bka backup file.
 * @param targetDir  Optional path override; defaults to resolveDataDir().
 */
export async function restoreBackup(
  buffer: Buffer,
  targetDir?: string,
  opts: { credentials?: ArchiveCredentials | null } = {},
): Promise<RestoreResult> {
  // The open single company file's autosave waits until this has finished (restoreState.ts).
  const done = beginRestore(targetDir);
  try {
    return await restoreBackupInto(resolveDataDir(targetDir), buffer, opts);
  } finally {
    done();
  }
}

async function restoreBackupInto(dir: string, buffer: Buffer, opts: { credentials?: ArchiveCredentials | null }): Promise<RestoreResult> {

  // (1) Validate before touching anything on disk (a protected backup: decrypted and verified).
  const opened = await openBackupBuffer(buffer, { credentials: opts.credentials, dataDir: dir });

  // (1a) The file's current protection, to carry into the restored books. `protection` stays
  // undefined when it can't be read, so a safety copy of a protected folder is then refused
  // (createBackup) rather than written in plain text.
  let before: Awaited<ReturnType<typeof snapshotProtection>> = null;
  let protection: SealProtection | null | undefined;
  if (fs.existsSync(path.join(dir, 'PG_VERSION'))) {
    try {
      const liveDb = await withDamagedFileAccess(() => getDb(dir));
      before = await snapshotProtection(liveDb);
      protection = await protectionForDir(dir);
    } catch (err) {
      console.warn('[backup] the current protection could not be read before the restore:', (err as Error).message);
    }
  }
  // A protected company file whose protection could not be read (its database does not open):
  // a backup made without passwords would leave the restored books unprotected yet marked
  // protected — every later save refused. Refused here; a protected backup brings its own key.
  if (!before && !opened.key && isMarkedProtected(dir)) {
    throw new ServiceError(
      'VALIDATION',
      'This company file is protected with passwords, but its protection could not be read, so a backup made without passwords is not restored into it. Restore the backup as a new company file instead (File > Open or Restore Company), then protect that file.',
    );
  }

  // (1b) Backup-before-destructive: snapshot the CURRENT data dir as a rotating
  // pre-op .bka so a bad restore is recoverable after the fact. Best-effort —
  // an unreadable live dir must not block restoring a known-good backup (the
  // rename-aside in step 4 still provides in-flight rollback).
  // Without it, the books the restore replaces are KEPT (keepReplacedBooks) instead of deleted.
  let safetyCopyMade = false;
  try {
    safetyCopyMade = Boolean(ensurePreOpBackup(null, 'restore', dir, protection));
  } catch (err) {
    console.warn('[backup] pre-op backup before restore failed (continuing; the replaced books are kept instead):', err);
  }

  // (2) Extract to a sibling temp dir.
  const tmpDir = `${dir}.restore-tmp-${Date.now()}`;
  try {
    opened.extractTo(tmpDir);

    // Verify extraction actually produced a PGlite data dir.
    if (!fs.existsSync(path.join(tmpDir, 'PG_VERSION'))) {
      throw notABackup('archive does not contain an Ironbooks company file');
    }
    // The manifest is archive metadata, not a database file — keep it out of the data dir.
    fs.rmSync(path.join(tmpDir, BACKUP_MANIFEST_ENTRY), { force: true });
    // Keep THIS file's signing secret + file id and its backup history/settings
    // (FILE_LOCAL_FILES); never adopt ones from the archive (older backups included the secrets).
    for (const name of FILE_LOCAL_FILES) {
      const restored = path.join(tmpDir, name);
      const live = path.join(dir, name);
      fs.rmSync(restored, { force: true });
      if (fs.existsSync(live)) fs.copyFileSync(live, restored);
    }

    // (3) Flush + release the live handle so it cannot checkpoint over the restored files.
    await closeDb(dir);

    // (4) Swap: move the current dir aside (rollback point), move the restored dir in.
    let preRestoreDir: string | null = null;
    if (fs.existsSync(dir)) {
      preRestoreDir = `${dir}.pre-restore-${Date.now()}`;
      fs.renameSync(dir, preRestoreDir);
    }
    const rollBack = async () => {
      await closeDb(dir).catch(() => undefined);
      // Move the refused files aside first (a rename, so the original always gets its name
      // back even if deleting the refused copy fails), then put the original back.
      const refusedDir = `${dir}.refused-restore-${Date.now()}`;
      fs.renameSync(dir, refusedDir);
      if (preRestoreDir) fs.renameSync(preRestoreDir, dir);
      resetTransactionLogCache(dir);
      try {
        fs.rmSync(refusedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* a leftover refused copy is harmless */
      }
    };
    try {
      fs.renameSync(tmpDir, dir);
    } catch (err) {
      // Roll the original directory back into place before surfacing the error.
      if (preRestoreDir) fs.renameSync(preRestoreDir, dir);
      throw err;
    }
    // The running transaction log came back with the restored files — drop cached chain state.
    resetTransactionLogCache(dir);

    // (5) Open the restored file, re-install the ledger guards, and verify the books. A file
    // whose guards were turned off and whose books do not balance must never become the live
    // company file: on any problem the original file is put back untouched.
    let problems: string[];
    try {
      problems = await verifyRestoredBooks(dir);
    } catch (err) {
      console.error('[backup] restored company file could not be opened:', err);
      await rollBack();
      if (err instanceof NewerCompanyFileError) {
        throw new ServiceError(
          'VALIDATION',
          'This backup was made with a newer version of Ironbooks, so this version cannot restore it. Update Ironbooks (Help > Check for Updates), then restore it again. Your current company file has not been changed.',
        );
      }
      throw new ServiceError(
        'VALIDATION',
        'This backup was not restored because the company file inside it could not be opened. ' +
          'Your current company file has not been changed. Try an earlier backup.',
      );
    }
    if (problems.length) {
      await rollBack();
      throw new ServiceError(
        'VALIDATION',
        `This backup was not restored because the books in it are damaged: ${problems.join(' ')} ` +
          'Your current company file has not been changed. Try an earlier backup.',
        { problems },
      );
    }

    // Non-blocking findings (subledger drift such as A/R control vs open invoices): the books
    // balance, so the restore goes ahead, but the user is told to run Verify / Rebuild Data.
    let notices: string[] = [];
    try {
      notices = await restoredBookNotices(dir);
    } catch (err) {
      console.warn('[backup] post-restore Verify Data check failed (continuing):', err);
    }

    // Agent access is given at this computer to the books as they are now. Restored books start
    // with none, so an agent whose access was taken away does not come back with an older copy.
    // What the agents were waiting on goes too, as in a restored portable file: a request that was
    // waiting when the backup was made (even one a person has answered since), or an agent proposal
    // this restore's upgrade turned into a request, is cancelled, and standing permission ends.
    try {
      const restoredDb = await withDamagedFileAccess(() => getDb(dir));
      const { revokeAllAgents } = await import('./agents');
      await revokeAllAgents(restoredDb);
      const { endAgentAccessInRestoredBooks } = await import('./portableFile');
      await endAgentAccessInRestoredBooks(restoredDb);
    } catch (err) {
      console.error('[backup] agent access could not be turned off in the restored books:', err);
      await rollBack();
      throw new ServiceError(
        'VALIDATION',
        'This backup was not restored because agent access in it could not be turned off. Your current company file has not been changed.',
      );
    }

    // The restored books stay protected with passwords: a protected backup's own key and slots,
    // or this file's protection copied into a backup made before it had any.
    try {
      await carryProtectionIntoRestore(await withDamagedFileAccess(() => getDb(dir)), dir, before, opened.key);
    } catch (err) {
      console.error('[backup] the protection could not be carried into the restored books:', err);
      await rollBack();
      throw new ServiceError(
        'VALIDATION',
        'This backup was not restored because the company file’s password protection could not be kept. Your current company file has not been changed.',
      );
    }

    // Release the verification handle: callers (and the next request) reopen the file with
    // getDb(), which re-asserts the guards again on open.
    await closeDb(dir);

    if (preRestoreDir && safetyCopyMade) {
      // The safety backup holds them: best-effort cleanup of the rollback folder.
      try {
        fs.rmSync(preRestoreDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    } else if (preRestoreDir) {
      // No safety backup could be made: the rollback folder is the only copy of the replaced
      // books left, so it is kept (encrypted when they are protected) and the person is told.
      try {
        const kept = await keepReplacedBooks(dir, preRestoreDir, protection ?? null);
        notices.push(
          `Ironbooks could not make its usual safety backup of the books this restore replaced, so it kept them instead: ${kept}. Once you are sure the restored books are right, you can delete it.`,
        );
      } catch (err) {
        console.error('[backup] could not file away the books the restore replaced:', err);
        // At least a name the working-copy cleanup never removes (data.pre-restore-<time> is one it
        // does, electron/companySession.js isCacheEntry): they are the only copy left.
        let where = preRestoreDir;
        const keepName = `${dir} kept before restore ${Date.now()}`;
        try {
          fs.renameSync(preRestoreDir, keepName);
          where = keepName;
          // Not handed to the timed clean-up of plain-text copies: this is the ONLY copy of the
          // replaced books (encrypting it just failed), so it stays until the person deletes it —
          // the notice says it is not encrypted.
        } catch (renameErr) {
          console.error('[backup] could not rename them either (left at their temporary name):', renameErr);
        }
        notices.push(
          `Ironbooks could not make its usual safety backup of the books this restore replaced, so it kept them instead: ${where}.` +
            (protection ? ' This copy is NOT encrypted; keep it private, and delete it' : ' Delete it') +
            ' once you are sure the restored books are right.',
        );
      }
    }

    return notices.length ? { restored: true, notices } : { restored: true };
  } finally {
    // Clean up the temp dir if it is still around (validation/swap failure).
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// ===========================================================================
// PER-COMPANY backup / restore
//
// A per-company .bka contains a manifest (kind: 'company') plus a single
// `company-data.json` entry: every row belonging to one company across all
// tables (companyId-scoped tables, plus child rows reached through their
// parent's companyId). Restore creates a brand-new company — other tenants
// in the shared data dir are never touched. All ids are remapped to fresh
// UUIDs so a backup can be restored repeatedly without collisions.
// ===========================================================================

/**
 * Declarative registry of every table that carries company data.
 *
 * Order matters: tables are exported/inserted in this order, so a table's FK
 * targets must appear before it. `companyCol` is the column compared against
 * the company id; `joins` walks child → parent so child tables (no companyId)
 * can be scoped through their parent. `selfParentKey` marks self-referencing
 * hierarchies that must be topologically sorted before insert.
 */
interface CompanyTableSpec {
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  table: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  joins: Array<{ table: any; on: [any, any] }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  companyCol: any;
  selfParentKey?: string;
}

const COMPANY_TABLES: CompanyTableSpec[] = [
  { name: 'accounts', table: accounts, joins: [], companyCol: accounts.companyId, selfParentKey: 'parentId' },
  { name: 'classes', table: classes, joins: [], companyCol: classes.companyId, selfParentKey: 'parentId' },
  // Lists referenced by customers / vendors / employees / items / jobs / expenses / paychecks /
  // mileage logs / memorized reports, so they are inserted first.
  { name: 'paymentTerms', table: paymentTerms, joins: [], companyCol: paymentTerms.companyId },
  { name: 'salesTaxCodes', table: salesTaxCodes, joins: [], companyCol: salesTaxCodes.companyId },
  { name: 'billingRateLevels', table: billingRateLevels, joins: [], companyCol: billingRateLevels.companyId },
  { name: 'customerTypes', table: customerTypes, joins: [], companyCol: customerTypes.companyId, selfParentKey: 'parentId' },
  { name: 'vendorTypes', table: vendorTypes, joins: [], companyCol: vendorTypes.companyId, selfParentKey: 'parentId' },
  { name: 'jobTypes', table: jobTypes, joins: [], companyCol: jobTypes.companyId, selfParentKey: 'parentId' },
  { name: 'paymentMethods', table: paymentMethods, joins: [], companyCol: paymentMethods.companyId },
  { name: 'shipViaMethods', table: shipViaMethods, joins: [], companyCol: shipViaMethods.companyId },
  { name: 'customerMessages', table: customerMessages, joins: [], companyCol: customerMessages.companyId },
  { name: 'priceLevels', table: priceLevels, joins: [], companyCol: priceLevels.companyId },
  { name: 'priceRules', table: priceRules, joins: [], companyCol: priceRules.companyId },
  { name: 'uomSets', table: uomSets, joins: [], companyCol: uomSets.companyId },
  { name: 'uomSetUnits', table: uomSetUnits, joins: [], companyCol: uomSetUnits.companyId },
  { name: 'vehicles', table: vehicles, joins: [], companyCol: vehicles.companyId },
  { name: 'otherNames', table: otherNames, joins: [], companyCol: otherNames.companyId },
  { name: 'payrollItems', table: payrollItems, joins: [], companyCol: payrollItems.companyId },
  { name: 'payRuns', table: payRuns, joins: [], companyCol: payRuns.companyId },
  { name: 'memorizedReportGroups', table: memorizedReportGroups, joins: [], companyCol: memorizedReportGroups.companyId },
  { name: 'formTemplates', table: formTemplates, joins: [], companyCol: formTemplates.companyId },
  { name: 'letterTemplates', table: letterTemplates, joins: [], companyCol: letterTemplates.companyId },
  // "Defaults already seeded" markers ("<companyId>:<list>", remapped below), so default list
  // entries the user deleted are not re-seeded in the restored company.
  { name: 'listSeeds', table: listSeeds, joins: [], companyCol: listSeeds.companyId },
  { name: 'locations', table: locations, joins: [], companyCol: locations.companyId },
  { name: 'customers', table: customers, joins: [], companyCol: customers.companyId, selfParentKey: 'parentId' },
  { name: 'vendors', table: vendors, joins: [], companyCol: vendors.companyId },
  { name: 'employees', table: employees, joins: [], companyCol: employees.companyId },
  { name: 'salesReps', table: salesReps, joins: [], companyCol: salesReps.companyId },
  { name: 'currencies', table: currencies, joins: [], companyCol: currencies.companyId },
  { name: 'jobs', table: jobs, joins: [], companyCol: jobs.companyId },
  { name: 'taxAgencies', table: taxAgencies, joins: [], companyCol: taxAgencies.companyId },
  { name: 'taxRates', table: taxRates, joins: [], companyCol: taxRates.companyId },
  { name: 'taxRateComponents', table: taxRateComponents, joins: [], companyCol: taxRateComponents.companyId },
  { name: 'items', table: items, joins: [], companyCol: items.companyId },
  { name: 'assemblyComponents', table: assemblyComponents, joins: [], companyCol: assemblyComponents.companyId },
  { name: 'customerPrices', table: customerPrices, joins: [], companyCol: customerPrices.companyId },
  { name: 'priceLevelItems', table: priceLevelItems, joins: [], companyCol: priceLevelItems.companyId },
  { name: 'billingRateLevelItems', table: billingRateLevelItems, joins: [], companyCol: billingRateLevelItems.companyId },
  { name: 'leads', table: leads, joins: [], companyCol: leads.companyId },
  { name: 'inventoryLayers', table: inventoryLayers, joins: [], companyCol: inventoryLayers.companyId },
  { name: 'journalEntries', table: journalEntries, joins: [], companyCol: journalEntries.companyId },
  {
    name: 'journalEntryLines', table: journalEntryLines, companyCol: journalEntries.companyId,
    joins: [{ table: journalEntries, on: [journalEntryLines.journalEntryId, journalEntries.id] }],
  },
  { name: 'bankAccounts', table: bankAccounts, joins: [], companyCol: bankAccounts.companyId },
  { name: 'fileImports', table: fileImports, joins: [], companyCol: fileImports.companyId },
  { name: 'bankTransactions', table: bankTransactions, joins: [], companyCol: bankTransactions.companyId },
  { name: 'transactionRules', table: transactionRules, joins: [], companyCol: transactionRules.companyId },
  {
    name: 'reconciliations', table: reconciliations, companyCol: bankAccounts.companyId,
    joins: [{ table: bankAccounts, on: [reconciliations.bankAccountId, bankAccounts.id] }],
  },
  {
    name: 'reconciliationItems', table: reconciliationItems, companyCol: bankAccounts.companyId,
    joins: [
      { table: reconciliations, on: [reconciliationItems.reconciliationId, reconciliations.id] },
      { table: bankAccounts, on: [reconciliations.bankAccountId, bankAccounts.id] },
    ],
  },
  // purchbank (0081): reconciled transactions changed after QB's warning (the Previous
  // Reconciliation Discrepancy report). Its entry / line ids are plain references, remapped.
  { name: 'reconciliationChanges', table: reconciliationChanges, joins: [], companyCol: reconciliationChanges.companyId },
  { name: 'estimates', table: estimates, joins: [], companyCol: estimates.companyId },
  {
    name: 'estimateLines', table: estimateLines, companyCol: estimates.companyId,
    joins: [{ table: estimates, on: [estimateLines.estimateId, estimates.id] }],
  },
  { name: 'invoices', table: invoices, joins: [], companyCol: invoices.companyId },
  {
    name: 'invoiceLines', table: invoiceLines, companyCol: invoices.companyId,
    joins: [{ table: invoices, on: [invoiceLines.invoiceId, invoices.id] }],
  },
  { name: 'paymentsReceived', table: paymentsReceived, joins: [], companyCol: paymentsReceived.companyId },
  {
    name: 'paymentApplications', table: paymentApplications, companyCol: paymentsReceived.companyId,
    joins: [{ table: paymentsReceived, on: [paymentApplications.paymentId, paymentsReceived.id] }],
  },
  { name: 'salesReceipts', table: salesReceipts, joins: [], companyCol: salesReceipts.companyId },
  {
    name: 'salesReceiptLines', table: salesReceiptLines, companyCol: salesReceipts.companyId,
    joins: [{ table: salesReceipts, on: [salesReceiptLines.salesReceiptId, salesReceipts.id] }],
  },
  { name: 'creditMemos', table: creditMemos, joins: [], companyCol: creditMemos.companyId },
  {
    name: 'creditMemoLines', table: creditMemoLines, companyCol: creditMemos.companyId,
    joins: [{ table: creditMemos, on: [creditMemoLines.creditMemoId, creditMemos.id] }],
  },
  { name: 'bills', table: bills, joins: [], companyCol: bills.companyId },
  {
    name: 'billLines', table: billLines, companyCol: bills.companyId,
    joins: [{ table: bills, on: [billLines.billId, bills.id] }],
  },
  { name: 'billPayments', table: billPayments, joins: [], companyCol: billPayments.companyId },
  {
    name: 'billPaymentApplications', table: billPaymentApplications, companyCol: billPayments.companyId,
    joins: [{ table: billPayments, on: [billPaymentApplications.billPaymentId, billPayments.id] }],
  },
  { name: 'vendorCredits', table: vendorCredits, joins: [], companyCol: vendorCredits.companyId },
  {
    name: 'vendorCreditLines', table: vendorCreditLines, companyCol: vendorCredits.companyId,
    joins: [{ table: vendorCredits, on: [vendorCreditLines.vendorCreditId, vendorCredits.id] }],
  },
  { name: 'purchaseOrders', table: purchaseOrders, joins: [], companyCol: purchaseOrders.companyId },
  {
    name: 'purchaseOrderLines', table: purchaseOrderLines, companyCol: purchaseOrders.companyId,
    joins: [{ table: purchaseOrders, on: [purchaseOrderLines.purchaseOrderId, purchaseOrders.id] }],
  },
  { name: 'expenses', table: expenses, joins: [], companyCol: expenses.companyId },
  {
    name: 'expenseLines', table: expenseLines, companyCol: expenses.companyId,
    joins: [{ table: expenses, on: [expenseLines.expenseId, expenses.id] }],
  },
  { name: 'transfers', table: transfers, joins: [], companyCol: transfers.companyId },
  { name: 'deposits', table: deposits, joins: [], companyCol: deposits.companyId },
  {
    name: 'depositLines', table: depositLines, companyCol: deposits.companyId,
    joins: [{ table: deposits, on: [depositLines.depositId, deposits.id] }],
  },
  // wave2 payroll: SUI/SDI settings and workers' comp class codes (employees.workersCompCodeId
  // is a soft pointer remapped through the global id map).
  { name: 'payrollStateSettings', table: payrollStateSettings, joins: [], companyCol: payrollStateSettings.companyId },
  { name: 'workersCompCodes', table: workersCompCodes, joins: [], companyCol: workersCompCodes.companyId },
  { name: 'paychecks', table: paychecks, joins: [], companyCol: paychecks.companyId },
  {
    name: 'paycheckLines', table: paycheckLines, companyCol: paychecks.companyId,
    joins: [{ table: paychecks, on: [paycheckLines.paycheckId, paychecks.id] }],
  },
  { name: 'budgets', table: budgets, joins: [], companyCol: budgets.companyId },
  {
    name: 'budgetLines', table: budgetLines, companyCol: budgets.companyId,
    joins: [{ table: budgets, on: [budgetLines.budgetId, budgets.id] }],
  },
  { name: 'recurringTemplates', table: recurringTemplates, joins: [], companyCol: recurringTemplates.companyId },
  { name: 'attachments', table: attachments, joins: [], companyCol: attachments.companyId },
  { name: 'fiscalPeriods', table: fiscalPeriods, joins: [], companyCol: fiscalPeriods.companyId },
  { name: 'salesOrders', table: salesOrders, joins: [], companyCol: salesOrders.companyId },
  {
    name: 'salesOrderLines', table: salesOrderLines, companyCol: salesOrders.companyId,
    joins: [{ table: salesOrders, on: [salesOrderLines.salesOrderId, salesOrders.id] }],
  },
  { name: 'expenseReports', table: expenseReports, joins: [], companyCol: expenseReports.companyId },
  {
    name: 'expenseReportLines', table: expenseReportLines, companyCol: expenseReports.companyId,
    joins: [{ table: expenseReports, on: [expenseReportLines.expenseReportId, expenseReports.id] }],
  },
  { name: 'mileageLogs', table: mileageLogs, joins: [], companyCol: mileageLogs.companyId },
  { name: 'timeEntries', table: timeEntries, joins: [], companyCol: timeEntries.companyId },
  { name: 'fixedAssets', table: fixedAssets, joins: [], companyCol: fixedAssets.companyId },
  { name: 'depreciationEntries', table: depreciationEntries, joins: [], companyCol: depreciationEntries.companyId },
  { name: 'memorizedReports', table: memorizedReports, joins: [], companyCol: memorizedReports.companyId },
  { name: 'errorDetections', table: errorDetections, joins: [], companyCol: errorDetections.companyId },
  {
    name: 'errorCorrections', table: errorCorrections, companyCol: errorDetections.companyId,
    joins: [{ table: errorDetections, on: [errorCorrections.errorDetectionId, errorDetections.id] }],
  },
  // Custom roles (Users & Roles) travel with the company; assignments do not, because users are
  // machine-local and the restoring user becomes the sole (Admin) member.
  { name: 'companyRoles', table: companyRoles, joins: [], companyCol: companyRoles.companyId },
  { name: 'auditLogs', table: auditLogs, joins: [], companyCol: auditLogs.companyId },
  // ---- team inventory: item receipts / pending builds + Advanced Inventory ----
  { name: 'itemReceipts', table: itemReceipts, joins: [], companyCol: itemReceipts.companyId },
  {
    name: 'itemReceiptLines', table: itemReceiptLines, companyCol: itemReceipts.companyId,
    joins: [{ table: itemReceipts, on: [itemReceiptLines.itemReceiptId, itemReceipts.id] }],
  },
  // Which item-receipt lines a bill has picked up (after bills and item receipt lines).
  { name: 'itemReceiptBillLines', table: itemReceiptBillLines, joins: [], companyCol: itemReceiptBillLines.companyId },
  { name: 'pendingBuilds', table: pendingBuilds, joins: [], companyCol: pendingBuilds.companyId },
  { name: 'inventorySites', table: inventorySites, joins: [], companyCol: inventorySites.companyId },
  { name: 'inventoryBins', table: inventoryBins, joins: [], companyCol: inventoryBins.companyId },
  { name: 'inventoryLots', table: inventoryLots, joins: [], companyCol: inventoryLots.companyId },
  { name: 'itemSiteSettings', table: itemSiteSettings, joins: [], companyCol: itemSiteSettings.companyId },
  { name: 'inventoryTransfers', table: inventoryTransfers, joins: [], companyCol: inventoryTransfers.companyId },
  {
    name: 'inventoryTransferLines', table: inventoryTransferLines, companyCol: inventoryTransfers.companyId,
    joins: [{ table: inventoryTransfers, on: [inventoryTransferLines.transferId, inventoryTransfers.id] }],
  },
  { name: 'inventoryMovements', table: inventoryMovements, joins: [], companyCol: inventoryMovements.companyId },
  { name: 'inventoryLineDetails', table: inventoryLineDetails, joins: [], companyCol: inventoryLineDetails.companyId },
  { name: 'landedCostAllocations', table: landedCostAllocations, joins: [], companyCol: landedCostAllocations.companyId },
  {
    name: 'landedCostAllocationLines', table: landedCostAllocationLines, companyCol: landedCostAllocations.companyId,
    joins: [{ table: landedCostAllocations, on: [landedCostAllocationLines.allocationId, landedCostAllocations.id] }],
  },
  // wave2 sales: credit applications, bounced checks, collections notes.
  { name: 'creditApplications', table: creditApplications, joins: [], companyCol: creditApplications.companyId },
  // team ledger fix (0037): JE A/R / A/P open-item applications (after payments, bills, JEs).
  { name: 'journalItemApplications', table: journalItemApplications, joins: [], companyCol: journalItemApplications.companyId },
  { name: 'bouncedChecks', table: bouncedChecks, joins: [], companyCol: bouncedChecks.companyId },
  { name: 'collectionNotes', table: collectionNotes, joins: [], companyCol: collectionNotes.companyId },
  // salesar (0080): Billing Groups and their customers (after customers).
  { name: 'billingGroups', table: billingGroups, joins: [], companyCol: billingGroups.companyId },
  { name: 'billingGroupMembers', table: billingGroupMembers, joins: [], companyCol: billingGroupMembers.companyId },
  // ---- wave2 purchases: Loan Manager + check printer setup (after vendors/accounts/expenses/bills) ----
  { name: 'loans', table: loans, joins: [], companyCol: loans.companyId },
  { name: 'loanPayments', table: loanPayments, joins: [], companyCol: loanPayments.companyId },
  // ---- p1 fx: foreign vendor-credit applications + Home Currency Adjustments ----
  { name: 'vendorCreditApplications', table: vendorCreditApplications, joins: [], companyCol: vendorCreditApplications.companyId },
  { name: 'homeCurrencyAdjustments', table: homeCurrencyAdjustments, joins: [], companyCol: homeCurrencyAdjustments.companyId },
  { name: 'paymentFxReliefs', table: paymentFxReliefs, joins: [], companyCol: paymentFxReliefs.companyId },
  { name: 'checkPrintSettings', table: checkPrintSettings, joins: [], companyCol: checkPrintSettings.companyId },
  // p1 purchases: check documents for sales tax / payroll liability payments and customer refunds
  { name: 'paymentChecks', table: paymentChecks, joins: [], companyCol: paymentChecks.companyId },
  // ---- wave2 accountant (client_review_snapshots is NOT exported: its balances are keyed by
  // account id, which restore remaps, so an old snapshot would misreport every account) ----
  { name: 'salesTaxLineLinks', table: salesTaxLineLinks, joins: [], companyCol: salesTaxLineLinks.companyId },
  { name: 'workingTbNotes', table: workingTbNotes, joins: [], companyCol: workingTbNotes.companyId },
  { name: 'listChangeReviews', table: listChangeReviews, joins: [], companyCol: listChangeReviews.companyId },
  { name: 'clientReviewTasks', table: clientReviewTasks, joins: [], companyCol: clientReviewTasks.companyId },
  // month-end close: review progress per period (drizzle/0051_monthend.sql)
  { name: 'monthEndCloses', table: monthEndCloses, joins: [], companyCol: monthEndCloses.companyId },
  // Notes, to-dos, report schedules, GL-import history and the receipt-scan inbox (after
  // everything they can point at).
  { name: 'entityNotes', table: entityNotes, joins: [], companyCol: entityNotes.companyId },
  { name: 'todos', table: todos, joins: [], companyCol: todos.companyId },
  { name: 'todoItems', table: todoItems, joins: [], companyCol: todoItems.companyId },
  { name: 'reportSchedules', table: reportSchedules, joins: [], companyCol: reportSchedules.companyId },
  { name: 'commentedReports', table: commentedReports, joins: [], companyCol: commentedReports.companyId },
  { name: 'qbGlImports', table: qbGlImports, joins: [], companyCol: qbGlImports.companyId },
  { name: 'conversionRuns', table: conversionRuns, joins: [], companyCol: conversionRuns.companyId },
  { name: 'receiptScans', table: receiptScans, joins: [], companyCol: receiptScans.companyId },
  // ux workspace suite (0114): accountant review tickmarks & reusable split templates
  { name: 'reviewTickmarks', table: reviewTickmarks, joins: [], companyCol: reviewTickmarks.companyId },
  { name: 'splitTemplates', table: splitTemplates, joins: [], companyCol: splitTemplates.companyId },
];

/** SQL names of the tables a per-company backup carries (coverage guard test). */
export const COMPANY_BACKUP_TABLE_NAMES: string[] = COMPANY_TABLES.map((t) => getTableName(t.table));

/**
 * Company-scoped tables deliberately NOT carried by a per-company backup, each with its reason.
 * lib/services/data.review.test.ts fails when a company-scoped table is in neither list.
 */
export const COMPANY_BACKUP_EXCLUDED_TABLES: Record<string, string> = {
  user_companies: 'users are machine-local; the restoring user becomes the sole owner',
  user_role_assignments: 'users are machine-local; their role assignments cannot follow them',
  user_preferences: 'per-user UI preferences of machine-local users',
  user_sessions: 'login sessions are machine-local and must never travel',
  attention_item_states: 'per-user dismiss/snooze state of machine-local users',
  undo_actions: 'session undo stack; restored rows get new ids, so old undo actions are invalid',
  backup_log: 'backup history of the source machine',
  receipt_upload_tokens: 'short-lived phone-upload tokens; must not be replayable elsewhere',
  agents: 'agent access is given on one computer for one company file; a restored company starts with none',
  agent_requests: 'the record of what each agent already asked for; it belongs to agents that do not travel',
  agent_policies: 'what each agent may do without asking; it belongs to agents that do not travel',
  agent_permission_requests: 'what agents asked a person to approve; it belongs to agents that do not travel, and a request must never be approved in another copy of the books',
  agent_grants: 'standing permission given to agents; it belongs to agents that do not travel, and must never come back to life in another copy of the books',
  accountant_copies: "Accountant's Copy transfer state belongs to the source file",
  ai_settings:
    "AI provider config holds API keys and the ChatGPT sign-in, sealed for the computer that entered them (device secret, lib/ai/keyVault.ts \"v3:\") or, in a file protected with passwords, with the source company file's own key (file_secrets); either way bound to the source company's id, and a per-company restore makes a new company (and does not carry file_secrets)",
  company_email_settings:
    "Send Forms mail server: its password is sealed like the AI keys (for the computer that entered it, or with the source file's own key in a file protected with passwords; lib/ai/keyVault.ts) and bound to the source company's id, which a per-company restore does not keep; set it up again there",
  ai_categorizer_models: 'learned categorizer cache, rebuilt from use',
  ai_proposals: 'pending AI suggestion queue (ephemeral, regenerated)',
  ai_auto_applied: 'AI auto-apply undo log keyed to bank-feed rows of the source session',
  bank_categorization_history: 'bank-feed learning history (derived, rebuilt from use)',
  bank_rule_dismissals: 'bank-feed "do not suggest" learning state (derived, rebuilt from use)',
  client_review_snapshots: 'balances keyed by account id; restore remaps ids, so a snapshot would misreport',
};

/**
 * Opaque "soft pointer" columns: they may name rows that are not exported (users, the company
 * itself, deleted records), so they are remapped when possible and otherwise kept verbatim —
 * never treated as a hard foreign key.
 */
const SOFT_REF_KEYS: Record<string, Set<string>> = {
  // Who made an audited change and how it was allowed (WAVE5C F11): the agent, the person who
  // approved it, and the request or standing permission it ran under. Agents, their requests and
  // grants are not in a company backup and users are machine-local, so these are kept verbatim:
  // the restored Audit Trail still reads "<agent> (agent), approved by <person>" (or "Removed
  // agent" / "a removed user" where that is no longer on file), never the restorer's own work.
  // approvedBy is kept here, not mapped to the restorer like the other user columns: a restore
  // must never put the restorer's name on an approval they did not give.
  auditLogs: new Set(['entityId', 'agentId', 'approvedBy', 'agentRequestId', 'agentGrantId']),
  // The agent behind an entry, a reconciliation or a proposal (no FK, see the schema).
  journalEntries: new Set(['agentId']),
  reconciliations: new Set(['agentId']),
  aiProposals: new Set(['agentId']),
  // Polymorphic "attached to" pointers: remapped when the target is in the backup, else kept.
  entityNotes: new Set(['entityId']),
  todos: new Set(['entityId']),
  todoItems: new Set(['entityId']),
  receiptScans: new Set(['txnId']),
  // H1-2: voided landed-cost allocations keep their row, and editing the source bill later
  // replaces bill_lines with fresh ids — leaving billLineId pointing at a deleted bill line
  // (NOT NULL, no FK). Active allocations still remap via idMap; voided ones keep the old id.
  landedCostAllocations: new Set(['billLineId']),
};

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Remap ids embedded in text / JSON values: `*_ref` source links ("invoice-cogs:<id>",
 * "deposit:<id>"), deposit-line markers ("salesReceipt:<id>", "cashback:<accountId>" and any other
 * "<prefix>:<id>" convention), recurring-template / memorized-report JSON, company settings, the
 * list-seed marker "<companyId>:<list>". Only uuids that are ids of exported rows (or the source
 * company id) are rewritten — they are random v4 uuids, so a match can only be one of this
 * backup's own ids. Anything else is left verbatim.
 */
function remapEmbeddedIds(
  v: unknown,
  idMap: Map<string, string>,
  oldCompanyId?: string,
  newCompanyId?: string,
): unknown {
  if (typeof v === 'string') {
    if (v.length < 36) return v;
    return v.replace(UUID_RE, (m) => {
      const k = m.toLowerCase();
      const mapped = idMap.get(k) ?? idMap.get(m);
      if (mapped) return mapped;
      if (oldCompanyId && newCompanyId && k === oldCompanyId.toLowerCase()) return newCompanyId;
      return m;
    });
  }
  if (Array.isArray(v)) return v.map((x) => remapEmbeddedIds(x, idMap, oldCompanyId, newCompanyId));
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      out[remapEmbeddedIds(k, idMap, oldCompanyId, newCompanyId) as string] =
        remapEmbeddedIds(x, idMap, oldCompanyId, newCompanyId);
    }
    return out;
  }
  return v;
}

/** Columns that reference users.id — users are NOT exported, so on restore these map to the restoring user. */
const USER_REF_KEYS = new Set([
  'createdBy', 'userId', 'uploadedBy', 'closedBy', 'approvedBy', 'reviewedBy', 'ownerId',
]);

export interface CompanyExportData {
  company: { id: string; name: string; accentColor?: string | null; settings: unknown };
  tables: Record<string, Array<Record<string, unknown>>>;
  /**
   * Made on a computer with a device secret: that computer's proof over the company's network
   * policy and schedule recipients (lib/net/fileTrust.ts companyBackupProof). A restore anywhere
   * else brings those back switched off.
   */
  madeOn?: CompanyBackupProof;
}

/**
 * Pull every row belonging to one company across all registered tables.
 *
 * Without credential material (stripSecrets, the rule for every API answer): the closing-date
 * password hash, the file-password hash and employees' portal password hashes stay in the file.
 * A per-company backup only needs the Accountant-level "create backup" right, and a bcrypt hash
 * can be cracked offline — the closing-date password exists precisely to stop those roles. The
 * same goes for any hash inside audit-trail values. Restoring it always creates a NEW company
 * (restoreCompanyBackup), so no existing password is ever replaced or cleared: the restored
 * company keeps its closing date, and its closing-date password, and any employee portal
 * passwords, are set again there by an Admin.
 */
export async function exportCompanyData(db: DB, companyId: string): Promise<CompanyExportData> {
  const [company] = await db.select().from(companies).where(eq(companies.id, companyId));
  if (!company) throw new ServiceError('NOT_FOUND', 'Company not found');

  const tables: CompanyExportData['tables'] = {};
  for (const spec of COMPANY_TABLES) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = db.select({ row: spec.table }).from(spec.table);
    for (const j of spec.joins) q = q.innerJoin(j.table, eq(j.on[0], j.on[1]));
    const rows: Array<{ row: Record<string, unknown> }> = await q.where(eq(spec.companyCol, companyId));
    tables[spec.name] = rows.map((r) => stripSecrets(r.row));
  }
  const data: CompanyExportData = {
    company: {
      id: company.id,
      name: company.name,
      accentColor: company.accentColor ?? null,
      settings: stripSecrets(company.settings ?? null),
    },
    tables,
  };
  // Which computer made it, over the settings that reach out (restored as they are only there).
  const madeOn = companyBackupProof(data);
  return madeOn ? { ...data, madeOn } : data;
}

/**
 * Zip a single company's rows into an in-memory per-company .bka buffer.
 *
 * `opts.access` is the exporting user's effective access in that company: sensitive fields are
 * masked for roles without "view sensitive payroll data" / "view full account numbers" (the
 * same rule as every API response). Omit it only for trusted/system callers.
 */
export async function createCompanyBackup(
  db: DB,
  companyId: string,
  opts: {
    access?: Pick<EffectiveAccess, 'flags'> | null;
    /** Data dir holding the company's attachment files (default: the active company file). */
    dataDir?: string;
    /** The file's protection (default: read from the folder). A protected file's backup is encrypted. */
    protection?: SealProtection | null;
  } = {},
): Promise<BackupResult> {
  const raw = await exportCompanyData(db, companyId);
  const data = maskSensitive(raw, opts.access);
  const redacted = Boolean(
    opts.access && !(opts.access.flags.sensitivePayroll && opts.access.flags.fullAccountNumbers),
  );
  const dir = resolveDataDir(opts.dataDir);
  const protection = opts.protection !== undefined ? opts.protection : await protectionForDir(dir);

  const manifest: BackupManifest = {
    app: 'bookkeeper-ai',
    formatVersion: protection ? SEALED_BACKUP_FORMAT_VERSION : BACKUP_FORMAT_VERSION,
    kind: 'company',
    companyName: data.company.name,
    createdAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    ...schemaStamp(),
    ...(redacted ? { redacted: true } : {}),
  };
  const entries: Array<{ name: string; data: Buffer }> = [{ name: COMPANY_DATA_ENTRY, data: Buffer.from(JSON.stringify(data), 'utf8') }];
  // The attachment FILES travel too (files/<stored path>): restored on another PC, the rows
  // would otherwise point at files that do not exist there. Only files inside the attachments
  // folder are read (safeAttachmentPath), so a crafted row cannot pull another file in.
  const added = new Set<string>();
  for (const row of raw.tables.attachments ?? []) {
    const stored = String(row.storagePath ?? '');
    const abs = safeAttachmentPath(dir, stored);
    const key = normalizeStoragePath(stored);
    if (!abs || added.has(key)) continue;
    try {
      if (!fs.statSync(abs).isFile()) continue;
      entries.push({ name: `${COMPANY_FILES_PREFIX}${key}`, data: fs.readFileSync(abs) });
      added.add(key);
    } catch {
      /* a file missing on this disk restores as a missing file, as before */
    }
  }
  const filename = buildBackupFilename('ironbooks-company', data.company.name);
  if (protection) {
    // Encrypted like the company file it came from (its key slots in the plain manifest).
    return { buffer: format.buildBackupArchive({ backupManifest: manifest, entries, protection }), filename, encrypted: true };
  }

  const zip = new AdmZip();
  zip.addFile(BACKUP_MANIFEST_ENTRY, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  for (const e of entries) zip.addFile(e.name, e.data);
  return { buffer: zip.toBuffer(), filename };
}

/** Folder inside a per-company .bka holding the attachment files, by stored path. */
const COMPANY_FILES_PREFIX = 'files/';

/** The attachment files carried in a per-company .bka (normalized stored path → bytes). */
function companyBackupFilesOf(entries: Array<{ name: string; data?: Buffer; dir?: boolean }>): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const e of entries) {
    const name = e.name.replace(/\\/g, '/');
    if (e.dir || !e.data || !name.startsWith(COMPANY_FILES_PREFIX)) continue;
    out.set(normalizeStoragePath(name.slice(COMPANY_FILES_PREFIX.length)), e.data);
  }
  return out;
}

/** The attachment files carried in a per-company .bka without passwords. */
function readCompanyBackupFiles(buffer: Buffer): Map<string, Buffer> {
  let zip: AdmZip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    return new Map();
  }
  // Every entry is inflated below: the same size check as every other backup reader first.
  checkBackupZipSizes(zip);
  return companyBackupFilesOf(
    zip.getEntries().map((e) => (e.isDirectory ? { name: e.entryName, dir: true } : { name: e.entryName, data: e.getData() })),
  );
}

/**
 * Open a per-company backup — with or without passwords — and parse it. A protected one is
 * decrypted (every entry verified) with this file's key or the `credentials` of the file it was
 * made from (sealedArchives.ts).
 */
export async function openCompanyBackup(
  buffer: Buffer,
  opts: { credentials?: ArchiveCredentials | null; dataDir?: string } = {},
): Promise<{ data: CompanyExportData; files: Map<string, Buffer> }> {
  if (!sealedHeadOf(buffer)) return { data: readCompanyBackup(buffer), files: readCompanyBackupFiles(buffer) };
  const u = await unsealArchive(buffer, opts.credentials ?? null, resolveDataDir(opts.dataDir));
  const manifest = backupManifestOf(u) as Partial<BackupManifest> | null;
  const text = (name: string) => u.entries.find((e) => e.name === name && e.data)?.data?.toString('utf8') ?? null;
  return { data: parseCompanyBackup(manifest, text(COMPANY_DATA_ENTRY), SEALED_BACKUP_FORMAT_VERSION), files: companyBackupFilesOf(u.entries) };
}

/**
 * Write an attachment file carried in a per-company backup into `<dataDir>/attachments` under a
 * fresh disk name (the same naming as cloneAttachmentFileForRestore). The stored path must stay
 * inside the attachments folder, or the restore is refused.
 */
function writeRestoredAttachment(dataDir: string, storagePath: string, bytes: Buffer): { storagePath: string; createdPath: string } {
  const abs = safeAttachmentPath(dataDir, storagePath);
  if (!abs) {
    throw new ServiceError('VALIDATION', 'Backup contains an attachment stored outside the attachments folder and cannot be restored.');
  }
  const original = path
    .basename(abs)
    .replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  const diskName = `${randomUUID()}-${original || 'file'}`;
  const dir = path.join(dataDir, 'attachments');
  fs.mkdirSync(dir, { recursive: true });
  const createdPath = path.join(dir, diskName);
  fs.writeFileSync(createdPath, bytes);
  return { storagePath: `attachments/${diskName}`, createdPath };
}

/**
 * Validate + parse a per-company .bka buffer. Throws VALIDATION for anything else. A protected
 * one is opened with openCompanyBackup.
 */
export function readCompanyBackup(buffer: Buffer): CompanyExportData {
  if (sealedHeadOf(buffer)) {
    throw new ServiceError('VALIDATION', 'This backup is protected with passwords; it is opened with the company file’s passwords.', { protected: true });
  }
  let zip: AdmZip;
  try {
    zip = new AdmZip(buffer);
  } catch {
    throw notABackup('could not read zip archive');
  }
  checkBackupZipSizes(zip);
  const manifestEntry = zip.getEntry(BACKUP_MANIFEST_ENTRY);
  if (!manifestEntry) throw notABackup('missing manifest — is this a full backup?');
  let manifest: Partial<BackupManifest>;
  try {
    manifest = JSON.parse(zip.readAsText(manifestEntry));
  } catch {
    throw notABackup('manifest is unreadable');
  }
  const dataEntry = zip.getEntry(COMPANY_DATA_ENTRY);
  return parseCompanyBackup(manifest, dataEntry ? zip.readAsText(dataEntry) : null, BACKUP_FORMAT_VERSION);
}

/** The checks and parse shared by per-company backups with and without passwords. */
function parseCompanyBackup(manifest: Partial<BackupManifest> | null, dataText: string | null, maxFormatVersion: number): CompanyExportData {
  if (!manifest) throw notABackup('missing manifest — is this a full backup?');
  if (manifest.app !== 'bookkeeper-ai') throw notABackup('manifest does not identify an Ironbooks backup');
  if (manifest.kind !== 'company') {
    throw new ServiceError(
      'VALIDATION',
      'This is a full data-directory backup. Use the full Restore instead of Restore Company.',
    );
  }
  if (typeof manifest.formatVersion !== 'number' || manifest.formatVersion > maxFormatVersion) {
    throw new ServiceError(
      'VALIDATION',
      'This backup was created by a newer version of Ironbooks. Update the app, then restore.',
    );
  }
  // Rows of tables and columns this version does not have would be dropped without a word.
  refuseNewerBackup(manifest);
  if (dataText === null) throw notABackup('archive does not contain company data');
  let data: CompanyExportData;
  try {
    data = JSON.parse(dataText);
  } catch {
    throw notABackup('company data is unreadable');
  }
  if (!data?.company?.name || typeof data.tables !== 'object') {
    throw notABackup('company data is incomplete');
  }
  return data;
}

/** Order rows so self-referencing parents come before their children. */
function topoSortByParent(
  rows: Array<Record<string, unknown>>,
  parentKey: string,
): Array<Record<string, unknown>> {
  const byId = new Map(rows.map((r) => [r.id as string, r]));
  const sorted: Array<Record<string, unknown>> = [];
  const visited = new Set<string>();
  const visit = (r: Record<string, unknown>) => {
    const id = r.id as string;
    if (visited.has(id)) return;
    visited.add(id);
    const p = r[parentKey] as string | null | undefined;
    if (p && byId.has(p)) visit(byId.get(p)!);
    sorted.push(r);
  };
  for (const r of rows) visit(r);
  return sorted;
}

/**
 * Convert one exported JSON row back into an insertable record:
 *  - timestamps: ISO strings → Date
 *  - companyId → the new company
 *  - user references → the restoring user (users are machine-local, not in the backup)
 *  - every other UUID → its remapped fresh id
 *  - masked sensitive values from a redacted export ("***-**-6789") → null (optional columns),
 *    never stored as if they were the real SSN / tax ID
 */
function reviveRow(
  spec: CompanyTableSpec,
  row: Record<string, unknown>,
  idMap: Map<string, string>,
  newCompanyId: string,
  ownerId: string,
  oldCompanyId?: string,
): Record<string, unknown> {
  const cols = getTableColumns(spec.table) as Record<
    string,
    { dataType: string; columnType: string; notNull: boolean }
  >;
  const out: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(cols)) {
    let v = row[key];
    if (v === undefined) continue;
    // A required column (bank account number) keeps the visible "••••6789" placeholder so the
    // restored record is obviously incomplete rather than failing the whole restore.
    if (isSensitiveKey(key) && isMaskedValue(v) && !col.notNull) v = null;
    if (v !== null) {
      if (col.dataType === 'date' && typeof v === 'string') {
        v = new Date(v);
      } else if (key === 'prefillAccountIds' && Array.isArray(v)) {
        // wave2 purchases: vendor pre-fill accounts are ids inside jsonb — remap, drop unknowns.
        const mapped = (v as unknown[]).flatMap((id) =>
          typeof id === 'string' && idMap.has(id) ? [idMap.get(id)!] : [],
        );
        v = mapped.length > 0 ? mapped : null;
      } else if (col.columnType === 'PgUUID' && typeof v === 'string') {
        if (key === 'companyId') v = newCompanyId;
        else if (USER_REF_KEYS.has(key) && !SOFT_REF_KEYS[spec.name]?.has(key)) v = ownerId;
        else if (idMap.has(v)) v = idMap.get(v)!;
        else if (SOFT_REF_KEYS[spec.name]?.has(key)) {
          // Audit trail entity pointer: the company itself → the new company; anything else
          // (a user, an agent, a deleted record) keeps its original id as historical information.
          if (oldCompanyId && v === oldCompanyId) v = newCompanyId;
        }
        else if (col.notNull) {
          // A required reference points outside this company's data — the backup
          // is corrupt (cross-company leak). Refuse rather than guess.
          throw new ServiceError(
            'VALIDATION',
            `Backup contains a dangling reference (${spec.name}.${key}) and cannot be restored.`,
          );
        } else {
          v = null; // optional dangling link (e.g. soft pointer) — drop it
        }
      } else if (col.columnType !== 'PgUUID' && (typeof v === 'string' || col.dataType === 'json')) {
        // Ids embedded in text / JSON (source refs, deposit-line markers, template JSON, the
        // list-seed marker) follow the remap too.
        v = remapEmbeddedIds(v, idMap, oldCompanyId, newCompanyId);
      }
    }
    out[key] = v;
  }
  return out;
}

export interface RestoreCompanyResult {
  companyId: string;
  name: string;
  tableCounts: Record<string, number>;
  /**
   * Plain-language notes for the person restoring, e.g. that the backup's internet services and
   * emailed report schedules were left switched off (it was not made on this computer).
   */
  notices?: string[];
}

/**
 * Restore a per-company .bka into THIS data directory as a brand-new company.
 *
 * Safety properties:
 *  - Other companies' rows are never read or written — only inserts into a fresh company.
 *  - Every id is remapped to a fresh UUID, so restoring the same file twice (or restoring
 *    into the original source database) can never collide with existing rows.
 *  - The whole restore runs in one transaction: a bad archive leaves nothing behind.
 *  - It goes into the OPEN company file, which this computer has usually approved for internet
 *    services (lib/net/fileTrust.ts). So unless the backup proves it was made on this computer,
 *    the company's network policy comes back no wider than the default and its schedules that
 *    email come back paused, and the result says so (`notices`).
 *
 * @param db       Database handle.
 * @param buffer   Raw bytes of a per-company .bka file.
 * @param opts     ownerId: the user who will own (and be the sole member of) the new
 *                 company; name: optional override for the new company's name.
 */
export async function restoreCompanyBackup(
  db: DB,
  buffer: Buffer,
  opts: {
    ownerId: string;
    name?: string;
    /** Data dir of `db` (where attachment files are written; default: the active company file). */
    dataDir?: string;
    /** Opens a backup protected with another company file's passwords (sealedArchives.ts). */
    credentials?: ArchiveCredentials | null;
    /**
     * The caller's agent and approval (ServiceContext.agent / .approval) when an agent asked for
     * the restore: the new company's "company_restore" audit row and log record name them, as
     * writeAudit does for any agent's change (WAVE5C F15). Absent for a person's own restore.
     */
    agent?: ServiceContext['agent'] | null;
    approval?: ServiceContext['approval'] | null;
  },
): Promise<RestoreCompanyResult> {
  const { data, files } = await openCompanyBackup(buffer, { credentials: opts.credentials, dataDir: opts.dataDir });
  // Not made on this computer (or no longer provably so): its outside settings stay switched off.
  const held = companyBackupMadeHere(data) === false ? holdBackupOutsideSettings(data) : null;

  // Backup-before-destructive: company restore only inserts a brand-new company,
  // but it still mutates the shared data dir — snapshot it first (best-effort; a protected file's
  // safety copy is encrypted like the file).
  try {
    ensurePreOpBackup(null, 'restore-company', opts.dataDir, await protectionForDir(opts.dataDir));
  } catch (err) {
    console.warn('[backup] pre-op backup before company restore failed (continuing):', err);
  }

  // Build the global id remap: one fresh UUID for every exported row id.
  const idMap = new Map<string, string>();
  for (const spec of COMPANY_TABLES) {
    for (const row of data.tables[spec.name] ?? []) {
      if (typeof row.id === 'string') idMap.set(row.id, randomUUID());
    }
  }

  // Pick the new company name: explicit override, else original (suffixed if taken).
  let name = opts.name?.trim() || data.company.name;
  const clash = await db.select({ id: companies.id }).from(companies).where(eq(companies.name, name));
  if (clash.length) name = `${name} (Restored ${new Date().toISOString().slice(0, 10)})`;

  // Attachment files copied for the restored company (removed again if the restore fails).
  const copiedFiles: string[] = [];
  const attachmentsDataDir = resolveDataDir(opts.dataDir);
  try {
    // A bulk load into the shared file: fresh planner statistics afterwards (best-effort).
    return await withPlannerStats(db, 'company restore', () =>
      restoreCompanyRows(db, data, idMap, name, opts, attachmentsDataDir, copiedFiles, files, held),
    );
  } catch (err) {
    for (const f of copiedFiles) {
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* a leftover copy is harmless */
      }
    }
    throw err;
  }
}

async function restoreCompanyRows(
  db: DB,
  data: CompanyExportData,
  idMap: Map<string, string>,
  name: string,
  opts: {
    ownerId: string;
    name?: string;
    agent?: ServiceContext['agent'] | null;
    approval?: ServiceContext['approval'] | null;
  },
  attachmentsDataDir: string,
  copiedFiles: string[],
  files: Map<string, Buffer> = new Map(),
  held: ReturnType<typeof holdBackupOutsideSettings> | null = null,
): Promise<RestoreCompanyResult> {
  // Outside settings left switched off only when there was something to switch off.
  const hold = held && held.changed ? held : null;
  return db.transaction(async (tx) => {
    // Re-inserting a backup's posted ledger is a sanctioned rewrite (lines are added to
    // entries that were not created "now"). Every restored posted entry is still verified
    // balanced at COMMIT, so a corrupt archive cannot restore unbalanced books.
    await allowLedgerRewrite({ db: tx as unknown as DB }, 'restore');

    const [company] = await tx
      .insert(companies)
      .values({
        name,
        ownerId: opts.ownerId,
        accentColor: data.company.accentColor ?? null,
        settings: (remapEmbeddedIds((hold ? hold.settings : data.company.settings) ?? null, idMap) ?? null) as never,
      })
      .returning();
    await tx
      .insert(userCompanies)
      .values({ userId: opts.ownerId, companyId: company.id, role: 'owner' });

    const tableCounts: Record<string, number> = {};
    for (const spec of COMPANY_TABLES) {
      let rows = data.tables[spec.name] ?? [];
      if (spec.selfParentKey) rows = topoSortByParent(rows, spec.selfParentKey);
      const revived = rows.map((r) => reviveRow(spec, r, idMap, company.id, opts.ownerId, data.company.id));
      // Cached balances are never restored verbatim: accounts start at zero and the DB
      // balance triggers rebuild them from the restored posted journal lines.
      if (spec.name === 'accounts') for (const r of revived) r.balance = '0.00';
      // Schedules that email, from a backup not made on this computer, come back paused.
      if (spec.name === 'reportSchedules' && hold) {
        revived.forEach((r, i) => {
          if (hold.pauseScheduleIds.has(String(rows[i].id))) r.isActive = false;
        });
      }
      // Attachments: the stored path must stay inside the attachments folder, and the restored
      // company gets its own copy of every file present here (never a file shared with the
      // company it was backed up from, which deleting a document in either would destroy).
      // The file comes from the backup itself when it carries it (restored on another PC), else
      // from this data dir (an older backup restored into the file it was made from). Looked up
      // by the ORIGINAL stored path: the revived one may have had an embedded id remapped.
      if (spec.name === 'attachments') {
        revived.forEach((r, i) => {
          const stored = String(rows[i].storagePath ?? r.storagePath ?? '');
          const bytes = files.get(normalizeStoragePath(stored));
          const cloned = bytes
            ? writeRestoredAttachment(attachmentsDataDir, stored, bytes)
            : cloneAttachmentFileForRestore(attachmentsDataDir, stored);
          if (cloned.createdPath) copiedFiles.push(cloned.createdPath);
          r.storagePath = cloned.storagePath;
        });
      }
      // Chunked inserts keep parameter counts well under PG limits.
      for (let i = 0; i < revived.length; i += 200) {
        await tx.insert(spec.table).values(revived.slice(i, i + 200) as never);
      }
      tableCounts[spec.name] = rows.length;
    }

    // Record the restore in the NEW company's audit trail, with the agent and the approval it ran
    // under when an agent asked for it (the same fields writeAudit records).
    const approval = opts.approval ?? null;
    await tx.insert(auditLogs).values({
      companyId: company.id,
      userId: opts.ownerId,
      action: 'create',
      entityType: 'company_restore',
      entityId: company.id,
      newValues: { restoredFrom: data.company.name, tableCounts, ...(hold ? { internetServicesLeftOff: true } : {}) },
      agentId: opts.agent?.id ?? null,
      approvedBy: approval?.approvedBy ?? null,
      agentRequestId: approval?.requestId ?? null,
      agentGrantId: approval?.grantId ?? null,
    });
    // Running transaction log: one bulk record covering every restored posted entry, so
    // verifyTransactionLog can account for them.
    const journalEntryIds = (data.tables.journalEntries ?? [])
      .filter((r) => r.status === 'posted' && typeof r.id === 'string')
      .map((r) => idMap.get(r.id as string)!)
      .filter(Boolean);
    await logTransaction(tx as unknown as DB, {
      companyId: company.id,
      userId: opts.ownerId,
      ...(opts.agent ? { actorName: agentLabel(opts.agent.name), agentId: opts.agent.id } : {}),
      ...(approval ? { approval } : {}),
      action: 'create',
      entityType: 'company_restore',
      entityId: company.id,
      summary: `Restored company "${name}" from a company backup of "${data.company.name}" (${journalEntryIds.length} posted journal entries)`,
      data: { new: { restoredFrom: data.company.name, tableCounts }, journalEntryIds },
    });

    return { companyId: company.id, name, tableCounts, ...(hold ? { notices: [BACKUP_OUTSIDE_SETTINGS_NOTICE] } : {}) };
  });
}
