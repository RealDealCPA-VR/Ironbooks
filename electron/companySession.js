// The working copy of an open single-file company file (electron/companyFileFormat.js).
//
// QuickBooks writes straight into the .QBW on the server, which is why a dropped network
// connection can damage a QuickBooks file. Ironbooks instead works in a private copy of the
// company file on this computer and saves it back to the company file a few seconds after each
// change, and when the file is closed (lib/services/companyFileSave.ts). The working copy lives
// under this Windows user's local application data, never in a roaming profile:
//
//   %LOCALAPPDATA%\Ironbooks\Working\<name>-<hash of the company file's path>\
//     data\          the database folder the app server runs on (BKA_DATA_DIR)
//     state.json     which company file it belongs to, the save it was opened from, and whether
//                    it holds changes not yet saved to the company file (crash recovery)
//     agent-files\   files agents staged while the file was open (lib/agent/files.ts): never part
//                    of the company file, removed when it closes and when it opens (clearAgentFiles)
//
// On the next open of the same company file from this computer, the working copy is reused when
// the company file hasn't changed since (quick to open, even over a slow network), recovered when
// it holds changes the app could not save before it stopped, or replaced by a fresh copy when
// someone else has saved the file since.
//
// A company file protected with passwords (electron/fileCrypto.js) is only ever in plain text
// here, in this working copy on this computer: the app server makes it from the file when
// someone signs in, and the shell removes it again after a clean close (discardProtectedWorkingData)
// — never while it holds changes the file does not have, so crash recovery still works.
//
// Pure Node so the open decisions can be unit-tested (test/companySession.test.ts).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const format = require('./companyFileFormat');
const pgData = require('./pgDataCheck');

const STATE_FILE = 'state.json';
/** lib/agent/files.ts FOLDER_NAME: where agents' staged files are kept in a working copy. */
const AGENT_FILES_DIR = 'agent-files';
/** lib/agent/files.ts MARKER: every folder of staged files carries it (the root included). */
const AGENT_FILES_MARKER = '.ironbooks-agent-files';
/** lib/agent/contract.ts STAGED_FILE_HOURS: a staged file is never read after this. */
const AGENT_FILES_MAX_AGE_MS = 24 * 3600 * 1000;
/** lib/services/backupHistory.ts BACKUP_HISTORY_FILE. */
const BACKUP_HISTORY_FILE = '.backup-history.json';
const STATE_SCHEMA = 'ironbooks-working-copy/v1';
/** Working copies of files not opened for this long are removed (they are only caches). */
const WORKING_COPY_MAX_AGE_MS = 45 * 24 * 3600 * 1000;

/** Where working copies live: Windows %LOCALAPPDATA%, elsewhere next to the app's other data. */
function workingRoot({ platform = process.platform, env = process.env, userData } = {}) {
  if (platform === 'win32' && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'Ironbooks', 'Working');
  return path.join(userData || path.join(require('node:os').homedir(), '.ironbooks'), 'Working');
}

/**
 * Where "Try it on a copy" sandboxes live (lib/services/sandbox.ts): next to the working copies —
 * on Windows %LOCALAPPDATA%\Ironbooks\Sandboxes, never the roaming profile, since a sandbox of a
 * protected company file is plain text like its working copy.
 */
function sandboxRoot(opts = {}) {
  return path.join(path.dirname(workingRoot(opts)), 'Sandboxes');
}

/** lib/services/sandbox.ts SANDBOX_CONTAINER_MARKER. */
const SANDBOX_CONTAINER_MARKER = '.ironbooks-sandbox-container';

/**
 * Sandboxes made by earlier versions lived in the roaming profile (<userData>/sandboxes): move each
 * sandbox container to `newRoot` (same disk: a rename), except one holding a folder in `keep` (the
 * sandbox the app is running on right now; it moves the next time). Best effort; returns the
 * containers moved.
 */
function moveLegacySandboxes(oldRoot, newRoot, keep = []) {
  if (!oldRoot || pathKey(oldRoot) === pathKey(newRoot)) return [];
  let names = [];
  try {
    names = fs.readdirSync(oldRoot);
  } catch {
    return [];
  }
  const moved = [];
  for (const n of names) {
    const from = path.join(oldRoot, n);
    try {
      if (!fs.statSync(from).isDirectory() || !fs.existsSync(path.join(from, SANDBOX_CONTAINER_MARKER))) continue;
      const fromKey = pathKey(from);
      if (keep.some((k) => k && (pathKey(k) === fromKey || pathKey(k).startsWith(fromKey + path.sep)))) continue;
      const to = path.join(newRoot, n);
      if (fs.existsSync(to)) continue;
      fs.mkdirSync(newRoot, { recursive: true });
      fs.renameSync(from, to);
      moved.push(to);
    } catch {
      /* in use, or on another disk: it is tried again the next time */
    }
  }
  try {
    if (!fs.readdirSync(oldRoot).length) fs.rmdirSync(oldRoot);
  } catch {
    /* best effort */
  }
  return moved;
}

/** Same path, same key — case-insensitively on Windows and macOS. */
function pathKey(filePath, platform = process.platform) {
  const abs = path.resolve(filePath);
  return platform === 'win32' || platform === 'darwin' ? abs.toLowerCase() : abs;
}

