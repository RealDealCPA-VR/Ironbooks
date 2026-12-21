/**
 * Gap audit F10-09 (batch B241, a follow-up of B108): a Windows sign-out, restart or shutdown that
 * comes while the shell is busy. B230 added the handlers (electron/sessionEnd.js, see
 * test/sessionEnd.gf-B230.test.ts); these tests run the real code of electron/main.js that they lead
 * to, taken from its source and run against stand-ins for what it calls, so they show what happens
 * rather than what the text says:
 *
 *  - Windows signs out while one company file is being switched for another in the window
 *    (closeThenOpenInWindow): the first file is saved and released, and the app then quits instead
 *    of opening the next file (which Windows would wait for and which would have to be saved and
 *    released again). What was asked for is written for the next start.
 *  - Windows signs out while a quit is saving the file, and meanwhile a restart or an update install
 *    is asked for (someone starts Ironbooks again, Restart & install now): neither happens.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sessionEnd = require('../electron/sessionEnd.js');
const main = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'main.js'), 'utf8').replace(/\r\n/g, '\n');

/** A top-level function of main.js, from its first line to its closing brace. */
function fnSource(start: string) {
  const at = main.indexOf(start);
  expect(at, start).toBeGreaterThan(0);
  return main.slice(at, main.indexOf('\n}\n', at) + 2);
}

/**
 * The handler that `marker` starts with (e.g. "win.on('session-end', () => {"), from its parameters
 * to the brace that ends it (`end` without its last two characters).
 */
function handlerSource(marker: string, end: string) {
  const at = main.indexOf(marker);
  expect(at, marker).toBeGreaterThan(0);
  expect(main.indexOf(marker, at + 1), `${marker} is found once`).toBe(-1);
  const from = at + marker.indexOf('(', marker.indexOf(', '));
  return main.slice(from, main.indexOf(end, from) + end.length - 2);
}

type Deferred = { promise: Promise<unknown>; resolve: (v?: unknown) => void };
function deferred(): Deferred {
  let resolve!: (v?: unknown) => void;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

/**
 * The shell's state and the real code of closeThenOpenInWindow, endOpening, deferCloseUntilOpened,
 * beginSessionEndQuit, before-quit and the window's two session handlers, run in one context whose
 * other names are stand-ins that record what they are asked to do. app.quit() runs before-quit at
 * once, as Electron does, and the app ends when that does not hold the quit.
 */
function shell() {
  const log: string[] = [];
  const ctx: Record<string, any> = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    sessionEnd,
    // State, as at start-up with a company file open.
    gotSingleInstanceLock: true,
    openingCompany: false,
    closeAfterOpening: false,
    closeAfterOpeningTimer: null,
    OPENING_CLOSE_WAIT_MS: 60_000,
    closingInProgress: false,
    quittingAfterBackup: false,
    sessionEnding: false,
    relaunchAfterQuit: false,
    installAfterClose: false,
    configAfterClose: null,
    remoteHostOrigin: null,
    hostingState: null,
    serverProcess: null,
    scratchChildren: new Set(),
    openFile: { path: 'C:/Books/Acme.ironbooks', lock: { dir: 'x', token: 't' } },
    exited: false,
    // Stand-ins.
    autoUpdater: { autoInstallOnAppQuit: true, quitAndInstall: () => log.push('install update') },
    companyFile: { locationName: () => 'Acme' },
    companyLock: { checkHeld: () => ({ held: false }), heartbeat: () => ({}) },
    loadConfig: () => ({}),
    currentCompanyLocation: () => 'C:/Books/Acme.ironbooks',
    stopBackgroundJobs: () => log.push('stop background jobs'),
    resumeBackgroundJobs: () => log.push('resume background jobs'),
    stopLockMaintenance: () => log.push('stop lock maintenance'),
    runAutoBackup: () => {
      log.push('versioned backup');
      return ctx.backupDone ? ctx.backupDone.promise : Promise.resolve();
    },
    closeOpenCompanyFile: () => {
      log.push('save and release');
      return ctx.saveDone ? ctx.saveDone.promise.then(() => true) : Promise.resolve(true);
    },
    clearStagedAgentFiles: () => log.push('clear staged agent files'),
    saveConfig: (patch: unknown) => log.push(`save config ${JSON.stringify(patch)}`),
    showBusyScreen: async () => log.push('show Closing…'),
    releaseClosedCompany: async () => log.push('release closed company'),
    openInWindow: async (next: unknown) => log.push(`open in window ${JSON.stringify(next)}`),
    relaunchArgs: () => [],
    hosting: { stopHosting: async () => {} },
    app: {
      quit() {
        if (ctx.exited) return;
        log.push('app.quit');
        let held = false;
        ctx.beforeQuit({ preventDefault: () => (held = true) });
        if (!held) {
          ctx.exited = true;
          log.push('exit');
        }
      },
      relaunch: () => log.push('relaunch'),
    },
  };
  vm.createContext(ctx);
  vm.runInContext(
    [
      fnSource('async function closeThenOpenInWindow(nextConfig) {'),
      fnSource('function endOpening() {'),
      fnSource('function deferCloseUntilOpened() {'),
      fnSource('function beginSessionEndQuit() {'),
      // (The quit's own handler; another before-quit handler only stops the background jobs.)
      `beforeQuit = ${handlerSource("app.on('before-quit', (event) => {", '\n});')};`,
      `onQuerySessionEnd = ${handlerSource("win.on('query-session-end', (e) => {", '\n  });')};`,
      `onSessionEnd = ${handlerSource("win.on('session-end', () => {", '\n  });')};`,
    ].join('\n'),
    ctx,
  );
  /** Windows asks whether the session may end; true when the window held it up. */
  const windowsAsks = () => {
    let held = false;
    ctx.onQuerySessionEnd({ preventDefault: () => (held = true) });
    return held;
  };
  return { ctx, log, windowsAsks };
}

