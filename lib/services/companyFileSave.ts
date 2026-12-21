/**
 * Saving the open single-file company file ("ABC Company.ironbooks", electron/companyFileFormat.js).
 *
 * The desktop shell opens a company file into a private working copy on this computer
 * (electron/companySession.js) and starts this server on it with:
 *   BKA_COMPANY_FILE        the company file itself (local disk, USB drive or office file server)
 *   BKA_COMPANY_STATE       the working copy's state.json (crash recovery bookkeeping)
 *   BKA_COMPANY_LOCK        the "in use" lock folder next to the company file (electron/companyLock.js)
 *   BKA_COMPANY_LOCK_TOKEN  this computer's token in that lock
 *
 * Every change lands in the working copy first and is saved back to the company file:
 *  - a few seconds after the books change (the running transaction log's head moves), at the
 *    latest SAVE_WITHIN_MS after the first unsaved change while someone keeps working;
 *  - every HOUSEKEEPING_SAVE_MS when only housekeeping changed (sign-ins, …);
 *  - when the file is closed or the app quits (the shell calls saveCompanyFile({ final: true })).
 *
 * A save never writes over someone else's work: it checks that this computer still holds the
 * lock and that the company file is still the save this working copy started from. Otherwise
 * the changes go to a separate copy next to the company file and the status says so.
 *
 * The status (saved / saving / unsaved / error / lost) is shown in the app's title bar
 * (components/CompanyFileStatus.tsx via GET /api/company-file/status).
 *
 * A company file protected with passwords (lib/services/fileProtection.ts) is written encrypted
 * with its file key and its current key slots — every save, the "unsaved changes" copy and Save
 * Copy As alike. A protected file whose key is not known here is never written in plain text: the
 * save is refused. While the server is still sealed (nobody has signed in yet, lib/db/sealed.ts)
 * nothing is saved — the database was never opened. After a clean close the plain-text working
 * copy on this computer is removed (it is kept whenever the company file lacks something, so
 * crash recovery still works).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import format from '@/electron/companyFileFormat';
import lockFormat from '@/electron/companyLock';
import { closeDb, firstOpenWalPosition, getDb, holdDbOpen, isDbOpen, openDbDamage, resolveDataDir, withDamagedFileAccess, type DB } from '@/lib/db';
import { sealedMode } from '@/lib/db/sealed';
// From the scope module itself, not lib/context.ts: that one brings the whole request layer
// (sessions, next/navigation, services), which a low-level service has no use for.
import { outsideServiceScope } from '@/lib/serviceScope';
import { outsideEffects } from '@/lib/effects';
import { currentFingerprint } from './backupFingerprint';
import { BACKUP_HISTORY_FILE } from './backupHistory';
import { isRestoreInProgress, whenRestoreDone } from './restoreState';
import {
  KEY_MISSING_MESSAGE,
  applyPendingKeyRotation,
  cachedSealProtection,
  ensureChallengeKeyForSave,
  fileKeyRotationPending,
  sealProtectionFor,
  type SealProtection,
} from './fileProtection';
import { APP_VERSION } from '@/lib/appVersion';
import { UnstartableBooksError, isRecoveryInProgress, snapshotProblem, whenRecoveryDone } from './workingCopyRecovery';

/** How often the autosave timer looks for changes. */
export const AUTOSAVE_TICK_MS = 2_000;
/** Save this long after the books last changed (typing a batch of entries saves once, at the end). */
export const SAVE_AFTER_QUIET_MS = 3_000;
/** …but never let unsaved book changes wait longer than this. */
export const SAVE_WITHIN_MS = 30_000;
/** Housekeeping-only changes (sign-ins, session heartbeats) are saved at this pace. */
export const HOUSEKEEPING_SAVE_MS = 5 * 60_000;
/** A CHECKPOINT before a save at most this often (keeps the file compact and quick to open). */
const CHECKPOINT_EVERY_MS = 10 * 60_000;

export type SaveStatusKind = 'saved' | 'unsaved' | 'saving' | 'error' | 'lost';

export interface CompanyFileSaveStatus {
  /** False when the open file is a folder (older format) or this is not the desktop app. */
  singleFile: boolean;
  /** The company file's full path (null when not single-file). */
  path: string | null;
  status: SaveStatusKind;
  lastSavedAt: string | null;
  /** First change not yet in the company file. */
  unsavedSince: string | null;
  /** Plain-language problem for the user (unreachable server, lost lock, …). */
  error: string | null;
  /** Unsaved changes that could not go into the company file were saved here instead. */
  conflictCopy: string | null;
}

export interface SaveResult {
  saved: boolean;
  /** 'not-single-file' | 'unchanged' | 'saved' | 'conflict' */
  outcome: 'not-single-file' | 'unchanged' | 'saved' | 'conflict';
  path?: string;
  bytes?: number;
  durationMs?: number;
  /** The company file is protected with passwords: this save was written encrypted. */
  encrypted?: boolean;
}

/** What closing the company file did (closeCompanyFile). */
export interface CloseResult extends SaveResult {
  /**
   * The working copy holds changes the company file does not have and could not get (nobody
   * signed in to the protected file, so it was never decrypted here): the shell keeps its lock as
   * "unsaved" (it goes stale), so whoever opens the file next is warned.
   */
  unsavedKept?: boolean;
  /** The plain-text working copy of a protected file was removed from this computer. */
  workingCopyRemoved?: boolean;
}

interface SaveState {
  file: string;
  /**
   * The working copy's database folder — the ONLY folder ever saved into the company file. Fixed
   * when the server starts: a sandbox ("Try it on a copy") switches the server's active folder to
   * a practice copy, which must never be written into the real company file.
   */
  dataDir: string;
  statePath: string | null;
  lockDir: string | null;
  lockToken: string | null;
  cache: Map<string, unknown>;
  savedFingerprint: string | null;
  savedLsn: string | null;
  lastSeenFingerprint: string | null;
  lastChangeAt: number | null;
  unsavedSince: number | null;
  booksUnsaved: boolean;
  lastSavedAt: string | null;
  lastCheckpointAt: number;
  lastSaveMs: number;
  lastSaveEndedAt: number;
  inflight: Promise<SaveResult> | null;
  /** The running save is waiting for a working-copy recovery to finish (it never holds one up). */
  waitingForRecovery?: boolean;
  /** The running save has taken its snapshot and is writing it out (a recovery waits for that). */
  snapshotTaken?: boolean;
  /** Saves in a row that could not read the lock record (a persistent problem gets plain words). */
  lockUnconfirmed?: number;
  status: SaveStatusKind;
  error: string | null;
  conflictCopy: string | null;
  /** The save this process last wrote into `conflictCopy` (later work goes into the same copy). */
  conflictSaveId: string | null;
  /** The database layout the working copy has (its newest migration), stamped into every save. */
  dbSchema: DbSchemaStamp | null;
  /** The last write (the company file or its "unsaved changes" copy) was encrypted. */
  lastSealed: boolean;
  timer: ReturnType<typeof setInterval> | null;
  closed: boolean;
}

