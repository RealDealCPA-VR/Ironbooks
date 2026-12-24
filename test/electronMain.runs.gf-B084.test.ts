/**
 * Gap audit F33-03 (batch B084): electron/main.js, the desktop shell's main process, was only ever
 * read as source text by the tests, because loading it starts the app. Here it really runs: its
 * start-up code is loaded under a stand-in for the `electron` module that records what it is asked
 * to do and never becomes "ready", so no window opens and no server starts. That shows, from the
 * running code rather than its text:
 *
 *  - main.js and every shell module it requires load, and nothing registers an IPC channel twice
 *    (Electron throws on a second handler, and so does the stand-in);
 *  - every call the window's preload (electron/preload.js) makes has a handler of the right kind;
 *  - no page that is not the app's own can make the shell do anything through those handlers;
 *  - a second launch leaves at once and touches nothing.
 *
 * What happens after "ready" (the window, the company server, quitting with a backup) still runs
 * only in the packaged-app scripts (scripts/e2e*.mjs).
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '..');
const SHELL_DIR = path.join(ROOT, 'electron');
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Handler = (...args: unknown[]) => unknown;

/** A stand-in for require('electron') that records every call made into it. */
function standInElectron(opts: { singleInstance: boolean }) {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler>();
  const appEvents = new Map<string, Handler[]>();
  const exits: number[] = [];
  const readyWaiters: Array<() => void> = [];
  const switches: string[][] = [];
  const paths: Record<string, string> = {};
  let lockAsked = false;

  // Any Electron object or function the test does not care about: calling it is recorded by name.
  const anything = (name: string): unknown =>
    new Proxy(
      function stub() {
        calls.push(name);
        return anything(`${name}()`);
      },
      {
        get(_t, p) {
          if (p === 'then') return undefined; // not a promise
          if (p === Symbol.toPrimitive) return () => name;
          return anything(`${name}.${String(p)}`);
        },
        construct() {
          calls.push(`new ${name}`);
          return anything(`new ${name}`) as object;
        },
      },
    );
  const withRest = <T extends object>(name: string, known: T): T =>
    new Proxy(known, { get: (t, p) => (p in t ? (t as Record<PropertyKey, unknown>)[p] : anything(`${name}.${String(p)}`)) });

  const app = withRest('app', {
    isPackaged: true,
    commandLine: { appendSwitch: (...a: string[]) => switches.push(a) },
    setPath: (k: string, v: string) => {
      paths[k] = v;
    },
    getPath: (k: string) => paths[k] ?? path.join(os.tmpdir(), `ironbooks-unused-${k}`),
    requestSingleInstanceLock: () => {
      lockAsked = true;
      return opts.singleInstance;
    },
    whenReady: () => new Promise<void>((resolve) => readyWaiters.push(resolve)),
    on: (event: string, fn: Handler) => {
      appEvents.set(event, [...(appEvents.get(event) ?? []), fn]);
      return app;
    },
    exit: (code: number) => {
      exits.push(code);
    },
  });
  const ipcMain = {
    handle: (channel: string, fn: Handler) => {
      // What Electron itself does: a second handler for one channel is an error.
      if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
      handlers.set(channel, fn);
    },
    on: (channel: string, fn: Handler) => {
      listeners.set(channel, fn);
    },
    removeHandler: (channel: string) => {
      handlers.delete(channel);
    },
  };
  const electron = withRest('electron', { app, ipcMain });
  return {
    electron,
    calls,
    handlers,
    listeners,
    appEvents,
    exits,
    switches,
    paths,
    lockAsked: () => lockAsked,
    becomeReady: async () => {
      for (const resolve of readyWaiters) resolve();
      await new Promise((r) => setTimeout(r, 50));
    },
  };
}

/** Load a shell file afresh with `electron` swapped for the stand-in; the real one is put back after. */
function loadWithStandIn(file: string, electron: unknown, env: Record<string, string> = {}) {
  const electronPath = require.resolve('electron');
  const saved = require.cache[electronPath];
  const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const dropShellModules = () => {
    for (const key of Object.keys(require.cache)) if (key.startsWith(SHELL_DIR + path.sep)) delete require.cache[key];
  };
  require.cache[electronPath] = { id: electronPath, filename: electronPath, loaded: true, exports: electron } as unknown as NodeJS.Module;
  Object.assign(process.env, env);
  dropShellModules();
  try {
    return require(path.join(SHELL_DIR, file));
  } finally {
    if (saved) require.cache[electronPath] = saved;
    else delete require.cache[electronPath];
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    dropShellModules();
  }
}

