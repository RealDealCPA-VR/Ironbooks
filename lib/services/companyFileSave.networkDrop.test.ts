/**
 * The shared folder drops off the network for a while (FIELD-TEST.md section 5: "unplug PC A's
 * network cable for 30 seconds while entering a transaction, then reconnect"), here as the folder
 * on the "file server" vanishing and coming back. While it is gone the save waits: nothing is
 * written anywhere, the changes stay recorded as unsaved on this computer (so a crash meanwhile is
 * recovered), and the status says so. Once it is back, the next autosave saves into the same company
 * file: the save chain is unbroken, no "unsaved changes" copy is made, and the status is Saved again.
 *
 * Only the folder vanishing is simulated; a real network drop may give other errors, and the
 * two-PC run itself is still for a person (FIELD-TEST.md).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';

const require = createRequire(import.meta.url);
const format = require('../../electron/companyFileFormat.js');
const lockMod = require('../../electron/companyLock.js');
const sessionMod = require('../../electron/companySession.js');

const ROOT = path.join(process.cwd(), '.bookkeeper-data', 'test-gf-B102-netdrop');
fs.rmSync(ROOT, { recursive: true, force: true });
const SERVER = path.join(ROOT, 'FileServer');
const SHARE = path.join(SERVER, 'Accounting');
/** Where the share's folder is moved while the network is "down". */
const AWAY = path.join(ROOT, 'unreachable');
const FILE = path.join(SHARE, 'Acme Plumbing.ironbooks');
const WORKING = path.join(ROOT, 'Working');
fs.mkdirSync(SHARE, { recursive: true });

const seedDir = path.join(ROOT, 'seed');
fs.mkdirSync(seedDir, { recursive: true });
fs.writeFileSync(path.join(seedDir, 'bookkeeper-company.json'), JSON.stringify({ schema: 'bookkeeper-company/v1', name: 'Acme Plumbing' }));

let workDir = '';
let lock: { token: string; dir: string; companyFile: string } | null = null;

import { getDb, closeDb } from '@/lib/db';
import { sql } from 'drizzle-orm';
import { autosaveTick, getCompanyFileSaveStatus, resetCompanyFileSaveState, saveCompanyFile, SAVE_AFTER_QUIET_MS } from './companyFileSave';

function appendLogRecord(dataDir: string, seq: number) {
  fs.appendFileSync(path.join(dataDir, 'transactions.bktlg'), JSON.stringify({ seq, hash: `h${seq}` }) + '\n');
}

/** Moving a folder on Windows can fail for a moment while something still has a file in it open. */
function moveFolder(from: string, to: string) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (i >= 20) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

beforeAll(async () => {
  await format.writeCompanyFile(FILE, {
    manifest: { formatVersion: 1, fileId: 'fid-drop', companyName: 'Acme Plumbing', saveId: 'genesis', savedAt: new Date().toISOString() },
    entries: format.snapshotDir(seedDir),
  });
  const res = lockMod.acquire(FILE, { appUser: 'Mary' });
  lock = res.lock;
  const prep = await sessionMod.prepareWorkingCopy(FILE, { root: WORKING });
  workDir = prep.workDir;
  process.env.BKA_DATA_DIR = prep.dataDir;
  process.env.BKA_COMPANY_FILE = FILE;
  process.env.BKA_COMPANY_STATE = path.join(workDir, 'state.json');
  process.env.BKA_COMPANY_LOCK = lock!.dir;
  process.env.BKA_COMPANY_LOCK_TOKEN = lock!.token;
  resetCompanyFileSaveState();
  const db = await getDb();
  await db.execute(sql`create table if not exists save_probe (id int primary key, note text)`);
}, 120_000);

afterAll(async () => {
  await closeDb().catch(() => undefined);
  resetCompanyFileSaveState();
  for (const k of ['BKA_COMPANY_FILE', 'BKA_COMPANY_STATE', 'BKA_COMPANY_LOCK', 'BKA_COMPANY_LOCK_TOKEN']) delete process.env[k];
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best effort on Windows */
  }
});

async function rowsIn(file: string): Promise<number[]> {
  const out = path.join(ROOT, `open-${Date.now()}`);
  await format.extractCompanyFile(file, out);
  const pg = new PGlite(out);
  try {
    return (await pg.query<{ id: number }>('select id from save_probe order by id')).rows.map((r) => r.id);
  } finally {
    await pg.close();
  }
}