const g = globalThis as typeof globalThis & { __ironbooksCompanyFileSave?: SaveState | null };

/** The company file this server is saving to, from the shell's environment (null: folder mode). */
export function companyFilePath(): string | null {
  const f = process.env.BKA_COMPANY_FILE;
  return f ? path.resolve(f) : null;
}

function state(): SaveState | null {
  const file = companyFilePath();
  if (!file) return null;
  const cur = g.__ironbooksCompanyFileSave;
  if (cur && cur.file === file) return cur;
  const statePath = process.env.BKA_COMPANY_STATE ? path.resolve(process.env.BKA_COMPANY_STATE) : null;
  const fresh: SaveState = {
    file,
    // electron/companySession.js: <working copy>/state.json next to <working copy>/data.
    dataDir: statePath ? path.join(path.dirname(statePath), 'data') : resolveDataDir(),
    statePath,
    lockDir: process.env.BKA_COMPANY_LOCK ? path.resolve(process.env.BKA_COMPANY_LOCK) : null,
    lockToken: process.env.BKA_COMPANY_LOCK_TOKEN || null,
    cache: new Map(),
    savedFingerprint: null,
    savedLsn: null,
    lastSeenFingerprint: null,
    lastChangeAt: null,
    unsavedSince: null,
    booksUnsaved: false,
    lastSavedAt: null,
    lastCheckpointAt: 0,
    lastSaveMs: 0,
    lastSaveEndedAt: 0,
    inflight: null,
    status: 'saved',
    error: null,
    conflictCopy: null,
    conflictSaveId: null,
    dbSchema: null,
    lastSealed: false,
    timer: null,
    closed: false,
  };
  // What the working copy was opened from (the shell wrote it before starting this server).
  const ws = readWorkingState(fresh.statePath);
  if (ws?.unsavedSince) {
    // Recovered changes from an earlier run: save them as soon as possible.
    fresh.unsavedSince = Date.parse(ws.unsavedSince) || Date.now();
    fresh.booksUnsaved = true;
    fresh.status = 'unsaved';
  }
  fresh.lastSavedAt = ws?.base?.savedAt ?? null;
  // What the company file itself holds: the transaction-log head recorded with its last save (a
  // file saved before that was recorded falls back to the working copy as it is now). Never "the
  // working copy when this state was first made" — work done before that would never be saved.
  const base = ws?.base;
  fresh.savedFingerprint = ws?.unsavedSince
    ? null
    : base && Object.prototype.hasOwnProperty.call(base, 'fingerprint')
      ? (base.fingerprint ?? null)
      : currentFingerprint(fresh.dataDir);
  fresh.lastSeenFingerprint = currentFingerprint(fresh.dataDir);
  g.__ironbooksCompanyFileSave = fresh;
  return fresh;
}

interface WorkingState {
  companyFile?: string;
  base?: { saveId?: string | null; savedAt?: string | null; fingerprint?: string | null };
  unsavedSince?: string | null;
  companyName?: string | null;
  fileId?: string | null;
  [k: string]: unknown;
}

function readWorkingState(file: string | null): WorkingState | null {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as WorkingState;
  } catch {
    return null;
  }
}

function writeWorkingState(s: SaveState, patch: Partial<WorkingState>): void {
  if (!s.statePath) return;
  try {
    const next = { ...(readWorkingState(s.statePath) ?? {}), ...patch };
    const tmp = `${s.statePath}.${process.pid}.tmp`;
    // Flushed before the rename: after a power cut the state is the old one or the new one, never
    // an empty file (crash recovery reads it on the next open).
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify(next, null, 2));
      try {
        fs.fsyncSync(fd);
      } catch {
        /* a file system without flush support */
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, s.statePath);
  } catch (err) {
    console.warn('[company-file] could not update the working copy state:', (err as Error).message);
  }
}

/** Mark the working copy as holding changes the company file doesn't have yet (crash recovery). */
function noteUnsaved(s: SaveState, now: number, books: boolean): void {
  if (books) s.booksUnsaved = true;
  if (s.unsavedSince) return;
  s.unsavedSince = now;
  if (s.status === 'saved') s.status = 'unsaved';
  writeWorkingState(s, { unsavedSince: new Date(now).toISOString() });
}

/**
 * The database write position the company file matches: where the last save in this process took
 * its snapshot, else where the database stood once it had opened (lib/db firstOpenWalPosition).
 */
function baselineLsn(s: SaveState): string | null {
  return s.savedLsn ?? firstOpenWalPosition(s.dataDir);
}

/** The working copy is the server's active database right now (not a sandbox / practice copy). */
function workingCopyActive(s: SaveState): boolean {
  const a = path.resolve(resolveDataDir());
  const b = path.resolve(s.dataDir);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function currentLsn(s: SaveState): Promise<string | null> {
  if (!workingCopyActive(s) || !isDbOpen(s.dataDir)) return null;
  try {
    const db = await withDamagedFileAccess(() => getDb(s.dataDir));
    const res = (await db.execute(sql`select pg_current_wal_insert_lsn()::text as lsn`)) as unknown as {
      rows?: Array<{ lsn?: string }>;
    };
    return res.rows?.[0]?.lsn ?? null;
  } catch {
    return null;
  }
}

/**
 * The database layout of a company file, in its manifest: an older Ironbooks that finds a newer
 * layout there refuses to open the file (electron/companySession.js) instead of downgrading it.
 */
export interface DbSchemaStamp {
  migrations: number;
  /** `when` of the newest migration applied (drizzle journal), ms. */
  lastMigrationAt: number;
}

async function dbSchemaOf(db: DB): Promise<DbSchemaStamp | null> {
  try {
    const res = (await db.execute(
      sql`select count(*)::int as n, max(created_at)::text as last from drizzle.__drizzle_migrations`,
    )) as unknown as { rows?: Array<{ n?: number | string; last?: string | null }> };
    const row = res.rows?.[0];
    const last = row?.last == null ? NaN : Number(row.last);
    return Number.isFinite(last) ? { migrations: Number(row?.n ?? 0), lastMigrationAt: last } : null;
  } catch {
    return null;
  }
}

/** The working copy's layout right now (null when it is not the open, active database). */
async function currentDbSchema(s: SaveState): Promise<DbSchemaStamp | null> {
  if (!workingCopyActive(s) || !isDbOpen(s.dataDir)) return null;
  try {
    return await dbSchemaOf(await withDamagedFileAccess(() => getDb(s.dataDir)));
  } catch {
    return null;
  }
}

/** The company name for the manifest: what the app recorded in the working copy, else the file name. */
function companyNameFor(s: SaveState, dataDir: string): string {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dataDir, 'bookkeeper-company.json'), 'utf8'));
    const name = (typeof m?.displayName === 'string' && m.displayName.trim()) || (typeof m?.name === 'string' && m.name.trim());
    if (name) return name;
  } catch {
    /* no manifest */
  }
  return format.companyFileBaseName(s.file);
}