function tempUserData(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-B084-userdata-'));
  tempDirs.push(dir);
  return dir;
}

/** The main process as a first launch: everything up to "ready", which never comes. */
function startMain() {
  const userData = tempUserData();
  const shell = standInElectron({ singleInstance: true });
  loadWithStandIn('main.js', shell.electron, { IRONBOOKS_USER_DATA: userData });
  return { ...shell, userData };
}

/** Every channel the window's preload calls, by how it calls it, for both kinds of page. */
function preloadCalls() {
  const invoked = new Set<string>();
  const sentSync = new Set<string>();
  for (const protocol of ['data:', 'http:']) {
    const exposed: Record<string, unknown> = {};
    const electron = {
      contextBridge: { exposeInMainWorld: (key: string, api: unknown) => (exposed[key] = api) },
      ipcRenderer: {
        invoke: (channel: string) => {
          invoked.add(channel);
          return Promise.resolve(null);
        },
        sendSync: (channel: string) => {
          sentSync.add(channel);
          return null;
        },
        send: (channel: string) => sentSync.add(channel),
        on: () => undefined,
        removeListener: () => undefined,
      },
    };
    const g = globalThis as { location?: unknown };
    const hadLocation = 'location' in g;
    const savedLocation = g.location;
    g.location = { protocol };
    try {
      loadWithStandIn('preload.js', electron);
    } finally {
      if (hadLocation) g.location = savedLocation;
      else delete g.location;
    }
    // Press every function of the exposed bridge once (a no-op callback for the subscriptions).
    const press = (api: unknown) => {
      if (!api || typeof api !== 'object') return;
      for (const value of Object.values(api)) {
        if (typeof value === 'function') value(() => undefined);
        else press(value);
      }
    };
    for (const api of Object.values(exposed)) press(api);
  }
  return { invoked, sentSync };
}

