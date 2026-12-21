/**
 * Windows log-off, restart and shutdown (electron/sessionEnd.js, wired in electron/main.js): the
 * session end is held up only while the open company file still has to be saved and released, the
 * shell then quits the usual way, and when Windows ends the session anyway the lock is left saying
 * that changes may still be on this computer (never re-created once released, never someone else's).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { holdSessionEnd, leaveLockAtSessionEnd } = require('../electron/sessionEnd.js');
const companyLock = require('../electron/companyLock.js');
const main = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'main.js'), 'utf8').replace(/\r\n/g, '\n');

let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-gf-B230-'));
});
afterAll(() => {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function companyFile(name: string) {
  const file = path.join(root, `${name}.ironbooks`);
  fs.writeFileSync(file, 'x');
  return file;
}

function ownerOf(file: string) {
  return JSON.parse(fs.readFileSync(path.join(companyLock.lockDirFor(file), 'owner.json'), 'utf8'));
}

/** The part of main.js from `start` to the next line that starts with `end`. */
function section(start: string, end = '\n}') {
  const at = main.indexOf(start);
  expect(at, start).toBeGreaterThan(0);
  return main.slice(at, main.indexOf(end, at + start.length));
}

describe('holding up a Windows session end', () => {
  it('holds it only while a company file of ours still has to be saved and released', () => {
    expect(holdSessionEnd({ companyFileOpen: true })).toBe(true);
    // Being opened or closed right now: the quit waits for that, then saves.
    expect(holdSessionEnd({ opening: true })).toBe(true);
    expect(holdSessionEnd({ closing: true })).toBe(true);
    // Saved and released already: Windows goes on.
    expect(holdSessionEnd({ companyFileOpen: true, quitDone: true })).toBe(false);
    expect(holdSessionEnd({ closing: true, quitDone: true })).toBe(false);
    // Another computer took the file over: nothing of ours to save into it or release.
    expect(holdSessionEnd({ companyFileOpen: true, lockLost: true })).toBe(false);
    // No company file (No Company Open, a company folder, a connection to another computer's file).
    expect(holdSessionEnd({})).toBe(false);
    expect(holdSessionEnd(undefined)).toBe(false);
  });
});

describe('the lock when Windows ends the session anyway', () => {
  it('marks a lock that is still ours as holding unsaved changes, and keeps it', () => {
    const file = companyFile('Marked');
    const res = companyLock.acquire(file, { appUser: 'Ann' });
    expect(res.ok).toBe(true);
    const now = new Date('2026-12-20T17:05:00.000Z');
    expect(leaveLockAtSessionEnd(companyLock, { path: file, lock: res.lock }, now)).toBe('marked');
    const owner = ownerOf(file);
    expect(owner.token).toBe(res.lock.token);
    expect(owner.unsavedSince).toBe(now.toISOString());
    expect(owner.appUser).toBe('Ann');
    // Whoever opens the file next reads the mark (main.js confirmTakeOver warns from it).
    expect(companyLock.readHolder(file)?.owner?.unsavedSince).toBe(now.toISOString());
  });

  it('keeps the earliest unsaved time the last heartbeat recorded', () => {
    const file = companyFile('Earlier');
    const { lock } = companyLock.acquire(file);
    companyLock.heartbeat(lock, { unsavedSince: '2026-12-20T16:58:00.000Z' });
    expect(leaveLockAtSessionEnd(companyLock, { lock }, new Date('2026-12-20T17:05:00.000Z'))).toBe('marked');
    expect(ownerOf(file).unsavedSince).toBe('2026-12-20T16:58:00.000Z');
  });

  it('never re-creates a lock the finished save released', () => {
    const file = companyFile('Released');
    const { lock } = companyLock.acquire(file);
    companyLock.release(lock);
    expect(leaveLockAtSessionEnd(companyLock, { lock })).toBe('not-held');
    expect(fs.existsSync(companyLock.lockDirFor(file))).toBe(false);
    expect(companyLock.readHolder(file)).toBeNull();
  });

  it("leaves another computer's lock alone", () => {
    const file = companyFile('TakenOver');
    const { lock } = companyLock.acquire(file);
    const ownerPath = path.join(lock.dir, 'owner.json');
    const theirs = { ...ownerOf(file), token: 'their-token', computer: 'BACK-OFFICE', unsavedSince: null };
    fs.writeFileSync(ownerPath, JSON.stringify(theirs));
    expect(leaveLockAtSessionEnd(companyLock, { lock })).toBe('not-held');
    expect(ownerOf(file)).toEqual(theirs);
  });

  it('does nothing without a company file of ours', () => {
    expect(leaveLockAtSessionEnd(companyLock, null)).toBe('none');
    expect(leaveLockAtSessionEnd(companyLock, { lock: { dir: 'x', token: 't' }, lost: { owner: null } })).toBe('none');
    // A lock module that throws (a share gone mid-call): reported, never thrown at the shell.
    const broken = {
      checkHeld: () => {
        throw new Error('EIO');
      },
    };
    expect(leaveLockAtSessionEnd(broken, { lock: { dir: 'x', token: 't' } })).toBe('failed');
  });
});

describe('the shell wiring (electron/main.js)', () => {
  it('listens to both Windows session events on the main window', () => {
    expect(main).toContain("const sessionEnd = require('./sessionEnd');");
    const query = section("win.on('query-session-end'", '\n  });');
    expect(query).toContain('sessionEnd.holdSessionEnd({');
    expect(query).toContain('quitDone: quittingAfterBackup');
    expect(query).toContain('opening: openingCompany');
    expect(query).toContain('closing: closingInProgress');
    expect(query).toContain('lockLost: Boolean(openFile && openFile.lost)');
    expect(query).toMatch(/if \(!hold\) return;\n\s+e\.preventDefault\(\);\n\s+beginSessionEndQuit\(\);/);
    const end = section("win.on('session-end'", '\n  });');
    expect(end).toContain('sessionEnding = true;');
    expect(end).toContain('stopLockMaintenance();');
    expect(end).toContain('sessionEnd.leaveLockAtSessionEnd(companyLock, openFile)');
  });

  it('quits for a session end without a restart, an update install or the versioned backup first', () => {
    const begin = section('function beginSessionEndQuit()');
    for (const line of ['sessionEnding = true;', 'relaunchAfterQuit = false;', 'installAfterClose = false;', 'autoUpdater.autoInstallOnAppQuit = false;', 'app.quit();']) {
      expect(begin, line).toContain(line);
    }
    const quit = section("app.on('before-quit', (event) => {", '\n});');
    expect(quit).toContain('(sessionEnding ? Promise.resolve() : runAutoBackup())');
    expect(quit.indexOf('(sessionEnding ? Promise.resolve() : runAutoBackup())')).toBeLessThan(quit.indexOf('closeOpenCompanyFile()'));
  });

  it('closes anyway when the save fails during a session end, instead of asking', () => {
    const close = section('async function closeOpenCompanyFile()');
    const quiet = close.indexOf('if (agentServiceHidden || sessionEnding) {');
    expect(quiet).toBeGreaterThan(0);
    expect(quiet).toBeLessThan(close.indexOf('dialog.showMessageBox('));
    expect(close.slice(quiet, quiet + 600)).toContain("companyLock.heartbeat(openFile.lock, { unsavedSince: new Date().toISOString() });");
  });
});