/**
 * This computer must still hold the company file's lock (electron/companyLock.js owner.json).
 * Someone else's token: the file was taken over, nothing is saved here again (status 'lost'). No
 * readable record (it is being replaced through a temporary file and a rename, or the share
 * hiccupped): read again for a moment, then only THIS save fails (LOCK_UNCONFIRMED) and the
 * autosave tries again — as the shell's own heartbeat treats it (electron/companyLock.js).
 */
async function assertLockStillOurs(s: SaveState): Promise<void> {
  if (!s.lockDir || !s.lockToken) return;
  let owner = readOwner(s.lockDir);
  for (let i = 0; !owner && i < LOCK_REREAD_TRIES; i++) {
    await new Promise((r) => setTimeout(r, LOCK_REREAD_MS));
    owner = readOwner(s.lockDir);
  }
  if (owner && owner.token === s.lockToken) {
    s.lockUnconfirmed = 0;
    return;
  }
  if (!owner) {
    const where = path.dirname(s.file);
    // The folder itself cannot be seen: the network to the file server dropped (or the drive was
    // disconnected). Nothing is wrong with the lock record, so say what is.
    if (!fs.existsSync(where)) throw Object.assign(new Error(friendlyIoError({ code: 'ENOENT' }, s.file)), { code: 'LOCK_UNCONFIRMED' });
    // Several saves in a row: it is not a passing hiccup (a damaged lock record after a file-server
    // power cut, say), and nothing repairs it by itself — say so instead of "just now".
    s.lockUnconfirmed = (s.lockUnconfirmed ?? 0) + 1;
    throw Object.assign(
      new Error(
        s.lockUnconfirmed >= 3
          ? `Ironbooks still cannot read the company file's lock record on ${where}, so it is not saving there. Your changes are kept on this computer. Close the company file and open it again (File → Close Company); if that keeps happening, check that folder on the shared drive.`
          : `Ironbooks could not confirm just now that this computer still has the company file open (${where}), so this save waits. Your changes are kept on this computer and saved as soon as it can.`,
      ),
      { code: 'LOCK_UNCONFIRMED' },
    );
  }
  s.status = 'lost';
  const who = owner.appUser || owner.osUser;
  s.error = `${who ? `${who} on ` : ''}${owner.computer ?? 'another computer'} has opened this company file since this computer last saved it, so Ironbooks stopped saving here to protect their work. Your changes are kept on this computer.`;
  // What is here and not in the company file stays recorded as unsaved — also changes no autosave
  // check has seen yet (the close-time save) — so the next open here keeps them apart.
  const fp = currentFingerprint(s.dataDir);
  const lsn = await currentLsn(s);
  if (fp !== s.savedFingerprint || s.unsavedSince !== null || (lsn !== null && lsn !== baselineLsn(s))) {
    noteUnsaved(s, Date.now(), fp !== s.savedFingerprint);
  }
  throw Object.assign(new Error(s.error), { code: 'LOCK_LOST' });
}

/** A missing or unreadable lock record is read again this often before a save gives up for now. */
const LOCK_REREAD_TRIES = 5;
const LOCK_REREAD_MS = 100;

function readOwner(lockDir: string): { token?: string; computer?: string; appUser?: string; osUser?: string } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
}

function friendlyIoError(err: unknown, file: string): string {
  if (err instanceof UnstartableBooksError) return err.message;
  // A protected file whose key is not known here (lib/services/fileProtection.ts): never saved in plain text.
  if ((err as { details?: { fileKeyMissing?: boolean } })?.details?.fileKeyMissing) return `${KEY_MISSING_MESSAGE} Your changes are kept on this computer.`;
  const code = (err as NodeJS.ErrnoException)?.code;
  const where = path.dirname(file);
  if (code === 'ENOENT' || code === 'ENOTDIR') return `Ironbooks can't reach ${where}. Check the network connection to the file server; your changes are kept on this computer and will be saved as soon as it is back.`;
  if (code === 'EACCES' || code === 'EPERM') return `Ironbooks doesn't have permission to write to ${where}. Your changes are kept on this computer.`;
  if (code === 'ENOSPC') return `The drive holding ${where} is full. Free some space; your changes are kept on this computer.`;
  if (code === 'EBUSY') return `Another program is holding the company file open (often antivirus or a backup program). Ironbooks will keep trying.`;
  return `Ironbooks couldn't save to the company file (${(err as Error)?.message ?? String(err)}). Your changes are kept on this computer.`;
}

/**
 * Save the working copy to the company file now (when anything changed, or always with
 * `force`). `final` is the save on close: it also checkpoints and stops the autosave.
 * Concurrent calls share one save.
 */
export async function saveCompanyFile(opts: { force?: boolean; final?: boolean; reason?: string } = {}): Promise<SaveResult> {
  const s = state();
  if (!s) return { saved: false, outcome: 'not-single-file' };
  // One save at a time: several callers waiting on the same save must not then all start their
  // own side by side (each would claim to follow the same save, and the file and this working
  // copy's record of it could end up naming different saves).
  while (s.inflight) {
    await s.inflight.catch(() => undefined);
    if (!opts.final && !opts.force) return { saved: false, outcome: 'unchanged' };
  }
  s.snapshotTaken = false;
  const run = doSave(s, opts);
  s.inflight = run;
  try {
    return await run;
  } finally {
    if (s.inflight === run) {
      s.inflight = null;
      s.snapshotTaken = false;
    }
  }
}

/**
 * Resolves once no save is writing out of the working copy (lib/services/workingCopyRecovery.ts
 * waits for it before it judges the folder). Only a save that has TAKEN its snapshot counts: one
 * still on its way may be opening the database — and so waiting for this very recovery (a wait on
 * it would never end, holding every request). It sees the recovery when it snapshots, and stops.
 */
export async function whenNoSaveWriting(): Promise<void> {
  const s = g.__ironbooksCompanyFileSave;
  while (s?.inflight && s.snapshotTaken && !s.waitingForRecovery) await s.inflight.catch(() => undefined);
}

