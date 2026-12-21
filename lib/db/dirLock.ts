/**
 * Exclusive "in use" lock for a company file (one PGlite data directory).
 *
 * PGlite has no lock of its own: two processes that open the same folder (two PCs on a network
 * share, two Windows users on one PC) each run their own Postgres over the same files and the
 * last writer silently wins — committed transactions of the other are lost. QuickBooks refuses
 * to open a company file that is open elsewhere; so do we. Several people share a file through
 * multi-user hosting (electron/hosting.js), where the one host process stays the only writer.
 *
 * The lock is `<dataDir>/ironbooks.lock`, created with flag 'wx' (fails if it exists) and holding
 * { pid, hostname, startedAt, heartbeatAt }. While the file is open the holder rewrites it every
 * HEARTBEAT_MS, so its modification time — stamped by the file system holding the folder — stays
 * fresh. An existing lock is stale (taken over) when:
 *  - it is this process's own lock (a handle re-opened after a restore copied it back, …);
 *  - it was written on this computer by a process that no longer runs (this computer: the same
 *    name AND a network adapter in common, see sameComputer);
 *  - it has had no heartbeat for STALE_MS (a crash or power cut on another computer). The age is
 *    measured against a probe file written in the same folder, so clock differences between
 *    computers on a network share do not matter.
 * No file descriptor is kept open, so the folder can still be renamed (restore) once closed.
 *
 * A holder that stops renewing for STALE_MS while it still has the file open (the computer slept,
 * the event loop was blocked) can be taken over. It finds out at its next heartbeat, or when it
 * next commits a transaction (assertDirLockHeld), and then calls the `onLost` callback given to
 * acquireDirLock: lib/db/index.ts makes that handle unusable, so this process never writes the
 * folder again while the other one owns it.
 */
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ServiceError } from '@/lib/services/errors';

export const LOCK_FILE = 'ironbooks.lock';
export const HEARTBEAT_MS = 30_000;
export const STALE_MS = 2 * 60_000;

interface LockInfo {
  pid: number;
  hostname: string;
  startedAt: string;
  heartbeatAt: string;
  /** Short hashes of the holder's network adapters (sameComputer). Absent in older locks. */
  nics?: string[];
}

interface HeldLock {
  file: string;
  info: LockInfo;
  timer: ReturnType<typeof setInterval>;
  /** Called once when another process is found holding the lock (`host`: its computer). */
  onLost?: (host: string) => void;
}

/**
 * Locks this process holds, by resolved data directory — process-wide on globalThis, like the open
 * databases themselves (lib/db/index.ts): a second copy of this module in the same server process
 * (Next.js loads a module once per route bundle in `next dev`) must see, renew and release the
 * same locks.
 */
const processState = globalThis as typeof globalThis & { __ironbooksDirLocks?: Map<string, HeldLock>; __ironbooksDirLockExitHook?: boolean };
const held: Map<string, HeldLock> = (processState.__ironbooksDirLocks ??= new Map());

export class CompanyFileInUseError extends ServiceError {
  constructor(public host: string) {
    super('CONFLICT', `This company file is open on ${host}. Close it there, or use multi-user hosting.`, {
      host,
    });
    this.name = 'CompanyFileInUseError';
  }
}

function readLock(file: string): { info: LockInfo | null; mtimeMs: number; raw: string } | null {
  let raw: string;
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockInfo>;
    if (typeof parsed.pid === 'number' && typeof parsed.hostname === 'string') {
      return { info: parsed as LockInfo, mtimeMs, raw };
    }
  } catch {
    /* half-written or foreign content: judged by its age alone */
  }
  return { info: null, mtimeMs, raw };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** "Now" on the file system holding `dir` (mtime of a fresh probe file); local clock as fallback. */