describe('electron/main.js runs (not only its source text)', () => {
  it('loads with every shell module it needs, registering each IPC channel once, and waits for ready', () => {
    const shell = startMain();
    // Before "ready" it only does what Electron allows before ready.
    expect(shell.switches).toContainEqual(['host-resolver-rules', 'MAP localhost 127.0.0.1']);
    expect(shell.paths.userData).toBe(path.resolve(shell.userData));
    expect(shell.lockAsked()).toBe(true);
    expect(shell.exits).toEqual([]);
    expect(shell.calls.filter((c) => c.startsWith('new '))).toEqual([]); // no window yet
    for (const event of ['open-file', 'second-instance', 'before-quit', 'will-quit', 'window-all-closed', 'activate']) {
      expect(shell.appEvents.has(event), event).toBe(true);
    }
    expect(shell.handlers.size).toBeGreaterThan(40);
  });

  it("every call the window's preload makes has a handler in main.js, and every handler has a caller", () => {
    const shell = startMain();
    const { invoked, sentSync } = preloadCalls();
    expect(invoked.size).toBeGreaterThan(40);
    // invoke() needs ipcMain.handle; sendSync() needs ipcMain.on. The other kind never answers.
    expect([...invoked].filter((c) => !shell.handlers.has(c)), 'invoked with no ipcMain.handle').toEqual([]);
    expect([...sentSync].filter((c) => !shell.listeners.has(c)), 'sent with no ipcMain.on').toEqual([]);
    expect([...shell.handlers.keys()].filter((c) => !invoked.has(c)), 'a handler nothing calls').toEqual([]);
    expect([...shell.listeners.keys()].filter((c) => !sentSync.has(c)), 'a listener nothing calls').toEqual([]);
  });

  /**
   * Answers a page that is not the app's own still gets, each with why. Remove an entry when its
   * handler stops answering such a page: the last test below fails until you do.
   */
  const ANSWERS_ANY_PAGE: Record<string, (answer: unknown) => boolean> = {
    // Whether this window draws its own title bar, and the platform: the preload asks before the
    // page's first paint, and nothing of the company is in it.
    'chrome:info': (a) => typeof a === 'object' && a !== null && 'frameless' in a && 'platform' in a,
  };

  it('does nothing for a page that is not the app, through any IPC handler', async () => {
    const shell = startMain();
    const filesBefore = fs.readdirSync(shell.userData).sort();
    const callsBefore = shell.calls.length;
    const notTheApp = () => ({
      senderFrame: { url: 'https://evil.example/page' },
      sender: { id: 99, isDestroyed: () => false, send: vi.fn() },
      returnValue: undefined as unknown,
    });
    const nothing = (answer: unknown) =>
      answer === undefined ||
      answer === null ||
      typeof answer === 'boolean' ||
      (Array.isArray(answer) && answer.length === 0) ||
      (typeof answer === 'object' && (answer as { ok?: unknown }).ok === false);
    const told: string[] = [];
    for (const [channel, handle] of shell.handlers) {
      const answer = await handle(notTheApp(), '/somewhere', 'office', 1);
      if (!nothing(answer) && !ANSWERS_ANY_PAGE[channel]) told.push(`${channel}: ${JSON.stringify(answer)}`);
    }
    for (const [channel, listen] of shell.listeners) {
      const event = notTheApp();
      listen(event, 'Delete everything?');
      if (!nothing(event.returnValue) && !ANSWERS_ANY_PAGE[channel]) told.push(`${channel}: ${JSON.stringify(event.returnValue)}`);
    }
    expect(told, 'answers to a page that is not the app').toEqual([]);
    // No dialog, window, menu, shell or session call, and nothing written.
    expect(shell.calls.slice(callsBefore)).toEqual([]);
    expect(fs.readdirSync(shell.userData).sort()).toEqual(filesBefore);
  });

  it('the pages listed as answered anyway still are (the list does not go stale)', async () => {
    const shell = startMain();
    for (const [channel, stillSo] of Object.entries(ANSWERS_ANY_PAGE)) {
      const event = { senderFrame: { url: 'https://evil.example/page' }, sender: { id: 99 }, returnValue: undefined as unknown };
      const answer = shell.handlers.has(channel)
        ? await shell.handlers.get(channel)!(event, false)
        : (shell.listeners.get(channel)!(event), event.returnValue);
      expect(stillSo(answer), `${channel} no longer answers such a page: remove it from ANSWERS_ANY_PAGE`).toBe(true);
    }
  });

  it('a second launch leaves at once: no window, no file written, and quitting does not wait for a backup', async () => {
    const userData = tempUserData();
    const shell = standInElectron({ singleInstance: false });
    loadWithStandIn('main.js', shell.electron, { IRONBOOKS_USER_DATA: userData });
    expect(shell.exits).toEqual([0]);
    // The running app owns config.json: a second launch does not note its known files there.
    expect(fs.readdirSync(userData)).toEqual([]);
    const callsBefore = shell.calls.length;
    await shell.becomeReady();
    expect(shell.calls.slice(callsBefore), 'what the second launch did once ready').toEqual([]);
    const quit = { preventDefault: vi.fn() };
    for (const onQuit of shell.appEvents.get('before-quit') ?? []) onQuit(quit);
    expect(quit.preventDefault).not.toHaveBeenCalled();
  });

  it('T27-1, H2a-1, WIP-14: hosting:setEnabled hides status from non-app origins, sealed sign-in runs recurring + scheduled reports, and Web Connect checks remoteHostOrigin', async () => {
    const shell = startMain();
    // T27-1: non-app origin gets null from hosting:setEnabled (matching hosting:status).
    const evil = { senderFrame: { url: 'https://evil.example/page' }, sender: { id: 99 } };
    expect(await shell.handlers.get('hosting:setEnabled')!(evil, false)).toBeNull();
    expect(await shell.handlers.get('hosting:status')!(evil)).toBeNull();

    // Verify H2a-1 and WIP-14 wiring in main.js source.
    const mainSrc = fs.readFileSync(path.join(SHELL_DIR, 'main.js'), 'utf8');
    // H2a-1: sealed files trigger recurringAfterSignIn on first company:signedIn, skipped for remote/hidden agent.
    expect(mainSrc).toMatch(/recurringAfterSignIn\s*=\s*Boolean\(openFile\s*&&\s*openFile\.sealed/);
    expect(mainSrc).toMatch(/if\s*\(recurringAfterSignIn\s*&&\s*serverUrl\s*&&\s*!remoteHostOrigin\s*&&\s*!agentServiceHidden\)/);
    expect(mainSrc).toMatch(/runDueRecurring\(url\);\s*if\s*\(runReports\)\s*runDueScheduledReports\(url\);/);
    // WIP-14: deliverPendingWebConnect checks remoteHostOrigin and shows a clear message instead of navigating empty.
    const wcBlock = mainSrc.slice(
      mainSrc.indexOf('function deliverPendingWebConnect()'),
      mainSrc.indexOf("ipcMain.handle('webConnect:takePending'"),
    );
    expect(wcBlock).toMatch(/if\s*\(remoteHostOrigin\)/);
    expect(wcBlock).toMatch(/dialog\.showMessageBox/);
  });
});