/**
 * What a save of the working copy is sealed with: the file key and the current key slots of a
 * protected company file, or null for a file without passwords. Read from the open database; a
 * closed one (the close-time save after the database was closed, a sandbox) uses the slots of the
 * last save. Throws (FORBIDDEN, fileKeyMissing) for a protected file whose key is not known here.
 */
async function saveProtection(s: SaveState): Promise<SealProtection | null> {
  if (workingCopyActive(s) && isDbOpen(s.dataDir)) {
    const db = await withDamagedFileAccess(() => getDb(s.dataDir));
    return sealProtectionFor(db, s.dataDir);
  }
  return cachedSealProtection(s.dataDir);
}

async function doSave(s: SaveState, opts: { force?: boolean; final?: boolean }): Promise<SaveResult> {
  const dataDir = s.dataDir;
  const started = Date.now();
  // A protected file nobody has signed in to yet (lib/db/sealed.ts): the database was never opened
  // in this server, so nothing it holds came from this session — and there is no key to write it.
  if (sealedMode()) return { saved: false, outcome: 'unchanged' };
  // A restore is replacing the working copy (its books are swapped in before they are verified,
  // and rolled back if they fail): nothing is saved out of it until the restore has finished.
  // The close-time save (quit, Close Company, handing the file over) waits for it.
  await waitOutRestore(dataDir, opts);
  // The working copy is being reopened from the company file (lib/services/workingCopyRecovery.ts):
  // nothing is saved out of it meanwhile; the close-time save waits for it.
  if (isRecoveryInProgress()) {
    if (!opts.final) return { saved: false, outcome: 'unchanged' };
    s.waitingForRecovery = true;
    try {
      await whenRecoveryDone();
    } finally {
      s.waitingForRecovery = false;
    }
  }

  // Still ours? (A computer that slept past the lock's stale time may have lost it.)
  try {
    await assertLockStillOurs(s);
  } catch (err) {
    // Not confirmed (the shared folder cannot be reached, say): this save waits, recorded as a
    // save that failed while writing is (below), so the title bar says why instead of showing
    // "Saving soon" for as long as it lasts. Taken over: assertLockStillOurs has set 'lost' (and a
    // file already taken over stays 'lost'). Only what is really here and not in the company file is
    // recorded as unsaved, as for a take-over: a close with nothing changed must not leave a working
    // copy that the next open keeps apart as an "unsaved changes" copy.
    if ((err as { code?: string })?.code === 'LOCK_UNCONFIRMED' && s.status !== 'lost') {
      s.lastSaveEndedAt = Date.now();
      const fp = currentFingerprint(s.dataDir);
      const lsn = await currentLsn(s);
      if (fp !== s.savedFingerprint || s.unsavedSince !== null || (lsn !== null && lsn !== baselineLsn(s))) {
        noteUnsaved(s, Date.now(), fp !== s.savedFingerprint);
      }
      s.status = 'error';
      s.error = (err as Error).message;
    }
    throw err;
  }

  // Nothing to do? Only when it is certain: the database was never opened in this process, or its
  // write position is exactly where the last save left it (an unknown position counts as changed,
  // so work done before the first autosave check is never skipped on close).
  const lsnBefore = await currentLsn(s);
  const fpBefore = currentFingerprint(dataDir);
  const baseLsn = baselineLsn(s);
  // Not the active database (the server is on a sandbox copy): the working copy is closed. The
  // close-time save writes it anyway (what changed before the switch can't be measured any more).
  const dbUntouched = !workingCopyActive(s)
    ? !opts.final
    : lsnBefore === null
      ? !isDbOpen(dataDir)
      : baseLsn !== null && lsnBefore === baseLsn;
  const changed = opts.force || s.unsavedSince !== null || fpBefore !== s.savedFingerprint || !dbUntouched;
  if (!changed && s.status !== 'error') return { saved: false, outcome: 'unchanged' };

  s.status = 'saving';
  try {
    // A protected file whose key is to change (a password replaced, a user deactivated, …): the
    // new key and its re-wrapped slots go into the database BEFORE the snapshot, so this save is
    // the first one only the remaining secrets open (lib/services/fileProtection.ts rotateFileKey).
    let rotated = false;
    if (workingCopyActive(s) && isDbOpen(dataDir) && fileKeyRotationPending(dataDir)) {
      try {
        rotated = Boolean((await applyPendingKeyRotation(await withDamagedFileAccess(() => getDb(dataDir)), dataDir))?.rotated);
      } catch (err) {
        console.warn('[company-file] could not change the file key (saving with the current one):', (err as Error).message);
      }
    }
    // A protected file saved on a computer with a device secret writes its challenge slots inside a
    // challenge set opened by the file's challenge key (security plan 2.4): that key goes into the
    // database BEFORE the snapshot, so the save that first wraps it for this computer carries it too.
    if (workingCopyActive(s) && isDbOpen(dataDir)) {
      try {
        await ensureChallengeKeyForSave(await withDamagedFileAccess(() => getDb(dataDir)), dataDir);
      } catch {
        /* never in the way of the save: sealProtectionFor tries again */
      }
    }
    // A checkpoint writes the database's pending changes into its table files, so the saved
    // file opens without replaying a long write-ahead log.
    if (workingCopyActive(s) && isDbOpen(dataDir) && (rotated || opts.final || Date.now() - s.lastCheckpointAt > CHECKPOINT_EVERY_MS)) {
      try {
        const db = await withDamagedFileAccess(() => getDb(dataDir));
        await db.execute(sql`checkpoint`);
        s.lastCheckpointAt = Date.now();
      } catch (err) {
        console.warn('[company-file] checkpoint before save failed (saving anyway):', (err as Error).message);
      }
    }

    // Books whose ledger was found damaged when they opened (lib/db getDb refuses them for normal
    // work) are never written over the company file: its last save is what a reopen or a restore
    // starts from. The changes stay counted as unsaved (catch below).
    if (workingCopyActive(s) && openDbDamage(dataDir)) {
      throw Object.assign(
        new Error(
          'Ironbooks found problems in the books on this computer, so it is not saving them over the company file (it still holds its last save). Restore your most recent backup (File > Back Up and Restore), or contact support.',
        ),
        { code: 'LEDGER_DAMAGED' },
      );
    }

    // The company file must still be the save this working copy started from.
    const ws = readWorkingState(s.statePath);
    const baseSaveId = ws?.base?.saveId ?? null;
    const onDisk = format.readCompanyManifest(s.file) as { saveId?: string; fileId?: string; dbSchema?: DbSchemaStamp | null } | null;
    if (!onDisk && fs.existsSync(path.dirname(s.file)) && fs.existsSync(s.file)) {
      throw Object.assign(new Error('The company file on disk can no longer be read (it may have been replaced by another program).'), {
        code: 'UNREADABLE',
      });
    }
    const conflict = Boolean(onDisk && baseSaveId && onDisk.saveId !== baseSaveId);
    // After a conflict, later work keeps going into the copy made for it (never a new full copy of
    // the company file on every autosave check).
    const target = conflict ? (reusableConflictCopy(s) ?? conflictCopyPath(s.file)) : s.file;

    // Consistent snapshot: the LSN first, then the files in this same synchronous turn — never
    // while a restore that started during this save is replacing them (this save waits for it).
    let lsn: string | null = null;
    let fingerprint: string | null = null;
    let entries: ReturnType<typeof format.snapshotDir> = [];
    for (let attempt = 0; ; attempt++) {
      lsn = await currentLsn(s);
      while (isRestoreInProgress(dataDir)) {
        await whenRestoreDone(dataDir);
        lsn = await currentLsn(s);
      }
      fingerprint = currentFingerprint(dataDir);
      // A copy kept apart is a separate company file: it never carries this file's backup history
      // (its own rotation would delete this file's backup versions).
      // A recovery that started while this save was on its way (it checks before judging the
      // folder, and waits for a save that is already writing): never a snapshot of what it is
      // replacing. Checked in the same synchronous turn as the snapshot itself.
      if (isRecoveryInProgress()) {
        throw Object.assign(new Error('Ironbooks is reopening the company file; this save waits for it.'), { code: 'RECOVERING' });
      }
      entries = conflict ? withoutBackupHistory(format.snapshotDir(dataDir)) : format.snapshotDir(dataDir);
      // Never write books that would not start over the company file (or its "unsaved changes"
      // copy) — nor no books at all over a file that has some: the last good save is what a
      // damaged working copy is reopened from (lib/services/workingCopyRecovery.ts).
      const hasDatabase = entries.some((e: { name: string }) => e.name === 'PG_VERSION');
      const damaged = snapshotProblem(entries) ?? (!hasDatabase && onDisk?.dbSchema ? 'its database is missing' : null);
      if (!damaged) break;
      // The database is open and running fine in memory: a checkpoint writes it all out afresh
      // (control file included), which usually puts the files on disk right. Then once more.
      if (attempt === 0 && hasDatabase && workingCopyActive(s) && isDbOpen(dataDir)) {
        try {
          const db = await withDamagedFileAccess(() => getDb(dataDir));
          await db.execute(sql`checkpoint`);
          s.lastCheckpointAt = Date.now();
          continue;
        } catch (err) {
          console.warn('[company-file] checkpoint after a failed start check failed:', (err as Error).message);
        }
      }
      // The changes stay counted as unsaved (catch below); the autosave tries again later.
      console.error(`[company-file] not saving ${dataDir}: ${damaged}.`);
      throw new UnstartableBooksError(damaged, 'save');
    }
    // From here the save writes this snapshot out: a recovery starting now waits for it.
    s.snapshotTaken = true;
    const savedAt = new Date().toISOString();
    const saveId = randomUUID();
    const companyName = companyNameFor(s, dataDir);
    let fileId = ws?.fileId ?? onDisk?.fileId ?? null;
    if (!fileId) {
      try {
        fileId = fs.readFileSync(path.join(dataDir, '.file-id'), 'utf8').trim() || null;
      } catch {
        fileId = null;
      }
    }
    const owner = s.lockDir ? readOwner(s.lockDir) : null;
    // The layout this save holds (an older Ironbooks refuses a newer one): measured while the
    // working copy is open, else the one last measured, else what the file said when it was opened.
    s.dbSchema = (await currentDbSchema(s)) ?? s.dbSchema ?? onDisk?.dbSchema ?? null;
    // Read AFTER the snapshot: protection is only ever added, so a snapshot that holds anything
    // written together with it (a new file's first Admin) is always sealed.
    const protection = await saveProtection(s);
    const startedFromSaveId = onDisk?.saveId ?? null;
    const result = await format.writeCompanyFile(target, {
      manifest: {
        formatVersion: format.COMPANY_FILE_FORMAT_VERSION,
        fileId: fileId ?? randomUUID(),
        companyName: conflict ? `${companyName} (unsaved changes)` : companyName,
        saveId,
        previousSaveId: baseSaveId,
        savedAt,
        savedBy: { computer: os.hostname(), appUser: owner?.appUser ?? null },
        appVersion: APP_VERSION,
        passwordProtected: Boolean(readDesktopManifest(dataDir)?.passwordProtected),
        // The transaction-log head this save holds: the next open knows exactly what is saved.
        fingerprint,
        ...(s.dbSchema ? { dbSchema: s.dbSchema } : {}),
        // A protected TRAINING file (lib/services/sandbox.ts keepSandboxAsTraining) keeps saying so:
        // `training` in its plain listing, its marker inside the encrypted details (the marker file
        // itself never travels; lib/services/fileProtection.ts doUnseal puts it back at sign-in).
        ...(protection ? trainingFields(dataDir) : {}),
      },
      backupManifest: {
        app: 'bookkeeper-ai',
        formatVersion: 1,
        kind: 'full',
        companyName,
        createdAt: savedAt,
        appVersion: APP_VERSION,
        ...(s.dbSchema ? { dbSchemaAt: s.dbSchema.lastMigrationAt } : {}),
      },
      entries,
      cache: s.cache,
      protection,
      // Writing a big file over a slow network takes a while: just before it replaces the company
      // file, this computer must still hold the lock, and nobody may have saved the file meanwhile.
      beforeRename: async () => {
        await assertLockStillOurs(s);
        if (conflict) return;
        const now = format.readCompanyManifest(s.file) as { saveId?: string } | null;
        if (!now && fs.existsSync(s.file)) {
          throw Object.assign(new Error('The company file on disk can no longer be read (it may have been replaced by another program).'), { code: 'UNREADABLE' });
        }
        if ((now?.saveId ?? null) !== startedFromSaveId) {
          throw Object.assign(
            new Error('Someone else saved the company file while this computer was saving it, so this save was not written over theirs. Your changes are kept on this computer and are saved to a separate copy next.'),
            { code: 'SAVED_ELSEWHERE' },
          );
        }
      },
    });
    s.lastSealed = Boolean(protection);

    if (conflict) {
      s.conflictCopy = target;
      s.conflictSaveId = saveId;
      // Everything up to this snapshot is safe in the copy: changes are tracked from here on (and
      // saved into the same copy), and the working copy no longer counts them as unsaved — so the
      // next open of the company file does not keep them apart a second time.
      s.savedFingerprint = fingerprint;
      s.lastSeenFingerprint = fingerprint;
      s.savedLsn = lsn;
      s.booksUnsaved = false;
      s.unsavedSince = null;
      s.lastSaveMs = Date.now() - started;
      s.lastSaveEndedAt = Date.now();
      s.status = 'error';
      s.error = `Someone else saved this company file while it was open here, so your changes were saved to a separate copy instead: ${target}. Compare the two before you continue working.`;
      writeWorkingState(s, {
        unsavedSince: null,
        conflictCopy: target,
        // What the copy holds (the transaction-log head): after a crash, a working copy still at
        // exactly this point has nothing the copy lacks, so it is not kept apart a second time
        // (electron/companySession.js crashedWithUnsavedBooks).
        conflictFingerprint: fingerprint,
        ...(opts.final ? { closedCleanly: true, lastUsedAt: savedAt } : {}),
      });
      return { saved: true, outcome: 'conflict', path: target, bytes: result.bytes, durationMs: s.lastSaveMs, encrypted: Boolean(protection) };
    }

    s.savedFingerprint = fingerprint;
    s.lastSeenFingerprint = fingerprint;
    s.savedLsn = lsn;
    s.lastSavedAt = savedAt;
    s.booksUnsaved = false;
    s.error = null;
    s.lastSaveMs = Date.now() - started;
    s.lastSaveEndedAt = Date.now();
    // Changes made while the file was being written are still unsaved: the next tick sees them.
    s.unsavedSince = null;
    s.status = 'saved';
    writeWorkingState(s, {
      base: { saveId, savedAt, fingerprint },
      unsavedSince: null,
      conflictFingerprint: null,
      lastSavedAt: savedAt,
      fileId,
      companyName,
      ...(opts.final ? { closedCleanly: true, lastUsedAt: savedAt } : {}),
    });
    return { saved: true, outcome: 'saved', path: s.file, bytes: result.bytes, durationMs: s.lastSaveMs, encrypted: Boolean(protection) };
  } catch (err) {
    s.lastSaveEndedAt = Date.now();
    noteUnsaved(s, Date.now(), true);
    // Taken over while this save was being written (assertLockStillOurs): it stays 'lost'.
    if ((err as { code?: string })?.code === 'LOCK_LOST') throw err;
    // A recovery is reopening the working copy: nothing went wrong, the changes stay unsaved.
    if ((err as { code?: string })?.code === 'RECOVERING') {
      s.status = 'unsaved';
      throw err;
    }
    s.status = 'error';
    const code = (err as { code?: string })?.code;
    s.error = code === 'SAVED_ELSEWHERE' || code === 'LOCK_UNCONFIRMED' || code === 'LEDGER_DAMAGED' ? (err as Error).message : friendlyIoError(err, s.file);
    throw err;
  }
}