function folderNow(dir: string): number {
  const probe = path.join(dir, `.ironbooks-clock-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, '');
    return fs.statSync(probe).mtimeMs;
  } catch {
    return Date.now();
  } finally {
    try {
      fs.unlinkSync(probe);
    } catch {
      /* ignore */
    }
  }
}

/**
 * This computer's network adapters, as short hashes of their hardware addresses (the addresses
 * themselves are not written into a folder other people can read).
 */
function machineNics(): string[] {
  if (dirLockTestHooks.nics) return dirLockTestHooks.nics();
  const out = new Set<string>();
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const n of list ?? []) {
        if (n.internal || !n.mac || /^(00[:-]){5}00$/.test(n.mac)) continue;
        out.add(createHash('sha256').update(n.mac.toLowerCase()).digest('hex').slice(0, 12));
      }
    }
  } catch {
    /* no adapter list: the name is all there is */
  }
  return [...out].sort();
}

/**
 * Was this lock written on THIS computer? The computer name alone is not enough: two PCs set up
 * from one image, or two laptops both called "DESKTOP", share a name. The second one then took a
 * live lock of the first for "written here by a process that no longer runs" (that process id
 * does not exist on it) and opened the file while it was in use. So the lock also carries its
 * computer's network adapters, and counts as written here only when one of them is in this
 * computer too. A lock without them (an older version, or a computer with no adapter) is judged
 * by the name, as before.
 */
function sameComputer(info: LockInfo): boolean {
  if (info.hostname !== os.hostname()) return false;
  if (!Array.isArray(info.nics) || info.nics.length === 0) return true;
  const mine = machineNics();
  if (mine.length === 0) return true;
  return info.nics.some((n) => mine.includes(n));
}

const isOwn = (info: LockInfo | null) => !!info && info.pid === process.pid && sameComputer(info);

function isStale(dir: string, lock: { info: LockInfo | null; mtimeMs: number }): boolean {
  const { info } = lock;
  if (info && sameComputer(info)) {
    if (info.pid === process.pid || !pidAlive(info.pid)) return true;
  }
  return folderNow(dir) - lock.mtimeMs > STALE_MS;
}

function installExitHook() {
  if (processState.__ironbooksDirLockExitHook) return;
  processState.__ironbooksDirLockExitHook = true;
  process.on('exit', () => {
    for (const dir of [...held.keys()]) releaseDirLock(dir);
  });
}

/** Tests only: runs between judging a lock stale and taking it over (another process acts now). */
export const dirLockTestHooks: { afterStaleCheck?: () => void; /** Stands in for this computer's adapters. */ nics?: () => string[] } = {};

/**
 * Remove a lock judged stale — only if it is still exactly that lock. Two processes may judge the
 * same lock stale at the same moment: removing it after the check (unlink) could remove the lock
 * the OTHER one has just created, and both would hold the folder. Instead the lock is moved aside
 * with one atomic rename and then compared with what was judged stale: only a process that moved
 * the stale lock goes on (to the exclusive create); one that moved a fresh lock puts it back
 * (never over a lock created meanwhile) and reports it held. Returns true when it was removed.
 */
function removeStaleLock(file: string, stale: { raw: string; mtimeMs: number }): boolean {
  const aside = `${file}.takeover-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(file, aside);
  } catch (err) {
    // Gone already (the other process moved it first): whoever creates it first wins.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw err;
  }
  let moved: string | null = null;
  try {
    moved = fs.readFileSync(aside, 'utf8');
  } catch {
    moved = null;
  }
  if (moved === stale.raw) {
    fs.rmSync(aside, { force: true });
    return true;
  }
  // Not the lock that was judged stale (its holder renewed it, or another process took it over
  // meanwhile): put it back without replacing a lock created since, and leave the folder to it.
  try {
    fs.linkSync(aside, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // No hard links here (exFAT, some NAS shares): an exclusive create puts the same lock back.
    if (code !== 'EEXIST' && moved !== null) {
      try {
        fs.writeFileSync(file, moved, { flag: 'wx' });
      } catch {
        /* a newer lock is in place: it stands */
      }
    }
  }
  fs.rmSync(aside, { force: true });
  return false;
}

/** How long a lock that is not there is waited for before it counts as gone (see readLockSettled). */
export const LOCK_SETTLE_MS = 250;

/**
 * The lock as it stands, read once more after a short pause when it is not there: another process
 * judging it stale moves it aside for a moment and puts a fresh one back (removeStaleLock), and the
 * holder must not take that moment for "taken over".
 */
function readLockSettled(file: string): ReturnType<typeof readLock> {
  const first = readLock(file);
  if (first) return first;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_SETTLE_MS);
  return readLock(file);
}

/**
 * Take the lock on `dir` (already resolved and created) for this process. Throws
 * CompanyFileInUseError when another live process holds it. A folder where no lock file can be
 * created at all (read-only media, …) is opened without one rather than refused.
 * `onLost` is called (once) if another process later takes the lock over while this one holds it.
 */