function workingDirFor(companyFile, root) {
  const slug =
    format
      .companyFileBaseName(companyFile)
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40)
      .toLowerCase() || 'company';
  const hash = crypto.createHash('sha256').update(pathKey(companyFile)).digest('hex').slice(0, 12);
  return path.join(root, `${slug}-${hash}`);
}

function readState(workDir) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(workDir, STATE_FILE), 'utf8'));
    return s && s.schema === STATE_SCHEMA ? s : null;
  } catch {
    return null;
  }
}

function writeState(workDir, patch) {
  const next = { ...(readState(workDir) || {}), ...patch, schema: STATE_SCHEMA };
  fs.mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileDurably(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, file);
  return next;
}

/**
 * Write a file and flush it to the disk before it is renamed into place: after a power cut the
 * renamed file is then never an empty or half-written one (the rename can land before the data).
 */
function writeFileDurably(file, data) {
  const fd = fs.openSync(file, 'w');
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
}

function dataDirOf(workDir) {
  return path.join(workDir, 'data');
}

function hasData(workDir) {
  try {
    return fs.readdirSync(dataDirOf(workDir)).includes('PG_VERSION');
  } catch {
    return false;
  }
}

/**
 * What to do with the working copy when `companyFile` is opened (pure):
 *  - 'extract'  no usable working copy: make a fresh one from the company file
 *  - 'reuse'    the working copy matches the company file's last save
 *  - 'recover'  the working copy holds changes that never reached the company file, and the
 *               company file hasn't been saved by anyone else since: keep them (they are saved
 *               to the company file right away)
 *  - 'conflict' the working copy holds unsaved changes AND someone else has saved the company
 *               file since: the two can't be combined; keep the unsaved changes as a separate
 *               copy, then open the company file as it is. Also when the app stopped without
 *               closing and the working copy's transaction log is BEHIND (or has split off from)
 *               the save it was opened from: a power cut lost writes the company file already
 *               has (it is flushed to disk on every save; the working copy is not), so the
 *               working copy must never be saved over it — it is kept apart instead.
 *
 * `workingBehind` (workingCopyBehind with the data folder) is worked out by the caller; when it
 * is not given, it is judged from the two fingerprints alone.
 */
function planOpen({ companyFile, state, manifest, dataExists, workingFingerprint, workingBehind }) {
  if (!dataExists || !state || !state.companyFile || pathKey(state.companyFile) !== pathKey(companyFile)) {
    return 'extract';
  }
  const baseSaveId = state.base && state.base.saveId;
  const sameSave = Boolean(baseSaveId && manifest && manifest.saveId === baseSaveId);
  const unclean = state.closedCleanly === false;
  const behind = workingBehind === undefined ? workingCopyBehind(state.base, workingFingerprint) : Boolean(workingBehind);
  // Everything this working copy holds already went into an "unsaved changes" copy.
  const alreadyKept = Boolean(state.conflictFingerprint && workingFingerprint !== undefined && workingFingerprint === state.conflictFingerprint);
  if (behind && (unclean || state.unsavedSince) && !alreadyKept) return 'conflict';
  if (behind) return 'extract';
  if (state.unsavedSince || crashedWithUnsavedBooks(state, workingFingerprint)) return sameSave ? 'recover' : 'conflict';
  return sameSave ? 'reuse' : 'extract';
}

/** { seq, hash } of a 'log:<seq>:<hash>' fingerprint; null for anything else. */
function parseLogFingerprint(fp) {
  const m = typeof fp === 'string' ? /^log:(\d+):(.+)$/.exec(fp) : null;
  return m ? { seq: Number(m[1]), hash: m[2] } : null;
}

/**
 * True when the working copy's transaction log is BEHIND the save it was opened from (or has
 * split off from it): `base` is state.base, whose `fingerprint` is the log head the company file
 * holds; `workingFingerprint` is logFingerprint(<working copy>/data). With `dataDir`, a working log
 * that is ahead is also checked to still hold the base's record (same hash at that seq). False
 * when it can't be told (no recorded fingerprint, a company file without a log).
 */
function workingCopyBehind(base, workingFingerprint, dataDir) {
  if (workingFingerprint === undefined || !base || !Object.prototype.hasOwnProperty.call(base, 'fingerprint')) return false;
  const baseFp = base.fingerprint ?? null;
  if (baseFp === null || workingFingerprint === baseFp) return false;
  const b = parseLogFingerprint(baseFp);
  if (!b) return false;
  const w = parseLogFingerprint(workingFingerprint);
  // The company file has a log; the working copy has none (or none that can be read): lost.
  if (!w) return true;
  // Lower: records the company file holds are missing. Same seq, other hash: split off.
  if (w.seq <= b.seq) return true;
  if (!dataDir) return false;
  return !logHoldsRecord(dataDir, b.seq, b.hash);
}