/**
 * While a restore into `dataDir` runs: the close-time save (`final`) waits for it to finish; any
 * other save is refused (RESTORING) — the autosave tries again after it, and Save Now says why.
 */
async function waitOutRestore(dataDir: string, opts: { final?: boolean }): Promise<void> {
  while (isRestoreInProgress(dataDir)) {
    if (!opts.final) {
      throw Object.assign(new Error('A backup is being restored into this company file. It is saved as soon as the restore has finished.'), {
        code: 'RESTORING',
      });
    }
    await whenRestoreDone(dataDir);
  }
}

function readDesktopManifest(dataDir: string): { passwordProtected?: boolean } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'bookkeeper-company.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The copy this process already saved unsaved changes into, when it is still exactly what was
 * written there: not saved since by anyone else, and not open anywhere (its own lock folder).
 * Otherwise null: a new copy is made rather than overwriting someone's work.
 */
function reusableConflictCopy(s: SaveState): string | null {
  if (!s.conflictCopy || !s.conflictSaveId) return null;
  const m = format.readCompanyManifest(s.conflictCopy) as { saveId?: string } | null;
  if (!m || m.saveId !== s.conflictSaveId) return null;
  if (fs.existsSync(lockFormat.lockDirFor(s.conflictCopy))) return null;
  return s.conflictCopy;
}