describe('Windows signs out while a company file is being switched in the window', () => {
  it('saves and releases the first file, then quits instead of opening the next one', async () => {
    const { ctx, log, windowsAsks } = shell();
    ctx.backupDone = deferred();
    const next = { companyFile: 'C:/Books/Beta.ironbooks' };
    const switching = ctx.closeThenOpenInWindow(next);
    // Windows asks during the versioned backup: held up, and the quit waits for the switch.
    expect(windowsAsks()).toBe(true);
    expect(ctx.sessionEnding).toBe(true);
    expect(ctx.exited).toBe(false);
    ctx.backupDone.resolve();
    await switching;
    await settle();
    expect(log.filter((l) => l === 'save and release')).toHaveLength(1);
    expect(log).toContain(`save config ${JSON.stringify(next)}`);
    expect(log.some((l) => l.startsWith('open in window'))).toBe(false);
    expect(log).not.toContain('release closed company');
    expect(log).not.toContain('show Closing…');
    expect(log).not.toContain('relaunch');
    expect(ctx.autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(ctx.exited).toBe(true);
    // Nothing left waiting: the quit that waited for the switch is not run again later.
    expect(ctx.openingCompany).toBe(false);
    expect(ctx.closeAfterOpening).toBe(false);
    expect(ctx.closeAfterOpeningTimer).toBeNull();
    // Windows asks again once the file is saved and released: it goes on.
    expect(windowsAsks()).toBe(false);
  });

  it('also when Windows ends the session without waiting (session-end only)', async () => {
    const { ctx, log } = shell();
    ctx.saveDone = deferred();
    const switching = ctx.closeThenOpenInWindow({ companyFile: 'C:/Books/Beta.ironbooks' });
    await settle();
    ctx.onSessionEnd();
    ctx.saveDone.resolve();
    await switching;
    await settle();
    expect(log.some((l) => l.startsWith('open in window'))).toBe(false);
    expect(log.filter((l) => l === 'save and release')).toHaveLength(1);
    expect(ctx.autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(ctx.exited).toBe(true);
  });

  it('with no session end, the next file still opens in the window as before', async () => {
    const { ctx, log } = shell();
    const next = { companyFile: 'C:/Books/Beta.ironbooks' };
    await ctx.closeThenOpenInWindow(next);
    await settle();
    expect(log).toEqual([
      'stop background jobs',
      'versioned backup',
      'save and release',
      'show Closing…',
      'release closed company',
      `open in window ${JSON.stringify(next)}`,
    ]);
    expect(ctx.exited).toBe(false);
    expect(ctx.quittingAfterBackup).toBe(false);
  });
});

describe('Windows signs out while the quit is saving the company file', () => {
  it('neither restarts nor installs an update asked for meanwhile', async () => {
    const { ctx, log, windowsAsks } = shell();
    ctx.saveDone = deferred();
    expect(windowsAsks()).toBe(true);
    await settle();
    // The save goes first: no versioned backup on the way out.
    expect(log).not.toContain('versioned backup');
    expect(log).toContain('save and release');
    // Meanwhile someone starts Ironbooks again and clicks Restart & install now.
    ctx.relaunchAfterQuit = true;
    ctx.installAfterClose = true;
    ctx.saveDone.resolve();
    await settle();
    expect(log).not.toContain('relaunch');
    expect(log).not.toContain('install update');
    expect(ctx.autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(ctx.exited).toBe(true);
  });

  it('a session-end that comes during an ordinary quit stops the restart and the update install too', async () => {
    const { ctx, log } = shell();
    ctx.saveDone = deferred();
    // "Restart & install now" was asked for: an ordinary quit, with its versioned backup.
    ctx.installAfterClose = true;
    ctx.app.quit();
    await settle();
    expect(log).toContain('versioned backup');
    // Windows ends the session anyway while the save is still running.
    ctx.onSessionEnd();
    ctx.saveDone.resolve();
    await settle();
    expect(log).not.toContain('install update');
    expect(log).not.toContain('relaunch');
    expect(ctx.autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(ctx.exited).toBe(true);
  });

  it('an ordinary quit still installs the update it was asked to (no session end)', async () => {
    const { ctx, log } = shell();
    ctx.installAfterClose = true;
    ctx.app.quit();
    await settle();
    expect(log).toContain('install update');
  });
});