describe('the shared folder drops off the network while the company file is open', () => {
  it('waits while it is gone, keeps the changes as unsaved here, and saves into the same file once it is back', async () => {
    const db = await getDb();
    await db.execute(sql`insert into save_probe values (1, 'before the drop')`);
    const first = await saveCompanyFile({ force: true });
    expect(first).toMatchObject({ saved: true, outcome: 'saved', path: FILE });
    const before = format.readCompanyManifest(FILE);

    // The network goes: the folder on the file server is no longer there.
    moveFolder(SHARE, AWAY);
    expect(fs.existsSync(FILE)).toBe(false);

    // A transaction is entered meanwhile.
    await db.execute(sql`insert into save_probe values (2, 'entered while the network was down')`);
    appendLogRecord(process.env.BKA_DATA_DIR!, 1);
    const t0 = Date.now();
    expect(await autosaveTick(t0)).toBe('waiting');
    // Well past the quiet time (and past the hold-back after the previous save's real duration).
    const due = t0 + SAVE_AFTER_QUIET_MS + 10 * 60_000;
    expect(await autosaveTick(due)).toBe('failed');

    // Nothing was written anywhere: no company file, no "unsaved changes" copy, no folder made up.
    expect(fs.existsSync(SHARE)).toBe(false);
    expect(fs.readdirSync(SERVER)).toEqual([]);
    // The title bar says the file is not saved and why (not "Saving soon" for as long as it lasts),
    // and that the changes are kept on this computer.
    const down = getCompanyFileSaveStatus();
    expect(down.status).toBe('error');
    expect(down.error).toMatch(/can't reach .*Accounting\. Check the network connection to the file server/);
    expect(down.error).toMatch(/kept on this computer/);
    // The working copy records them as unsaved, so a crash now is recovered on the next open.
    expect(sessionMod.readState(workDir).unsavedSince).toBeTruthy();
    // The heartbeat cannot reach the lock either, and does not give the file up for it.
    expect(lockMod.heartbeat(lock).lost).toBe(false);

    // The network comes back.
    moveFolder(AWAY, SHARE);
    expect(lockMod.heartbeat(lock)).toMatchObject({ lost: false, owner: { token: lock!.token } });

    // After an error the autosave tries again at its slower pace, then saves into the same file.
    const back = due + 10 * 60_000;
    expect(await autosaveTick(back)).toBe('saved');
    const after = format.readCompanyManifest(FILE);
    expect(after.fileId).toBe('fid-drop');
    expect(after.previousSaveId).toBe(before.saveId);
    expect(await rowsIn(FILE)).toEqual([1, 2]);
    expect(fs.readdirSync(SHARE).filter((n) => /unsaved changes/.test(n))).toEqual([]);
    expect(getCompanyFileSaveStatus()).toMatchObject({ status: 'saved', path: FILE });
    expect(sessionMod.readState(workDir)).toMatchObject({ base: { saveId: after.saveId }, unsavedSince: null });
  }, 120_000);

  it('a lock record that cannot be read when a save starts: the title bar says why, and after three tries what to do', async () => {
    const ownerFile = path.join(lock!.dir, 'owner.json');
    const original = fs.readFileSync(ownerFile, 'utf8');
    const db = await getDb();
    await db.execute(sql`insert into save_probe values (3, 'third')`);
    fs.rmSync(ownerFile);
    try {
      await expect(saveCompanyFile({ force: true })).rejects.toMatchObject({ code: 'LOCK_UNCONFIRMED' });
      expect(getCompanyFileSaveStatus().status).toBe('error');
      expect(getCompanyFileSaveStatus().error).toMatch(/could not confirm just now/);
      await expect(saveCompanyFile({ force: true })).rejects.toMatchObject({ code: 'LOCK_UNCONFIRMED' });
      await expect(saveCompanyFile({ force: true })).rejects.toMatchObject({ code: 'LOCK_UNCONFIRMED' });
      expect(getCompanyFileSaveStatus().error).toMatch(/still cannot read the company file's lock record/);
    } finally {
      fs.writeFileSync(ownerFile, original);
    }
    expect(await saveCompanyFile({ force: true })).toMatchObject({ saved: true, outcome: 'saved' });
    expect(getCompanyFileSaveStatus()).toMatchObject({ status: 'saved', error: null });
    expect(await rowsIn(FILE)).toEqual([1, 2, 3]);
  }, 120_000);

  it('with nothing changed, nothing is recorded as unsaved; a file taken over stays taken over', async () => {
    expect(await saveCompanyFile({ force: true })).toMatchObject({ saved: true, outcome: 'saved' });
    // Save Now (or the close) while the folder is gone, with nothing changed since the last save.
    moveFolder(SHARE, AWAY);
    try {
      await expect(saveCompanyFile({ force: true })).rejects.toMatchObject({ code: 'LOCK_UNCONFIRMED' });
      expect(getCompanyFileSaveStatus()).toMatchObject({ status: 'error', unsavedSince: null });
      // So the next open here does not keep an untouched working copy apart as an "unsaved changes" copy.
      expect(sessionMod.readState(workDir).unsavedSince).toBeNull();
    } finally {
      moveFolder(AWAY, SHARE);
    }
    expect(await saveCompanyFile({ force: true })).toMatchObject({ saved: true, outcome: 'saved' });

    // Another computer took the file over; then its lock record cannot be read: still taken over.
    const ownerFile = path.join(lock!.dir, 'owner.json');
    const original = fs.readFileSync(ownerFile, 'utf8');
    fs.writeFileSync(ownerFile, JSON.stringify({ token: 'other', computer: 'BACK-OFFICE', appUser: 'Bob' }));
    try {
      await expect(saveCompanyFile({ force: true })).rejects.toMatchObject({ code: 'LOCK_LOST' });
      fs.rmSync(ownerFile);
      await expect(saveCompanyFile({ force: true })).rejects.toMatchObject({ code: 'LOCK_UNCONFIRMED' });
      expect(getCompanyFileSaveStatus()).toMatchObject({ status: 'lost', error: expect.stringMatching(/Bob on BACK-OFFICE/) });
    } finally {
      fs.writeFileSync(ownerFile, original);
      resetCompanyFileSaveState();
    }
  }, 120_000);
});