function conflictCopyPath(file: string): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const d = new Date();
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const base = format.companyFileBaseName(file);
  const computer = os.hostname().replace(/[\\/:*?"<>|]/g, '-');
  let candidate = path.join(path.dirname(file), `${base} (unsaved changes from ${computer}, ${stamp})${format.COMPANY_FILE_EXT}`);
  for (let i = 2; fs.existsSync(candidate); i++) {
    candidate = path.join(path.dirname(file), `${base} (unsaved changes from ${computer}, ${stamp}) ${i}${format.COMPANY_FILE_EXT}`);
  }
  return candidate;
}

/**
 * One autosave check (the timer calls it every AUTOSAVE_TICK_MS; exported for tests).
 * Returns what it did.
 */
export async function autosaveTick(now = Date.now()): Promise<'idle' | 'waiting' | 'saved' | 'failed' | 'busy'> {
  const s = state();
  if (!s || s.closed) return 'idle';
  // Sealed (nobody signed in to the protected file yet): the working copy is not this session's
  // to judge — it may not even exist yet — so nothing is marked unsaved and nothing is saved.
  if (sealedMode()) return 'idle';
  if (s.inflight) return 'busy';
  // A restore is replacing the working copy: its books are verified only after they are swapped
  // in (and rolled back if they fail), so nothing is saved until it has finished.
  if (isRestoreInProgress(s.dataDir)) return 'busy';
  // The working copy is being reopened from the company file (workingCopyRecovery.ts).
  if (isRecoveryInProgress()) return 'busy';
  const dataDir = s.dataDir;
  const fp = currentFingerprint(dataDir);
  if (fp !== s.lastSeenFingerprint) {
    s.lastSeenFingerprint = fp;
    s.lastChangeAt = now;
  }
  const booksChanged = fp !== s.savedFingerprint;
  let anyChanged = booksChanged || s.unsavedSince !== null;
  if (!anyChanged) {
    const lsn = await currentLsn(s);
    const baseLsn = baselineLsn(s);
    // An open database whose starting point is unknown counts as changed (saved at the
    // housekeeping pace) rather than risk never saving it.
    if (lsn !== null && lsn !== baseLsn) anyChanged = true;
  }
  if (!anyChanged) return 'idle';
  noteUnsaved(s, now, booksChanged);
  // Another computer has the file now: never save into it, but the changes made here stay
  // recorded as unsaved (above), so the next open here keeps them as a separate copy instead of
  // replacing this working copy with the company file.
  if (s.status === 'lost') return 'idle';

  // Don't spend more than about a fifth of the time saving a big file over a slow network.
  if (now - s.lastSaveEndedAt < s.lastSaveMs * 4) return 'waiting';
  const since = s.unsavedSince ?? now;
  const due = s.booksUnsaved
    ? now - (s.lastChangeAt ?? since) >= SAVE_AFTER_QUIET_MS || now - since >= SAVE_WITHIN_MS
    : now - since >= HOUSEKEEPING_SAVE_MS;
  // After an error, retry at the "within" pace rather than every tick.
  if (s.status === 'error' && now - s.lastSaveEndedAt < SAVE_WITHIN_MS / 2) return 'waiting';
  if (!due) return 'waiting';
  try {
    const r = await saveCompanyFile();
    return r.saved ? 'saved' : 'idle';
  } catch (err) {
    console.warn('[company-file] autosave failed:', (err as Error).message);
    return 'failed';
  }
}

/**
 * Start the autosave timer (once per process; no-op when the open file is a folder).
 *
 * The timer outlives the request that starts it (GET /api/company-file/status, a failed close),
 * and async work carries the scope it was started in. It is started outside any agent scope and
 * outside the effects outbox, so every later save is the app's own work, exactly as when a
 * person's request starts it, and never counts as an agent's request long finished
 * (lib/serviceScope.ts outsideServiceScope, lib/effects.ts outsideEffects).
 */
export function ensureAutosave(): void {
  const s = state();
  if (!s || s.timer || s.closed) return;
  outsideServiceScope(() =>
    outsideEffects(() => {
      s.timer = setInterval(() => {
        autosaveTick().catch((err) => console.warn('[company-file] autosave check failed:', err));
      }, AUTOSAVE_TICK_MS);
      s.timer.unref?.();
    }),
  );
}

/**
 * The save on close / quit: save whatever is unsaved, then close the database cleanly and keep
 * it closed (this server is about to stop). On failure the file stays open and usable so the
 * person can retry or keep working; the error says what happened.
 */
export async function closeCompanyFile(): Promise<CloseResult> {
  const s = state();
  if (!s) return { saved: false, outcome: 'not-single-file' };
  if (s.timer) {
    clearInterval(s.timer);
    s.timer = null;
  }
  if (sealedMode()) {
    // Nobody signed in to the protected file: its database was never opened here, so this session
    // changed nothing. Unsaved work recovered from an earlier session stays recorded as unsaved
    // (it is saved the next time someone signs in here).
    s.closed = true;
    return { saved: false, outcome: 'unchanged', unsavedKept: Boolean(readWorkingState(s.statePath)?.unsavedSince) };
  }
  let result: SaveResult;
  try {
    result = await saveCompanyFile({ final: true });
  } catch (err) {
    ensureAutosave(); // still open: keep saving in the background
    throw err;
  }
  s.closed = true;
  const dir = s.dataDir;
  const active = resolveDataDir();
  const lsnAtSave = baselineLsn(s);
  const lsnNow = await currentLsn(s);
  // Never reopened by a late request: this server is about to stop.
  const releaseHold = holdDbOpen(dir);
  try {
    await closeDb(dir);
    // A sandbox copy the server switched to is closed cleanly too.
    if (path.resolve(active) !== path.resolve(dir)) await closeDb(active);
  } catch (err) {
    console.warn('[company-file] closing the database failed:', (err as Error).message);
  }
  // Something committed while the final save was writing the file (a teammate on the network, the
  // open window): it is only in the working copy. The database is closed now — nothing can write
  // any more — so one more save puts all of it into the company file. It is recorded as unsaved
  // first: if that save fails, the next open here still keeps it.
  if (lsnNow && lsnAtSave && lsnNow !== lsnAtSave) {
    noteUnsaved(s, Date.now(), true);
    writeWorkingState(s, { closedCleanly: false });
    try {
      result = await saveCompanyFile({ final: true, force: true });
    } catch (err) {
      // Keep the file usable (Try Again / Keep Working in the shell): the database may reopen.
      s.closed = false;
      releaseHold();
      ensureAutosave();
      throw err;
    }
  }
  // The server is on a sandbox copy ("Try it on a copy"): leaving it comes back to this working
  // copy, so it stays (plain text only on this computer, like any working copy) until then.
  if (path.resolve(active) !== path.resolve(dir)) return result;
  const closed = finishClose(s, result);
  // A protected file's plain-text books are gone from this computer now: so are the sandbox copies
  // of them left over here (never discarded), which would otherwise be the last plain-text copies.
  if (closed.workingCopyRemoved) {
    try {
      const { discardProtectedLeftoverSandboxes } = await import('./sandbox');
      discardProtectedLeftoverSandboxes(dir);
    } catch (err) {
      console.warn('[company-file] could not remove leftover sandbox copies:', (err as Error).message);
    }
  }
  return closed;
}

/**
 * After the final save: a working copy the company file now holds completely is marked closed
 * cleanly, and — for a protected file — its plain-text books are removed from this computer
 * (the company file is the only copy, encrypted). Kept whenever anything may be missing from the
 * company file, so crash recovery still works.
 */
function finishClose(s: SaveState, result: SaveResult): CloseResult {
  const complete = (result.outcome === 'saved' || result.outcome === 'unchanged' || result.outcome === 'conflict') && s.unsavedSince === null && s.status !== 'lost';
  if (!complete) return result;
  if (result.outcome === 'unchanged') writeWorkingState(s, { closedCleanly: true, lastUsedAt: new Date().toISOString() });
  // Only after an encrypted write (the file is protected) — a file without passwords keeps its
  // working copy, which makes the next open on this computer quick.
  const sealed = result.outcome === 'unchanged' ? s.lastSealed || isProtectedWorkingCopy(s) : Boolean(result.encrypted);
  if (!sealed) return result;
  return { ...result, workingCopyRemoved: removeWorkingData(s, result.outcome === 'conflict') };
}

/** The training-file marker of a working copy, for the manifest of its (protected) save. */
function trainingFields(dataDir: string): { training?: true; sandboxMarker?: Record<string, unknown> } {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dataDir, '.ironbooks-sandbox.json'), 'utf8'));
    return m && typeof m === 'object' && m.kind === 'training' ? { training: true, sandboxMarker: m } : {};
  } catch {
    return {};
  }
}