/** Does <dataDir>/transactions.bktlg hold the record `seq` with exactly `hash`? (Read in chunks.) */
function logHoldsRecord(dataDir, seq, hash) {
  const file = path.join(dataDir, TRANSACTION_LOG_FILE);
  const needle = `"seq":${seq}`;
  // A character split between two chunks is decoded whole (never a damaged line by accident).
  const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const chunk = Buffer.alloc(1024 * 1024);
    let rest = '';
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      const text = rest + (n > 0 ? decoder.write(chunk.subarray(0, n)) : decoder.end());
      const lines = text.split('\n');
      rest = n > 0 ? lines.pop() : '';
      for (const line of lines) {
        if (!line.includes(needle)) continue;
        try {
          const rec = JSON.parse(line);
          if (rec && rec.seq === seq) return rec.hash === hash;
        } catch {
          /* a damaged line */
        }
      }
      if (n <= 0) return false;
      pos += n;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * The app stopped (crash, power cut) before its first autosave check recorded a change: the
 * working copy never closed, and its transaction log has moved on from the one its last save
 * holds — so it has book changes the company file does not, whatever the state says.
 * `workingFingerprint` is logFingerprint(<working copy>/data); undefined when unknown.
 */
function crashedWithUnsavedBooks(state, workingFingerprint) {
  if (workingFingerprint === undefined || state.closedCleanly !== false) return false;
  // Everything up to here already went into an "unsaved changes" copy (lib/services/companyFileSave.ts
  // records what it saved there): nothing is left to keep apart a second time.
  if (state.conflictFingerprint && workingFingerprint === state.conflictFingerprint) return false;
  const base = state.base;
  if (!base || !Object.prototype.hasOwnProperty.call(base, 'fingerprint')) return false;
  return workingFingerprint !== (base.fingerprint ?? null);
}

/** lib/services/transactionLog.ts TRANSACTION_LOG_FILE. */
const TRANSACTION_LOG_FILE = 'transactions.bktlg';

/**
 * The head of a data folder's running transaction log, exactly as lib/services/backupFingerprint.ts
 * currentFingerprint() words it (the save logic records it with each save); null without a log.
 */
function logFingerprint(dataDir) {
  const file = path.join(dataDir, TRANSACTION_LOG_FILE);
  let fd;
  try {
    const { size } = fs.statSync(file);
    if (size === 0) return null;
    const length = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(length);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const rec = JSON.parse(lines[i]);
        if (rec && typeof rec.seq === 'number' && typeof rec.hash === 'string') return `log:${rec.seq}:${rec.hash}`;
      } catch {
        /* a partial line */
      }
    }
    return `log-size:${size}`;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** "ABC Company (unsaved changes from FRONT-DESK, 2026-10-24 1032).ironbooks" next to the file. */
function conflictCopyPath(companyFile, computer, when = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}${pad(when.getMinutes())}`;
  const safeComputer = String(computer || 'this computer').replace(/[\\/:*?"<>|]/g, '-');
  const base = format.companyFileBaseName(companyFile);
  let candidate = path.join(path.dirname(companyFile), `${base} (unsaved changes from ${safeComputer}, ${stamp})${format.COMPANY_FILE_EXT}`);
  for (let i = 2; fs.existsSync(candidate); i++) {
    candidate = path.join(
      path.dirname(companyFile),
      `${base} (unsaved changes from ${safeComputer}, ${stamp}) ${i}${format.COMPANY_FILE_EXT}`,
    );
  }
  return candidate;
}

/**
 * Write a CLOSED working copy (no app server running on it) — or any closed company database
 * folder (`dataDir`) — out as a single company file at `target`. Used to keep unsaved changes
 * that can't be merged, and to pack a restored portable company file.
 */
async function writeWorkingCopyAs(workDir, target, { companyName, appVersion, fileId, dataDir, protection, allowDamaged, dbSchema } = {}) {
  // Books protected with passwords are only ever written encrypted (with their own key and slots).
  if (!protection && isProtectedData(dataDir || dataDirOf(workDir))) {
    const err = new Error('These books are protected with passwords; they can only be copied by the app after someone signs in.');
    err.code = 'PROTECTED';
    throw err;
  }
  // A separate company file: never with the original's backup history (lib/services/backupHistory.ts
  // BACKUP_HISTORY_FILE), or the copy's backup rotation would delete the original's versions.
  const entries = format
    .snapshotDir(dataDir || dataDirOf(workDir), { lazyPrefixes: [] })
    .filter((e) => e.name !== BACKUP_HISTORY_FILE);
  // Books that would not start are never written out as a company file someone would then try to
  // open (electron/pgDataCheck.js) — except a damaged copy kept on purpose (keepDamagedCopy).
  if (!allowDamaged) {
    const check = pgData.checkSnapshot(entries);
    if (check.ok === false) {
      const err = new Error(`These books are damaged (${check.reason}), so they were not written out as a company file.`);
      err.code = 'DAMAGED';
      err.reason = check.reason;
      throw err;
    }
  }
  const now = new Date().toISOString();
  const saveId = crypto.randomUUID();
  await format.writeCompanyFile(target, {
    manifest: {
      formatVersion: format.COMPANY_FILE_FORMAT_VERSION,
      fileId: fileId || crypto.randomUUID(),
      companyName: companyName || format.companyFileBaseName(target),
      saveId,
      previousSaveId: null,
      savedAt: now,
      appVersion: appVersion || null,
      // The database layout it holds, when the caller knows it (an older Ironbooks then refuses a
      // newer one, and the server knows a file with books from one without — lib/db openDb).
      ...(dbSchema && Number.isFinite(Number(dbSchema.lastMigrationAt)) ? { dbSchema } : {}),
    },
    backupManifest: {
      app: 'bookkeeper-ai',
      formatVersion: format.BACKUP_FORMAT_VERSION,
      kind: 'full',
      companyName: companyName || format.companyFileBaseName(target),
      createdAt: now,
      appVersion: appVersion || undefined,
    },
    entries,
    // A copy of a protected file is protected with what the caller gives: the file's key and key
    // slots, or a key of its own (lib/services/fileProtection.ts unsavedCopyProtection).
    protection: protection || null,
  });
  return { saveId };
}

/**
 * The newest database migration an app ships: the largest `when` in its drizzle journal
 * (<migrations>/meta/_journal.json). Null when it can't be read.
 */
function latestMigrationAt(migrationsDir) {
  try {
    const journal = JSON.parse(fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf8'));
    const whens = (Array.isArray(journal && journal.entries) ? journal.entries : []).map((e) => Number(e && e.when)).filter(Number.isFinite);
    return whens.length ? Math.max(...whens) : null;
  } catch {
    return null;
  }
}

/**
 * The layout stamp of books written out by this app (the newest migration it ships): never lower
 * than the books' own, so an older Ironbooks refuses rather than downgrades them. Null if unknown.
 */
function schemaStampOf(knownSchemaAt) {
  const at = Number(knownSchemaAt);
  return Number.isFinite(at) && at > 0 ? { lastMigrationAt: at } : null;
}

/** The company file's last save was made by a newer Ironbooks (its database layout is newer). */
function savedByNewerVersion(manifest, knownSchemaAt) {
  const at = Number(manifest && manifest.dbSchema && manifest.dbSchema.lastMigrationAt);
  return Number.isFinite(knownSchemaAt) && knownSchemaAt > 0 && Number.isFinite(at) && at > knownSchemaAt;
}

/**
 * Prepare the working copy for opening `companyFile` (the lock is already held). Returns
 * { workDir, dataDir, plan, manifest, conflictCopy?, sealed }. `onConflict` decides a 'conflict':
 * resolve true to keep the unsaved changes as a separate copy and continue, false to stop
 * (then nothing has changed). `knownSchemaAt` (latestMigrationAt of this app's migrations): a
 * company file last saved by a newer version is refused before anything is touched (NEWER_FORMAT).
 *
 * A file protected with passwords (sealed) can't be read here: the shell never has its key. The
 * plan is still worked out here (and the conflict question asked), but the extraction — and an
 * "unsaved changes" copy, which is protected like the file — is left to the app server, which
 * does it when someone signs in (lib/services/fileProtection.ts). `sealed` tells it what to do:
 *   'extract'   make the working copy from the file at sign-in
 *   'conflict'  keep this working copy's unsaved changes as a protected copy, then extract
 *   'key'       the working copy is usable (reuse / recover); sign-in only unlocks the file key
 * null for a file without passwords.
 */
async function prepareWorkingCopy(companyFile, { root, onConflict, appVersion, knownSchemaAt } = {}) {
  const manifest = format.readCompanyManifest(companyFile);
  if (!manifest) throw new format.NotACompanyFileError('the file has no readable company information');
  if (savedByNewerVersion(manifest, knownSchemaAt) || Number(manifest.formatVersion) > format.COMPANY_FILE_FORMAT_VERSION) {
    const err = new Error(
      'This company file was saved by a newer version of Ironbooks. Update Ironbooks (Help > Check for Updates) to open it.',
    );
    err.code = 'NEWER_FORMAT';
    throw err;
  }
  const workDir = workingDirFor(companyFile, root);
  const state = readState(workDir);
  const dataExists = hasData(workDir);
  const workingFingerprint = dataExists ? logFingerprint(dataDirOf(workDir)) : undefined;
  const workingBehind = Boolean(dataExists && state && workingCopyBehind(state.base, workingFingerprint, dataDirOf(workDir)));
  const plan = planOpen({ companyFile, state, manifest, dataExists, workingFingerprint, workingBehind });
  // Why a 'conflict': the working copy is older than the company file (a power cut lost its last
  // writes), not newer work someone else's save got in the way of. The question is worded for it.
  const conflictReason = plan === 'conflict' && workingBehind ? 'behind' : plan === 'conflict' ? 'saved-elsewhere' : null;
  // Unsaved work made through another path to this same file (mapped drive vs UNC): kept apart.
  const others = await keepWorkThroughOtherPaths(companyFile, root, manifest, appVersion, knownSchemaAt);
  const otherPaths = { otherPathCopies: others.copies, otherPathUnsaved: others.protectedLeft };
  if (format.isSealedManifest(manifest)) return { ...(await prepareSealed(companyFile, { workDir, state, manifest, plan, onConflict, conflictReason })), ...otherPaths };
  let conflictCopy = null;
  let keptOnThisComputer = null;
  let damagedCopy = null;
  if (plan === 'conflict') {
    const keep = onConflict ? await onConflict({ state, manifest, workDir, reason: conflictReason }) : true;
    if (!keep) return { workDir, dataDir: dataDirOf(workDir), plan: 'cancelled', manifest };
  }
  // Opening: agents' files staged in an earlier session that never closed (a crash) go now.
  clearAgentFiles(workDir);
  if (plan === 'conflict') {
    if (isProtectedData(dataDirOf(workDir))) {
      // The unsaved changes are of books protected with passwords, and this shell never has their
      // key: they are never written out in plain text next to the company file. They stay on this
      // computer as a company folder of their own (it opens with the same user names and passwords).
      keptOnThisComputer = path.join(workDir, `unsaved changes ${stampOf(new Date())}`);
      fs.renameSync(dataDirOf(workDir), keptOnThisComputer);
    } else {
      conflictCopy = conflictCopyPath(companyFile, require('node:os').hostname());
      try {
        await writeWorkingCopyAs(workDir, conflictCopy, {
          companyName: `${manifest.companyName || format.companyFileBaseName(companyFile)} (unsaved changes)`,
          appVersion,
          dbSchema: schemaStampOf(knownSchemaAt),
        });
      } catch (err) {
        if (!err || err.code !== 'DAMAGED') throw err;
        // The unsaved changes are in books that would not start: no "(unsaved changes)" file that
        // will not open either. The damaged copy is set aside on this computer for support.
        conflictCopy = null;
        damagedCopy = await keepDamagedCopy(workDir, dataDirOf(workDir));
      }
    }
  }
  if (plan === 'extract' || plan === 'conflict') {
    fs.rmSync(dataDirOf(workDir), { recursive: true, force: true });
    await format.extractCompanyFile(companyFile, dataDirOf(workDir));
  }
  const now = new Date().toISOString();
  writeState(workDir, {
    companyFile: path.resolve(companyFile),
    fileId: manifest.fileId || null,
    companyName: manifest.companyName || null,
    // A recovered copy keeps its old base (its changes are still unsaved); a fresh or reused
    // one starts from the company file's current save.
    // `fingerprint`: the transaction-log head the company file holds (null for a new file), so the
    // server knows what is already saved whenever it starts looking (lib/services/companyFileSave.ts).
    base:
      plan === 'recover'
        ? state.base
        : { saveId: manifest.saveId || null, savedAt: manifest.savedAt || null, fingerprint: manifest.fingerprint || null },
    unsavedSince: plan === 'recover' ? state.unsavedSince || now : null,
    // What an earlier session saved into an "unsaved changes" copy says nothing about this one.
    conflictFingerprint: null,
    openedAt: now,
    lastUsedAt: now,
    closedCleanly: false,
  });
  return { workDir, dataDir: dataDirOf(workDir), plan, manifest, conflictCopy, keptOnThisComputer, damagedCopy, sealed: null, ...otherPaths };
}

/**
 * True when two paths reach the very same file on disk — a mapped drive and its UNC path
 * (S:\Books\X.ironbooks and \\SERVER\Books\X.ironbooks), a symbolic or hard link: same volume and
 * file index. A file system that reports no file index falls back to the same size and timestamp.
 */
function sameFileOnDisk(a, b) {
  try {
    const sa = fs.statSync(a, { bigint: true });
    const sb = fs.statSync(b, { bigint: true });
    if (sa.ino && sb.ino) return sa.ino === sb.ino && sa.dev === sb.dev;
    return sa.size === sb.size && sa.mtimeNs === sb.mtimeNs;
  } catch {
    return false;
  }
}

/**
 * Working copies are kept per PATH (an "unsaved changes" copy shares its original's file id, so
 * keying by file id would mix files). The same company file opened through another path — a
 * mapped drive vs its UNC path — therefore has its own working copy. This finds the other working
 * copies of THIS file (same file id, the same file on disk) that hold work the file does not have.
 */
function workThroughOtherPaths(companyFile, root, manifest) {
  const out = [];
  if (!root || !manifest || !manifest.fileId) return out;
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return out;
  }
  const mine = pathKey(workingDirFor(companyFile, root));
  for (const n of names) {
    const dir = path.join(root, n);
    if (pathKey(dir) === mine) continue;
    const st = readState(dir);
    if (!st || !st.companyFile || st.fileId !== manifest.fileId || pathKey(st.companyFile) === pathKey(companyFile)) continue;
    if (!hasData(dir)) continue;
    const unsaved = Boolean(st.unsavedSince) || crashedWithUnsavedBooks(st, logFingerprint(dataDirOf(dir)));
    if (!unsaved || !sameFileOnDisk(st.companyFile, companyFile)) continue;
    out.push({ workDir: dir, companyFile: st.companyFile, unsavedSince: st.unsavedSince || null });
  }
  return out;
}

/**
 * Keep the unsaved work of other paths to this file (workThroughOtherPaths) as separate company
 * files next to it, like any "unsaved changes" copy, so it is never silently left behind. Books
 * protected with passwords are never written out here in plain text (this shell has no key): they
 * are reported instead, and stay where they are. Returns { copies, protectedLeft }.
 */
async function keepWorkThroughOtherPaths(companyFile, root, manifest, appVersion, knownSchemaAt) {
  const copies = [];
  const protectedLeft = [];
  for (const w of workThroughOtherPaths(companyFile, root, manifest)) {
    if (isProtectedData(dataDirOf(w.workDir))) {
      protectedLeft.push(w.companyFile);
      continue;
    }
    try {
      const target = conflictCopyPath(companyFile, require('node:os').hostname());
      await writeWorkingCopyAs(w.workDir, target, {
        companyName: `${manifest.companyName || format.companyFileBaseName(companyFile)} (unsaved changes)`,
        appVersion,
        dbSchema: schemaStampOf(knownSchemaAt),
      });
      // Kept once: that working copy no longer counts as unsaved, and is refreshed from the file
      // the next time it is used (base: null) instead of saving the same work a second time.
      writeState(w.workDir, { unsavedSince: null, closedCleanly: true, base: null, conflictCopy: target });
      copies.push(target);
    } catch {
      /* the work stays where it is; it surfaces when the file is opened through that path again */
    }
  }
  return { copies, protectedLeft };
}

/** lib/services/fileProtection.ts PROTECTED_MARKER: the folder's books are protected with passwords. */
const PROTECTED_MARKER = '.ironbooks-protected';

/** True when a data folder holds books protected with passwords (they are never written out in plain text). */
function isProtectedData(dataDir) {
  try {
    return fs.existsSync(path.join(dataDir, PROTECTED_MARKER));
  } catch {
    return false;
  }
}

/** "2026-10-24 1032" (local time). */
function stampOf(when) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}${pad(when.getMinutes())}`;
}