export function acquireDirLock(dir: string, onLost?: (host: string) => void): void {
  if (held.has(dir)) return;
  const file = path.join(dir, LOCK_FILE);
  const now = new Date().toISOString();
  const info: LockInfo = { pid: process.pid, hostname: os.hostname(), startedAt: now, heartbeatAt: now, nics: machineNics() };
  let holder: string | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(info), { flag: 'wx' });
      startHeartbeat(dir, file, info, onLost);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        console.warn(`[db] could not create the company file lock in ${dir} (${code}); opening without it`);
        return;
      }
    }
    const lock = readLock(file);
    if (!lock) continue; // released meanwhile: try again
    holder = lock.info?.hostname ?? holder;
    if (!isStale(dir, lock)) throw new CompanyFileInUseError(holder ?? 'another computer');
    dirLockTestHooks.afterStaleCheck?.();
    if (!removeStaleLock(file, lock)) {
      const now = readLock(file);
      throw new CompanyFileInUseError(now?.info?.hostname ?? holder ?? 'another computer');
    }
  }
  throw new CompanyFileInUseError(holder ?? 'another computer');
}

/**
 * Another process holds the lock this process had (it judged ours stale): stop claiming it and
 * tell the owner of the handle, which must stop using the folder. Returns the other holder's host.
 */
function lose(dir: string, lock: HeldLock, current: { info: LockInfo | null }): string {
  clearInterval(lock.timer);
  if (held.get(dir) === lock) held.delete(dir);
  const host = current.info?.hostname ?? 'another computer';
  console.error(
    `[db] the company file lock in ${dir} was taken over by ${host}` +
      `${current.info ? ` (process ${current.info.pid})` : ''} after this process stopped renewing it ` +
      `(the computer slept or the app was busy for over ${Math.round(STALE_MS / 60_000)} minutes). ` +
      'This process will not read or write the company file again; reopen it once it is closed there.',
  );
  try {
    lock.onLost?.(host);
  } catch (err) {
    console.error('[db] handling the lost company file lock failed:', err);
  }
  return host;
}

function startHeartbeat(dir: string, file: string, info: LockInfo, onLost?: (host: string) => void) {
  installExitHook();
  const lock: HeldLock = { file, info, timer: undefined as unknown as ReturnType<typeof setInterval>, onLost };
  lock.timer = setInterval(() => {
    try {
      const current = readLockSettled(file);
      // Someone else took it over (we were judged stale), or took it over and has closed the file
      // again (its lock, which replaced ours, is gone): stop claiming it, stop using the file.
      // Re-creating a vanished lock would let this process write over changes the other
      // computer made underneath its in-memory database.
      if (!current || !isOwn(current.info)) {
        lose(dir, lock, current ?? { info: null });
        return;
      }
      info.heartbeatAt = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify(info));
    } catch {
      /* folder gone / unreachable for a moment: try again next beat */
    }
  }, HEARTBEAT_MS);
  lock.timer.unref?.();
  held.set(dir, lock);
}

/**
 * Before a transaction commits: throw CompanyFileInUseError (after running the lost handling)
 * when another process has taken over this process's lock on `dir`, so the write is rolled back
 * instead of landing in a folder someone else now owns — also when the lock file is GONE (taken
 * over and released again by another process). No-op when no lock is held (a folder opened
 * without one) or the lock file cannot be read for a moment (the heartbeat decides).
 */
export function assertDirLockHeld(dir: string): void {
  const lock = held.get(dir);
  if (!lock) return;
  let current: ReturnType<typeof readLock>;
  try {
    current = readLockSettled(lock.file);
  } catch {
    return;
  }
  // A vanished lock is lost too (taken over and released by another process meanwhile).
  if (!current || !isOwn(current.info)) throw new CompanyFileInUseError(lose(dir, lock, current ?? { info: null }));
}

/** Release this process's lock on `dir` (no-op when it holds none). */
export function releaseDirLock(dir: string): void {
  const lock = held.get(dir);
  if (!lock) return;
  clearInterval(lock.timer);
  held.delete(dir);
  try {
    const current = readLock(lock.file);
    if (current && isOwn(current.info)) fs.unlinkSync(lock.file);
  } catch {
    /* already gone */
  }
}

/** Whether this process holds the lock on `dir` (tests). */
export function holdsDirLock(dir: string): boolean {
  return held.has(dir);
}