/** The working copy says it belongs to a protected file (lib/services/fileProtection.ts marker). */
function isProtectedWorkingCopy(s: SaveState): boolean {
  return fs.existsSync(path.join(s.dataDir, '.ironbooks-protected'));
}

/**
 * Remove the plain-text books of a closed working copy: only when its state says the last save
 * holds everything and names the company file's current save (or, after a conflict, the
 * "unsaved changes" copy holds everything).
 */
function removeWorkingData(s: SaveState, afterConflict: boolean): boolean {
  const ws = readWorkingState(s.statePath);
  if (!ws || ws.unsavedSince || ws.closedCleanly !== true) return false;
  if (!afterConflict) {
    const onDisk = format.readCompanyManifest(s.file) as { saveId?: string } | null;
    if (!onDisk || !ws.base?.saveId || onDisk.saveId !== ws.base.saveId) return false;
  }
  try {
    fs.rmSync(s.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    writeWorkingState(s, { dataRemovedAt: new Date().toISOString(), dataRemovePending: null });
    return true;
  } catch (err) {
    // Still in use for a moment (antivirus): the shell removes it the next time it starts.
    console.warn('[company-file] could not remove the working copy yet:', (err as Error).message);
    writeWorkingState(s, { dataRemovePending: true });
    return false;
  }
}

/** Status for the title bar and the Company File page. */
export function getCompanyFileSaveStatus(): CompanyFileSaveStatus {
  const s = state();
  if (!s) {
    return { singleFile: false, path: null, status: 'saved', lastSavedAt: null, unsavedSince: null, error: null, conflictCopy: null };
  }
  // Housekeeping alone (sign-ins, session heartbeats) is saved at its slower pace without
  // showing "not saved yet": only the books' own changes are reported as waiting.
  const status: SaveStatusKind = s.inflight ? 'saving' : s.status === 'unsaved' && !s.booksUnsaved ? 'saved' : s.status;
  return {
    singleFile: true,
    path: s.file,
    status,
    lastSavedAt: s.lastSavedAt,
    unsavedSince: s.unsavedSince ? new Date(s.unsavedSince).toISOString() : null,
    error: s.error,
    conflictCopy: s.conflictCopy,
  };
}

/**
 * Write a copy of the open company (as it is right now) to `target` as a single company file —
 * File > Save Copy As…, and converting an older folder company file to a single file. The copy
 * gets its own identity (file id), so the two are independent from then on.
 */
export async function saveCopyAs(
  target: string,
  opts: { companyName?: string | null; keepBackupHistory?: boolean } = {},
): Promise<{ path: string; bytes: number; encrypted: boolean }> {
  // A protected file nobody has signed in to yet: its books are not here (or not readable) and
  // there is no key to write a copy with — never an empty or plain-text copy.
  if (sealedMode()) {
    throw Object.assign(new Error('Sign in first: this company file is protected with passwords, and a copy is made from the open books.'), {
      code: 'VALIDATION',
    });
  }
  const dataDir = resolveDataDir();
  const abs = path.resolve(target);
  if (!abs.toLowerCase().endsWith(format.COMPANY_FILE_EXT)) {
    throw Object.assign(new Error(`A company file name must end in ${format.COMPANY_FILE_EXT}.`), { code: 'VALIDATION' });
  }
  // Never replace a company file someone has open (QuickBooks refuses too): their next save would
  // find a different company in its place.
  const holder = lockFormat.readHolder(abs) as { owner?: Record<string, unknown> | null; stale?: boolean } | null;
  if (holder && !holder.stale) {
    throw Object.assign(
      new Error(`${path.basename(abs)} is open on ${lockFormat.describeOwner(holder.owner ?? null)}. Choose another name for the copy, or ask them to close it first.`),
      { code: 'VALIDATION' },
    );
  }
  // A restore is replacing the books (swapped in before they are verified, rolled back if they
  // fail): the copy is made of what the restore leaves, never of books still being checked.
  await whenRestoreDone(dataDir);
  let dbSchema: DbSchemaStamp | null = null;
  if (isDbOpen()) {
    try {
      const db = await withDamagedFileAccess(() => getDb());
      await db.execute(sql`checkpoint`);
      dbSchema = await dbSchemaOf(db);
    } catch {
      /* the snapshot is consistent without it */
    }
  }
  // A copy of a protected file is protected the same way: the same file key and key slots, so the
  // same user names and passwords (and the recovery key) open it. Never written in plain text.
  const protection = isDbOpen() ? await sealProtectionFor(await withDamagedFileAccess(() => getDb()), dataDir) : cachedSealProtection(dataDir);
  while (isRestoreInProgress(dataDir)) await whenRestoreDone(dataDir);
  // The copy is its own company file: a new identity inside (sessions bind to it) and out.
  const fileId = randomUUID();
  // Nor its backup history: the copy's rotation would otherwise delete this file's backup versions.
  // Converting a company folder into a single file continues the same company, so it keeps it.
  const snapshot = format.snapshotDir(dataDir).filter((e: { name: string }) => e.name !== '.file-id');
  const damaged = snapshotProblem(snapshot);
  if (damaged) throw new UnstartableBooksError(damaged, 'save');
  const entries = [
    ...(opts.keepBackupHistory ? snapshot : withoutBackupHistory(snapshot)),
    { name: '.file-id', data: Buffer.from(fileId) },
  ];
  const now = new Date().toISOString();
  const s = state();
  const companyName = opts.companyName?.trim() || (s ? companyNameFor(s, dataDir) : readDisplayName(dataDir)) || format.companyFileBaseName(abs);
  const result = await format.writeCompanyFile(abs, {
    manifest: {
      formatVersion: format.COMPANY_FILE_FORMAT_VERSION,
      fileId,
      companyName,
      saveId: randomUUID(),
      previousSaveId: null,
      savedAt: now,
      savedBy: { computer: os.hostname(), appUser: null },
      appVersion: APP_VERSION,
      passwordProtected: Boolean(readDesktopManifest(dataDir)?.passwordProtected),
      ...(dbSchema ? { dbSchema } : {}),
    },
    backupManifest: { app: 'bookkeeper-ai', formatVersion: 1, kind: 'full', companyName, createdAt: now, appVersion: APP_VERSION },
    entries,
    protection,
  });
  return { path: abs, bytes: result.bytes, encrypted: Boolean(protection) };
}

function withoutBackupHistory<T extends { name: string }>(entries: T[]): T[] {
  return entries.filter((e) => e.name !== BACKUP_HISTORY_FILE);
}

function readDisplayName(dataDir: string): string | null {
  const m = readDesktopManifest(dataDir) as { displayName?: string; name?: string } | null;
  return (m?.displayName?.trim() || m?.name?.trim()) ?? null;
}

/** Tests: forget the per-process state. */
export function resetCompanyFileSaveState(): void {
  const s = g.__ironbooksCompanyFileSave;
  if (s?.timer) clearInterval(s.timer);
  g.__ironbooksCompanyFileSave = null;
}