/** Books that would not start, kept in the working folder for support: "damaged copy <date>". */
const DAMAGED_PREFIX = 'damaged copy ';
/** A damaged copy of PROTECTED books left in plain text (no key was known) is removed after this. */
const DAMAGED_PLAIN_MAX_AGE_MS = 14 * 24 * 3600 * 1000;

function freePath(base, ext = '') {
  let candidate = `${base}${ext}`;
  for (let i = 2; fs.existsSync(candidate); i++) candidate = `${base} ${i}${ext}`;
  return candidate;
}

/**
 * Keep a data folder whose books would not start (electron/pgDataCheck.js) in the working folder
 * instead of deleting it, so support can try to salvage it, and never in plain text when its books
 * are protected and their key is known: with `protection` it is written as an encrypted company
 * file ("damaged copy <date>.ironbooks", the same passwords open it) and the folder is removed.
 * Protected books without a known key are moved aside as they are and recorded in the working
 * state (damagedPlain): sealDamagedCopies encrypts them once someone has signed in, and
 * pruneWorkingCopies removes any left after DAMAGED_PLAIN_MAX_AGE_MS. Returns where it went.
 */
async function keepDamagedCopy(workDir, dataDir, { protection, companyName, appVersion, prefix, what } = {}) {
  const base = path.join(workDir, `${prefix || DAMAGED_PREFIX}${stampOf(new Date())}`);
  const label = companyName ? `${companyName} (${what || 'damaged copy'})` : undefined;
  if (protection) {
    const target = freePath(base, format.COMPANY_FILE_EXT);
    await writeWorkingCopyAs(workDir, target, { dataDir, protection, companyName: label, appVersion, allowDamaged: true });
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // The encrypted copy is written, but the plain-text folder is still there (a file was busy):
      // recorded, so the cleanup removes it in time.
      recordDamagedPlain(workDir, dataDir);
    }
    return target;
  }
  const target = freePath(base);
  const plainProtected = isProtectedData(dataDir);
  await format.renameWithRetry(dataDir, target);
  if (plainProtected) recordDamagedPlain(workDir, target);
  return target;
}

/**
 * Record a plain-text copy of protected books left in `workDir` (keepDamagedCopy): encrypted once
 * the key is known (sealDamagedCopies), removed after DAMAGED_PLAIN_MAX_AGE_MS otherwise.
 */
function recordDamagedPlain(workDir, folder) {
  const st = readState(workDir) || {};
  const list = Array.isArray(st.damagedPlain) ? st.damagedPlain : [];
  if (list.some((i) => i && i.path && pathKey(i.path) === pathKey(folder))) return;
  writeState(workDir, { damagedPlain: [...list, { path: folder, at: new Date().toISOString() }] });
}

/**
 * Encrypt the plain-text damaged copies of protected books kept in `workDir` (keepDamagedCopy)
 * now that their key is known. Returns [{ from, to }] for each one written; a copy that fails
 * stays listed (and is removed by pruneWorkingCopies in time).
 */
async function sealDamagedCopies(workDir, protection, { companyName, appVersion } = {}) {
  const st = readState(workDir);
  const list = st && Array.isArray(st.damagedPlain) ? st.damagedPlain : [];
  if (!list.length || !protection) return [];
  const label = companyName ? `${companyName} (damaged copy)` : undefined;
  const done = [];
  const left = [];
  for (const item of list) {
    try {
      if (!item || !item.path || !fs.existsSync(item.path)) continue;
      const target = freePath(item.path, format.COMPANY_FILE_EXT);
      await writeWorkingCopyAs(workDir, target, { dataDir: item.path, protection, companyName: label, appVersion, allowDamaged: true });
      fs.rmSync(item.path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      done.push({ from: item.path, to: target });
    } catch {
      left.push(item);
    }
  }
  writeState(workDir, { damagedPlain: left.length ? left : null });
  return done;
}

/** Remove plain-text damaged copies of protected books older than DAMAGED_PLAIN_MAX_AGE_MS (best effort). */
function pruneDamagedPlain(workDir, now = Date.now()) {
  const st = readState(workDir);
  const list = st && Array.isArray(st.damagedPlain) ? st.damagedPlain : [];
  if (!list.length) return;
  const left = [];
  for (const item of list) {
    if (!item || !item.path) continue;
    const at = Date.parse(item.at || '') || 0;
    if (now - at >= DAMAGED_PLAIN_MAX_AGE_MS) {
      try {
        fs.rmSync(item.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        continue;
      } catch {
        /* busy: next time */
      }
    }
    if (fs.existsSync(item.path)) left.push(item);
  }
  writeState(workDir, { damagedPlain: left.length ? left : null });
}

/**
 * prepareWorkingCopy for a sealed (password-protected) company file. Nothing is extracted and no
 * copy is written here (both need the file key). The state keeps its old base until the server
 * has extracted the file at sign-in, so a crash before anyone signs in still finds the same plan
 * (never reuses an old working copy as if it were the file's current save).
 */
async function prepareSealed(companyFile, { workDir, state, manifest, plan, onConflict, conflictReason }) {
  if (plan === 'conflict') {
    const keep = onConflict ? await onConflict({ state, manifest, workDir, reason: conflictReason }) : true;
    if (!keep) return { workDir, dataDir: dataDirOf(workDir), plan: 'cancelled', manifest, sealed: null };
  }
  // Opening: agents' files staged in an earlier session that never closed (a crash) go now.
  clearAgentFiles(workDir);
  if (plan === 'extract') {
    // An old working copy of another save (nothing unsaved in it): never needed again, and its
    // books are in plain text on this computer — remove it now.
    fs.rmSync(dataDirOf(workDir), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  const now = new Date().toISOString();
  writeState(workDir, {
    companyFile: path.resolve(companyFile),
    fileId: manifest.fileId || null,
    companyName: manifest.companyName || null,
    // reuse / recover: what this computer last saved (it matches the file); extract / conflict:
    // the old base, until the server has made the new working copy from the file.
    base: (state && state.base) || null,
    unsavedSince: plan === 'recover' ? (state && state.unsavedSince) || now : (state && state.unsavedSince) || null,
    openedAt: now,
    lastUsedAt: now,
    closedCleanly: false,
    protectedFile: true,
  });
  return {
    workDir,
    dataDir: dataDirOf(workDir),
    plan,
    manifest,
    conflictCopy: null,
    sealed: plan === 'extract' ? 'extract' : plan === 'conflict' ? 'conflict' : 'key',
  };
}

/**
 * After a clean close of a protected company file: remove the working copy's books (the plain
 * text copy on this computer) — only when the state says the last save holds everything and the
 * file closed cleanly. Side files (protected safety copies, condense archives) and state.json
 * stay. Returns true when the books were removed.
 */
function discardProtectedWorkingData(workDir, companyFile) {
  const st = readState(workDir);
  if (!st || st.unsavedSince || st.closedCleanly !== true) return false;
  const m = format.readCompanyManifest(companyFile);
  if (!format.isSealedManifest(m)) return false;
  // The working copy must hold exactly the company file's last save.
  if (!st.base || !m || st.base.saveId !== m.saveId) return false;
  try {
    fs.rmSync(dataDirOf(workDir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    writeState(workDir, { dataRemovedAt: new Date().toISOString() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the files agents staged in a working copy (lib/agent/files.ts keeps them in
 * <workDir>/agent-files): bank statements and report PDFs, in plain text even for a company file
 * protected with passwords. They never outlive the session that staged them: removed when the
 * company file closes (electron/main.js clearStagedAgentFiles: once it is saved and released, and
 * again on quit) and when it opens (prepareWorkingCopy: what a crash left). A link or file in that
 * place is removed itself, never followed. Best effort, never throws: true when nothing is left there.
 */
function clearAgentFiles(workDir) {
  if (typeof workDir !== 'string' || !workDir) return true;
  const dir = path.join(workDir, AGENT_FILES_DIR);
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return true;
  }
  try {
    if (st.isDirectory()) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    else fs.unlinkSync(dir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where lib/agent/files.ts keeps staged files while no company file's working copy is open (a
 * company folder or a practice copy is): this computer's app data folder for Ironbooks, worked out
 * with the very words of files.ts appDataRoot (test/agentShell.test.ts compares the two).
 */
function appDataAgentFilesRoot({ platform = process.platform, env = process.env, home } = {}) {
  const h = home || require('node:os').homedir();
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(h, 'AppData', 'Local'), 'Ironbooks', AGENT_FILES_DIR);
  if (platform === 'darwin') return path.join(h, 'Library', 'Application Support', 'Ironbooks', AGENT_FILES_DIR);
  return path.join(env.XDG_STATE_HOME || path.join(h, '.local', 'state'), 'ironbooks', AGENT_FILES_DIR);
}

/**
 * Remove the files agents staged in this computer's app data folder (appDataAgentFilesRoot):
 * statements and report PDFs kept there while a company folder was open, which no working copy
 * takes away with it. Like those of a working copy they never outlive their session: removed when
 * the app quits and when its server starts (electron/main.js). Only a real folder that carries
 * files.ts's marker (MARKER) is removed: one that merely has the name may be anyone's, and a link
 * there is never followed or removed. Best effort, never throws: true when nothing of ours is left.
 */
function clearAppDataAgentFiles(opts = {}) {
  let dir;
  try {
    dir = appDataAgentFilesRoot(opts);
  } catch {
    return false;
  }
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return true;
  }
  if (!st.isDirectory()) return false;
  try {
    if (!fs.lstatSync(path.join(dir, AGENT_FILES_MARKER)).isFile()) return false;
  } catch {
    return false;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

/** The newest change to anything under `dir` (links not followed, a bounded look), or null when unknown. */
function newestChangeIn(dir) {
  let newest = 0;
  let seen = 0;
  const walk = (d, depth) => {
    let names;
    try {
      names = fs.readdirSync(d);
    } catch {
      return false;
    }
    for (const n of names) {
      if (++seen > 20_000) return false;
      let st;
      try {
        st = fs.lstatSync(path.join(d, n));
      } catch {
        return false;
      }
      newest = Math.max(newest, st.mtimeMs || 0);
      if (st.isDirectory() && (depth <= 0 || !walk(path.join(d, n), depth - 1))) return false;
    }
    return true;
  };
  try {
    newest = fs.lstatSync(dir).mtimeMs || 0;
  } catch {
    return null;
  }
  return walk(dir, 4) ? newest : null;
}

/**
 * The staged files left in a working copy that is not open (a crash, a file never opened again):
 * removed once nothing in them changed for STAGED_FILE_HOURS, since no agent can read them after
 * that anyway (lib/agent/files.ts readStagedFile). Something else in that place goes at once.
 */
function pruneStaleAgentFiles(workDir, now = Date.now()) {
  const dir = path.join(workDir, AGENT_FILES_DIR);
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return clearAgentFiles(workDir);
  const newest = newestChangeIn(dir);
  if (newest === null || now - newest < AGENT_FILES_MAX_AGE_MS) return false;
  return clearAgentFiles(workDir);
}

/**
 * What a working copy folder holds that is only a cache: the database copy, its state and
 * leftovers of writing them, and agents' staged files. Anything else in the folder was put there
 * by the app server next to the database folder — condense archive copies (the only way back after
 * Condense Data), safety copies made before a restore, scheduled report exports — and is never
 * deleted with the cache.
 */
function isCacheEntry(name) {
  return (
    name === 'data' ||
    name === STATE_FILE ||
    name === AGENT_FILES_DIR ||
    (name.startsWith(`${STATE_FILE}.`) && name.endsWith('.tmp')) ||
    /^data\.(restore-tmp|pre-restore|refused-restore|unseal|period-copy|recover)-\d+$/.test(name)
  );
}

/** Remove the cache of working copies not used for a long time, except `keep` (best effort). */
function pruneWorkingCopies(root, keep = [], now = Date.now()) {
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const keepKeys = new Set(keep.map((d) => pathKey(d)));
  const removed = [];
  for (const n of names) {
    const dir = path.join(root, n);
    const st = readState(dir);
    // Plain-text damaged copies of protected books never outstay their welcome (keepDamagedCopy),
    // in the working folder of the file being opened too.
    if (st && Array.isArray(st.damagedPlain) && st.damagedPlain.length) pruneDamagedPlain(dir, now);
    if (keepKeys.has(pathKey(dir))) continue;
    // Agents' staged files left in a working copy not open now go after a day, whatever its age.
    if (st) pruneStaleAgentFiles(dir, now);
    // Never throw away unsaved work, whatever its age.
    if (!st || st.unsavedSince) continue;
    // A protected file's plain-text books the app server could not remove right after a clean
    // close (a file was busy for a moment): remove them now (lib/services/companyFileSave.ts).
    if (st.dataRemovePending === true && st.closedCleanly === true) {
      try {
        fs.rmSync(dataDirOf(dir), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        writeState(dir, { dataRemovePending: null, dataRemovedAt: new Date(now).toISOString() });
      } catch {
        /* still busy: next time */
      }
    }
    const last = Date.parse(st.lastUsedAt || st.openedAt || '') || 0;
    if (now - last < WORKING_COPY_MAX_AGE_MS) continue;
    try {
      let entries = fs.readdirSync(dir);
      if (entries.every(isCacheEntry)) {
        fs.rmSync(dir, { recursive: true, force: true });
      } else {
        // Keep the side files; drop the cache (the state last, so a failure leaves it prunable).
        entries = entries.filter(isCacheEntry).sort((a, b) => (a === STATE_FILE ? 1 : b === STATE_FILE ? -1 : 0));
        for (const n of entries) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
      }
      removed.push(dir);
    } catch {
      /* in use / locked: next time */
    }
  }
  return removed;
}

module.exports = {
  STATE_FILE,
  STATE_SCHEMA,
  AGENT_FILES_DIR,
  clearAgentFiles,
  appDataAgentFilesRoot,
  clearAppDataAgentFiles,
  pruneStaleAgentFiles,
  isCacheEntry,
  workingRoot,
  sandboxRoot,
  moveLegacySandboxes,
  workingDirFor,
  readState,
  writeState,
  dataDirOf,
  hasData,
  planOpen,
  workingCopyBehind,
  conflictCopyPath,
  writeWorkingCopyAs,
  keepDamagedCopy,
  recordDamagedPlain,
  sealDamagedCopies,
  DAMAGED_PREFIX,
  DAMAGED_PLAIN_MAX_AGE_MS,
  prepareWorkingCopy,
  discardProtectedWorkingData,
  pruneWorkingCopies,
  workThroughOtherPaths,
  sameFileOnDisk,
  latestMigrationAt,
  savedByNewerVersion,
  logFingerprint,
  isProtectedData,
  PROTECTED_MARKER,
};
