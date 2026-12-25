// Electron main process for Ironbooks (desktop).
//
// Architecture: the React/Next.js UI and the accounting engine (PGlite local DB) run inside a
// Next.js server. In production we launch the Next standalone server as a child process on a free
// local port and point a BrowserWindow at it; in dev we attach to `next dev` on :3000.
//
// The active company file is a local data directory; we set BKA_DATA_DIR before starting the
// server so lib/db persists there. This keeps all financial data on the user's machine (offline).

const { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, shell, session, safeStorage } = require('electron');

// --- legacy userData location (product rename BookKeeper AI -> Ironbooks) ---
// Electron derives app.getPath('userData') from the app name: build.productName for packaged
// builds (%APPDATA%\BookKeeper AI before the rename, %APPDATA%\Ironbooks after) and the
// package.json "name" in dev runs (bookkeeper-ai before, ironbooks after). That folder holds
// config.json (active company), the default companies/ folder, quit-time backups, TLS certs and
// window state. If the new folder doesn't exist yet but a legacy one does, keep using the legacy
// folder so existing users don't lose their companies/config/backups on upgrade. This must run
// before anything reads userData, including requestSingleInstanceLock() (its lock lives there),
// and app.setPath is allowed before 'ready'.
(function useLegacyUserDataIfPresent() {
  const fs = require('node:fs');
  const path = require('node:path');
  // IRONBOOKS_USER_DATA: keep this app's settings (recent files, window, backups folder) in a
  // folder of your choosing — IT deployments, a portable setup, and the desktop tests.
  if (process.env.IRONBOOKS_USER_DATA) {
    app.setPath('userData', path.resolve(process.env.IRONBOOKS_USER_DATA));
    return;
  }
  try {
    if (fs.existsSync(app.getPath('userData'))) return;
    const appData = app.getPath('appData');
    for (const legacyName of ['BookKeeper AI', 'bookkeeper-ai']) {
      const legacyDir = path.join(appData, legacyName);
      if (fs.existsSync(legacyDir)) {
        app.setPath('userData', legacyDir);
        return;
      }
    }
  } catch {
    // Fall back to the default (new) userData location.
  }
})();
// "localhost" by exact address. The app server listens on 127.0.0.1 only, but Chromium tries
// "localhost" over IPv6 (::1) first, so another program listening on [::1]:<port> would receive
// the window's traffic. Inside the app the name localhost now always means 127.0.0.1: the window
// keeps its http://localhost:<port> origin (startNextServer explains why it must) but connects
// over IPv4 only. Only that one name is mapped — a multi-user host's address (a LAN or tailnet IP,
// a *.ts.net name) and the update feed resolve as before. Must be set before the app is ready.
// (The shell's own calls use Node's fetch, which this does not affect: see shellFetch.)
app.commandLine.appendSwitch('host-resolver-rules', 'MAP localhost 127.0.0.1');
const { buildSectionMenus, buildUtilitiesMenu } = require('./menuRoutes');
const osFiles = require('./osFiles');
const spelling = require('./spelling');
const windowTheme = require('./windowTheme');
const startScreen = require('./startScreen');
const { createTearOffWindow } = require('./tearOffWindow');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const net = require('node:net');
const companyFile = require('./companyFile');
const { classifyCompanyFileLocation } = require('./fileLocation');
const companyFileFormat = require('./companyFileFormat');
const companyLock = require('./companyLock');
const sessionEnd = require('./sessionEnd');
const { showPageDialog, replyWhenDone } = require('./pageDialog');
const companySession = require('./companySession');
const selfSignedCert = require('./selfSignedCert');
const hostingCore = require('./hostingCore');
const hosting = require('./hosting');
const security = require('./security');
// Agent full access (electron/agentShell.js): while a flow runs for an approved agent request, these
// two prompts take their answer from the request instead of opening. At every other moment they
// open for the person exactly as before.
const agentShell = require('./agentShell');
const promptForHost = agentShell.scriptedPrompt('host', require('./connectPrompt').promptForHost);
const promptForFilePassword = agentShell.scriptedPrompt('password', require('./passwordPrompt').promptForFilePassword);
const fileCrypto = require('./fileCrypto');
const { pruneLegacyAutoBackups } = require('./legacyBackups');
const localServer = require('./localServer');
const saveTypes = require('./saveTypes');
const deviceVault = require('./deviceVault');
const agentService = require('./agentService');
const updateChecks = require('./updateChecks');
// A backup, portable file or Accountant's Copy is named to the app server by a signed ticket, not
// sent: a request body is cut off at MAX_REQUEST_BODY_MB (lib/net/requestBody.ts).
const localFileTicket = require('./localFileTicket');

const isDev = !app.isPackaged;
// Window / taskbar icon. The packaged Windows .exe already embeds build/icon.ico, but dev runs
// and Linux window managers show Electron's default icon unless the window names one.
const APP_ICON = path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
let mainWindow = null;
/** File > Close Company: the window shows "No Company Open" and no company file is loaded. */
let startScreenMode = false;
let serverProcess = null;
let serverUrl = null;
/** Set once the quit-time auto-backup has run (or been skipped) so app.quit() proceeds. */
let quittingAfterBackup = false;
/** Relaunch once the quit has finished (set by relaunchApp; a cancelled quit cancels it too). */
let relaunchAfterQuit = false;
/**
 * The quit-time backup + save back into the company file is running. Another quit request in the
 * meantime (X again, File > Exit, a Recent company, a double-clicked file) must not reach the
 * second pass, which kills the server mid-save and leaves the company file locked.
 */
let closingInProgress = false;
/**
 * Windows is signing out, restarting or shutting down (electron/sessionEnd.js): the quit saves the
 * company file first and asks nobody anything (beginSessionEndQuit).
 */
let sessionEnding = false;
/** "Restart & install now": install the downloaded update once the company file is saved. */
let installAfterClose = false;
/** Restore / Accountant's Copy scratch servers still running (stopped at quit). */
const scratchChildren = new Set();
/** Secondary tear-off BrowserWindows spawned via `window:tearOff` (tracked and cleaned up on close/quit). */
const tearOffWindows = new Set();
const MAX_TEAR_OFF_WINDOWS = 12;

/** Close every secondary tear-off window (company switch, main window close, or quit). */
function closeAllTearOffWindows() {
  for (const win of [...tearOffWindows]) {
    tearOffWindows.delete(win);
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      /* already gone */
    }
  }
}

/**
 * The command line for a relaunch, without the file it was first started with: app.relaunch()
 * reuses process.argv, so a launch from a double-clicked company file (or backup / Accountant's
 * Copy file) reopened THAT file on every relaunch — Close Company, another Recent company, the
 * sandbox and handing the file over all came back to it.
 */
function relaunchArgs() {
  // …and without the agent-service flag: a relaunch is always a normal start, with its window.
  return agentService.withoutFlag(process.argv.slice(1)).filter((a) => !/\.(ironbooks|bka|bkp|ibac|ibcx|qbo|ofx|qfx)$/i.test(String(a)));
}
/**
 * Config for the next launch (which company file, or No Company Open), written only once the
 * open company file has been saved and closed. If that save fails and the person keeps working,
 * it is dropped: the next launch still opens the file they kept working in.
 */
let configAfterClose = null;

/**
 * Go to another company file / mode (`nextConfig`: another file, No Company Open, a host), all in
 * the one window, as QuickBooks does:
 *  - from "No Company Open" nothing is open to save or stop: `nextConfig` is applied and opened
 *    right there (openInWindow);
 *  - with a company open, it is first backed up, saved and released exactly as a quit does, its
 *    server stopped, and then `nextConfig` is opened in the same window (closeThenOpenInWindow).
 *    If the save fails and the person chooses to keep working, nothing is changed;
 *  - otherwise (the sandbox, or something already under way) the app restarts (restartApp).
 */
function relaunchApp(nextConfig = null) {
  if (canOpenInWindow()) {
    noteInWindowChange(nextConfig);
    return void openInWindow(nextConfig);
  }
  if (canCloseInWindow()) {
    noteInWindowChange(nextConfig);
    return void closeThenOpenInWindow(nextConfig);
  }
  restartApp(nextConfig);
}

/**
 * Each change of what the window shows that happens without a restart (open, close or switch in
 * the window), counted, with what it opens: an agent's approved desktop request reads it to know
 * that its flow did what it asked (agentShellRestartFlow), as a restart tells it otherwise.
 */
let inWindowChanges = 0;
let inWindowNext = null;
function noteInWindowChange(nextConfig) {
  inWindowChanges += 1;
  inWindowNext = nextConfig || null;
}

/**
 * Restart into another company file / mode: quit (the open company file is backed up, saved and
 * released on the way out — before-quit), then start again with `nextConfig` applied. If the save
 * fails and the person chooses to keep working, nothing restarts and nothing is changed.
 */
function restartApp(nextConfig = null) {
  relaunchAfterQuit = true;
  if (nextConfig) configAfterClose = { ...(configAfterClose || {}), ...nextConfig };
  app.quit();
}

/**
 * A company (or a connection to a host) is open and can be closed without leaving the window.
 * Not the sandbox: its server has switched folders under the shell, and entering or leaving it
 * restarts as before.
 */
function canCloseInWindow() {
  if (startScreenMode || openingCompany || closingInProgress || quittingAfterBackup || installAfterClose) return false;
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (!serverUrl && !openFile && !remoteHostOrigin) return false;
  return !loadConfig().sandbox && !sandboxActive();
}

/**
 * Close what is open, then open `nextConfig`, without the app going away. The same steps, in the
 * same order, as quitting and starting again (before-quit): the versioned backup, the save into
 * the company file and the release of its lock while the company's page is still on screen (so a
 * question about that save has a page to come back to); only then does the window show
 * "Closing…", the server stops, and what the shell knew about that file is forgotten
 * (releaseClosedCompany) — including this launch's secrets, so a sign-in to the closed file is
 * worth nothing afterwards. `nextConfig` is written only after all of that, as configAfterClose is.
 */
async function closeThenOpenInWindow(nextConfig) {
  // A close or quit asked for from here on waits until the window shows what comes next.
  openingCompany = true;
  closingInProgress = true;
  const closing = (() => {
    try {
      const location = remoteHostOrigin ? loadConfig().remoteFile : currentCompanyLocation();
      return typeof location === 'string' && location ? companyFile.locationName(location) : '';
    } catch {
      return '';
    }
  })();
  stopBackgroundJobs();
  let goOn = true;
  try {
    await runAutoBackup().catch((err) => console.error('[auto-backup] skipped:', err?.message || err));
    goOn = await closeOpenCompanyFile().catch((err) => {
      console.error('[company-file] closing failed:', err?.message || err);
      return true;
    });
  } finally {
    closingInProgress = false;
  }
  if (goOn === false) {
    // The person chose to keep working (the save failed): nothing changes, and a close of the
    // window asked for meanwhile is dropped with it (they are still working).
    resumeBackgroundJobs();
    closeAfterOpening = false;
    endOpening();
    return;
  }
  // Windows began signing out, restarting or shutting down meanwhile (beginSessionEndQuit, or its
  // 'session-end'): the file is saved and released, so the app quits now instead of first opening
  // the next one, which Windows would have to wait for and which would then have to be saved and
  // released again. What was asked for opens at the next start, as after a restart (restartApp).
  if (sessionEnding) {
    // Set before anything can call app.quit(): before-quit must not try to save this file again.
    quittingAfterBackup = true;
    clearStagedAgentFiles();
    if (nextConfig) saveConfig(nextConfig);
    // A downloaded update installs at a later quit (Windows would stop the installer halfway).
    if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
    closeAfterOpening = false;
    endOpening();
    app.quit();
    return;
  }
  try {
    await showBusyScreen(closing ? `Closing ${closing}…` : 'Closing the company file…');
    await releaseClosedCompany();
  } catch (err) {
    // The file is saved and released; only this window could not let go of it (its server would
    // not stop). Start again instead, as closing a company always did.
    console.error('[close] could not close in the window, restarting:', err?.message || err);
    quittingAfterBackup = true;
    if (nextConfig) saveConfig(nextConfig);
    if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
    app.relaunch({ args: relaunchArgs() });
    app.quit();
    return;
  }
  await openInWindow(nextConfig);
}

/**
 * The company file is saved and released (closeOpenCompanyFile): stop everything that served it
 * and forget it, leaving the shell as a fresh start would find it — what the second pass of
 * before-quit and the end of the process did when closing a company restarted the app.
 */
async function releaseClosedCompany() {
  closeAllTearOffWindows();
  stopLockMaintenance();
  stopBackgroundJobs();
  backgroundJobsUrl = null;
  await hostingQueue.catch(() => {});
  if (hostingState) await hosting.stopHosting(hostingState).catch(() => {});
  hostingState = null;
  hostingError = null;
  // Stopped on purpose: cleared first, so its exit is not reported as "stopped working".
  const server = serverProcess;
  serverProcess = null;
  if (server && !(await stopChild(server))) throw new Error('The company server did not stop.');
  for (const child of [...scratchChildren]) {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }
  openFile = null;
  serverUrl = null;
  remoteHostOrigin = null;
  remotePin = null;
  launchPassOnWindow = false;
  lockLostNoticeShown = false;
  recurringAfterSignIn = false;
  updateCheckAfterSignIn = false;
  pendingAccessRequest = null;
  answeredRequests.clear();
  favoriteItems = [];
  menuHiddenPaths = []; // the next company's page reports its own
  backupToRestore = null;
  changesToImport = null;
  closeAnswered = false;
  // A host's own certificate was accepted for that host only: back to the normal checks.
  session.defaultSession.setCertificateVerifyProc(null);
  renewLaunchSecrets();
  await forgetSessionCookies();
}

/**
 * Cookies that a restart would not have kept (those with no expiry, such as the window's pass):
 * gone here too, so the next company file starts with what a new launch starts with.
 */
async function forgetSessionCookies() {
  try {
    const cookies = await session.defaultSession.cookies.get({});
    await Promise.all(
      cookies
        .filter((c) => c.session)
        .map((c) =>
          session.defaultSession.cookies
            .remove(`${c.secure ? 'https' : 'http'}://${String(c.domain || '').replace(/^\./, '')}${c.path || '/'}`, c.name)
            .catch(() => {}),
        ),
    );
  } catch (err) {
    console.error('[close] could not clear the session cookies:', err?.message || err);
  }
}

/**
 * The window is between two things: a company file is being opened (createWindow: locked,
 * unpacked, its server started — or the start screen is being put up), or the open one is being
 * closed first (closeThenOpenInWindow). The window is on screen meanwhile, so a close or quit
 * asked for now waits until that has finished (closeAfterOpening) — stopping halfway would leave
 * a file locked with nothing to release it.
 */
let openingCompany = false;
let closeAfterOpening = false;
let closeAfterOpeningTimer = null;
/** Opening that has not finished this long after a close was asked for is not going to. */
const OPENING_CLOSE_WAIT_MS = 60_000;

/** createWindow has finished (or failed). True when a quit was waiting for it and now runs. */
function endOpening() {
  openingCompany = false;
  if (closeAfterOpeningTimer) clearTimeout(closeAfterOpeningTimer);
  closeAfterOpeningTimer = null;
  if (!closeAfterOpening) return false;
  closeAfterOpening = false;
  app.quit();
  return true;
}

/** A close / quit asked for while a company file is opening: it runs as soon as that is done. */
function deferCloseUntilOpened() {
  closeAfterOpening = true;
  if (closeAfterOpeningTimer) return;
  // Never a window that cannot be closed: an opening that hangs is given up on.
  closeAfterOpeningTimer = setTimeout(() => {
    closeAfterOpeningTimer = null;
    if (openingCompany) endOpening();
  }, OPENING_CLOSE_WAIT_MS);
}

/**
 * From "No Company Open" there is nothing to save, release or stop: no company file is loaded and
 * no server is running. So the company opens right here, in the window the person is looking at
 * (QuickBooks does the same), instead of the app quitting and starting again.
 */
function canOpenInWindow() {
  return Boolean(
    startScreenMode && !openingCompany && mainWindow && !mainWindow.isDestroyed() &&
    !serverProcess && !openFile && !remoteHostOrigin && !closingInProgress && !quittingAfterBackup,
  );
}

/**
 * Apply `nextConfig` and open what it names in the window, which shows "No Company Open" or (a
 * company was just closed in it) "Closing…".
 */
async function openInWindow(nextConfig) {
  openingCompany = true;
  try {
    if (nextConfig) saveConfig(nextConfig);
    await createWindow();
  } catch (err) {
    console.error('[open] could not open the company file:', err);
    if (endOpening()) return;
    // As at start-up: say what happened and quit (before-quit releases the company file).
    dialog.showErrorBox(
      'Ironbooks could not open the company file',
      `${String((err && err.message) || err)}\n\nClose any other Ironbooks windows and start it again. If this keeps happening, restart the computer.`,
    );
    app.quit();
    return;
  }
  if (endOpening()) return;
  // As after a start that opens a company file: its Privacy & Network settings now say whether
  // update checks are allowed (the check at start-up found no company open).
  if (!startScreenMode) checkForUpdates();
}

/** The main window for a dialog's parent, if it is still there. */
function parentWindow() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
}
/** A .bka file the OS asked us to open (double-click / "Open with" / argv). */
let pendingBkaPath = null;
/** A .bkp portable company file the OS asked us to open. */
let pendingBkpPath = null;
/** An Accountant's Copy transfer file (.ibac) the OS asked us to open. */
let pendingIbacPath = null;
/** An accountant's changes file (.ibcx) the OS asked us to open. */
let pendingIbcxPath = null;
/** A Web Connect bank statement (.qbo / .ofx / .qfx) the OS asked us to open. */
let pendingWebConnectPath = null;
/**
 * Multi-user: when set, this app is a CLIENT showing a company hosted on another machine
 * (File > Open company on host…) — no local server is started, and local-only chores
 * (auto-backup, recurring run, updates, hosting) are skipped.
 */
let remoteHostOrigin = null;
/** Multi-user: this app is HOSTING its company file for the tailnet (electron/hosting.js). */
let hostingState = null;
let hostingError = null;
/**
 * The single company file this window has open ("ABC Company.ironbooks", QuickBooks .QBW style):
 * { path, lock, workDir, dataDir, plan, appUser }. The app server runs on the private working
 * copy (dataDir) and saves it back to `path` (lib/services/companyFileSave.ts); `lock` is this
 * computer's hold on the file (electron/companyLock.js). Null for an older company folder, a
 * multi-user client, or No Company Open.
 */
let openFile = null;
/** A .ironbooks company file the OS asked us to open (double-click / "Open with" / argv). */
let pendingCompanyPath = null;
/**
 * Multi-user client of a company file on the shared drive: the host's certificate fingerprint
 * (office-network hosting serves its own certificate, which we accept only when it matches).
 */
let remotePin = null;

// Per-launch secret shared with the local Next server so the main process can make
// authenticated "system" calls (e.g. the launch-time recurring run). The server is bound to
// 127.0.0.1 and the token never leaves this machine. Sign-ins are tied to it (lib/auth.ts
// launchNonce), which is why opening a company file always asks for the password again: a new
// one is made whenever a company is closed without the app restarting (renewLaunchSecrets).
let internalToken = crypto.randomBytes(32).toString('hex');

// Per-launch pass for this launch's window (lib/net/launchPass.ts). Anything on this computer can
// reach 127.0.0.1 — another program, another Windows account — so the server only treats a request
// as the app itself when it carries this value: the window as an HttpOnly cookie (set before its
// first page loads, see setLaunchPassCookie), the shell's own calls as a header (shellFetch). The
// server learns it from its environment, never the command line. Every company server gets a new
// pass and the window the matching cookie: a new launch has new ones, and so does a company opened
// after another was closed in the same window (renewLaunchSecrets, then setLaunchPassCookie).
let launchPass = crypto.randomBytes(32).toString('hex');

// Per-launch key that signs the tickets naming a file on this computer to the server (a backup,
// portable file or Accountant's Copy too large to send in a request; electron/localFileTicket.js,
// lib/net/localFile.ts). The server learns it from its environment, like the pass above; the
// ticket carries only a signature made with it.
let fileTicketSecret = crypto.randomBytes(32).toString('hex');

/** A ticket naming `filePath` (as it is now) to this launch's servers. Throws when it is not there. */
function fileTicket(filePath) {
  return localFileTicket.makeTicket(fileTicketSecret, filePath);
}

/**
 * A company was closed without the app restarting (closeThenOpenInWindow): from here on it is a
 * new launch as far as secrets go. Nothing that was told the old ones is running any more (the
 * company server and the scratch servers were stopped first), and a sign-in or unlock made with
 * the closed file is refused by whatever opens next — also the same file again.
 */
function renewLaunchSecrets() {
  internalToken = crypto.randomBytes(32).toString('hex');
  launchPass = crypto.randomBytes(32).toString('hex');
  fileTicketSecret = crypto.randomBytes(32).toString('hex');
}
/**
 * The pass cookie is on the window's session, so the company server may insist on the pass. If
 * setting it failed, the server is started without it (as before this check existed) rather than
 * locking the person out of their own books.
 */
let launchPassOnWindow = false;

/**
 * fetch() from the shell to its own app server on this computer: by exact address (127.0.0.1 —
 * Node's fetch tries "localhost" over IPv6 first, where another program could be listening on the
 * same port) and with the shell's credentials (the internal token and this launch's pass). Never to
 * a multi-user host: any other address is refused before anything is sent.
 */
function shellFetch(baseUrl, route, init = {}) {
  const target = localServer.directUrl(baseUrl, route);
  if (!target || (remoteHostOrigin && localServer.directUrl(remoteHostOrigin, route) === target)) {
    return Promise.reject(new Error('That is not the Ironbooks server on this computer.'));
  }
  return fetch(target, { ...init, headers: { ...(init.headers || {}), ...localServer.shellHeaders(internalToken, launchPass) } });
}

/**
 * Put this launch's pass on the window's session before its first page loads. Cookies are not
 * tied to a port, so one cookie for "localhost" covers the company server and any pop-up it opens
 * (they share this session). HttpOnly: the page's scripts never see it. SameSite=Strict: a request
 * another site starts never carries it. The session's request filter (security.js) keeps the
 * window's pages off any other address. Resolves false when it could not be set.
 */
async function setLaunchPassCookie() {
  try {
    await session.defaultSession.cookies.set({
      url: 'http://localhost/',
      name: localServer.LAUNCH_PASS_COOKIE,
      value: launchPass,
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'strict',
    });
    return true;
  } catch (err) {
    console.error('[launch-pass] could not set the window cookie:', err?.message || err);
    return false;
  }
}

/**
 * This Windows account's secret for saved keys of outside services (AI, ChatGPT, mail): kept in
 * userData wrapped by the operating system (electron/deviceVault.js), unwrapped once per launch
 * and handed to every server the shell starts in its environment (BKA_DEVICE_VAULT; never on
 * the command line, never logged). '' when the operating system cannot protect it or anything
 * fails: the server then keeps the company file's own key, as before. Only after app ready
 * (safeStorage needs it): every server is started from createWindow or later.
 */
let deviceVaultCache = null;
function deviceVaultSecret() {
  if (deviceVaultCache === null) {
    deviceVaultCache = deviceVault.loadOrCreateDeviceSecret({ dir: app.getPath('userData'), safeStorage });
  }
  return deviceVaultCache;
}

/**
 * This computer's record of the real company file a sandbox copy was made from (config.sandbox,
 * written by sandbox:entered), for the server opening that copy: a copy made by an earlier version
 * has no record of its own, and lib/services/sandbox.ts refuses to leave it for a real file on a
 * network drive without one. '' for anything but the sandbox copy config.sandbox describes.
 */
function sandboxRecordFor(dataDir) {
  const sb = loadConfig().sandbox;
  if (!sb || typeof sb.dir !== 'string' || typeof sb.realDir !== 'string' || !sb.realDir) return { dir: '', realDir: '' };
  return samePath(sb.dir, dataDir) ? { dir: sb.dir, realDir: sb.realDir } : { dir: '', realDir: '' };
}

/** Client mode: no pass of ours on the window, not even one left from an earlier launch. */
async function clearLaunchPassCookie() {
  await session.defaultSession.cookies.remove('http://localhost/', localServer.LAUNCH_PASS_COOKIE).catch(() => {});
}

// --- agent service (electron/agentService.js, AGENT_ACCESS.md) ---
// Started with `--agent-service` by an agent's connector while Ironbooks was closed: everything
// starts as usual, but the window stays hidden until a person starts Ironbooks. While it is
// hidden nobody is there to answer a question, so every question gets the answer that changes
// nothing, and a start that would need a person closes again. Without the flag none of this runs.
let agentServiceHidden = agentService.isAgentServiceLaunch(process.argv);
let agentServiceTimer = null;
const agentServiceSince = Date.now();
{
  const askPerson = dialog.showMessageBox.bind(dialog);
  const tellPerson = dialog.showErrorBox.bind(dialog);
  dialog.showMessageBox = (...args) => (agentServiceHidden ? Promise.resolve(agentService.quietDialogAnswer(args)) : askPerson(...args));
  dialog.showErrorBox = (title, content) => {
    if (agentServiceHidden) console.error(`[agent-service] ${title}: ${content}`);
    else tellPerson(title, content);
  };
}
// Agent full access (electron/agentShell.js): while a flow runs for an approved agent request, its
// message boxes, file pickers and error boxes take their answers from the request and nothing
// opens. At every other moment each call goes on unchanged to what is above (the person, or the
// quiet answers while hidden).
agentShell.scriptDialogs(dialog);

/** Close again: a start for an agent that cannot serve one (the reason goes to the log only). */
function quitAgentService(why) {
  console.error(`[agent-service] closing: ${why}`);
  app.quit();
}

/**
 * The file is open and the server is up, with no window showing. Ask the server whether any agent
 * may work with nobody signed in; if not, close again. Then watch for a quiet while and close.
 */
async function startAgentService(url) {
  let answer = null;
  try {
    const res = await shellFetch(url, '/api/agent/service', { method: 'POST', signal: AbortSignal.timeout(60_000) });
    answer = await res.json();
  } catch (err) {
    answer = { ok: false, reason: String((err && err.message) || err) };
  }
  if (!agentServiceHidden) return; // a person opened the window meanwhile: a normal session now
  if (!answer || answer.ok !== true) {
    quitAgentService(`no agent may work unattended in this company file (${(answer && answer.reason) || 'no answer'})`);
    return;
  }
  agentServiceTimer = setInterval(async () => {
    if (!agentServiceHidden) return;
    let lastAgentUse = null;
    try {
      const res = await shellFetch(url, '/api/agent/service', { signal: AbortSignal.timeout(15_000) });
      lastAgentUse = (await res.json()).lastAgentUse || null;
    } catch {
      /* the next check asks again */
    }
    if (agentServiceHidden && agentService.idleTooLong({ now: Date.now(), since: agentServiceSince, lastAgentUse })) {
      quitAgentService('no agent has worked for a while');
    }
  }, agentService.POLL_MS);
  agentServiceTimer.unref?.();
}

/**
 * A person started Ironbooks while it was running for an agent: show the window and carry on as a
 * normal session (the person signs in as usual). What a normal start does once its window is up,
 * and was held back while nobody was there, happens now.
 */
function revealAgentServiceWindow() {
  if (!agentServiceHidden) return;
  // Already saving and closing: let that finish, then start again as a normal, visible app.
  if (closingInProgress || quittingAfterBackup) {
    if (quittingAfterBackup) app.relaunch({ args: relaunchArgs() });
    else relaunchAfterQuit = true;
    return;
  }
  agentServiceHidden = false;
  if (agentServiceTimer) clearInterval(agentServiceTimer);
  agentServiceTimer = null;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (loadWindowState()?.maximized) mainWindow.maximize();
    mainWindow.show();
    mainWindow.focus();
  }
  if (openFile) {
    openFile.appUser = lastUserFor(openFile.path);
    lockHeartbeat().catch(() => {});
    noteRecoveredWork();
  }
  if (serverUrl && !remoteHostOrigin) {
    recurringAfterSignIn = Boolean(openFile && openFile.sealed && !openFile.appUser);
    runDueRecurring(serverUrl);
    if (!sandboxActive()) {
      scheduleBackgroundJobs(serverUrl);
      if (hostingConfig().enabled) setHosting(true, { quiet: true });
    }
  }
  checkForUpdates();
}

// --- single instance lock ---
// A second launch has already handed its command line (a file to open) to the running app through
// 'second-instance' by the time the lock is refused. It must then leave at once: app.quit() let it
// carry on — whenReady still ran createWindow() while it quit (an "Ironbooks could not start" box
// next to the open window) and before-quit ran the quit-time backup and company-file close. app.exit
// skips before-quit; the checks of gotSingleInstanceLock below keep startup work out even so.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
}

// ---------------------------------------------------------------------------
// .bka file association handling
//
// electron-builder registers the .bka extension at install time (package.json "build"
// fileAssociations); the two OS entry points are handled here:
//  - macOS: the 'open-file' app event (fires before 'ready' on cold start, so register early)
//  - Windows/Linux: a .bka path in process.argv (first launch) or in the second instance's
//    argv (forwarded to us via 'second-instance' thanks to the single-instance lock above)
// The Backup page is opened with a one-time token (/backup?restore=<token>) and asks for the file
// by it (backup:takePending), then shows the backup's preview and the usual restore confirmation.
// ---------------------------------------------------------------------------

// The command line is read by electron/osFiles.js (tested there, test/osFiles.gf-B069.test.ts).
function extractBkaPath(argv) {
  return osFiles.fileArgWithExt(argv, '.bka');
}

/** A backup to restore into the open company file, until the Backup page takes it (once). */
let backupToRestore = null;

function deliverPendingBka() {
  if (!pendingBkaPath || !mainWindow || openingCompany) return;
  const filePath = pendingBkaPath;
  pendingBkaPath = null;
  // Same choice as File > Open or Restore Company: as a new company file, or into the open one
  // (with no company open, straight to a new company file). Never silently into the open one.
  restoreBackupChoiceFlow(filePath).catch((err) => console.error('[restore] backup:', err));
}

/** Restore a backup INTO the open company file: the Back Up and Restore page (preview + safety copy). */
function restoreIntoOpenCompany(filePath) {
  // Only this one file, and only once: the page names it by a token, never by a path.
  backupToRestore = { token: crypto.randomBytes(12).toString('hex'), path: filePath };
  navigate(`/backup?restore=${backupToRestore.token}`);
}

// The Backup page picks up the backup chosen in File > Open or Restore Company (or double-clicked):
// { name, ticket } (or { name, error }) for the token deliverPendingBka gave it; null otherwise.
// The ticket names the file to this computer's server, which reads it from disk for the preview and
// the restore: its bytes sent from the page were cut off at MAX_REQUEST_BODY_MB. `next dev` was not
// started by this shell and cannot check a ticket: there the page gets the bytes, as before.
ipcMain.handle('backup:takePending', (e, token) => {
  if (!fromLocalApp(e) || !backupToRestore || typeof token !== 'string' || token !== backupToRestore.token) return null;
  const filePath = backupToRestore.path;
  backupToRestore = null;
  try {
    if (isDev) {
      const buf = fs.readFileSync(filePath);
      return { name: path.basename(filePath), data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    }
    return { name: path.basename(filePath), ticket: fileTicket(filePath) };
  } catch (err) {
    return { name: path.basename(filePath), error: openErrorText(err) };
  }
});

pendingBkaPath = extractBkaPath(process.argv);

// .bkp (Portable Company File) association: same OS entry points as .bka, but the file is
// restored into a NEW company file (see openPortableFlow) instead of the backup page.
function extractBkpPath(argv) {
  return osFiles.fileArgWithExt(argv, '.bkp');
}

function deliverPendingBkp() {
  if (!pendingBkpPath || !mainWindow || openingCompany) return;
  const filePath = pendingBkpPath;
  pendingBkpPath = null;
  openPortableFlow(filePath);
}

/**
 * A backup or portable file double-clicked on a fresh install (or with no company open) lands on
 * the No Company Open window: restore it as a new company file there, instead of dropping it.
 */
function deliverPendingFilesToStartScreen() {
  if (pendingBkaPath) setTimeout(deliverPendingBka, 300);
  if (pendingBkpPath) setTimeout(deliverPendingBkp, 300);
  if (pendingIbacPath) setTimeout(deliverPendingIbac, 300);
  if (pendingIbcxPath) setTimeout(deliverPendingIbcx, 300);
  if (pendingWebConnectPath) setTimeout(deliverPendingWebConnect, 300);
}

pendingBkpPath = extractBkpPath(process.argv);

// .ironbooks (single company file) association: open it as the company file, like double-clicking
// a .QBW. A second launch (the app is running) forwards it through 'second-instance'.
function extractCompanyPath(argv) {
  const arg = osFiles.fileArgWithExt(argv, '.ironbooks');
  return arg ? path.resolve(arg) : null;
}

pendingCompanyPath = extractCompanyPath(process.argv);

// Accountant's Copy files (QuickBooks .QBX / .QBY): the accountant double-clicks the transfer file
// (.ibac) to open it as their working copy; the client double-clicks the changes file (.ibcx) to
// review and import it into the open company file.
function extractPathWithExt(argv, ext) {
  return osFiles.fileArgWithExt(argv, ext);
}

pendingIbacPath = extractPathWithExt(process.argv, '.ibac');
pendingIbcxPath = extractPathWithExt(process.argv, '.ibcx');

function extractWebConnectPath(argv) {
  return (
    osFiles.fileArgWithExt(argv, '.qbo') ||
    osFiles.fileArgWithExt(argv, '.ofx') ||
    osFiles.fileArgWithExt(argv, '.qfx')
  );
}

pendingWebConnectPath = extractWebConnectPath(process.argv);

/** A Web Connect (.qbo / .ofx / .qfx) file waiting for the Banking page to take once by token. */
let webConnectToImport = null;

function deliverPendingWebConnect() {
  if (!pendingWebConnectPath || !mainWindow || openingCompany) return;
  const filePath = pendingWebConnectPath;
  pendingWebConnectPath = null;
  if (startScreenMode || !serverUrl) {
    dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: 'Open your company file first',
      detail:
        `${path.basename(filePath)} is a Web Connect bank statement. Open your company file, ` +
        'then double-click the file again or drop it onto Banking.',
    });
    return;
  }
  if (remoteHostOrigin) {
    dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: 'Import from Banking when connected to a host',
      detail:
        `${path.basename(filePath)} is a Web Connect bank statement. Because this computer is connected to a multi-user host, ` +
        'open Banking and choose or drop the file there to import it.',
    });
    return;
  }
  webConnectToImport = { token: crypto.randomBytes(12).toString('hex'), path: filePath };
  navigate(`/banking?webconnectToken=${webConnectToImport.token}`);
}

ipcMain.handle('webConnect:takePending', (e, token) => {
  if (!fromLocalApp(e) || !webConnectToImport || typeof token !== 'string' || token !== webConnectToImport.token) return null;
  const filePath = webConnectToImport.path;
  webConnectToImport = null;
  try {
    const buf = fs.readFileSync(filePath);
    // Banks often export Windows-1252; decode as UTF-8 when valid, otherwise fall back to latin1.
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      content = new TextDecoder('windows-1252').decode(buf);
    }
    return { filename: path.basename(filePath), content };
  } catch (err) {
    return { filename: path.basename(filePath), error: openErrorText(err) };
  }
});

function deliverPendingIbac() {
  if (!pendingIbacPath || !mainWindow || openingCompany) return;
  const filePath = pendingIbacPath;
  pendingIbacPath = null;
  openAccountantCopyFlow(filePath).catch((err) => console.error('[accountant copy] open:', err));
}

/** The changes file the Accountant's Copy page takes (once) for the token it was opened with. */
let changesToImport = null;

function deliverPendingIbcx() {
  if (!pendingIbcxPath || !mainWindow || openingCompany) return;
  const filePath = pendingIbcxPath;
  pendingIbcxPath = null;
  if (startScreenMode || !serverUrl || remoteHostOrigin) {
    dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: "Open your company file first",
      detail:
        `${path.basename(filePath)} holds your accountant's changes. Open the company file the Accountant's Copy was made from, ` +
        "then open the changes file again (double-click it, or Accountant > Accountant's Copy > Import Accountant's Changes).",
    });
    return;
  }
  changesToImport = { token: crypto.randomBytes(12).toString('hex'), path: filePath };
  navigate(`/accountant/accountants-copy?changes=${changesToImport.token}`);
}

ipcMain.handle('accountantCopy:open', async (e) => {
  if (!fromLocalApp(e)) return false;
  const res = await dialog.showOpenDialog(parentWindow(), {
    title: "Open Accountant's Copy",
    filters: [{ name: "Accountant's Copy Transfer File", extensions: ['ibac'] }],
    properties: ['openFile'],
    defaultPath: app.getPath('documents'),
  });
  if (res.canceled || !res.filePaths[0]) return false;
  await openAccountantCopyFlow(res.filePaths[0]);
  return true;
});

ipcMain.handle('accountantCopy:takePendingChanges', (e, token) => {
  if (!fromLocalApp(e) || !changesToImport || typeof token !== 'string' || token !== changesToImport.token) return null;
  const filePath = changesToImport.path;
  changesToImport = null;
  try {
    return { name: path.basename(filePath), text: fs.readFileSync(filePath, 'utf8') };
  } catch (err) {
    return { name: path.basename(filePath), error: openErrorText(err) };
  }
});

app.on('open-file', (event, filePath) => {
  const lower = (filePath || '').toLowerCase();
  if (lower.endsWith('.ibac')) {
    event.preventDefault();
    pendingIbacPath = filePath;
    deliverPendingIbac();
    return;
  }
  if (lower.endsWith('.ibcx')) {
    event.preventDefault();
    pendingIbcxPath = filePath;
    deliverPendingIbcx();
    return;
  }
  if (lower.endsWith('.ironbooks')) {
    event.preventDefault();
    if (app.isReady() && mainWindow) openCompanyFromOs(filePath);
    else pendingCompanyPath = path.resolve(filePath);
    return;
  }
  if (lower.endsWith('.bkp')) {
    event.preventDefault();
    pendingBkpPath = filePath;
    deliverPendingBkp();
    return;
  }
  if (lower.endsWith('.qbo')) {
    event.preventDefault();
    pendingWebConnectPath = filePath;
    deliverPendingWebConnect();
    return;
  }
  if (lower.endsWith('.ofx')) {
    event.preventDefault();
    pendingWebConnectPath = filePath;
    deliverPendingWebConnect();
    return;
  }
  if (lower.endsWith('.qfx')) {
    event.preventDefault();
    pendingWebConnectPath = filePath;
    deliverPendingWebConnect();
    return;
  }
  if (!filePath || !lower.endsWith('.bka')) return;
  event.preventDefault();
  pendingBkaPath = filePath;
  deliverPendingBka();
});

// ---------------------------------------------------------------------------
// App config (JSON in userData/config.json)
//
//   backupIntervalHours  initial scheduled auto-backup cadence for a company file that has no
//                        backup settings yet (passed to the server as BKA_BACKUP_INTERVAL_HOURS;
//                        0/negative = off). The schedule itself now lives with each company
//                        file and is changed on the Back Up & Restore page; the server process
//                        runs it (lib/services/backupSchedule.ts).
//   companyFile          the active single company file ("ABC Company.ironbooks"); while set it
//                        wins over dataDir. Opened into a working copy on this computer
//                        (electron/companySession.js) and saved back to the file.
//   dataDir              active company folder (older format), used when companyFile is not set;
//                        the BKA_DATA_DIR env var overrides both for one launch
//   recentCompanies      most-recently-opened company files and folders (File menu)
//   lastUsers            { <company file path>: user name } — the sign-in screen pre-fills the
//                        user name last used for that file on this computer, like QuickBooks
//   cloudWarned          company files in a cloud-sync folder already told about sharing them
//                        (confirmCompanyFileLocation asks once per file)
//   remotePin / remoteFile  multi-user client of a company file on the shared drive: the host's
//                        certificate fingerprint and the company file it is hosting
//   hosting              multi-user hosting { enabled, port, tls, bindAll } — bindAll (listen
//                        on every interface instead of only the Tailscale address) is never
//                        set by the UI; it must be edited in deliberately
//   remoteHost           when set, open the company hosted at this tailnet/LAN URL instead of a
//                        local company file (File > Open company on host… / Disconnect)
//   sandbox              { dir, realDir } while the active file (dataDir) is a "Try it on a copy"
//                        sandbox copy of realDir (see the sandbox section below)
// ---------------------------------------------------------------------------

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {}; // missing/corrupt config: defaults
  }
}

function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  try {
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    // Temp file + rename: a crash or power cut mid-write must not leave a cut-off config.json
    // (it would read as empty: which company file was open, recent files, hosting… all gone).
    const tmp = `${configPath()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, configPath());
  } catch (err) {
    console.error('[config] save failed:', err);
  }
  return next;
}

// Company files this computer already knew before company files needed its approval for internet
// services (electron/knownFiles.js, lib/net/fileTrust.ts). Noted once, when this version first
// starts — here, before anything below can add a file someone just sent (a double-clicked file is
// put in Recent Companies at start-up) — and named to the company server of such a file.
const knownFiles = require('./knownFiles');

function noteFilesKnownBeforeApprovals() {
  if (!gotSingleInstanceLock) return; // a second launch: the running app owns config.json
  let cfg = {};
  try {
    if (fs.existsSync(configPath())) cfg = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return; // there but unreadable right now: noted at a later start, never from an empty list
  }
  const patch = knownFiles.snapshotPatch(cfg, {
    companiesRoot: companiesRoot(),
    listDir: (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []),
  });
  if (patch) saveConfig(patch);
}
noteFilesKnownBeforeApprovals();

/** BKA_FILE_KNOWN_HERE for the company server on `dataDir`: that folder when it was known here, else ''. */
function fileKnownHereEnv(dataDir) {
  // Without this computer's secret nothing can be stamped: the entry waits for a later start.
  if (!deviceVaultSecret()) return '';
  const manifest = openFile ? companyFileFormat.readCompanyManifest(openFile.path) : null;
  const r = knownFiles.knownHere(loadConfig(), openFile ? openFile.path : dataDir, {
    saveId: manifest && typeof manifest.saveId === 'string' ? manifest.saveId : null,
  });
  if (r.patch) saveConfig(r.patch);
  return r.known ? dataDir : '';
}

const RECENT_COMPANIES_KEEP = 8;

/** Put `dir` at the front of the recent-companies list (deduped, capped). */
function rememberRecentCompany(dir) {
  const cfg = loadConfig();
  const recents = [dir, ...(Array.isArray(cfg.recentCompanies) ? cfg.recentCompanies : [])]
    .filter((d, i, arr) => typeof d === 'string' && arr.indexOf(d) === i)
    .slice(0, RECENT_COMPANIES_KEEP);
  saveConfig({ recentCompanies: recents });
  return recents;
}

/**
 * Make `location` (a single company file, or an older company folder) the active company file and
 * open it: from "No Company Open" in the same window, at once (relaunchApp -> openInWindow);
 * with a company file open, by relaunching into it — the one open now is saved, backed up and
 * released on the way out (before-quit).
 */
function openCompany(location, extra = {}) {
  // In the sandbox the practice copy is open: switching files from here kept the sandbox flag and
  // ran the new file with no lock and no working copy. Leave the sandbox first (as Close Company).
  if (sandboxActive()) {
    dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: 'Leave the sandbox first',
      detail: 'This is a practice copy. Leave the sandbox (File menu), then open the other company file.',
    });
    return;
  }
  // Opening a local file leaves any remote host, and ends "No Company Open" — once the file open
  // now has closed (relaunchApp).
  const single = companyFile.isSingleFile(location);
  rememberRecentCompany(location);
  relaunchApp({
    ...(single ? { companyFile: location } : { dataDir: location, companyFile: null }),
    remoteHost: null,
    remotePin: null,
    remoteFile: null,
    companyClosed: false,
    ...extra,
  });
}

/** The user name last used to sign in to `location` on this computer (sign-in screen pre-fill). */
function lastUserFor(location) {
  const users = loadConfig().lastUsers;
  const v = users && typeof users === 'object' ? users[location] : null;
  return typeof v === 'string' && v ? v : null;
}

function rememberLastUser(location, name) {
  const users = loadConfig().lastUsers;
  const next = { ...(users && typeof users === 'object' ? users : {}), [location]: name };
  // Keep it small: the most recent dozen files.
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - 12))) delete next[k];
  saveConfig({ lastUsers: next });
}

// ---------------------------------------------------------------------------
// Window-state persistence (size/position/maximized) via JSON in userData
// ---------------------------------------------------------------------------

function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function loadWindowState() {
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), 'utf8'));
    if (
      raw &&
      Number.isFinite(raw.width) && Number.isFinite(raw.height) &&
      raw.width >= 400 && raw.height >= 300
    ) {
      return raw;
    }
  } catch {
    // missing/corrupt state file — fall back to defaults
  }
  return null;
}

/** Is the saved rectangle at least partially on a connected display? */
function boundsVisible(state) {
  if (!Number.isFinite(state.x) || !Number.isFinite(state.y)) return false;
  try {
    const { screen } = require('electron');
    return screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      return (
        state.x < a.x + a.width && state.x + state.width > a.x &&
        state.y < a.y + a.height && state.y + state.height > a.y
      );
    });
  } catch {
    return false;
  }
}

function saveWindowState(win) {
  try {
    if (!win || win.isDestroyed()) return;
    const maximized = win.isMaximized();
    // getNormalBounds = the restored rectangle even while maximized/fullscreen.
    const bounds = win.getNormalBounds();
    fs.writeFileSync(
      windowStatePath(),
      JSON.stringify({ ...bounds, maximized }, null, 2),
    );
  } catch (err) {
    console.error('[window-state] save failed:', err);
  }
}

/** Debounced save on move/resize so we survive crashes, not just clean closes. */
function trackWindowState(win) {
  let timer = null;
  const queueSave = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => saveWindowState(win), 500);
  };
  win.on('resize', queueSave);
  win.on('move', queueSave);
  win.on('close', () => {
    if (timer) clearTimeout(timer);
    saveWindowState(win);
  });
}

// ---------------------------------------------------------------------------
// Quit-time auto-backup (versioned, keep last N in the company file's backup folder)
//
// The main process has no session cookie, so it authenticates with the per-launch
// internal token against POST /api/dashboard/auto-backup?save=1 (same trusted-local pattern
// as the launch-time recurring run). The SERVER writes the .bka into the backup folder
// (default userData/backups, passed as BKA_BACKUP_DIR), records it in the backup history,
// rotates to the configured number of versions and skips when nothing changed since the
// last backup. In dev the server was not spawned by us, the token will not match, and the
// backup is skipped with a log line.
// ---------------------------------------------------------------------------

/** The existing backups folder: default destination for versioned backups. */
function backupsDir() {
  const dir = path.join(app.getPath('userData'), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function runAutoBackup() {
  // Pre-history versions wrote `auto-backup-<ts>.bka` here and rotated them in this process;
  // the server's rotation only touches files in a company file's history, so keep pruning
  // those legacy files to the newest 10 (as the old AUTO_BACKUP_KEEP did).
  const legacyRemoved = pruneLegacyAutoBackups(backupsDir());
  if (legacyRemoved.length) console.log(`[auto-backup] removed ${legacyRemoved.length} old-style backup(s)`);
  if (!serverUrl || remoteHostOrigin) return; // a client never backs up the host's file
  // Sandbox mode: auto-backups are of the REAL file only, never of a practice copy (the server
  // refuses too). The real file is backed up as usual once the user leaves the sandbox.
  if (sandboxActive()) return;
  const res = await shellFetch(serverUrl, '/api/dashboard/auto-backup?save=1', {
    method: 'POST',
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${body}`.trim());
  }
  const result = await res.json().catch(() => ({}));
  if (result.status === 'created') console.log(`[auto-backup] wrote ${result.path} (${result.sizeBytes} bytes)`);
  else console.log('[auto-backup] skipped: nothing changed since the last backup');
}

function companiesRoot() {
  return path.join(app.getPath('userData'), 'companies');
}

/**
 * Active company data directory, in priority order:
 *  1. BKA_DATA_DIR env var (one-shot override, e.g. scripted/portable launches)
 *  2. config.json dataDir (set by File > Open/New Company / Recent Companies)
 *  3. userData/companies/default (first run)
 */
function activeCompanyDir() {
  const cfg = loadConfig();
  const singleFile = !process.env.BKA_DATA_DIR && typeof cfg.companyFile === 'string' && cfg.companyFile ? cfg.companyFile : null;
  const dir =
    process.env.BKA_DATA_DIR ||
    (openFile && openFile.dataDir) ||
    // A single company file runs on its working copy on this computer (electron/companySession.js).
    (singleFile && companySession.dataDirOf(companySession.workingDirFor(singleFile, workingRoot()))) ||
    (typeof cfg.dataDir === 'string' && cfg.dataDir) ||
    path.join(companiesRoot(), 'default');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The database migrations this app ships (packaged: resources/app/drizzle). */
function migrationsDir() {
  return isDev ? path.join(__dirname, '..', 'drizzle') : path.join(process.resourcesPath, 'app', 'drizzle');
}

/** Where working copies of open company files live (never a roaming profile). */
function workingRoot() {
  return companySession.workingRoot({ userData: app.getPath('userData') });
}

/**
 * The open company file as people know it: the .ironbooks file (or, for an older company, its
 * folder). This is what Recent Companies, Show in Folder and the title bar refer to.
 */
function currentCompanyLocation() {
  if (openFile) return openFile.path;
  const cfg = loadConfig();
  if (!process.env.BKA_DATA_DIR && typeof cfg.companyFile === 'string' && cfg.companyFile) return cfg.companyFile;
  return activeCompanyDir();
}

// ---------------------------------------------------------------------------
// Sandbox mode ("Try it on a copy" - lib/services/sandbox.ts)
//
// The local server makes the copy (POST /api/sandbox: PGlite closed, data dir copied) and
// switches itself to it; the renderer then calls sandbox:entered and the shell relaunches into
// the copy like File > Open Company, with config.sandbox = { dir, realDir } as its flag. While the
// active file is a sandbox / training copy (marker file, electron/companyFile.js) the shell skips
// auto-backups, scheduled reports, multi-user hosting, Recent Companies and update prompts.
// Leaving (discard / keep as training file) is done by the server; sandbox:left relaunches into
// the real file recorded in config.sandbox.realDir - never a path supplied by the renderer.
// ---------------------------------------------------------------------------

function sandboxRoot() {
  // %LOCALAPPDATA%\Ironbooks\Sandboxes, next to the working copies (a sandbox of a protected file
  // is plain text like its working copy: never in the roaming profile). Sandboxes made by earlier
  // versions in <userData>\sandboxes move there (except the one running right now).
  const root = companySession.sandboxRoot({ userData: app.getPath('userData') });
  const sb = loadConfig().sandbox;
  companySession.moveLegacySandboxes(path.join(app.getPath('userData'), 'sandboxes'), root, sb && typeof sb.dir === 'string' ? [sb.dir] : []);
  return root;
}

/** The active company file's sandbox marker (null for a real company file). */
function sandboxActive() {
  if (remoteHostOrigin) return null;
  try {
    const marker = companyFile.readSandboxMarker(activeCompanyDir());
    // A protected training file (filecrypto) says so in its plain listing; its marker is only in
    // the working copy once someone has signed in.
    if (!marker && openFile && openFile.training) return { kind: 'training' };
    return marker;
  } catch {
    return null;
  }
}

/**
 * Before anything opens the active dir: a sandbox copy that no longer exists (discarded while the
 * app was not running it, or deleted by hand) sends the shell back to the real file instead of
 * re-creating an empty folder; a stale flag for a different active file is dropped.
 */
function reconcileSandboxConfig() {
  const cfg = loadConfig();
  const sb = cfg.sandbox;
  if (!sb || typeof sb !== 'object') return;
  if (typeof sb.dir !== 'string' || typeof sb.realDir !== 'string' || cfg.dataDir !== sb.dir) {
    saveConfig({ sandbox: null });
    return;
  }
  if (!fs.existsSync(sb.dir) || !companyFile.readSandboxMarker(sb.dir)) {
    saveConfig({ ...realCompanyConfig(sb), sandbox: null });
  }
}

/** Config that points back at the real company file a sandbox was made from. */
function realCompanyConfig(sb) {
  return typeof sb.realFile === 'string' && sb.realFile ? { companyFile: sb.realFile } : { dataDir: sb.realDir, companyFile: null };
}

function samePath(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

ipcMain.handle('sandbox:entered', (e, dir) => {
  if (!fromLocalApp(e) || typeof dir !== 'string' || !dir) return false;
  const marker = companyFile.readSandboxMarker(dir);
  // Only a sandbox copy of the file this shell has open (the server just made it).
  if (!marker || marker.kind !== 'sandbox') return false;
  if (!isDev && !samePath(marker.realDataDir, activeCompanyDir())) return false;
  // From a single company file, the sandbox runs on a copy of its working copy; leaving goes
  // back to the company file itself (realFile).
  saveConfig({
    dataDir: dir,
    companyFile: null,
    sandbox: { dir, realDir: marker.realDataDir, realFile: openFile ? openFile.path : null },
  });
  setImmediate(() => {
    restartApp();
  });
  return true;
});

ipcMain.handle('sandbox:left', (e, opts) => {
  if (!fromLocalApp(e)) return false;
  const sb = loadConfig().sandbox;
  if (!sb || typeof sb.realDir !== 'string') return false;
  saveConfig({ ...realCompanyConfig(sb), sandbox: null });
  const trainingDir = opts && typeof opts.trainingDir === 'string' ? opts.trainingDir : null;
  const kept = trainingDir ? companyFile.readSandboxMarker(trainingDir) : null;
  // A kept training file shows up under File > Recent Companies (it opens like any other file).
  // A protected one (filecrypto) is a single encrypted company file, its marker inside it.
  const keptFile = !kept && trainingDir ? companyFileFormat.readCompanyManifest(trainingDir) : null;
  if ((kept && kept.kind === 'training') || (keptFile && keptFile.training === true)) rememberRecentCompany(trainingDir);
  rememberRecentCompany(sb.realFile || sb.realDir);
  setImmediate(() => {
    restartApp();
  });
  return true;
});

/** File / Help menu: one click "Try it on a copy" (or "Leave the sandbox" while in one). */
/**
 * File > Close Company (QuickBooks parity): release the company file and show "No Company Open"
 * with the recent files and their locations. The app restarts without loading a file (the usual
 * on-quit auto-backup runs on the way out), so the file can be moved, copied or backed up.
 * Connected to a host, it disconnects.
 */
async function closeCompanyFlow({ skipConfirm = false } = {}) {
  if (sandboxActive()) {
    await dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'info',
      message: 'Leave the sandbox first',
      detail: 'This is a practice copy. Leave the sandbox (File menu), then close the company file.',
    });
    return;
  }
  if (hostingState && !skipConfirm) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'warning',
      message: 'Close the company file?',
      detail: 'You are hosting multi-user access. Teammates who have this company file open will be disconnected.',
      buttons: ['Close Company', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return;
  }
  // The company file is saved and released on the way out (before-quit).
  relaunchApp({ companyClosed: true, remoteHost: null, remotePin: null, remoteFile: null });
}

function sandboxMenuItem() {
  const sb = sandboxActive();
  if (sb && sb.kind === 'sandbox') return { label: 'Leave the Sandbox…', click: () => navigate('/sandbox') };
  if (sb) return { label: 'About This Training File…', click: () => navigate('/sandbox') };
  return {
    label: 'Try It on a Copy (Sandbox)',
    enabled: !remoteHostOrigin,
    click: () => mainWindow?.webContents.send('menu', 'sandbox-start'),
  };
}

// ---------------------------------------------------------------------------
// Single company file ("ABC Company.ironbooks" — QuickBooks .QBW style)
//
// Opening: take the "in use" lock next to the file (electron/companyLock.js), then prepare the
// working copy on this computer (electron/companySession.js) and start the app server on it with
// the company file's location, so it saves back there (lib/services/companyFileSave.ts).
// While open: a heartbeat keeps the lock fresh (and shows who is signed in), and requests from
// other workstations to come in are put to the person here: let them in (multi-user mode on the
// office network), hand the file over, or not now.
// Closing / quitting: the server saves everything to the company file, then the lock is released.
// ---------------------------------------------------------------------------

const LOCK_BEAT_MS = companyLock.HEARTBEAT_MS;
const REQUEST_POLL_MS = 3000;
let lockTimer = null;
let requestTimer = null;
/** Set when another computer took the file over while this one was asleep / off the network. */
let lockLostNoticeShown = false;
/** A company file that was in use when this launch tried to open it: ask for access once the window is up. */
let pendingAccessRequest = null;

function timeOfDay(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function agoText(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'less than a minute ago';
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** Plain-language reason a company file could not be opened. */
function openErrorText(err) {
  if (err && err.code === 'NEWER_FORMAT') return err.message;
  // Protected with passwords (filecrypto): a damaged or altered entry, or no key to open it.
  if (err && (err.code === 'TAMPERED' || err.code === 'SEALED' || err.code === 'PROTECTED')) return err.message;
  if (err && err.code === 'READ_ONLY_LOCATION') return err.message;
  if (err && err.name === 'NotACompanyFileError') return err.message;
  if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
    return 'The file or the folder it is in can no longer be found. If it is on a file server, check the connection.';
  }
  if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
    return 'Windows did not allow Ironbooks to read or write the company file or its folder. Check that you have permission to change files in that folder.';
  }
  return String((err && err.message) || err);
}

/** The person who opens a file after its holder stopped responding: open it here anyway? */
async function confirmTakeOver(filePath, holder) {
  const owner = holder.owner || {};
  // Our own crash on this computer: the working copy here has everything; just carry on.
  if (holder.sameComputer && owner.osUser === companyLock.whoAmI().osUser) return true;
  const name = companyFile.locationName(filePath);
  const unsaved = owner.unsavedSince
    ? `Changes made there after ${timeOfDay(owner.unsavedSince)} may not have reached the company file yet. They are kept on ${owner.computer || 'that computer'}: open the company file there first and Ironbooks will save them.\n\n`
    : '';
  const { response } = await dialog.showMessageBox(parentWindow(), {
    noLink: true,
    type: 'warning',
    message: `${name} was open on ${companyLock.describeOwner(owner)}, but that computer stopped responding ${agoText(holder.ageMs)}.`,
    detail:
      unsaved +
      'If that computer crashed, lost its network connection or was turned off, you can open the company file here. If someone is still working in it there, their next changes will be kept as a separate copy instead of being saved into the file.',
    buttons: ['Open It Here', 'Cancel'],
    defaultId: owner.unsavedSince ? 1 : 0,
    cancelId: 1,
  });
  return response === 0;
}

/** Unsaved changes on this computer can't be combined with a newer save: keep them apart? */
async function confirmConflict(filePath, state, manifest, reason) {
  const name = companyFile.locationName(filePath);
  if (reason === 'behind') {
    // The working copy on this computer is OLDER than the company file (the computer lost power or
    // restarted before its last writes reached the disk): it is never saved over the company file.
    const { response } = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'warning',
      message: `Ironbooks closed unexpectedly the last time ${name} was open on this computer.`,
      detail:
        'The copy of the books on this computer is missing some of the work that was already saved into the company file (the computer may have lost power or restarted). ' +
        'Ironbooks will open the company file as it was last saved, so nothing saved is lost.\n\n' +
        'The copy from this computer is kept as a separate company file next to this one (its name says "unsaved changes"), in case it holds anything the company file does not. You can open it later to compare.',
      buttons: ['Open the Company File', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    return response === 0;
  }
  const sb = manifest && manifest.savedBy;
  const by = sb ? ` from ${sb.appUser ? `${sb.appUser} on ` : ''}${sb.computer || 'another computer'}` : '';
  const when = state.unsavedSince ? ` around ${timeOfDay(state.unsavedSince)} on ${new Date(state.unsavedSince).toLocaleDateString()}` : '';
  const { response } = await dialog.showMessageBox(parentWindow(), {
    noLink: true,
    type: 'warning',
    message: `This computer has changes to ${name} that were never saved into the company file.`,
    detail:
      `They were made${when}. Since then the company file was saved${by}, so the two can't be combined automatically.\n\n` +
      'Ironbooks will keep your unsaved changes as a separate company file next to this one (its name says "unsaved changes"), then open the company file as it is now. Compare the two and re-enter what is missing.',
    buttons: ['Keep My Changes as a Copy and Open', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  });
  return response === 0;
}

/**
 * Open the single company file `filePath` for this launch: lock it (asking what to do when the
 * holder stopped responding), and prepare the working copy. Returns true when it is open; false
 * when not (the reason already shown, or pendingAccessRequest set to ask the holder for access).
 */
async function openSingleFileForLaunch(filePath) {
  if (!fs.existsSync(filePath)) {
    await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'warning',
      message: `Ironbooks can't find ${path.basename(filePath)}`,
      detail: `It was at:\n${filePath}\n\nIf it is on a file server or a USB drive, check that it is connected. Otherwise it may have been moved or renamed: use File > Open or Restore Company to find it.`,
      buttons: ['OK'],
    });
    return false;
  }
  // Started for an agent with no window: the lock says so, instead of naming the last person.
  const info = { appVersion: app.getVersion(), appUser: agentServiceHidden ? agentService.LOCK_USER : lastUserFor(filePath) };
  let res;
  try {
    res = companyLock.acquire(filePath, info);
    if (!res.ok && res.holder && res.holder.stale) {
      if (!(await confirmTakeOver(filePath, res.holder))) return false;
      res = companyLock.takeOver(filePath, res.holder, info);
    }
  } catch (err) {
    dialog.showErrorBox('Ironbooks could not open the company file', openErrorText(err));
    return false;
  }
  if (!res.ok) {
    pendingAccessRequest = { filePath, holder: res.holder };
    return false;
  }
  const lock = res.lock;
  let prep;
  try {
    prep = await companySession.prepareWorkingCopy(filePath, {
      root: workingRoot(),
      appVersion: app.getVersion(),
      // A file a newer Ironbooks saved is refused before its working copy is touched.
      knownSchemaAt: companySession.latestMigrationAt(migrationsDir()),
      onConflict: ({ state, manifest, reason }) => confirmConflict(filePath, state, manifest, reason),
    });
  } catch (err) {
    companyLock.release(lock);
    dialog.showErrorBox(`Ironbooks could not open ${path.basename(filePath)}`, openErrorText(err));
    return false;
  }
  if (prep.plan === 'cancelled') {
    companyLock.release(lock);
    return false;
  }
  openFile = {
    path: filePath,
    lock,
    workDir: prep.workDir,
    dataDir: prep.dataDir,
    plan: prep.plan,
    appUser: info.appUser,
    conflictCopy: prep.conflictCopy || null,
    // A file protected with passwords: the shell never has its key, so the server starts sealed
    // and the sign-in decrypts it ('extract' / 'conflict' / 'key' — electron/companySession.js).
    sealed: prep.sealed || null,
    training: Boolean(prep.manifest && prep.manifest.training),
    keptOnThisComputer: prep.keptOnThisComputer || null,
    // Unsaved changes in books that would not start: set aside on this computer, not copied out.
    damagedCopy: prep.damagedCopy || null,
    // Unsaved work made through another path to this same file (mapped drive vs UNC path).
    otherPathCopies: prep.otherPathCopies || [],
    otherPathUnsaved: prep.otherPathUnsaved || [],
  };
  try {
    companySession.pruneWorkingCopies(workingRoot(), [prep.workDir]);
  } catch {
    /* housekeeping only */
  }
  return true;
}

/** Server-side save status, asked with the internal token (null when unknown). */
async function companySaveStatus() {
  if (!serverUrl || remoteHostOrigin) return null;
  try {
    const res = await shellFetch(serverUrl, '/api/company-file/status', {
      signal: AbortSignal.timeout(5000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

/** Keep the lock fresh and tell the shared drive who is in the file and whether it is saved. */
async function lockHeartbeat() {
  if (!openFile || openFile.lost) return;
  const status = await companySaveStatus();
  const lan = Boolean(hostingState && hostingState.lan);
  const patch = {
    appUser: openFile.appUser || null,
    mode: lan ? 'multi' : 'single',
    host: lan ? { urls: hostingState.urls, fingerprint: hostingState.fingerprint } : null,
    ...(lan ? {} : { joinPolicy: 'ask' }),
    ...(status ? { unsavedSince: status.unsavedSince || null, lastSavedAt: status.lastSavedAt || null } : {}),
  };
  const beat = companyLock.heartbeat(openFile.lock, patch);
  if (beat.lost) {
    openFile.lost = beat.holder || { owner: null };
    showLockLost(beat.holder);
  }
}

async function showLockLost(holder) {
  // Running for an agent with nobody there: the file is someone else's now. Close.
  if (agentServiceHidden) {
    quitAgentService('the company file was opened on another computer');
    return;
  }
  if (lockLostNoticeShown || !mainWindow) return;
  lockLostNoticeShown = true;
  const name = companyFile.locationName(openFile ? openFile.path : '');
  const { response } = await dialog.showMessageBox(mainWindow, {
    noLink: true,
    type: 'warning',
    message: `${companyLock.describeOwner(holder && holder.owner)} has opened ${name}.`,
    detail:
      'This computer stopped responding for a while (it may have been asleep or off the network), so the company file was opened somewhere else. To protect their work, Ironbooks stopped saving here. ' +
      'Changes you made here since the last save are kept on this computer; when you open the company file again, Ironbooks keeps them as a separate copy so nothing is lost.',
    buttons: ['Close Company', 'Keep This Window Open'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) closeCompanyFlow({ skipConfirm: true });
}

/** Start the heartbeat and the request watch for the open company file. */
function startLockMaintenance() {
  if (!openFile || lockTimer) return;
  lockTimer = setInterval(() => {
    lockHeartbeat().catch((err) => console.warn('[lock] heartbeat failed:', err && err.message));
  }, LOCK_BEAT_MS);
  requestTimer = setInterval(() => {
    serviceAccessRequests().catch((err) => console.warn('[lock] access requests:', err && err.message));
  }, REQUEST_POLL_MS);
  lockHeartbeat().catch(() => {});
}

function stopLockMaintenance() {
  if (lockTimer) clearInterval(lockTimer);
  if (requestTimer) clearInterval(requestTimer);
  lockTimer = null;
  requestTimer = null;
}

const answeredRequests = new Set();
let answeringRequest = false;

/** "Bob on BACK-OFFICE" for a request. */
function describeRequester(req) {
  return companyLock.describeOwner({ appUser: req.appUser, osUser: req.osUser, computer: req.computer });
}

async function serviceAccessRequests() {
  if (!openFile || openFile.lost || answeringRequest || !mainWindow) return;
  const req = companyLock.pendingRequests(openFile.lock).find((r) => !answeredRequests.has(r.id));
  if (!req) return;
  answeredRequests.add(req.id);
  // Running for an agent with nobody at this computer: the person asking gets the file at once
  // (Hand It Over). Quitting saves the books into the company file and releases it.
  if (agentServiceHidden) {
    companyLock.respond(openFile.lock, req.id, { decision: 'handoff' });
    quitAgentService('another computer asked for the company file');
    return;
  }
  // Already letting people on the network join without asking: answer at once.
  const owner = openFile.lock.owner || {};
  if (hostingState && hostingState.lan && owner.joinPolicy === 'open') {
    companyLock.respond(openFile.lock, req.id, {
      decision: 'multi',
      host: { urls: hostingState.urls, fingerprint: hostingState.fingerprint },
    });
    return;
  }
  answeringRequest = true;
  try {
    await answerAccessRequest(req);
  } finally {
    answeringRequest = false;
  }
}

async function answerAccessRequest(req) {
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.flashFrame(true);
  mainWindow.focus();
  const name = companyFile.locationName(openFile.path);
  // The person asking can give up (Cancel, or the request runs out): the question closes then, so
  // nobody hands the company file over to a computer that is no longer waiting for it.
  const lock = openFile.lock;
  const stillAsking = () => companyLock.pendingRequests(lock).some((r) => r.id === req.id);
  const asking = new AbortController();
  const watch = setInterval(() => {
    if (!openFile || !stillAsking()) asking.abort();
  }, 2000);
  let answer;
  try {
    answer = await dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'question',
      message: `${describeRequester(req)} wants to open ${name}.`,
      detail:
        'Let them in: you both work in the company file at the same time (multi-user mode). They sign in with their own user name and password, and this computer serves the file to them, so keep Ironbooks open here while they work.\n\n' +
        'Hand it over: Ironbooks saves the company file, closes it here and opens it on their computer.',
      buttons: ['Let Them In', 'Hand It Over', 'Not Now'],
      defaultId: 0,
      cancelId: 2,
      checkboxLabel: 'Let others on this network join without asking until I close the company file',
      signal: asking.signal,
    });
  } finally {
    clearInterval(watch);
  }
  const { response, checkboxChecked } = answer;
  mainWindow.flashFrame(false);
  if (!openFile) return;
  if (asking.signal.aborted || !stillAsking()) return; // they stopped waiting
  if (response === 0) {
    const st = await setHosting(true, { quiet: true, lan: true });
    if (!st.hosting || !st.lan) {
      companyLock.respond(openFile.lock, req.id, { decision: 'deny', message: 'Multi-user mode could not be turned on.' });
      dialog.showErrorBox('Could not turn on multi-user mode', st.error || 'Multi-user access could not be started on this computer.');
      return;
    }
    companyLock.respond(openFile.lock, req.id, { decision: 'multi', host: { urls: st.urls, fingerprint: st.fingerprint } });
    companyLock.heartbeat(openFile.lock, {
      mode: 'multi',
      host: { urls: st.urls, fingerprint: st.fingerprint },
      joinPolicy: checkboxChecked ? 'open' : 'ask',
    });
  } else if (response === 1) {
    companyLock.respond(openFile.lock, req.id, { decision: 'handoff' });
    closeCompanyFlow({ skipConfirm: true });
  } else {
    companyLock.respond(openFile.lock, req.id, { decision: 'deny' });
  }
}

/**
 * Probe a host that serves its own certificate: reachable, and the certificate is the pinned one.
 * Resolves true/false.
 */
function probePinnedHost(origin, pin) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(origin);
    } catch {
      resolve(false);
      return;
    }
    const req = require('node:https').request(
      { host: u.hostname, port: u.port || 443, path: '/login', method: 'GET', rejectUnauthorized: false, timeout: 4000 },
      (res) => {
        const cert = res.socket.getPeerCertificate();
        const fp = cert && cert.fingerprint256 ? cert.fingerprint256.replace(/:/g, '').toLowerCase() : '';
        res.resume();
        resolve(fp === pin);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

/** Connect to the computer hosting `filePath` (multi-user mode) and relaunch as its client. */
/**
 * The code both computers show for a host certificate: the start of its fingerprint, 20 hex
 * characters (80 bits — far beyond what anyone could match by making certificates until one
 * fits) in groups of five for reading aloud. The host's Company → Multi-user page shows the same
 * string (hostingStatus). Pins saved in config.json hold the whole fingerprint, so nothing saved
 * changes.
 */
const CONNECTION_CODE_CHARS = 20;
function connectionCode(pin) {
  const hex = String(pin || '').replace(/[^0-9a-f]/gi, '').toUpperCase().slice(0, CONNECTION_CODE_CHARS);
  return hex.match(/.{1,5}/g)?.join('-') || '';
}

/**
 * The host address and certificate pin come from the lock folder on the SHARED drive, which anyone
 * who can write there could forge (their own computer and certificate). The first time this
 * computer joins this file — or when the host's certificate changed — show the connection code and
 * ask the person to check it with the host's screen (Company → Multi-user). Remembered per file.
 */
async function confirmHostPin(filePath, pin) {
  const known = loadConfig().hostPins;
  const pins = known && typeof known === 'object' ? known : {};
  if (pins[filePath] === pin) return true;
  const changed = typeof pins[filePath] === 'string';
  const { response } = await dialog.showMessageBox(parentWindow(), {
    noLink: true,
    type: changed ? 'warning' : 'question',
    message: changed ? 'The computer hosting this company file has changed' : 'Check the host computer before joining',
    detail:
      `Connection code: ${connectionCode(pin)}\n\n` +
      'On the computer that has the company file open, go to Company → Multi-user and check that it shows the same code. ' +
      'Only join if it matches — otherwise someone else may be pretending to be that computer, and would see your sign-in.',
    buttons: ['The code matches — Join', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  });
  if (response !== 0) return false;
  const next = { ...pins, [filePath]: pin };
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - 24))) delete next[k];
  saveConfig({ hostPins: next });
  return true;
}

async function joinHostedFile(filePath, host) {
  const urls = (host && Array.isArray(host.urls) ? host.urls : []).filter((u) => typeof u === 'string');
  const pin = host && typeof host.fingerprint === 'string' ? host.fingerprint.toLowerCase() : '';
  if (pin && !(await confirmHostPin(filePath, pin))) return false;
  for (const url of urls) {
    const n = hostingCore.normalizeHostAddress(url);
    if (!n.ok || !pin) continue;
    if (await probePinnedHost(n.origin, pin)) {
      rememberRecentCompany(filePath);
      // The host is the next launch's only once the file open here has been saved and closed
      // (before-quit): if that save fails and the person keeps working, they stay in their file.
      relaunchApp({ remoteHost: n.origin, remotePin: pin, remoteFile: filePath, lastRemoteHost: n.origin, companyClosed: false });
      return true;
    }
  }
  await dialog.showMessageBox(parentWindow(), {
    noLink: true,
    type: 'warning',
    message: "Couldn't connect to the computer that has the company file open",
    detail:
      `Tried ${urls.join(', ') || 'no address'}.\n\nBoth computers must be on the same network, and the other computer's firewall must allow Ironbooks (Windows asks the first time multi-user mode is turned on there; choose Allow on private networks).`,
    buttons: ['OK'],
  });
  return false;
}

/**
 * Someone else has `filePath` open: offer to ask them to let this computer in, wait for the
 * answer, and act on it (join in multi-user mode, open after they hand it over, or explain).
 */
async function askForAccessFlow(filePath, holder) {
  const owner = (holder && holder.owner) || {};
  const name = companyFile.locationName(filePath);
  const since = owner.openedAt ? ` since ${timeOfDay(owner.openedAt)}` : '';
  const canJoin = owner.mode === 'multi' && owner.joinPolicy === 'open' && owner.host && Array.isArray(owner.host.urls);
  const { response } = await dialog.showMessageBox(parentWindow(), {
    noLink: true,
    type: 'info',
    message: `${name} is open on another computer.`,
    detail:
      `${companyLock.describeOwner(owner)} has had it open${since}.\n\n` +
      (canJoin
        ? 'They have turned on multi-user mode, so you can join now. You will sign in with your own user name and password.'
        : 'Only one computer works in a company file at a time unless the person using it lets others in. Ask them now: they will see your request on their screen and can let you in or hand the file over.'),
    buttons: canJoin ? ['Join', 'Cancel'] : ['Ask to Come In', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response !== 0) return;
  if (canJoin) {
    await joinHostedFile(filePath, owner.host);
    return;
  }
  let id;
  try {
    id = companyLock.requestAccess(filePath, { appUser: lastUserFor(filePath) });
  } catch (err) {
    // They closed it while the question was on screen: it is free, open it.
    if (err && err.code === 'NOT_IN_USE') {
      openCompany(filePath);
      return;
    }
    dialog.showErrorBox('Could not send the request', openErrorText(err));
    return;
  }
  const who = companyLock.describeOwner(owner);
  const waiting = require('./waitPrompt').showWaiting(mainWindow, {
    title: `Asking ${who}…`,
    message: `Your request to open ${name} is on their screen. This window closes when they answer.`,
  });
  let cancelled = false;
  waiting.cancelled.then(() => {
    cancelled = true;
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + 3 * 60_000;
  let outcome = 'timeout';
  let answer = null;
  while (!cancelled && Date.now() < deadline) {
    await sleep(1000);
    answer = companyLock.readResponse(filePath, id);
    if (answer) {
      outcome = answer.decision;
      break;
    }
    if (!companyLock.readHolder(filePath)) {
      outcome = 'free'; // they closed the company file meanwhile
      break;
    }
  }
  if (!cancelled && outcome === 'handoff') {
    waiting.setMessage(`${who} is saving and closing ${name}…`);
    const until = Date.now() + 2 * 60_000;
    while (!cancelled && Date.now() < until && companyLock.readHolder(filePath)) await sleep(1000);
    outcome = companyLock.readHolder(filePath) ? 'stuck' : 'free';
  }
  waiting.close();
  companyLock.cancelRequest(filePath, id);
  if (cancelled) return;
  if (outcome === 'multi') {
    await joinHostedFile(filePath, answer.host);
  } else if (outcome === 'free') {
    openCompany(filePath);
  } else if (outcome === 'deny') {
    await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: `${who} can't let you in right now.`,
      detail: answer && answer.message ? answer.message : 'Try again later, or ask them to close the company file when they are done.',
      buttons: ['OK'],
    });
  } else {
    await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: outcome === 'stuck' ? `${name} is still open on ${owner.computer || 'the other computer'}.` : `${who} hasn't answered.`,
      detail: 'They may be away from their desk. Try again in a little while, or ask them directly.',
      buttons: ['OK'],
    });
  }
}

/** A fetch that failed because the connection was dropped or refused, with no answer at all. */
function connectionDropped(err) {
  const code = err && err.cause && (err.cause.code || err.cause.errno);
  return ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'].includes(code);
}

/**
 * Save the open company file into itself and close it (quitting, switching files, Close
 * Company). Resolves true to go on; false when the person chose to keep working because the
 * save failed. With unsaved changes left behind, the lock is kept (it goes stale), so the next
 * person to open the file is told that changes may still be on this computer.
 */
async function closeOpenCompanyFile() {
  if (!openFile) return true;
  stopLockMaintenance();
  if (openFile.lost) {
    // Someone else has it now: nothing of ours to release or save into it. The server still
    // records what is only here as unsaved (the next open here keeps it as a separate copy).
    if (serverUrl && !isDev) {
      await shellFetch(serverUrl, '/api/company-file/close', {
        method: 'POST',
        signal: AbortSignal.timeout(60_000),
      }).catch(() => {});
    }
    return true;
  }
  if (!serverUrl || isDev) {
    companyLock.release(openFile.lock);
    return true;
  }
  // A connection the server dropped before it answered anything (a server just started and still
  // busy loading) is tried again by itself a few times, over about 7 seconds, before anyone is
  // asked: nothing was saved or changed by a request that got no answer.
  let connectionRetries = 0;
  for (;;) {
    let data = {};
    let ok = false;
    try {
      const res = await shellFetch(serverUrl, '/api/company-file/close', {
        method: 'POST',
        signal: AbortSignal.timeout(10 * 60_000),
      });
      data = await res.json().catch(() => ({}));
      ok = res.ok && data.ok !== false;
    } catch (err) {
      data = { error: String((err && err.message) || err) };
      if (connectionRetries < 3 && connectionDropped(err)) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** connectionRetries));
        connectionRetries += 1;
        continue;
      }
    }
    if (ok) {
      if (data.unsavedKept) {
        // A protected file nobody signed in to this time, with unsaved work from an earlier session
        // on this computer: it could not be saved (it is never decrypted without a sign-in). Leave
        // the lock in place as "unsaved" (it goes stale), so whoever opens the file next is warned.
        companyLock.heartbeat(openFile.lock, { unsavedSince: new Date().toISOString() });
        return true;
      }
      companyLock.release(openFile.lock);
      return true;
    }
    if (agentServiceHidden || sessionEnding) {
      // Nobody to ask (running hidden for an agent, or Windows is signing out or shutting down and
      // a question would only hold that up): close anyway. The changes stay on this computer and
      // the lock is left as "unsaved" (it goes stale), so whoever opens the file next is warned.
      companyLock.heartbeat(openFile.lock, { unsavedSince: new Date().toISOString() });
      return true;
    }
    const { response } = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'warning',
      message: `Ironbooks couldn't save ${companyFile.locationName(openFile.path)} to the company file.`,
      detail:
        `${data.error || 'The save did not finish.'}\n\n` +
        'Try Again after checking the connection to the file server. If you close anyway, your changes stay on this computer and are saved the next time you open the company file here.',
      buttons: parentWindow() ? ['Try Again', 'Close Anyway', 'Keep Working'] : ['Try Again', 'Close Anyway'],
      defaultId: 0,
      cancelId: parentWindow() ? 2 : 1,
    });
    if (response === 0) continue;
    if (response === 1) {
      // Leave the lock in place (it goes stale): whoever opens the file next is warned.
      companyLock.heartbeat(openFile.lock, { unsavedSince: new Date().toISOString() });
      return true;
    }
    startLockMaintenance();
    return false;
  }
}

/** The OS asked us to open a .ironbooks file while the app is running. */
/**
 * Before opening a company file from File Explorer or File > Open: a file in a temporary folder
 * (an email attachment opened from Outlook) is offered a copy in Documents first, and a file in a
 * cloud-sync folder (OneDrive, Dropbox …) gets QuickBooks' advice once. Resolves the path to open
 * (the copy, when one was made) or null to stop.
 */
async function confirmCompanyFileLocation(filePath) {
  if (!companyFile.isSingleFile(filePath)) return filePath;
  const where = classifyCompanyFileLocation(filePath, { env: process.env, tmpdir: app.getPath('temp') });
  let readOnly = false;
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch {
    readOnly = fs.existsSync(filePath);
  }
  if ((where && where.kind === 'temp') || readOnly) {
    const { response } = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'warning',
      message: readOnly ? `${path.basename(filePath)} is read-only` : `${path.basename(filePath)} is in a temporary folder`,
      detail: readOnly
        ? 'Ironbooks saves your work into the company file as you go, so it cannot work on a read-only file. Save a copy in Documents and work on that.'
        : 'It looks like it was opened straight from an email or a download. Work saved there can disappear when the folder is cleaned up. Save a copy in Documents and work on that.',
      buttons: readOnly ? ['Save a Copy and Open It', 'Cancel'] : ['Save a Copy and Open It', 'Open It Here Anyway', 'Cancel'],
      defaultId: 0,
      cancelId: readOnly ? 1 : 2,
    });
    if (response === 0) {
      const docs = app.getPath('documents');
      const ext = path.extname(filePath);
      const stem = path.basename(filePath, ext);
      let copy = path.join(docs, `${stem}${ext}`);
      for (let i = 2; fs.existsSync(copy); i++) copy = path.join(docs, `${stem} (${i})${ext}`);
      try {
        fs.copyFileSync(filePath, copy);
        // A copy of a read-only file is read-only too; the copy is the person's own.
        fs.chmodSync(copy, 0o666);
      } catch (err) {
        dialog.showErrorBox('Could not copy the company file', openErrorText(err));
        return null;
      }
      return copy;
    }
    return !readOnly && response === 1 ? filePath : null;
  }
  if (where && where.kind === 'cloud') {
    const warned = Array.isArray(loadConfig().cloudWarned) ? loadConfig().cloudWarned : [];
    if (warned.some((p) => samePath(p, filePath))) return filePath;
    const { response } = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: `${path.basename(filePath)} is in your ${where.service} folder`,
      detail:
        `That is fine when only this computer opens it. Don't open it from two computers at the same time: ${where.service} ` +
        'copies the file between them, and both can end up with different changes. To share the books, put the company file on ' +
        'the office file server or use File > Switch to Multi-user Mode, as you would with QuickBooks.',
      buttons: ['Open It', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return null;
    saveConfig({ cloudWarned: [...warned, filePath].slice(-50) });
  }
  return filePath;
}

async function openCompanyFromOs(filePath) {
  const checked = await confirmCompanyFileLocation(path.resolve(filePath));
  if (!checked) return;
  const target = path.resolve(checked);
  if (openFile && samePath(openFile.path, target)) {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    return;
  }
  if (!startScreenMode && (openFile || remoteHostOrigin || serverUrl)) {
    const { response } = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'question',
      message: `Close ${companyFile.locationName(currentCompanyLocation())} and open ${companyFile.locationName(target)}?`,
      detail: 'The company file that is open now is saved first.',
      buttons: ['Open', 'Cancel'],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
  }
  openCompany(target);
}

/** File > Save Copy As… (and converting an older company folder to a single company file). */
async function saveCopyAsFlow({ convert = false } = {}) {
  if (!serverUrl || remoteHostOrigin) return;
  // As in the File menu: a practice copy is never saved out as an ordinary company file (the
  // copy would drop its sandbox marker and look like real books).
  if (sandboxActive()) {
    dialog.showErrorBox('Not available in the sandbox', 'Leave the sandbox first, then save a copy of your real company file.');
    return;
  }
  if (isDev) {
    dialog.showErrorBox('Not available in development', 'Run the packaged app to save a copy of the company file.');
    return;
  }
  // A file protected with passwords that nobody has signed in to yet (the server is sealed): its
  // books are not open, so there is nothing to copy (the server refuses too).
  if (openFile && openFile.sealed && !openFile.appUser) {
    dialog.showErrorBox('Sign in first', 'This company file is protected with passwords. Sign in, then save a copy of it.');
    return;
  }
  const name = companyFile.locationName(currentCompanyLocation());
  const res = await dialog.showSaveDialog(mainWindow, {
    title: convert ? 'Save as a Single Company File' : 'Save a Copy of the Company File',
    message: convert
      ? 'Choose where to keep the company file. You can copy it, back it up and share it like any other file.'
      : 'The copy is a separate company file: changes in one do not appear in the other.',
    buttonLabel: 'Save',
    defaultPath: path.join(
      convert ? path.dirname(currentCompanyLocation()) : app.getPath('documents'),
      `${name.replace(/[\\/:*?"<>|]/g, '-')}${convert ? '' : ' (copy)'}.ironbooks`,
    ),
    filters: [{ name: 'Ironbooks Company File', extensions: ['ironbooks'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (res.canceled || !res.filePath) return;
  let target = res.filePath;
  if (!/\.ironbooks$/i.test(target)) target += '.ironbooks';
  let isDir = false;
  try {
    isDir = fs.statSync(target).isDirectory();
  } catch {
    /* new file */
  }
  if (isDir || samePath(target, currentCompanyLocation())) {
    dialog.showErrorBox('Choose another name', 'That name belongs to the company file that is open, or to a folder. Choose a new name for the copy.');
    return;
  }
  try {
    const r = await shellFetch(serverUrl, `/api/company-file/save-as?target=${encodeURIComponent(target)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ companyName: name, convert }),
      signal: AbortSignal.timeout(30 * 60_000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) throw new Error(data.error || `HTTP ${r.status}`);
  } catch (err) {
    dialog.showErrorBox('Could not save the company file', openErrorText(err));
    return;
  }
  rememberRecentCompany(target);
  const { response } = await dialog.showMessageBox(mainWindow, {
    noLink: true,
    type: 'info',
    message: convert ? `${name} is now a single company file.` : 'The copy is saved.',
    detail: convert
      ? `Location: ${target}\n\nOpen it now to work in it from here on. The old company folder is left as it was; once you have checked the new file you can keep the folder as an extra backup or delete it.`
      : `Location: ${target}`,
    buttons: convert ? ['Open It Now', 'Later'] : ['OK', 'Show in Folder'],
    defaultId: 0,
    cancelId: convert ? 1 : 0,
  });
  if (convert && response === 0) openCompany(target);
  else if (!convert && response === 1) shell.showItemInFolder(target);
  else buildMenu();
}

/** File > Save Company File Now: write everything to the company file right away. */
async function saveNowFlow() {
  if (!openFile || !serverUrl) return;
  try {
    const r = await shellFetch(serverUrl, '/api/company-file/save', {
      method: 'POST',
      signal: AbortSignal.timeout(10 * 60_000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.saved === false) throw new Error(data.error || `HTTP ${r.status}`);
    mainWindow?.webContents.send('menu', 'company-file-saved');
  } catch (err) {
    dialog.showErrorBox('Could not save the company file', openErrorText(err));
  }
}

// ---------------------------------------------------------------------------
// Scheduled auto-backups run inside the server process (lib/services/backupSchedule.ts) on the
// company file's own schedule (Back Up & Restore page). The legacy config.json
// backupIntervalHours only seeds that schedule for files that have none yet.
// Not from a sandbox / training file: createWindow does not start the scheduler there, and the
// server skips scheduled backups of such a copy (backupSchedule.ts) whoever starts the timer.
// ---------------------------------------------------------------------------

/** BKA_BACKUP_INTERVAL_HOURS for the server ('' when config.json does not set one). */
function legacyBackupIntervalEnv() {
  const hours = loadConfig().backupIntervalHours;
  return Number.isFinite(hours) ? String(hours) : '';
}

/** Preferred loopback port for the main company server so localhost origin (localStorage) persists across restarts. */
const PREFERRED_SERVER_PORT = Number(process.env.IRONBOOKS_PORT) || 47831;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Try binding `preferred` on 127.0.0.1 first; if busy, fall back transparently to an ephemeral free port. */
function findPreferredOrFreePort(preferred) {
  if (!Number.isInteger(preferred) || preferred < 1024 || preferred > 65535) return findFreePort();
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => findFreePort().then(resolve, reject));
    srv.listen(preferred, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** spawn() for a scratch server, tracked so a quit stops it (it is not killed with its parent). */
function spawnScratch(...args) {
  const child = spawn(...args);
  scratchChildren.add(child);
  child.once('exit', () => scratchChildren.delete(child));
  child.once('error', (err) => {
    scratchChildren.delete(child);
    console.error('[scratch-server] could not start:', err?.message || err);
  });
  return child;
}

async function startNextServer() {
  if (isDev) return 'http://localhost:3000';

  // Opening: agents' staged files a crash left in this computer's app data folder (kept there while
  // a company folder is open) go before the server can hand any out (companySession.js).
  companySession.clearAppDataAgentFiles();
  const serverEntry = path.join(process.resourcesPath, 'app', 'server.js'); // .next/standalone/server.js
  const dataDir = activeCompanyDir();
  const sandboxRecord = sandboxRecordFor(dataDir);
  // On a free port, and checked to be this server before the window or any call with the internal
  // token goes there (startVerifiedServer: another program could take the port first).
  const { port } = await startVerifiedServer('server', (port) => {
    serverProcess = spawn(process.execPath, [serverEntry], {
      env: {
        // What this computer's environment passes on (the installed app drops developer switches:
        // electron/localServer.js inheritedServerEnv), then everything the server needs from us.
        ...localServer.inheritedServerEnv(process.env, { packaged: !isDev }),
        NODE_ENV: 'production',
        PORT: String(port),
        HOSTNAME: '127.0.0.1',
        BKA_DATA_DIR: dataDir,
        // A single company file: the server saves its working copy back to it
        // (lib/services/companyFileSave.ts) and checks this computer still holds its lock.
        BKA_COMPANY_FILE: openFile ? openFile.path : '',
        BKA_COMPANY_STATE: openFile ? path.join(openFile.workDir, companySession.STATE_FILE) : '',
        BKA_COMPANY_LOCK: openFile ? openFile.lock.dir : '',
        BKA_COMPANY_LOCK_TOKEN: openFile ? openFile.lock.token : '',
        // Protected with passwords (lib/db/sealed.ts): what the sign-in must do before the books open.
        // Never a key or a password — only the open plan.
        BKA_COMPANY_SEALED: openFile && openFile.sealed ? openFile.sealed : '',
        // Where the real company file lives (training copies are kept next to it), also in the sandbox.
        BKA_REAL_COMPANY_FILE: openFile ? openFile.path : (loadConfig().sandbox && loadConfig().sandbox.realFile) || '',
        // Scheduled report exports of a single company file go next to the company file, as they do
        // next to a company folder ("Report Exports/<name>") — never into its working copy in this
        // computer's local app data, which nobody looks in and which is cleared when unused.
        BKA_REPORT_EXPORT_DIR:
          process.env.BKA_REPORT_EXPORT_DIR ||
          (openFile ? path.join(path.dirname(openFile.path), 'Report Exports', companyFileFormat.companyFileBaseName(openFile.path)) : ''),
        // Sandbox mode: where "Try it on a copy" puts copies, and the PDF "SANDBOX" stamp flag.
        BKA_SANDBOX_ROOT: sandboxRoot(),
        BKA_SANDBOX: sandboxActive() ? '1' : '',
        // This computer's record of where the open sandbox copy came from (lib/services/sandbox.ts).
        BKA_SANDBOX_DIR: sandboxRecord.dir,
        BKA_SANDBOX_REAL_DIR: sandboxRecord.realDir,
        // Saved keys of outside services are sealed for this Windows account (electron/deviceVault.js).
        BKA_DEVICE_VAULT: deviceVaultSecret(),
        // A company file this computer already knew before files needed its approval for internet
        // services: the server approves it at its first open (electron/knownFiles.js).
        BKA_FILE_KNOWN_HERE: fileKnownHereEnv(dataDir),
        BKA_MIGRATIONS_DIR: migrationsDir(),
        // Offline desktop build: the server is bound to 127.0.0.1 only, so it is safe to
        // surface a password-reset token directly in the local HTTP response.
        BKA_OFFLINE: '1',
        BKA_INTERNAL_TOKEN: internalToken,
        // The window's per-launch pass (lib/net/launchPass.ts): insisted on only once the window has
        // it as a cookie (setLaunchPassCookie), so a failure there never locks anyone out.
        BKA_LAUNCH_PASS: launchPassOnWindow ? launchPass : '',
        // Checks the tickets naming a file on this computer (fileTicket, lib/net/localFile.ts).
        BKA_FILE_TICKET_SECRET: fileTicketSecret,
        // The multi-user proxy's per-launch secret (electron/hosting.js): only a request stamped with
        // it counts as a teammate's, never a program on this computer that claims their address.
        BKA_PROXY_SECRET: hosting.proxySecret(),
        // Versioned automatic backups go to the existing backups folder unless the company file
        // chooses another one (Back Up & Restore page).
        BKA_BACKUP_DIR: backupsDir(),
        BKA_BACKUP_INTERVAL_HOURS: legacyBackupIntervalEnv(),
        // Agent full access (electron/agentShell.js): where this shell takes approved agent requests
        // it alone can carry out, and this launch's key for their approval tickets. Only the
        // company server is told, by environment like the internal token, never on the command line.
        BKA_AGENT_SHELL: agentShellEnv().endpoint,
        BKA_AGENT_SHELL_KEY: agentShellEnv().key,
        // Documents as this shell knows it (OneDrive can move it): files.save checks the same
        // Documents\Ironbooks folders agents may use as the shell does.
        BKA_AGENT_DOCUMENTS: agentShellDocuments(),
        // Agents' staged files stay in the open file's working copy (lib/agent/files.ts): never a
        // folder planted in this computer's environment.
        BKA_AGENT_FILES_DIR: '',
        ELECTRON_RUN_AS_NODE: '1',
        // Local-only: no Next.js telemetry (it is build/CLI-time, but make sure).
        NEXT_TELEMETRY_DISABLED: '1',
      },
      stdio: 'inherit',
    });
    // A server that stops while the app runs (a crash) is said at once — it used to go unnoticed
    // until the quit-time save failed. A spawn failure was an uncaught 'error' event.
    const started = serverProcess;
    started.once('error', (err) => console.error('[server] could not start:', err?.message || err));
    started.once('exit', (code, signal) => {
      if (serverProcess !== started || quittingAfterBackup) return; // stopped on purpose
      serverProcess = null;
      console.error(`[server] stopped unexpectedly (code ${code}, signal ${signal}).`);
      if (agentServiceHidden) {
        quitAgentService('the server stopped');
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        dialog.showErrorBox(
          'Ironbooks stopped working',
          'The part of Ironbooks that keeps your books stopped unexpectedly. Close Ironbooks and start it again — your company file was saved as of the last change.',
        );
      }
    });
    return started;
  }, (child) => {
    // Not ours on that port: this child is stopped on purpose (no "stopped working" message).
    if (serverProcess === child) serverProcess = null;
    return stopChild(child);
  });
  // The window (and every origin check against serverUrl) uses "localhost", not 127.0.0.1: Next.js
  // spells loopback as "localhost" in the URLs middleware sees (NextURL), so its /unlock and /login
  // redirects point at http://localhost:<port>/. Loaded from 127.0.0.1, that first redirect is a
  // different origin, the navigation guard (security.js) cancels it, and the window stays blank.
  // The server itself still listens on 127.0.0.1 only, and the window reaches it there: inside the
  // app "localhost" resolves to 127.0.0.1 only (the host-resolver rule at the top of this file).
  return `http://localhost:${port}`;
}

function waitForServer(port, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('connect', () => {
        socket.end();
        resolve();
      });
      socket.on('error', () => {
        socket.destroy();
        if (Date.now() - start > timeoutMs) reject(new Error('Next server did not start in time'));
        else setTimeout(tryConnect, 250);
      });
    };
    tryConnect();
  });
}

/** Ports tried before giving up when another program keeps answering on the one chosen. */
const SERVER_START_ATTEMPTS = 3;

/**
 * Start an app server on a free port and make sure the program answering there IS that server
 * before anything is sent to it. findFreePort releases the port before the server binds it and
 * waitForServer accepts any program that answers, so another program could be listening there
 * instead (our server then fails to bind and stops). The proof: a keyed answer to a random nonce
 * that only a server holding this launch's internal token can give (localServer.isOwnServer,
 * GET /api/handshake). If it fails, that child is stopped (`discard`, which resolves once it is
 * gone) and another port is tried; after SERVER_START_ATTEMPTS the usual start-up error is shown.
 * A server that never answers fails exactly as before (waitForServer's time limit).
 * `spawnOne(port)` starts one server and returns its child process. Resolves { port, child }.
 */
async function startVerifiedServer(label, spawnOne, discard = (child) => stopChild(child)) {
  for (let attempt = 1; ; attempt++) {
    const port = attempt === 1 && label === 'server'
      ? await findPreferredOrFreePort(PREFERRED_SERVER_PORT)
      : await findFreePort();
    const child = spawnOne(port);
    await waitForServer(port);
    // A first answer can be slow on a busy computer; only a wrong (or no) answer counts.
    if (await localServer.isOwnServer(port, internalToken, { timeoutMs: 30_000 })) return { port, child };
    console.error(`[${label}] another program answered on port ${port} (attempt ${attempt} of ${SERVER_START_ATTEMPTS}).`);
    // Never two servers on one company folder: the next one starts only once this one is gone.
    if (!(await discard(child))) throw new Error('Ironbooks could not stop its server to try again.');
    if (attempt >= SERVER_START_ATTEMPTS) {
      throw new Error('Another program on this computer is using the connection Ironbooks needs for its server.');
    }
  }
}

/** Stop a server child and wait until it has gone (true), or give up after a while (false). */
function stopChild(child, timeoutMs = 10000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
    try {
      child.kill();
    } catch {
      /* already gone: 'exit' follows */
    }
  });
}

// New Company (QuickBooks "Create a new company"): ask for a name and location, write a new,
// empty single company file there ("My Company.ironbooks"), and relaunch into it. The relaunch
// opens the Admin setup for the new file (/signup — its user name and password live inside the
// file), then the setup interview (/onboarding). The file can live anywhere: a local folder, a
// USB drive or the office file server.
async function createCompanyFlow({ convertFromQuickBooks = false } = {}) {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'New Company File',
    message: 'Choose a name and location for the new company file',
    buttonLabel: 'Create',
    defaultPath: path.join(app.getPath('documents'), 'My Company.ironbooks'),
    filters: [{ name: 'Ironbooks Company File', extensions: ['ironbooks'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (res.canceled || !res.filePath) return;
  let target = res.filePath;
  if (!/\.ironbooks$/i.test(target)) target += '.ironbooks';
  const name = companyFileFormat.companyFileBaseName(target);
  if (fs.existsSync(target)) {
    // Never replace a company file (or a folder) with an empty one.
    dialog.showErrorBox(
      'That name is taken',
      `${path.basename(target)} already exists in that folder. Choose another name for the new company file, or open the existing one with File > Open or Restore Company.`,
    );
    return;
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fileId = crypto.randomUUID();
    const now = new Date().toISOString();
    // An empty company file: the database is created the first time it opens, then saved here.
    await companyFileFormat.writeCompanyFile(target, {
      manifest: {
        formatVersion: companyFileFormat.COMPANY_FILE_FORMAT_VERSION,
        fileId,
        companyName: name,
        saveId: crypto.randomUUID(),
        previousSaveId: null,
        savedAt: now,
        appVersion: app.getVersion(),
      },
      entries: [
        { name: 'bookkeeper-company.json', data: Buffer.from(JSON.stringify({ schema: 'bookkeeper-company/v1', name, createdAt: now }, null, 2)) },
        { name: '.file-id', data: Buffer.from(fileId) },
      ],
    });
  } catch (e) {
    dialog.showErrorBox('Could not create the company file', openErrorText(e));
    return;
  }
  // The same advice as File > Open (a OneDrive / Dropbox folder, a temporary folder): a new file
  // saved in Documents synced by OneDrive is the commonest case.
  const checked = await confirmCompanyFileLocation(target).catch(() => target);
  if (!checked) {
    // Cancelled: the empty file made a moment ago is not left behind (it was never opened).
    try {
      fs.rmSync(target, { force: true });
    } catch {
      /* best effort */
    }
    return;
  }
  target = checked;
  // First page of the new file: set up its Admin user, then the setup interview (only once the
  // file open now has closed — never for that file if the person keeps working in it).
  // "Convert from QuickBooks": after the Admin is set up, the QuickBooks import wizard comes next
  // instead of the setup interview (the import brings the chart of accounts and lists).
  openCompany(target, { startRoute: convertFromQuickBooks ? '/signup?then=qb-import' : '/signup' });
}

// Open or Restore Company (QuickBooks File > Open or Restore Company): browse to a company file
// anywhere — this computer, a USB drive, the office file server — and relaunch into it.
async function openCompanyFlow() {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Company File',
    message: 'Choose the company file to open',
    filters: [
      { name: 'All Ironbooks Files', extensions: ['ironbooks', 'bka', 'bkp', 'ibac', 'ibcx'] },
      { name: 'Ironbooks Company File', extensions: ['ironbooks'] },
      { name: 'Ironbooks Backup or Portable File', extensions: ['bka', 'bkp'] },
      { name: "Accountant's Copy Files", extensions: ['ibac', 'ibcx'] },
    ],
    properties: ['openFile'],
    defaultPath: app.getPath('documents'),
  });
  if (res.canceled || !res.filePaths[0]) return;
  const chosen = res.filePaths[0];
  const lower = chosen.toLowerCase();
  if (lower.endsWith('.bkp')) {
    openPortableFlow(chosen);
    return;
  }
  if (lower.endsWith('.bka')) {
    await restoreBackupChoiceFlow(chosen);
    return;
  }
  if (lower.endsWith('.ibac')) {
    await openAccountantCopyFlow(chosen);
    return;
  }
  if (lower.endsWith('.ibcx')) {
    pendingIbcxPath = chosen;
    deliverPendingIbcx();
    return;
  }
  if (!companyFileFormat.isCompanyFile(chosen)) {
    dialog.showErrorBox(
      'Not a company file',
      `${path.basename(chosen)} is not an Ironbooks company file (or it is damaged). If you have a backup of it, choose the backup (.bka) instead.`,
    );
    return;
  }
  const checked = await confirmCompanyFileLocation(chosen);
  if (checked) openCompany(checked);
}

/**
 * A backup (.bka) chosen in Open or Restore Company: with a company open, restore it into that
 * company (the Back Up and Restore page, with its preview and safety copy) or as a new company
 * file; with none open, as a new company file.
 */
async function restoreBackupChoiceFlow(bkaPath) {
  if (!startScreenMode && serverUrl && !remoteHostOrigin) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'question',
      message: `Restore ${path.basename(bkaPath)}`,
      detail:
        'As a new company file: the backup becomes its own company file and the open one is not touched.\n\n' +
        `Into ${companyFile.locationName(currentCompanyLocation())}: replaces what is in the open company file with the backup (a safety copy is made first).`,
      buttons: ['As a New Company File…', 'Into the Open Company…', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 1) {
      restoreIntoOpenCompany(bkaPath);
      return;
    }
    if (response !== 0) return;
  }
  await restoreBackupAsNewFileFlow(bkaPath);
}

/** QuickBooks "Restore a backup copy": a .bka becomes a new company file where you choose. */
async function restoreBackupAsNewFileFlow(bkaPath) {
  const base = path.basename(bkaPath).replace(/\.bka$/i, '').replace(/^(auto-)?backup-/i, '');
  const save = await dialog.showSaveDialog(parentWindow(), {
    title: 'Restore Backup as a Company File',
    message: 'Choose a name and location for the restored company file',
    buttonLabel: 'Restore',
    defaultPath: path.join(app.getPath('documents'), `${base}.ironbooks`),
    filters: [{ name: 'Ironbooks Company File', extensions: ['ironbooks'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (save.canceled || !save.filePath) return;
  let target = save.filePath;
  if (!/\.ironbooks$/i.test(target)) target += '.ironbooks';
  if (fs.existsSync(target)) {
    dialog.showErrorBox('That name is taken', `${path.basename(target)} already exists there. Choose a new name for the restored company file.`);
    return;
  }
  const scratchWork = path.join(workingRoot(), `restore-${crypto.randomBytes(6).toString('hex')}`);
  const scratch = companySession.dataDirOf(scratchWork);
  try {
    const knownSchemaAt = companySession.latestMigrationAt(migrationsDir());
    const head = companyFileFormat.readArchiveHead(bkaPath);
    if (head && head.manifest && companyFileFormat.isSealedManifest(head.manifest)) {
      // A backup protected with passwords (filecrypto) becomes a protected company file without
      // ever being decrypted here: opening it asks for a user name + password from the file it was
      // made from (or its recovery key), like the file itself.
      await companyFileFormat.sealedBackupAsCompanyFile(bkaPath, target, {
        knownSchemaAt,
        manifest: {
          fileId: crypto.randomUUID(),
          companyName: head.manifest.companyName || companyFileFormat.companyFileBaseName(target),
          saveId: crypto.randomUUID(),
          previousSaveId: null,
          savedAt: new Date().toISOString(),
          appVersion: app.getVersion(),
        },
      });
    } else {
      const info = await companyFileFormat.extractBackupArchive(bkaPath, scratch, { knownSchemaAt });
      await companySession.writeWorkingCopyAs(scratchWork, target, {
        companyName: info.companyName || companyFileFormat.companyFileBaseName(target),
        appVersion: app.getVersion(),
      });
    }
    rememberRecentCompany(target);
    const { response } = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      message: 'The backup was restored as a company file.',
      detail:
        `Location: ${target}\n\nIronbooks checks the books when it opens the file. Sign in with the user names and passwords that were in the company file when the backup was made.`,
      buttons: ['Open It Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    });
    // The same advice as File > Open (a OneDrive / Dropbox folder, a temporary folder).
    // (Never lets the restored file be removed below: a failing check just opens it as before.)
    const checked = response === 0 ? await confirmCompanyFileLocation(target).catch(() => target) : null;
    if (checked) openCompany(checked);
    else if (startScreenMode) mainWindow?.webContents.reload();
    else buildMenu();
  } catch (err) {
    try {
      fs.rmSync(target, { force: true });
    } catch {
      /* nothing written */
    }
    dialog.showErrorBox('Could not restore the backup', openErrorText(err));
  } finally {
    fs.rm(scratchWork, { recursive: true, force: true }, () => {});
  }
}

// Company files made by older versions are folders. Open one (it keeps working as it is; the File
// menu then offers to save it as a single company file).
async function openCompanyFolderFlow() {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Company Folder (Older Format)',
    message: 'Choose the company folder made by an older version of Ironbooks',
    properties: ['openDirectory'],
    defaultPath: app.getPath('documents'),
  });
  if (res.canceled || !res.filePaths[0]) return;
  const dir = res.filePaths[0];
  if (!companyFile.looksLikeCompany(dir)) {
    dialog.showErrorBox('Not a company folder', `${dir} doesn't hold an Ironbooks company.`);
    return;
  }
  companyFile.ensureManifest(dir);
  openCompany(dir);
}

// Open/Restore Portable Company File: pick the .bkp (unless the OS handed us one), pick where
// the NEW company file goes, have the local server restore + verify it (authenticated with the
// per-launch internal token — the main process has no session), then offer to open it.
// Entirely local: the file is read from disk and posted to 127.0.0.1.
async function openPortableFlow(filePath) {
  if (remoteHostOrigin) {
    // Client mode: there is no local server to restore into (and the host's file is not ours).
    dialog.showErrorBox(
      'Not available while connected to a host',
      'Disconnect from the host (File menu) to restore a portable company file on this computer.',
    );
    return;
  }
  if (isDev) {
    // `next dev` was not spawned by us and does not know the internal token — use the in-app
    // upload flow on the Company File page instead.
    navigate('/company-file?restore=portable');
    return;
  }
  if (!filePath) {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Open Portable Company File',
      filters: [{ name: 'Ironbooks Portable Company File', extensions: ['bkp'] }],
      properties: ['openFile'],
      defaultPath: app.getPath('documents'),
    });
    if (res.canceled || !res.filePaths[0]) return;
    filePath = res.filePaths[0];
  }
  // Only its start is read here (is it protected with a password?): the server reads the whole file
  // from disk, named by a ticket, so a file larger than one request may carry opens too.
  let head;
  try {
    head = localFileTicket.readHead(filePath);
  } catch (e) {
    dialog.showErrorBox('Could not read the portable company file', String((e && e.message) || e));
    return;
  }
  const base = path.basename(filePath).replace(/\.bkp$/i, '');
  const save = await dialog.showSaveDialog(mainWindow, {
    title: 'Restore Portable Company File',
    message: 'Choose a name and location for the restored company file',
    buttonLabel: 'Restore',
    defaultPath: path.join(app.getPath('documents'), `${base}.ironbooks`),
    filters: [{ name: 'Ironbooks Company File', extensions: ['ironbooks'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (save.canceled || !save.filePath) return;
  let target = save.filePath;
  if (!/\.ironbooks$/i.test(target)) target += '.ironbooks';
  if (fs.existsSync(target)) {
    dialog.showErrorBox(
      'That name is taken',
      `${path.basename(target)} already exists there. Choose a new name for the restored company file.`,
    );
    return;
  }
  // The server restores (and verifies) into a scratch folder on this computer; that folder is then
  // packed into the single company file the person chose.
  const scratch = path.join(workingRoot(), `restore-${crypto.randomBytes(6).toString('hex')}`, 'data');
  // No Company Open (or a fresh install): no server is running, so a short-lived one on an empty
  // scratch folder does the restore and is stopped when it is done.
  let baseUrl = serverUrl;
  let scratchServer = null;
  // The server restores (and verifies) into the scratch folder and writes the company file itself
  // (packAs): the books of a protected file are written encrypted with the key that travelled
  // inside the password-protected portable file — this shell never has it.
  const restore = async (password) => {
    const headers = { [localFileTicket.LOCAL_FILE_HEADER]: fileTicket(filePath) };
    if (password) headers['x-ironbooks-password'] = Buffer.from(password, 'utf8').toString('base64url');
    const res = await shellFetch(baseUrl, `/api/portable/restore?target=${encodeURIComponent(scratch)}&packAs=${encodeURIComponent(target)}`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    return { res, data: await res.json().catch(() => ({})) };
  };
  try {
    if (!baseUrl) {
      scratchServer = await startScratchServer(path.join(path.dirname(scratch), 'server'));
      baseUrl = scratchServer.url;
    }
    let data;
    if (fileCrypto.isPasswordSealed(head)) {
      // Protected with a password (filecrypto): ask for it; a wrong one asks again.
      data = await promptForFilePassword(parentWindow(), {
        title: 'Open Portable Company File',
        message: `${path.basename(filePath)} is protected with a password. Enter the password it was saved with.`,
        onSubmit: async (password) => {
          const r = await restore(password);
          if (r.res.ok) return { ok: true, value: r.data };
          if (r.data && r.data.details && r.data.details.passwordRequired) return { ok: false, error: r.data.error };
          // Anything else (a damaged file, a newer version): stop asking and say why.
          return { ok: true, value: { __error: r.data.error || `HTTP ${r.res.status}` } };
        },
      });
      if (!data) return;
      if (data.__error) {
        dialog.showErrorBox('Could not open the portable company file', data.__error);
        return;
      }
    } else {
      const r = await restore(null);
      if (!r.res.ok) {
        dialog.showErrorBox('Could not open the portable company file', r.data.error || `HTTP ${r.res.status}`);
        return;
      }
      data = r.data;
    }
    rememberRecentCompany(target);
    const choice = await dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'info',
      buttons: ['Open it now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      message: `"${data.companyName}" was restored and verified.`,
      detail:
        `Location: ${target}

Every table, the trial balance, attachments and the transaction log ` +
        'match the original file. Sign in with the user names and passwords from that file.',
    });
    if (choice.response === 0) openCompany(target);
    else if (startScreenMode) mainWindow?.webContents.reload(); // refresh its Recent list
    else buildMenu(); // refresh Recent Companies
  } catch (e) {
    dialog.showErrorBox('Could not open the portable company file', openErrorText(e));
  } finally {
    if (scratchServer) await scratchServer.stop();
    fs.rm(path.dirname(scratch), { recursive: true, force: true }, () => {});
  }
}

/**
 * Open an Accountant's Copy transfer file (.ibac) — QuickBooks "Open & Convert Transfer File":
 * the accountant picks where their working copy goes, the server restores and verifies it there
 * (authenticated with the per-launch internal token, a short-lived server when no company is
 * open) and writes it out as one company file, which then opens like any other.
 */
async function openAccountantCopyFlow(filePath) {
  if (remoteHostOrigin) {
    dialog.showErrorBox(
      'Not available while connected to a host',
      "Disconnect from the host (File menu) to open an Accountant's Copy on this computer.",
    );
    return;
  }
  if (isDev) {
    // `next dev` does not know the internal token — the in-app page opens transfer files instead.
    navigate('/accountant/accountants-copy');
    return;
  }
  // Only its start is read here (is it protected with a password?): the server reads the whole file
  // from disk, named by a ticket, so a file larger than one request may carry opens too.
  let head;
  try {
    head = localFileTicket.readHead(filePath);
  } catch (e) {
    dialog.showErrorBox("Could not read the Accountant's Copy", openErrorText(e));
    return;
  }
  const base = path.basename(filePath).replace(/\.ibac$/i, '');
  const save = await dialog.showSaveDialog(parentWindow(), {
    title: "Open Accountant's Copy",
    message: "Choose a name and location for your working copy of the client's books",
    buttonLabel: 'Open',
    defaultPath: path.join(app.getPath('documents'), `${base} (Accountant's Copy).ironbooks`),
    filters: [{ name: 'Ironbooks Company File', extensions: ['ironbooks'] }],
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  });
  if (save.canceled || !save.filePath) return;
  let target = save.filePath;
  if (!/\.ironbooks$/i.test(target)) target += '.ironbooks';
  if (fs.existsSync(target)) {
    dialog.showErrorBox('That name is taken', `${path.basename(target)} already exists there. Choose a new name.`);
    return;
  }
  const scratchWork = path.join(workingRoot(), `accountant-${crypto.randomBytes(6).toString('hex')}`);
  const scratch = companySession.dataDirOf(scratchWork);
  let baseUrl = serverUrl;
  let scratchServer = null;
  const open = async (password) => {
    const headers = { [localFileTicket.LOCAL_FILE_HEADER]: fileTicket(filePath) };
    if (password) headers['x-ironbooks-password'] = Buffer.from(password, 'utf8').toString('base64url');
    const res = await shellFetch(baseUrl, `/api/accountant-copy/open?target=${encodeURIComponent(scratch)}&packAs=${encodeURIComponent(target)}`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    return { res, data: await res.json().catch(() => ({})) };
  };
  try {
    if (!baseUrl) {
      scratchServer = await startScratchServer(path.join(scratchWork, 'server'));
      baseUrl = scratchServer.url;
    }
    let data;
    if (fileCrypto.isPasswordSealed(head)) {
      data = await promptForFilePassword(parentWindow(), {
        title: "Open Accountant's Copy",
        message: `${path.basename(filePath)} is protected with a password. Enter the password your client gave you for it.`,
        onSubmit: async (password) => {
          const r = await open(password);
          if (r.res.ok) return { ok: true, value: r.data };
          if (r.data && r.data.details && r.data.details.passwordRequired) return { ok: false, error: r.data.error };
          return { ok: true, value: { __error: r.data.error || `HTTP ${r.res.status}` } };
        },
      });
      if (!data) return;
      if (data.__error) {
        dialog.showErrorBox("Could not open the Accountant's Copy", data.__error);
        return;
      }
    } else {
      const r = await open(null);
      if (!r.res.ok) {
        dialog.showErrorBox("Could not open the Accountant's Copy", r.data.error || `HTTP ${r.res.status}`);
        return;
      }
      data = r.data;
    }
    rememberRecentCompany(target);
    const choice = await dialog.showMessageBox(parentWindow(), {
      noLink: true,
      type: 'info',
      buttons: ['Open it now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      message: `The Accountant's Copy of "${data.companyName}" is ready.`,
      detail:
        `Location: ${target}\n\nDividing date: ${data.dividingDate}. Make your changes dated on or before it, then use ` +
        "Accountant > Accountant's Copy > Export Changes to send them back. Sign in with your user name and password in the client's file.",
    });
    if (choice.response === 0) openCompany(target);
    else if (startScreenMode) mainWindow?.webContents.reload();
    else buildMenu();
  } catch (e) {
    dialog.showErrorBox("Could not open the Accountant's Copy", openErrorText(e));
  } finally {
    if (scratchServer) await scratchServer.stop();
    fs.rm(scratchWork, { recursive: true, force: true }, () => {});
  }
}

/**
 * A Next.js server on an empty scratch folder, for work that needs the server while no company
 * file is open (restoring a portable company file from No Company Open). Local only, like the
 * company server; authenticated with the same per-launch internal token. { url, stop() }.
 */
async function startScratchServer(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  let child = null;
  // Never hang the flow on a stuck child (5 seconds at most).
  const stop = () => stopChild(child, 5000).then(() => undefined);
  let port;
  try {
    // Checked to be this server before the shell sends it anything (startVerifiedServer).
    ({ port } = await startVerifiedServer('scratch-server', (p) => {
      child = spawnScratch(process.execPath, [path.join(process.resourcesPath, 'app', 'server.js')], {
        env: {
          ...localServer.inheritedServerEnv(process.env, { packaged: !isDev }),
          NODE_ENV: 'production',
          PORT: String(p),
          HOSTNAME: '127.0.0.1',
          BKA_DATA_DIR: dataDir,
          BKA_COMPANY_FILE: '',
          BKA_COMPANY_STATE: '',
          BKA_COMPANY_LOCK: '',
          BKA_COMPANY_LOCK_TOKEN: '',
          BKA_COMPANY_SEALED: '',
          BKA_SANDBOX_DIR: '',
          BKA_SANDBOX_REAL_DIR: '',
          // A restored file's saved keys are moved to this Windows account's secret right away.
          BKA_DEVICE_VAULT: deviceVaultSecret(),
          BKA_MIGRATIONS_DIR: migrationsDir(),
          BKA_OFFLINE: '1',
          BKA_INTERNAL_TOKEN: internalToken,
          // Only the shell talks to a scratch server (shellFetch sends the pass as a header), so it
          // always insists on this launch's pass.
          BKA_LAUNCH_PASS: launchPass,
          // The portable file or Accountant's Copy to open is named by a ticket (fileTicket).
          BKA_FILE_TICKET_SECRET: fileTicketSecret,
          // Never behind the multi-user proxy: a request claiming a teammate's address is a program
          // on this computer (lib/net/requestInfo.ts).
          BKA_PROXY_SECRET: hosting.proxySecret(),
          // No agent works in a scratch server: never the agent endpoint, nor one planted in this
          // computer's environment.
          BKA_AGENT_SHELL: '',
          BKA_AGENT_SHELL_KEY: '',
          BKA_AGENT_DOCUMENTS: '',
          BKA_AGENT_FILES_DIR: '',
          ELECTRON_RUN_AS_NODE: '1',
          NEXT_TELEMETRY_DISABLED: '1',
        },
        stdio: 'inherit',
      });
      return child;
    }));
  } catch (err) {
    await stop();
    throw err;
  }
  return { url: `http://localhost:${port}`, stop };
}

// ---------------------------------------------------------------------------
// Multi-user hosting (QB Enterprise "Host multi-user access") and client mode
// ---------------------------------------------------------------------------

function hostingConfig() {
  const h = loadConfig().hosting;
  return {
    enabled: false,
    port: hostingCore.DEFAULT_HOSTING_PORT,
    tls: true,
    bindAll: false,
    ...(h && typeof h === 'object' ? h : {}),
  };
}

function hostingStatus() {
  return {
    available: !remoteHostOrigin,
    hosting: Boolean(hostingState),
    lan: Boolean(hostingState && hostingState.lan),
    companyFile: Boolean(openFile),
    fingerprint: hostingState ? hostingState.fingerprint || null : null,
    connectionCode: hostingState && hostingState.fingerprint ? connectionCode(hostingState.fingerprint) : null,
    urls: hostingState ? hostingState.urls : [],
    tls: hostingState ? hostingState.tls : false,
    dnsName: hostingState ? hostingState.dnsName : null,
    tailnetIp: hostingState ? hostingState.tailnetIp : null,
    port: hostingState ? hostingState.port : hostingConfig().port,
    bindAll: hostingConfig().bindAll === true,
    error: hostingError,
    remoteHost: remoteHostOrigin,
  };
}

/**
 * QuickBooks: File > Switch to Multi-user Mode. Others on the office network can open this company
 * file from the shared drive at the same time (each signs in with their own user name) until it is
 * closed here or switched back. Also the Multi-user page's button.
 */
async function switchToMultiUserFlow() {
  const st = await setHosting(true, { lan: true, quiet: true });
  if (st.hosting && st.lan && openFile) {
    companyLock.heartbeat(openFile.lock, {
      mode: 'multi',
      host: { urls: st.urls, fingerprint: st.fingerprint },
      joinPolicy: 'open',
    });
    dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'info',
      message: 'Multi-user mode is on',
      detail:
        'People on this network can now open this company file from the shared drive at the same time as you. They sign in with their own user name and password (add users in Company > Users and Roles). Keep Ironbooks open on this computer while they work.\n\n' +
        'If Windows asks whether Ironbooks may use the network, choose Allow on private networks.',
    });
  } else if (st.error) {
    dialog.showErrorBox('Could not turn on multi-user mode', st.error);
  }
  return hostingStatus();
}

/**
 * File > Switch to Single-user Mode: stop letting others in (they have to ask again). Like
 * QuickBooks, it doesn't silently drop people who are working: it asks first while another
 * computer has used the file in the last few minutes.
 */
async function switchToSingleUserFlow() {
  const active = hosting.activePeerCount(hostingState);
  if (active > 0 && mainWindow) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'warning',
      message: 'Others are working in this company file',
      detail:
        `${active === 1 ? 'Another computer has' : `${active} other computers have`} used it in the last few minutes and will be disconnected. ` +
        'Ask them to finish what they are entering first: anything they have not saved is lost.',
      buttons: ['Switch to Single-user Mode', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
    });
    if (response !== 0) return hostingStatus();
  }
  return setHosting(false);
}

/**
 * Start/stop sharing this company file. Two ways:
 *  - tailnet (File > Host multi-user access): on this computer's Tailscale address, remembered
 *    for the next launch;
 *  - office network (`lan`: someone on the same network was let into a company file on the shared
 *    drive, or File > Switch to Multi-user Mode): every private address, HTTPS with this
 *    computer's own certificate, which teammates pin (electron/selfSignedCert.js). Only for this
 *    session: closing the company file ends it.
 * Never available in client mode.
 */
/**
 * Turn multi-user hosting on/off, one request at a time: the launch-time start racing "Let Them In"
 * started two proxies on one port; the loser's EADDRINUSE cleared the state, so the menu showed
 * hosting off while the winner kept serving and could not be stopped.
 */
let hostingQueue = Promise.resolve();
function setHosting(enable, opts = {}) {
  const run = hostingQueue.then(() => setHostingNow(enable, opts));
  hostingQueue = run.catch(() => {});
  return run;
}

async function setHostingNow(enable, { quiet = false, lan = false } = {}) {
  if (remoteHostOrigin) return hostingStatus();
  if (enable && sandboxActive()) {
    if (!quiet) dialog.showErrorBox('Not available in the sandbox', 'Leave the sandbox to share your company file with other people.');
    return hostingStatus();
  }
  const cfg = hostingConfig();
  // Moving from tailnet-only to office-network hosting: restart the proxy (it also serves the tailnet).
  if (enable && lan && hostingState && !hostingState.lan) {
    await hosting.stopHosting(hostingState);
    hostingState = null;
  }
  if (enable && !hostingState) {
    try {
      const upstreamPort = Number(new URL(serverUrl).port);
      const certDir = path.join(app.getPath('userData'), 'tls');
      // Its private key stays wrapped by Windows on disk (safeStorage) and is unwrapped here, in memory.
      const lanCert = lan
        ? selfSignedCert.loadOrCreate(
            certDir,
            {
              names: [require('node:os').hostname()],
              ips: hostingCore.lanIPv4s(require('node:os').networkInterfaces()),
            },
            { protect: safeStorage },
          )
        : null;
      hostingState = await hosting.startHosting({
        upstreamPort,
        port: cfg.port,
        tls: cfg.tls !== false,
        bindAll: cfg.bindAll === true,
        certDir,
        lan,
        lanCert,
        // Stamped on every forwarded request; the company server was given the same one
        // (BKA_PROXY_SECRET), so only these requests count as teammates'.
        proxySecret: hosting.proxySecret(),
        // The tailnet certificate's private key is kept wrapped by Windows too (obtainTlsCert).
        protect: safeStorage,
      });
      hostingError = null;
      if (!lan) saveConfig({ hosting: { ...cfg, enabled: true } });
      if (!quiet && mainWindow) {
        dialog.showMessageBox(mainWindow, {
          noLink: true,
          type: 'info',
          message: 'Multi-user access is on',
          detail:
            `People on your tailnet can now open this company file.\n\nOn their computer: File > Open company on host…, then enter:\n${hostingState.urls.join('\n')}\n\n` +
            'Each person signs in with their own user account (add users under Settings first). ' +
            'Your data stays on this computer.',
        });
      }
    } catch (err) {
      hostingState = null;
      hostingError = String((err && err.message) || err);
      if (!quiet) dialog.showErrorBox('Could not host multi-user access', hostingError);
      else console.error('[hosting] could not start:', hostingError);
    }
  } else if (!enable) {
    if (hostingState) await hosting.stopHosting(hostingState);
    hostingState = null;
    hostingError = null;
    saveConfig({ hosting: { ...cfg, enabled: false } });
  }
  // Tell the shared drive right away (not at the next heartbeat): after switching back to
  // single-user mode, other computers must stop being offered "Join" to a host that is gone.
  if (openFile && !openFile.lost) lockHeartbeat().catch(() => {});
  buildMenu();
  mainWindow?.webContents.send('menu', 'hosting-changed');
  return hostingStatus();
}

/** Probe a host before switching to it (any HTTP answer means a server is there). */
async function probeHost(origin) {
  try {
    const res = await fetch(`${origin}/login`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return res.status > 0;
  } catch {
    return false;
  }
}

/** File > Open company on host… — ask for the address, verify it, relaunch as a client. */
async function openOnHostFlow() {
  await promptForHost(mainWindow, {
    initial: loadConfig().lastRemoteHost || '',
    onSubmit: async (value) => {
      const n = hostingCore.normalizeHostAddress(value);
      if (!n.ok) return { ok: false, error: n.error };
      if (!(await probeHost(n.origin))) {
        return {
          ok: false,
          error: `Couldn't reach ${n.origin}. Check that the host computer is on, Ironbooks there is hosting multi-user access, and both computers are signed in to Tailscale.`,
        };
      }
      // Applied only once the company file open here has been saved and closed (before-quit).
      setImmediate(() => {
        relaunchApp({ remoteHost: n.origin, lastRemoteHost: value.trim(), companyClosed: false });
      });
      return { ok: true };
    },
  });
}

/** Leave client mode and reopen the local company file. */
function disconnectFromHost() {
  saveConfig({ remoteHost: null, companyClosed: false });
  relaunchApp();
}

/** True when an IPC call comes from the LOCAL app (not a remote host's pages). */
function fromLocalApp(event) {
  if (remoteHostOrigin || !serverUrl) return false;
  try {
    return new URL(event.senderFrame.url).origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

/** True when an IPC call comes from the app's own pages (local server or connected host). */
function fromAppOrigin(event) {
  if (!serverUrl) return false;
  try {
    return new URL(event.senderFrame.url).origin === new URL(serverUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Keyboard parity (QuickBooks keys): menu items whose keys the PAGE handles show the key but do
 * not register it (Windows / Linux), so the page's own rules apply — Ctrl+O copies a register
 * transaction, Ctrl+Z also undoes the QuickBooks date keys, F5 asks before refreshing over typed
 * work, Alt+Left asks before leaving a form. macOS needs real key equivalents for Edit.
 */
const shownKey = (accelerator) =>
  process.platform === 'darwin' ? {} : { accelerator, registerAccelerator: false };
/** Tell the page to do a menu action (components/DesktopBridge.tsx PAGE_MENU_ACTIONS). */
const pageAction = (action) => () => mainWindow?.webContents.send('menu', action);
/** The Favorites menu: the signed-in person's favorite pages (components/FavoritesMenu.tsx). */
let favoriteItems = [];
/**
 * Pages of features turned off in Preferences (and the other pages the sidebar hides), as the
 * page reports them (components/AppShell.tsx): left off the Company … Lists menus, like the sidebar.
 */
let menuHiddenPaths = [];
/** One window close that already passed the unsaved-work question. */
let closeAnswered = false;

/** Does the page hold typed work that closing would lose (components/LeaveGuard.tsx)? */
async function pageHasUnsavedWork(win) {
  try {
    // A page that does not answer (hung, still loading) never keeps the window from closing.
    const answer = win.webContents.executeJavaScript('Boolean(window.__ironbooksUnsavedWork && window.__ironbooksUnsavedWork())', true);
    return Boolean(await Promise.race([answer, new Promise((r) => setTimeout(() => r(false), 1500))]));
  } catch {
    return false;
  }
}

/** Alt+F4 / File > Exit with a form being typed: ask before it is lost. Resolves true to close. */
async function confirmCloseOverUnsavedWork(win) {
  if (!(await pageHasUnsavedWork(win))) return true;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    noLink: true,
    message: 'Close Ironbooks?',
    detail: 'A form has changes that are not recorded yet. Closing now loses them.',
    buttons: ['Close Without Recording', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

function buildMenu() {
  const cfg = loadConfig();
  const current = remoteHostOrigin ? cfg.remoteFile || null : currentCompanyLocation();
  const recents = (Array.isArray(cfg.recentCompanies) ? cfg.recentCompanies : []).filter(
    (d) => typeof d === 'string',
  );
  const isCurrent = (loc) => Boolean(current) && samePath(loc, current);
  const recentItems = recents.map((loc) => ({
    label: isCurrent(loc) ? `${companyFile.locationName(loc)} (open)` : companyFile.locationName(loc),
    sublabel: loc,
    enabled: !isCurrent(loc),
    click: () => openCompany(loc),
  }));
  const folderFormat = !remoteHostOrigin && !openFile && !sandboxActive();
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'New Company…', accelerator: 'CmdOrCtrl+Shift+N', click: () => { createCompanyFlow(); } },
        // No Ctrl+O here: in QuickBooks (and the app) Ctrl+O copies a register transaction.
        { label: 'Open or Restore Company…', click: () => { openCompanyFlow(); } },
        {
          label: 'Open Previous Company',
          submenu: recentItems.length
            ? recentItems
            : [{ label: 'No recent companies', enabled: false }],
        },
        { label: 'Open Company Folder (Older Format)…', click: () => { openCompanyFolderFlow(); } },
        { label: 'Close Company', click: () => { closeCompanyFlow(); } },
        { type: 'separator' },
        { label: 'Save Company File Now', enabled: Boolean(openFile), click: () => { saveNowFlow(); } },
        { label: 'Save Copy As…', enabled: !remoteHostOrigin && !sandboxActive(), click: () => { saveCopyAsFlow(); } },
        ...(folderFormat
          ? [{ label: 'Save as a Single Company File…', click: () => { saveCopyAsFlow({ convert: true }); } }]
          : []),
        { label: 'Company File Details…', enabled: !remoteHostOrigin, click: () => navigate('/company-file') },
        { type: 'separator' },
        // QuickBooks: File > Switch to Multi-user Mode. Others on the office network can join this
        // company file (each signs in with their own user name) until it is closed here.
        ...(openFile
          ? [
              hostingState && hostingState.lan
                ? { label: 'Switch to Single-user Mode', click: () => { switchToSingleUserFlow(); } }
                : { label: 'Switch to Multi-user Mode', click: () => { switchToMultiUserFlow(); } },
            ]
          : []),
        // Multi-user (QB Enterprise parity): share this file on the tailnet, or open one shared
        // by another computer.
        {
          label: 'Host multi-user access',
          type: 'checkbox',
          checked: Boolean(hostingState),
          enabled: !remoteHostOrigin && !sandboxActive(),
          click: (item) => { setHosting(item.checked); },
        },
        { label: 'Open company on host…', click: () => { openOnHostFlow(); } },
        ...(remoteHostOrigin
          ? [{ label: `Disconnect from ${new URL(remoteHostOrigin).hostname}`, click: () => disconnectFromHost() }]
          : []),
        { label: 'Multi-user status…', click: () => navigate('/multi-user') },
        { type: 'separator' },
        sandboxMenuItem(),
        { type: 'separator' },
        { label: 'Import Bank File…', click: () => mainWindow?.webContents.send('menu', 'import') },
        { label: 'Migrate from QuickBooks…', click: () => navigate('/qb-import') },
        { label: 'Back Up Company…', click: () => mainWindow?.webContents.send('menu', 'backup') },
        { type: 'separator' },
        { label: 'Create Portable Company File…', click: () => mainWindow?.webContents.send('menu', 'portable-create') },
        { label: 'Open/Restore Portable Company File…', enabled: !remoteHostOrigin, click: () => { openPortableFlow(); } },
        {
          label: 'Export Shareable Ledger',
          submenu: [
            { label: 'Excel Workbook (.xlsx)…', click: () => mainWindow?.webContents.send('menu', 'shareable-xlsx') },
            { label: 'PDF Summary (.pdf)…', click: () => mainWindow?.webContents.send('menu', 'shareable-pdf') },
          ],
        },
        { label: 'View Transaction Log', click: () => navigate('/transaction-log') },
        // QB File > Send Company File > Accountant's Copy (I1) and File > Create Copy > Period Copy (I7).
        { label: "Accountant's Copy…", click: () => navigate('/accountant/accountants-copy') },
        { label: 'Create Period Copy…', click: () => navigate('/accountant/period-copy') },
        // QB File > Utilities (find, import / export, verify / rebuild, condense, closing date).
        buildUtilitiesMenu(navigate, sendMenuAction),
        { type: 'separator' },
        // Exit closes the window, so a form being typed asks first (Alt+F4 does the same).
        process.platform === 'darwin' ? { role: 'quit' } : { label: 'Exit', ...shownKey('Alt+F4'), click: () => (mainWindow ? mainWindow.close() : app.quit()) },
      ],
    },
    // Native menu shortcuts and the page share the keyboard, so none may take a QuickBooks key. On
    // Windows and Linux a menu accelerator fires only for a key the page leaves unhandled (the page
    // sees every keydown first; one it calls preventDefault on never reaches the menu — the F5
    // guard of a form with unsaved changes relies on this). On macOS the menu's key equivalents are
    // matched BEFORE the page sees the key, so there a menu shortcut always wins.
    // Redo stays on Ctrl+Shift+Z here (fields still redo with Ctrl+Y; Ctrl+Y is QB's Transaction
    // Journal) and Minimize has no shortcut on Windows / Linux (Ctrl+M is QB's Memorize). On
    // Windows / Linux the edit keys are shown only: the page's fields handle them (Ctrl+Z also
    // undoes a QuickBooks date key).
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', ...shownKey('Ctrl+Z') },
        { role: 'redo', ...(process.platform === 'darwin' ? { accelerator: 'Cmd+Shift+Z' } : shownKey('Ctrl+Shift+Z')) },
        { type: 'separator' },
        { role: 'cut', ...shownKey('Ctrl+X') },
        { role: 'copy', ...shownKey('Ctrl+C') },
        { role: 'paste', ...shownKey('Ctrl+V') },
        // QuickBooks' Edit menu: the same commands as its keys, acting on the open form, list or
        // register (the page replays the key — components/DesktopBridge.tsx PAGE_MENU_ACTIONS 'edit-*').
        { type: 'separator' },
        { label: 'New', ...shownKey('Ctrl+N'), click: pageAction('edit-new') },
        { label: 'Edit', ...shownKey('Ctrl+E'), click: pageAction('edit-edit') },
        { label: 'Delete', ...shownKey('Ctrl+D'), click: pageAction('edit-delete') },
        { label: 'Memorize', ...shownKey('Ctrl+M'), click: pageAction('edit-memorize') },
        { type: 'separator' },
        { label: 'Insert Line', ...shownKey('Ctrl+Insert'), click: pageAction('edit-insert-line') },
        { label: 'Delete Line', ...shownKey('Ctrl+Delete'), click: pageAction('edit-delete-line') },
        { type: 'separator' },
        { label: 'Go To Transfer', ...shownKey('Ctrl+G'), click: pageAction('edit-go-to-transfer') },
        { label: 'Transaction History', ...shownKey('Ctrl+H'), click: pageAction('edit-history') },
        { label: 'Transaction Journal', ...shownKey('Ctrl+Y'), click: pageAction('edit-journal') },
        { type: 'separator' },
        { label: 'Find…', ...shownKey('Ctrl+F'), click: () => navigate('/find') },
        { label: 'Preferences…', click: () => navigate('/settings') },
      ],
    },
    // F5 is QuickBooks' Refresh: the page refreshes its data, asking first over typed work (never
    // the window's own reload, and never Ctrl+R — the QB "Use Register" key).
    { label: 'View', submenu: [{ label: 'Refresh', ...shownKey('F5'), click: pageAction('refresh') }, ...(isDev ? [{ role: 'toggleDevTools' }] : []), { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
    // QuickBooks' order: Lists, Favorites, then Company … Reports (electron/menuRoutes.js).
    ...(() => {
      const sections = buildSectionMenus(navigate, process.platform, sendMenuAction, menuHiddenPaths);
      const lists = sections.filter((s) => s.label === 'Lists');
      const favorites = {
        label: 'Favorites',
        submenu: [
          ...(favoriteItems.length
            ? favoriteItems.map((f) => ({ label: f.label, click: () => navigate(f.route) }))
            : [{ label: 'No favorites yet', enabled: false }]),
          { type: 'separator' },
          { label: 'Customize Favorites…', click: pageAction('customize-favorites') },
        ],
      };
      return [...lists, favorites, ...sections.filter((s) => s.label !== 'Lists')];
    })(),
    {
      label: 'Window',
      submenu: [
        process.platform === 'darwin' ? { role: 'minimize' } : { label: 'Minimize', click: () => mainWindow?.minimize() },
        ...(process.platform === 'darwin' ? [{ role: 'zoom' }, { role: 'front' }] : []),
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { label: 'Open Window List', click: pageAction('window-list') },
        { label: 'Next Window', ...shownKey('Ctrl+Tab'), click: pageAction('window-next') },
        { label: 'Previous Window', ...shownKey('Ctrl+Shift+Tab'), click: pageAction('window-prev') },
        { label: 'Close Window', ...shownKey('Ctrl+F4'), click: pageAction('window-close') },
        { type: 'separator' },
        // Through the page, so a form being typed asks before it is left.
        { label: 'Back', ...shownKey('Alt+Left'), click: pageAction('history-back') },
        { label: 'Forward', ...shownKey('Alt+Right'), click: pageAction('history-forward') },
        { type: 'separator' },
        { label: 'Home', click: () => navigate('/dashboard') },
      ],
    },
    {
      label: 'Help',
      submenu: [
        { label: 'Ironbooks Help', ...shownKey('F1'), click: pageAction('help') },
        { label: 'Keyboard Shortcuts (?)', click: pageAction('keyboard-shortcuts') },
        { label: 'Product Information', ...shownKey('F2'), click: pageAction('product-info') },
        { type: 'separator' },
        { label: 'Run Setup Interview…', click: () => navigate('/onboarding') },
        sandboxMenuItem(),
        { type: 'separator' },
        { label: 'Check for Updates…', click: () => { checkForUpdates({ manual: true }); } },
        { label: 'Ironbooks on the web', click: () => shell.openExternal('https://github.com/RealDealCPA-VR/Ironbooks') },
        { label: 'About', click: () => dialog.showMessageBox(mainWindow, { noLink: true, message: 'Ironbooks', detail: `Version ${app.getVersion()}\nOpen-source desktop accounting with AI error correction.` }) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** An in-app menu action (e.g. 'set-closing-date' opens that dialog over the current window). */
function sendMenuAction(action) {
  mainWindow?.webContents.send('menu', action);
}

function navigate(route) {
  mainWindow?.webContents.send('navigate', route);
}

/**
 * A brand-new install: nothing has ever been opened (no company file, no company folder, no
 * recent files, and no company in the old default location). Like QuickBooks, start on the
 * No Company Open window with Create / Open rather than an empty company nobody chose.
 */
function isFirstRun() {
  if (process.env.BKA_DATA_DIR) return false;
  const cfg = loadConfig();
  if (cfg.companyFile || cfg.dataDir || cfg.remoteHost) return false;
  if (Array.isArray(cfg.recentCompanies) && cfg.recentCompanies.length) return false;
  return !companyFile.looksLikeCompany(path.join(companiesRoot(), 'default'));
}

/** Smallest window for each thing it shows: the start screen fits a smaller one than the books. */
const START_MIN_SIZE = [760, 560];
const COMPANY_MIN_SIZE = [1024, 700];

/**
 * The app's one window, made once per launch. "No Company Open", the "Opening…" screen and the
 * company's own pages (its sign-in first) all show in it, one after the other, so opening a
 * company never closes one window to bring up another. Its preload (electron/preload.js) gives
 * each kind of page only its own calls.
 */
function ensureMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  // Restore the last window size/position; ignore positions that are no longer
  // on any connected display (e.g. an unplugged external monitor).
  const state = loadWindowState();
  const usePosition = state && boundsVisible(state);
  // Appearance (light / dark / auto): the window has no system frame and paints its title bar
  // and background in the theme's colors from the first frame (electron/windowTheme.js).
  nativeTheme.themeSource = windowTheme.normalizeTheme(loadConfig().theme).mode;
  const win = new BrowserWindow({
    width: state ? state.width : 1440,
    height: state ? state.height : 900,
    ...(usePosition ? { x: state.x, y: state.y } : {}),
    minWidth: START_MIN_SIZE[0],
    minHeight: START_MIN_SIZE[1],
    title: 'Ironbooks',
    icon: APP_ICON,
    // Started for an agent: the window exists but is not shown until a person starts Ironbooks.
    show: !agentServiceHidden,
    ...windowTheme.frameOptions(process.platform, nativeTheme.shouldUseDarkColors),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      // Local-only spell check for memos/descriptions (electron/spelling.js: OS checker on
      // Windows/macOS, no dictionary downloads anywhere).
      spellcheck: true,
      navigateOnDragDrop: false,
    },
  });
  mainWindow = win;
  // (maximize() would also show a hidden window)
  if (state?.maximized && !agentServiceHidden) win.maximize();
  trackWindowState(win);
  // Closing the window with a company file open: keep it on screen while the file is saved into
  // the company file (before-quit), so any question about that save has a window to appear on.
  win.on('close', (e) => {
    // Already closing (the company file is being saved): this X / Alt+F4 waits for that save.
    if (closingInProgress) {
      e.preventDefault();
      // (Saved to close it in the window, not to quit: the close runs once that is done.)
      if (openingCompany) deferCloseUntilOpened();
      return;
    }
    // Closed while a company file is still opening: finish opening it, then close it properly.
    if (openingCompany && !quittingAfterBackup) {
      e.preventDefault();
      deferCloseUntilOpened();
      return;
    }
    // Alt+F4 / File > Exit with a form being typed: ask first (the page knows: LeaveGuard).
    if (!quittingAfterBackup && !closeAnswered) {
      e.preventDefault();
      confirmCloseOverUnsavedWork(win).then((close) => {
        if (!close || win.isDestroyed()) return;
        if (openFile) app.quit();
        else {
          closeAnswered = true;
          win.close();
        }
      });
      return;
    }
    closeAnswered = false;
    if (openFile && !quittingAfterBackup) {
      e.preventDefault();
      app.quit();
    }
  });
  // Windows signs out, restarts or shuts down (electron/sessionEnd.js). While the company file still
  // has to be saved and released, hold that up and quit the usual way: before-quit saves the working
  // copy into the company file and releases the lock, the app exits and Windows goes on.
  win.on('query-session-end', (e) => {
    const hold = sessionEnd.holdSessionEnd({
      quitDone: quittingAfterBackup,
      opening: openingCompany,
      closing: closingInProgress,
      companyFileOpen: Boolean(openFile),
      lockLost: Boolean(openFile && openFile.lost),
    });
    if (!hold) return;
    e.preventDefault();
    beginSessionEndQuit();
  });
  // Windows ends the session anyway ("Shut down anyway", a forced shutdown): the save cannot finish
  // now, so the lock is left saying that changes may still be on this computer, as Close Anyway
  // leaves it. The working copy stays; opening the file here again saves them.
  win.on('session-end', () => {
    sessionEnding = true;
    // No heartbeat may write the lock again after this (it would take the mark off).
    stopLockMaintenance();
    const lock = sessionEnd.leaveLockAtSessionEnd(companyLock, openFile);
    console.warn(`[session-end] Windows is ending the session (company file lock: ${lock}).`);
  });
  // The shell changes what the window shows (closing a company, opening another): a page never
  // holds that up. (The company's pages do not refuse in the desktop app: components/LeaveGuard.tsx.)
  win.webContents.on('will-prevent-unload', (e) => {
    if (openingCompany) e.preventDefault();
  });
  spelling.attachContextMenu(win, Menu);
  win.on('closed', () => {
    closeAllTearOffWindows();
  });
  return win;
}

/** Give the window the smallest size its content needs, growing it when it is now too small. */
function setWindowMinimum(win, [minWidth, minHeight]) {
  win.setMinimumSize(minWidth, minHeight);
  if (win.isMaximized() || win.isFullScreen() || win.isMinimized()) return;
  const [width, height] = win.getSize();
  if (width < minWidth || height < minHeight) win.setSize(Math.max(width, minWidth), Math.max(height, minHeight));
}

/** Load one of the shell's own self-contained pages (electron/startScreen.js) into the window. */
function loadShellPage(win, html) {
  return win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}

/**
 * The window keeps only the page it shows now in its history. It showed "Opening…" (and maybe
 * "No Company Open") before the company's first page, and Back there (Alt+Left, lib/shortcuts.ts)
 * must stay where it is — as it did when that page was the first thing its window ever loaded —
 * never return to a screen that is still "opening" a file that is already open.
 */
function forgetEarlierPages(win) {
  const clear = () => {
    try {
      if (!win.isDestroyed()) win.webContents.navigationHistory.clear();
    } catch (err) {
      console.error('[window] could not clear the page history:', err?.message || err);
    }
  };
  clear();
  // A page still loading (a redirect took over the first load) cannot be pruned yet: once more
  // when it has arrived.
  if (!win.isDestroyed() && win.webContents.isLoading()) win.webContents.once('did-stop-loading', clear);
}

/** "No Company Open" (electron/startScreen.js) in the window: no server, no company file loaded. */
async function createStartWindow({ firstRun = false } = {}) {
  startScreenMode = true;
  const win = ensureMainWindow();
  const theme = windowTheme.normalizeTheme(loadConfig().theme);
  nativeTheme.themeSource = theme.mode;
  setWindowMinimum(win, START_MIN_SIZE);
  win.setTitle('Ironbooks — No Company Open');
  buildStartMenu();
  await loadShellPage(
    win,
    startScreen.startScreenHtml({
      dark: nativeTheme.shouldUseDarkColors,
      accent: theme.accent,
      platform: process.platform,
      firstRun,
    }),
  );
  forgetEarlierPages(win);
}

/**
 * "Opening ABC Company…" in the window while the company file is locked, its working copy is
 * prepared and its server starts — the window is there from the first moment, and from "No
 * Company Open" it is the same one. No company is open yet, so the menus are only Exit.
 */
async function showOpeningScreen(location) {
  let name = '';
  try {
    name = location ? companyFile.locationName(location) : '';
  } catch {
    name = '';
  }
  await showBusyScreen(name ? `Opening ${name}…` : 'Opening your company file…');
}

/**
 * The window says what it is doing (`label`: "Opening ABC Company…", "Closing ABC Company…") and
 * shows nothing else: no company is open in it now, so the start-screen calls are not accepted
 * and the menus are only Exit.
 */
async function showBusyScreen(label) {
  startScreenMode = false;
  const win = ensureMainWindow();
  const theme = windowTheme.normalizeTheme(loadConfig().theme);
  nativeTheme.themeSource = theme.mode;
  win.setTitle('Ironbooks');
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([{ label: 'File', submenu: [process.platform === 'darwin' ? { role: 'quit' } : { label: 'Exit', click: () => win.close() }] }]),
  );
  try {
    // Leaving a company's pages: what they kept for this window only goes with them.
    if (serverUrl) await Promise.race([win.webContents.executeJavaScript('try { sessionStorage.clear(); } catch {} 0', true), new Promise((r) => setTimeout(r, 1000))]);
  } catch {
    /* a page that does not answer keeps nothing we need */
  }
  try {
    await loadShellPage(
      win,
      startScreen.openingScreenHtml({ dark: nativeTheme.shouldUseDarkColors, accent: theme.accent, platform: process.platform, label }),
    );
  } catch (err) {
    // Only what the window shows while it waits: never a reason not to open or close the file.
    console.error('[window] could not show the waiting screen:', err?.message || err);
  }
}

/** Menus while no company is open: open or create one, and the basics. */
function buildStartMenu() {
  const recents = (Array.isArray(loadConfig().recentCompanies) ? loadConfig().recentCompanies : []).filter(
    (d) => typeof d === 'string',
  );
  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'New Company…', accelerator: 'CmdOrCtrl+Shift+N', click: () => { createCompanyFlow(); } },
        { label: 'Open or Restore Company…', accelerator: 'CmdOrCtrl+O', click: () => { openCompanyFlow(); } },
        {
          label: 'Open Previous Company',
          submenu: recents.length
            ? recents.map((loc) => ({ label: companyFile.locationName(loc), sublabel: loc, click: () => openCompany(loc) }))
            : [{ label: 'No recent companies', enabled: false }],
        },
        { label: 'Open Company Folder (Older Format)…', click: () => { openCompanyFolderFlow(); } },
        { label: 'Open company on host…', click: () => { openOnHostFlow(); } },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { label: 'Edit', submenu: [{ role: 'copy' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'reload', accelerator: 'F5' }, ...(isDev ? [{ role: 'toggleDevTools' }] : []), { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
    {
      label: 'Help',
      submenu: [
        // A file refused as made by a newer version leaves the person here, and its message says
        // "Update Ironbooks (Help > Check for Updates)": with no company open it offers the
        // download page (checkForUpdates).
        { label: 'Check for Updates…', click: () => { checkForUpdates({ manual: true }); } },
        { label: 'Ironbooks on the web', click: () => shell.openExternal('https://github.com/RealDealCPA-VR/Ironbooks') },
        { label: 'About', click: () => dialog.showMessageBox(mainWindow, { noLink: true, message: 'Ironbooks', detail: `Version ${app.getVersion()}\nOpen-source desktop accounting with AI error correction.` }) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** After opening: say so when unsaved work from last time was recovered or kept as a copy. */
/**
 * The same company file was also opened on this computer through another path (a mapped drive vs
 * its UNC path), and changes made that way never reached the file: they were kept as separate
 * "unsaved changes" copies next to it (electron/companySession.js keepWorkThroughOtherPaths) — or,
 * for books protected with passwords, left where they are until the file is opened that way.
 */
function noteWorkThroughOtherPaths(name) {
  const copies = openFile.otherPathCopies || [];
  const left = openFile.otherPathUnsaved || [];
  if (!copies.length && !left.length) return;
  const detail = copies.length
    ? `They were made when this computer opened the same file through another path (for example a mapped drive letter instead of \\\\SERVER\\share), and never reached the file. They are kept here:\n\n${copies.join('\n')}\n\nOpen that copy to compare it with ${name} and re-enter anything that is missing.`
    : `They were made when this computer opened the same file as ${left.join(', ')}, and never reached the file. Open the file through that path once and sign in: Ironbooks saves them then.`;
  dialog
    .showMessageBox(mainWindow, {
      noLink: true,
      type: 'info',
      message: copies.length ? `Unsaved changes for ${name} were kept as a separate copy.` : `This computer has unsaved changes for ${name}.`,
      detail,
      buttons: copies.length ? ['OK', 'Show in Folder'] : ['OK'],
    })
    .then(({ response }) => {
      if (response === 1 && copies[0]) shell.showItemInFolder(copies[0]);
    });
}

function noteRecoveredWork() {
  if (!openFile || !mainWindow) return;
  const name = companyFile.locationName(openFile.path);
  noteWorkThroughOtherPaths(name);
  if (openFile.plan === 'recover') {
    dialog.showMessageBox(mainWindow, {
      noLink: true,
      type: 'info',
      message: `Ironbooks recovered your unsaved work in ${name}.`,
      detail:
        'The last time this company file was open on this computer, Ironbooks closed before it could save everything into the file (the computer may have restarted or lost its connection to the file server). Nothing was lost: those changes are here and ' +
        (openFile.sealed ? 'are saved into the company file as soon as you sign in.' : 'are being saved into the company file now.'),
      buttons: ['OK'],
    });
  } else if (openFile.keptOnThisComputer) {
    const kept = openFile.keptOnThisComputer;
    dialog
      .showMessageBox(mainWindow, {
        noLink: true,
        type: 'info',
        message: 'Your unsaved changes were kept on this computer.',
        detail:
          `${kept}\n\nThey are protected with passwords, so Ironbooks never copies them next to the company file in plain text. Open them with File > Open Company Folder (Older Format) and sign in with your user name and password, then compare them with ${name} and re-enter anything that is missing.`,
        buttons: ['OK', 'Show in Folder'],
      })
      .then(({ response }) => {
        if (response === 1) shell.showItemInFolder(kept);
      });
  } else if (openFile.damagedCopy) {
    const kept = openFile.damagedCopy;
    dialog
      .showMessageBox(mainWindow, {
        noLink: true,
        type: 'warning',
        message: 'Your unsaved changes on this computer could not be kept.',
        detail:
          `The copy of ${name} on this computer had changes that never reached the company file, but that copy was damaged (Ironbooks or the computer stopped unexpectedly), so it could not be opened or saved. ${name} was opened as it was last saved; please re-enter your most recent work. The damaged copy was kept here in case support can recover it:\n\n${kept}`,
        buttons: ['OK', 'Show in Folder'],
      })
      .then(({ response }) => {
        if (response === 1) shell.showItemInFolder(kept);
      });
  } else if (openFile.conflictCopy) {
    const copy = openFile.conflictCopy;
    dialog
      .showMessageBox(mainWindow, {
        noLink: true,
        type: 'info',
        message: 'Your unsaved changes were kept as a separate company file.',
        detail: `${copy}\n\nOpen it later (File > Open or Restore Company) to compare it with ${name} and re-enter anything that is missing.`,
        buttons: ['OK', 'Show in Folder'],
      })
      .then(({ response }) => {
        if (response === 1) shell.showItemInFolder(copy);
      });
  }
}

/**
 * Multi-user client of a company file on the shared drive: accept the host's own certificate, and
 * only that one (its fingerprint came through the company file's lock folder).
 */
function installPinnedCertificate(origin, pin) {
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return;
  }
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    try {
      if (request.hostname === host && selfSignedCert.fingerprintOf(request.certificate.data) === pin) {
        callback(0);
        return;
      }
    } catch {
      /* fall through to the normal checks */
    }
    callback(-3); // Chromium's own verification
  });
}

async function createWindow() {
  // Started for an agent with no window (electron/agentService.js): only when the company file
  // would open by itself. Anything a person would have to decide closes the app again.
  if (agentServiceHidden) {
    const why = agentService.headlessBlocker(loadConfig(), { firstRun: isFirstRun(), dataDirEnv: Boolean(process.env.BKA_DATA_DIR), fileArgument: Boolean(pendingCompanyPath) });
    if (why) {
      quitAgentService(why);
      return;
    }
  }
  // Until this has finished, a close or quit waits (every caller ends it with endOpening).
  openingCompany = true;
  // A company file the OS asked us to open (double-click, Open with) wins over the last one used.
  if (pendingCompanyPath) {
    // Opened from an email attachment, a read-only file or a cloud-sync folder: ask first.
    const p = await confirmCompanyFileLocation(pendingCompanyPath);
    pendingCompanyPath = null;
    if (p) {
      saveConfig({ companyFile: p, remoteHost: null, remotePin: null, remoteFile: null, companyClosed: false, sandbox: null });
      rememberRecentCompany(p);
    }
  }
  // File > Close Company: show "No Company Open" instead of loading a file. A scripted launch
  // that names a company folder (BKA_DATA_DIR) always opens it.
  if (loadConfig().companyClosed === true && !process.env.BKA_DATA_DIR) {
    await createStartWindow();
    deliverPendingFilesToStartScreen();
    return;
  }
  if (isFirstRun()) {
    await createStartWindow({ firstRun: true });
    deliverPendingFilesToStartScreen();
    return;
  }
  // From here a company is being opened: the window is up at once and says so, while the file is
  // locked and its server starts (a few seconds). From "No Company Open" it is the same window.
  await showOpeningScreen(
    (() => {
      const c = loadConfig();
      if (process.env.BKA_DATA_DIR || c.sandbox) return '';
      const named = c.remoteHost ? c.remoteFile : c.companyFile || c.dataDir;
      return typeof named === 'string' ? named : '';
    })(),
  );
  // Client mode: show the company hosted on another machine instead of starting a local server.
  const remote = (() => {
    const r = loadConfig().remoteHost;
    if (typeof r !== 'string' || !r) return null;
    const n = hostingCore.normalizeHostAddress(r);
    return n.ok ? n : null;
  })();
  remoteHostOrigin = remote ? remote.origin : null;
  const pinCfg = loadConfig().remotePin;
  remotePin = remote && typeof pinCfg === 'string' && pinCfg ? pinCfg : null;
  if (!remoteHostOrigin) {
    reconcileSandboxConfig();
    // A single company file: lock it and prepare its working copy before the server starts on it.
    const cfg = loadConfig();
    if (!process.env.BKA_DATA_DIR && typeof cfg.companyFile === 'string' && cfg.companyFile && !cfg.sandbox) {
      const opened = await openSingleFileForLaunch(cfg.companyFile);
      if (!opened && agentServiceHidden) {
        // In use elsewhere, missing, or something to sort out first: that is for a person.
        pendingAccessRequest = null;
        quitAgentService('the company file could not be opened without asking a person');
        return;
      }
      if (!opened) {
        await createStartWindow();
        deliverPendingFilesToStartScreen();
        if (pendingAccessRequest) {
          const r = pendingAccessRequest;
          pendingAccessRequest = null;
          askForAccessFlow(r.filePath, r.holder).catch((err) => console.error('[lock] access request:', err));
        }
        return;
      }
    }
  }
  if (remotePin) installPinnedCertificate(remoteHostOrigin, remotePin);
  // This launch's pass goes on the window before its server starts (the server then insists on
  // it); a window showing a multi-user host never carries one of ours.
  if (remote) await clearLaunchPassCookie();
  else launchPassOnWindow = await setLaunchPassCookie();
  const url = remote ? remote.url : await startNextServer();
  serverUrl = url;

  // The window is gone (a close that waited too long for this to finish: deferCloseUntilOpened).
  // The quit under way saves and releases the file and stops the server; nothing more to show.
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // The company's pages go into the window that showed "Opening…" (ensureMainWindow): its books
  // need more room than the start screen.
  setWindowMinimum(mainWindow, COMPANY_MIN_SIZE);
  const theme = windowTheme.normalizeTheme(loadConfig().theme);
  nativeTheme.themeSource = theme.mode;
  // The page reads its theme from a cookie; hand it the saved one so the first paint matches
  // the frame (the local server's port, and so its origin, changes every launch).
  try {
    await session.defaultSession.cookies.set(windowTheme.themeCookie(url, theme));
  } catch (err) {
    console.error('[theme] could not set the theme cookie:', err?.message || err);
  }

  if (remoteHostOrigin) {
    buildMenu();
    // Like QuickBooks, joining a company file asks for your user name and password every time.
    for (const name of ['bka_session', 'bka_unlock']) {
      await session.defaultSession.cookies.remove(url, name).catch(() => {});
    }
    try {
      await mainWindow.loadURL(url);
      forgetEarlierPages(mainWindow);
    } catch (err) {
      const remoteFile = loadConfig().remoteFile;
      const { response } = await dialog.showMessageBox(mainWindow, {
        noLink: true,
        type: 'warning',
        message: remoteFile
          ? `Can't reach the computer that has ${companyFile.locationName(remoteFile)} open`
          : `Can't reach the host at ${remoteHostOrigin}`,
        detail:
          (remoteFile
            ? 'It may have closed the company file or left multi-user mode. Open the company file again to ask for access.\n\n'
            : 'Make sure the host computer is on, Ironbooks there has "Host multi-user access" turned on, and both computers are signed in to Tailscale.\n\n') +
          String((err && err.message) || err),
        buttons: ['Try Again', 'Open My Local Company Instead', 'Quit'],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 0) {
        relaunchApp();
      } else if (response === 1) disconnectFromHost();
      else app.quit();
    }
    return; // no local server: skip local-only chores (backups, recurring, hosting, updates)
  }

  // A just-created company file opens on Create Account -> setup interview (one-shot).
  const startRoute = loadConfig().startRoute;
  if (typeof startRoute === 'string' && startRoute.startsWith('/')) saveConfig({ startRoute: null });
  try {
    await mainWindow.loadURL(typeof startRoute === 'string' && startRoute.startsWith('/') ? url + startRoute : url);
  } catch (err) {
    // ERR_ABORTED only means a newer navigation (a redirect) replaced this one. Anything else
    // would leave a blank window with no explanation, so say what happened.
    if (!/ERR_ABORTED/.test(String(err?.message || err))) {
      console.error('[startup] could not open the app page:', err?.message || err);
      dialog.showErrorBox(
        'Ironbooks could not open',
        `The app started but its page did not load.\n\n${String(err?.message || err)}\n\nClose Ironbooks and open it again. If this keeps happening, report it with this message.`,
      );
    }
  }
  forgetEarlierPages(mainWindow);
  if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
  // Ensure the active file is self-describing (manifest) and stamp its last-opened time.
  const activeDir = activeCompanyDir();
  // A single company file's working folder is just "data": name it after the company file.
  if (openFile && !companyFile.readManifest(activeDir)) {
    companyFile.writeManifest(activeDir, {
      name: companyFileFormat.companyFileBaseName(openFile.path),
      createdAt: new Date().toISOString(),
    });
  }
  companyFile.ensureManifest(activeDir);
  companyFile.writeManifest(activeDir, { lastOpenedAt: new Date().toISOString() });
  const inSandbox = Boolean(sandboxActive());
  // A sandbox copy is not a company file to come back to (a kept training file is added to
  // Recent Companies when it is kept).
  if (!inSandbox) rememberRecentCompany(currentCompanyLocation());
  buildMenu();
  if (openFile) {
    startLockMaintenance();
    if (!agentServiceHidden) noteRecoveredWork();
  }
  if (agentServiceHidden) {
    // Nobody is there: no recurring entries, schedules or multi-user hosting are started. They
    // start when a person opens the window (revealAgentServiceWindow).
    await startAgentService(url);
    return;
  }
  // A password-protected file starts sealed, so the launch-time run below finds the books closed;
  // remember to run due memorized transactions and scheduled reports on the first sign-in.
  recurringAfterSignIn = Boolean(openFile && openFile.sealed);
  runDueRecurring(url);
  if (!inSandbox) {
    // Sandbox mode: no auto-backups (the server-side backup scheduler is started from
    // scheduleBackgroundJobs), scheduled reports or multi-user hosting from a practice copy.
    scheduleBackgroundJobs(url);
    if (hostingConfig().enabled) setHosting(true, { quiet: true });
  }

  // Deliver a double-clicked .bka after the renderer has had a moment to mount the
  // DesktopBridge listener (loadURL resolves at load, React hydrates just after).
  if (pendingBkaPath) setTimeout(deliverPendingBka, 1200);
  if (pendingBkpPath) setTimeout(deliverPendingBkp, 1200);
  if (pendingIbacPath) setTimeout(deliverPendingIbac, 1200);
  if (pendingIbcxPath) setTimeout(deliverPendingIbcx, 1200);
  if (pendingWebConnectPath) setTimeout(deliverPendingWebConnect, 1200);
}

// Generate any due recurring/memorized transactions on launch (best-effort, but loudly logged).
// Authenticates with the per-launch internal token (see app/api/recurring/run/route.ts) since
// the main process has no session cookie.
function runDueRecurring(url) {
  try {
    shellFetch(url, '/api/recurring/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          console.error(`[recurring] launch-time run failed: HTTP ${res.status} ${body}`);
        } else {
          const result = await res.json().catch(() => null);
          const n = result?.generated?.length ?? 0;
          if (n > 0) console.log(`[recurring] launch-time run generated ${n} document(s)`);
          // Failures are kept on each template (shown on Memorized Transactions and in Reminders).
          for (const f of result?.failed ?? []) {
            console.warn(`[recurring] "${f.templateName}" could not be entered: ${f.error}`);
          }
          // Skipped overdue dates are persisted on each template (shown on Memorized Transactions and Reminders).
          for (const s of result?.skippedDates ?? []) {
            if (Array.isArray(s.dates) && s.dates.length > 0) {
              console.warn(`[recurring] "${s.templateName}" skipped ${s.dates.length} overdue date(s): ${s.dates.join(', ')}`);
            }
          }
        }
      })
      .catch((err) => console.error('[recurring] launch-time run failed:', err));
  } catch (err) {
    console.error('[recurring] launch-time run unavailable:', err);
  }
}

// ---------------------------------------------------------------------------
// Background jobs while the app is open (local server only):
//  - memorized transactions due (hourly; the launch-time run is above)
//  - scheduled reports (H5): the reports package's POST /api/reports/schedules/run-due, every
//    15 minutes. Until that endpoint exists the server answers 404; we stop asking after that.
// Both authenticate with the per-launch internal token, like the launch-time recurring run.
// ---------------------------------------------------------------------------

const SCHEDULED_REPORTS_EVERY_MS = 15 * 60 * 1000;
const RECURRING_EVERY_MS = 60 * 60 * 1000;
let scheduledReportsTimer = null;
let recurringTimer = null;

function runDueScheduledReports(url) {
  return shellFetch(url, '/api/reports/schedules/run-due', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
    .then(async (res) => {
      if (res.status === 404) {
        // Scheduled reports are not available in this build: stop polling quietly.
        if (scheduledReportsTimer) clearInterval(scheduledReportsTimer);
        scheduledReportsTimer = null;
        return;
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(`[scheduled-reports] run failed: HTTP ${res.status} ${body.slice(0, 200)}`);
      }
    })
    .catch((err) => console.error('[scheduled-reports] run failed:', err?.message || err));
}

// Start the server's scheduled-backup timer at launch, whoever signs in (the backup status route
// also starts it, but only after a page load). Internal token, like the recurring run.
function startBackupScheduler(url) {
  shellFetch(url, '/api/dashboard/auto-backup?start=1', {
    method: 'POST',
  })
    .then(async (res) => {
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(`[backup] could not start the backup schedule: HTTP ${res.status} ${body.slice(0, 200)}`);
      }
    })
    .catch((err) => console.error('[backup] could not start the backup schedule:', err?.message || err));
}

/** The server the background jobs run against (set once they are scheduled; null: none). */
let backgroundJobsUrl = null;

function scheduleBackgroundJobs(url) {
  if (scheduledReportsTimer || recurringTimer) return;
  backgroundJobsUrl = url;
  if (!remoteHostOrigin) startBackupScheduler(url);
  scheduledReportsTimer = setInterval(() => runDueScheduledReports(url), SCHEDULED_REPORTS_EVERY_MS);
  recurringTimer = setInterval(() => runDueRecurring(url), RECURRING_EVERY_MS);
  // First scheduled-reports check shortly after launch (the server is warm by then).
  setTimeout(() => runDueScheduledReports(url), 60 * 1000);
}

/** Stop the recurring-transaction and scheduled-report timers (quitting: the file is being closed). */
function stopBackgroundJobs() {
  if (scheduledReportsTimer) clearInterval(scheduledReportsTimer);
  if (recurringTimer) clearInterval(recurringTimer);
  scheduledReportsTimer = null;
  recurringTimer = null;
}

/** The quit was cancelled (Keep Working after a failed save): the timers run again. */
function resumeBackgroundJobs() {
  if (backgroundJobsUrl && !scheduledReportsTimer && !recurringTimer) scheduleBackgroundJobs(backgroundJobsUrl);
}

app.on('before-quit', () => {
  stopBackgroundJobs();
});

// --- Window frame: theme colors and the in-page menu bar (components/WindowTitleBar.tsx) ---

/** Paint the title bar, window controls and background for the current light/dark state. */
function applyWindowTheme() {
  const dark = nativeTheme.shouldUseDarkColors;
  const bg = windowTheme.WINDOW_COLORS[dark ? 'dark' : 'light'].background;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(bg);
    if (process.platform !== 'darwin') {
      try {
        mainWindow.setTitleBarOverlay(windowTheme.overlayFor(dark));
      } catch {
        /* window without an overlay */
      }
    }
  }
  for (const win of tearOffWindows) {
    if (!win.isDestroyed()) {
      try {
        win.setBackgroundColor(bg);
      } catch {
        /* ignore */
      }
    }
  }
}
// "Auto" follows the computer: repaint when Windows / macOS switches between light and dark.
nativeTheme.on('updated', applyWindowTheme);

// Asked once by the preload, synchronously, so the page knows before it paints whether it must
// draw its own title bar. Only the main window is frameless.
// window.confirm / window.alert from the app's pages (preload `dialogs`): a native message box,
// then the keyboard back to the page. Chromium's renderer dialogs left the window unusable on
// Windows after they closed.
// The box is the asynchronous kind, so the main process (the company file lock's heartbeat, the
// multi-user proxy) keeps running while it is open; the page waits for its answer all the same
// (electron/pageDialog.js).
async function pageDialog(e, kind, raw) {
  const win = BrowserWindow.fromWebContents(e.sender);
  try {
    return await showPageDialog(dialog, win && !win.isDestroyed() ? win : null, kind, raw);
  } finally {
    setImmediate(() => {
      try {
        if (win && !win.isDestroyed()) win.focus();
        if (!e.sender.isDestroyed()) e.sender.focus();
      } catch {
        /* the window closed meanwhile */
      }
    });
  }
}
ipcMain.on('dialog:confirm-sync', (e, message) => {
  if (!fromAppOrigin(e)) {
    e.returnValue = false;
    return;
  }
  void replyWhenDone(e, pageDialog(e, 'confirm', message), false);
});
ipcMain.on('dialog:alert-sync', (e, message) => {
  if (!fromAppOrigin(e)) {
    e.returnValue = null;
    return;
  }
  void replyWhenDone(e, pageDialog(e, 'alert', message).then(() => null), null);
});

ipcMain.on('chrome:info', (e) => {
  e.returnValue = {
    frameless: Boolean(mainWindow && e.sender === mainWindow.webContents),
    platform: process.platform,
  };
});

ipcMain.handle('chrome:theme', (e, raw) => {
  if (!fromAppOrigin(e)) return false;
  const theme = windowTheme.normalizeTheme(raw);
  saveConfig({ theme });
  nativeTheme.themeSource = theme.mode; // fires 'updated' when the light/dark state changes
  applyWindowTheme();
  return true;
});

// Multi-monitor tear-off window: validates the same-origin path strictly through security.js and
// spawns a themed secondary BrowserWindow with the same preload bridge and spellcheck enabled.
ipcMain.handle('window:tearOff', async (e, rawHrefOrOpts, rawTitle) => {
  if (!fromAppOrigin(e) || startScreenMode || openingCompany || closingInProgress || !serverUrl) {
    return { ok: false, error: 'Tear-off windows are only available when a company is open.' };
  }
  if (tearOffWindows.size >= MAX_TEAR_OFF_WINDOWS) {
    return { ok: false, error: 'Too many windows are open. Close one before popping out another.' };
  }
  const opts = rawHrefOrOpts && typeof rawHrefOrOpts === 'object' ? rawHrefOrOpts : { href: rawHrefOrOpts, title: rawTitle };
  const targetUrl = security.tearOffTargetUrl(opts.href, serverUrl);
  if (!targetUrl) {
    console.warn('[security] blocked tear-off window for invalid or cross-origin path');
    return { ok: false, error: 'Only in-app pages can be popped out to a new window.' };
  }
  const cleanTitle =
    typeof opts.title === 'string'
      ? opts.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
      : '';
  const dark = nativeTheme.shouldUseDarkColors;
  const offset = 32 * ((tearOffWindows.size % 6) + 1);
  let boundsOpts = {};
  try {
    const owner = BrowserWindow.fromWebContents(e.sender) || mainWindow;
    if (owner && !owner.isDestroyed()) {
      const b = owner.getBounds();
      boundsOpts = { x: b.x + offset, y: b.y + offset };
    }
  } catch {
    /* let OS position the window */
  }
  const child = createTearOffWindow({
    boundsOpts,
    title: cleanTitle ? `${cleanTitle} — Ironbooks` : 'Ironbooks',
    icon: APP_ICON,
    backgroundColor: windowTheme.WINDOW_COLORS[dark ? 'dark' : 'light'].background,
    preloadPath: path.join(__dirname, 'preload.js'),
  });
  tearOffWindows.add(child);
  child.on('closed', () => {
    tearOffWindows.delete(child);
  });
  spelling.attachContextMenu(child, Menu);
  try {
    await child.loadURL(targetUrl);
    return { ok: true };
  } catch (err) {
    if (!/ERR_ABORTED/.test(String(err?.message || err))) {
      try {
        if (!child.isDestroyed()) child.destroy();
      } catch {
        /* ignore */
      }
      tearOffWindows.delete(child);
      return { ok: false, error: String(err?.message || 'Could not open window.') };
    }
    return { ok: true };
  }
});

// The application menu is not shown as a bar (the window has no frame); the page lists its
// top-level labels in the title bar and opens each one as a native popup.
ipcMain.handle('chrome:menus', (e) => (fromAppOrigin(e) ? windowTheme.menuLabels(Menu.getApplicationMenu()) : []));
// The Favorites menu (components/FavoritesMenu.tsx): the signed-in person's favorite pages.
ipcMain.handle('chrome:setFavorites', (e, items) => {
  if (!fromAppOrigin(e) || !Array.isArray(items)) return false;
  favoriteItems = items
    .filter((f) => f && typeof f.label === 'string' && typeof f.route === 'string' && /^\/[a-z0-9][a-z0-9\-/_]*$/i.test(f.route))
    .slice(0, 30)
    .map((f) => ({ label: f.label.slice(0, 80), route: f.route.slice(0, 200) }));
  if (!startScreenMode) buildMenu();
  return true;
});
// Pages the sidebar hides (features turned off in Preferences, components/AppShell.tsx): the
// Company … Lists menus leave them off too. Only hides menu items; the pages themselves still
// show their "turned off" message if opened another way.
ipcMain.handle('chrome:setHiddenMenuPaths', (e, paths) => {
  if (!fromAppOrigin(e) || !Array.isArray(paths)) return false;
  const next = [...new Set(paths.filter((p) => typeof p === 'string' && /^\/[a-z0-9][a-z0-9\-/_]*$/i.test(p) && p.length <= 200))]
    .slice(0, 200)
    .sort();
  if (next.join('|') === menuHiddenPaths.join('|')) return true;
  menuHiddenPaths = next;
  if (!startScreenMode) buildMenu();
  return true;
});
ipcMain.handle('chrome:popupMenu', (e, index, x, y) => {
  if (!fromAppOrigin(e) || !mainWindow) return false;
  const item = Menu.getApplicationMenu()?.items?.[Number(index)];
  if (!item?.submenu || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  const zoom = mainWindow.webContents.getZoomFactor() || 1; // page pixels -> window pixels
  return new Promise((resolve) => {
    item.submenu.popup({
      window: mainWindow,
      x: Math.round(x * zoom),
      y: Math.round(y * zoom),
      callback: () => resolve(true),
    });
  });
});

// My Preferences > Spelling (sent by the renderer's DesktopBridge).
ipcMain.handle('spellcheck:setEnabled', (e, enabled) => {
  if (!fromAppOrigin(e)) return false;
  spelling.configureSpellChecker(session.defaultSession, process.platform, Boolean(enabled));
  return true;
});

// --- IPC for native dialogs the renderer needs ---
ipcMain.handle('dialog:openFile', async (e, filters) => {
  if (!fromAppOrigin(e)) return null;
  const res = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'], filters: filters || [] });
  if (res.canceled || !res.filePaths[0]) return null;
  const filePath = res.filePaths[0];
  // A multi-user host's page only needs the file's name (lib/bankFileClient.ts), never where it
  // is on this computer.
  return { filePath: remoteHostOrigin ? path.basename(filePath) : filePath, content: decodeTextFile(fs.readFileSync(filePath)) };
});

/**
 * Text of an opened IIF / CSV / OFX file. QuickBooks Desktop (and many banks) write these in the
 * Windows code page, not UTF-8: reading them as UTF-8 turned every accented name into "�". Same
 * rule as lib/textDecode.ts: UTF-16 with a BOM, UTF-8 when the bytes are UTF-8, else Windows-1252.
 */
function decodeTextFile(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}


// Binary save (portable company file, shareable ledger): native Save dialog with a file-type
// filter; the renderer fetched the bytes from the local server with its session.
ipcMain.handle('file:saveBytes', async (e, opts) => {
  if (!fromAppOrigin(e)) return null;
  const { defaultName, filters, data } = opts || {};
  // The page names the file and its type, but only from the kinds of file Ironbooks exports (a
  // host's page in client mode must not offer "Invoice.exe" under a "PDF Document" filter), and
  // the type is checked again on the path finally written — with or without filters, and after
  // Windows' own clean-up of the name ("Invoice.exe." would be saved as Invoice.exe).
  const plan = saveTypes.planSave({ defaultName, filters });
  const res = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(app.getPath('documents'), plan.base),
    filters: plan.filters,
  });
  if (res.canceled || !res.filePath) return null;
  const target = saveTypes.finalSavePath(res.filePath, plan);
  if (!target) {
    console.warn('[security] refused to save a file as a kind of file Ironbooks does not save');
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      noLink: true,
      message: `Ironbooks did not save ${path.basename(res.filePath).slice(0, 120)}`,
      detail: 'Save it again with one of the file types offered in the Save dialog.',
      buttons: ['OK'],
    });
    return null;
  }
  fs.writeFileSync(target, Buffer.from(new Uint8Array(data)));
  // The full path only to this computer's own pages, as dialog:openFile does.
  return remoteHostOrigin ? path.basename(target) : target;
});

ipcMain.handle('portable:open', (e) => { if (fromLocalApp(e)) openPortableFlow(); return true; });

ipcMain.handle('app:dataDir', (e) => (fromLocalApp(e) ? currentCompanyLocation() : null));

/**
 * AI & Automation → "Set up free AI": install Ollama (electron/ollamaSetup.js). Asks first,
 * follows the company's Privacy & Network policy (it downloads software from the internet, like
 * an app update), and only runs an installer signed by Ollama. Resolves { ok, done?, error? }.
 */
let ollamaInstalling = false;
/** The running download (Cancel on the AI page aborts it). */
let ollamaAbort = null;
ipcMain.handle('ollama:cancel', (e) => {
  if (!fromLocalApp(e) || !ollamaAbort) return false;
  ollamaAbort.abort();
  return true;
});
ipcMain.handle('ollama:install', async (e) => {
  if (!fromLocalApp(e)) return { ok: false, error: 'Not available here.' };
  if (ollamaInstalling) return { ok: false, error: 'Ollama is already being installed.' };
  // Claimed BEFORE the dialog: two calls never show two dialogs or download into one file twice.
  ollamaInstalling = true;
  try {
    return await installOllamaFlow(e);
  } finally {
    ollamaInstalling = false;
    ollamaAbort = null;
  }
});
async function installOllamaFlow(e) {
  const win = BrowserWindow.fromWebContents(e.sender) ?? mainWindow;
  const isWin = process.platform === 'win32';
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [isWin ? 'Download and install' : 'Open the download page', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'Set up free AI',
    message: isWin ? 'Install Ollama, the free AI that runs on this computer?' : 'Get Ollama, the free AI that runs on this computer?',
    detail: isWin
      ? 'Ironbooks downloads Ollama’s official installer from ollama.com (about 1 GB), checks that it is signed by Ollama, and starts it. Your books never leave this computer.'
      : 'Ironbooks opens ollama.com/download in your browser. Install it, then come back to AI & Automation.',
  });
  if (response !== 0) return { ok: false, cancelled: true };
  try {
    const q = new URLSearchParams({ purpose: 'updates', url: 'https://ollama.com/download' });
    const res = await shellFetch(serverUrl, `/api/network-policy/check?${q}`, {
      signal: AbortSignal.timeout(5000),
    });
    const d = res.ok ? await res.json() : null;
    if (!d || d.allowed !== true) {
      return { ok: false, error: (d && d.reason) || 'Privacy & Network does not allow downloads from the internet right now.' };
    }
  } catch {
    return { ok: false, error: 'Could not read the Privacy & Network settings.' };
  }
  ollamaAbort = new AbortController();
  try {
    const { installOllama } = require('./ollamaSetup');
    let last = 0;
    const r = await installOllama({
      signal: ollamaAbort.signal,
      tmpDir: path.join(app.getPath('temp'), 'ironbooks-ollama'),
      openPage: (url) => shell.openExternal(url),
      launch: async (file) => {
        const err = await shell.openPath(file);
        if (err) throw new Error(`Could not start the Ollama installer: ${err}`);
      },
      onProgress: (p) => {
        const now = Date.now();
        if (now - last < 250 && p.received !== p.total) return;
        last = now;
        if (!e.sender.isDestroyed()) e.sender.send('ollama:progress', p);
      },
    });
    return { ok: true, done: r.done };
  } catch (err) {
    if (ollamaAbort?.signal.aborted) return { ok: false, cancelled: true };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Company-file management (drives the in-app "Company File" screen)
// ---------------------------------------------------------------------------
// Local company-file management is only offered to the local app's own pages — never to a
// remote host's pages when this app is connected as a multi-user client.
ipcMain.handle('company:current', (e) => {
  if (!fromLocalApp(e)) return null;
  const location = currentCompanyLocation();
  const m = companyFile.readManifest(activeCompanyDir()) || {};
  return {
    dir: location,
    name: companyFile.locationName(location),
    passwordProtected: Boolean(m.passwordProtected),
    // A single company file (the current format) or a company folder (older format).
    singleFile: Boolean(openFile),
    multiUser: Boolean(hostingState && hostingState.lan),
  };
});
ipcMain.handle('company:recent', (e) => {
  if (!fromLocalApp(e)) return [];
  const cfg = loadConfig();
  const current = currentCompanyLocation();
  return (Array.isArray(cfg.recentCompanies) ? cfg.recentCompanies : [])
    .filter((d) => typeof d === 'string')
    .map((loc) => ({ dir: loc, name: companyFile.locationName(loc), current: samePath(loc, current) }));
});
// The signed-in user (the lock shows other workstations who has the file open, and the sign-in
// screen pre-fills this name next time, like QuickBooks).
ipcMain.handle('company:signedIn', (e, name) => {
  if (!fromAppOrigin(e) || typeof name !== 'string' || !name.trim()) return false;
  const clean = name.trim().slice(0, 120);
  const location = remoteHostOrigin ? loadConfig().remoteFile : currentCompanyLocation();
  if (location) rememberLastUser(location, clean);
  if (openFile) {
    openFile.appUser = clean;
    lockHeartbeat().catch(() => {});
  }
  // A protected company file starts sealed, so the launch-time recurring and scheduled-report runs
  // found the books closed: run them once on the first sign-in instead of waiting an hour.
  if (recurringAfterSignIn && serverUrl && !remoteHostOrigin && !agentServiceHidden) {
    recurringAfterSignIn = false;
    const url = serverUrl;
    const runReports = !sandboxActive();
    setImmediate(() => {
      runDueRecurring(url);
      if (runReports) runDueScheduledReports(url);
    });
  }
  // A protected company file starts sealed, so the check at opening could not read its Privacy &
  // Network settings: the sign-in has opened the books, check now rather than in four hours.
  if (updateCheckAfterSignIn) {
    updateCheckAfterSignIn = false;
    setImmediate(() => checkForUpdates());
  }
  return true;
});
ipcMain.handle('company:lastUser', (e) => {
  if (!fromAppOrigin(e)) return null;
  const location = remoteHostOrigin ? loadConfig().remoteFile : currentCompanyLocation();
  return location ? lastUserFor(location) : null;
});
ipcMain.handle('company:saveNow', (e) => {
  if (fromLocalApp(e)) saveNowFlow();
  return true;
});
ipcMain.handle('company:saveCopyAs', (e, opts) => {
  if (fromLocalApp(e)) saveCopyAsFlow({ convert: Boolean(opts && opts.convert) });
  return true;
});
ipcMain.handle('company:new', (e) => { if (fromLocalApp(e)) createCompanyFlow(); return true; });
ipcMain.handle('company:open', (e) => { if (fromLocalApp(e)) openCompanyFlow(); return true; });
ipcMain.handle('company:switch', (e, dir) => {
  // Only to a company file on the recent list (the page shows that list).
  if (fromLocalApp(e) && typeof dir === 'string' && dir && recentCompanyDirs().some((d) => samePath(d, dir))) openCompany(dir);
  return true;
});
// Show the open company file in Explorer / Finder, and File > Close Company from the page.
ipcMain.handle('company:reveal', (e) => {
  if (!fromLocalApp(e)) return false;
  shell.showItemInFolder(currentCompanyLocation());
  return true;
});
// The open file's company name, so Recent Companies and "No Company Open" can show it.
ipcMain.handle('company:displayName', (e, name) => {
  if (!fromLocalApp(e) || typeof name !== 'string' || !name.trim()) return false;
  companyFile.writeManifest(activeCompanyDir(), { displayName: name.trim().slice(0, 200) });
  return true;
});
ipcMain.handle('company:close', (e) => {
  if (!fromAppOrigin(e)) return false;
  closeCompanyFlow();
  return true;
});

// "No Company Open" screen: only from that window, and only for folders on the recent list.
function fromStartScreen(e) {
  return Boolean(startScreenMode && mainWindow && e.sender === mainWindow.webContents);
}
function recentCompanyDirs() {
  const r = loadConfig().recentCompanies;
  return Array.isArray(r) ? r.filter((d) => typeof d === 'string' && d) : [];
}
ipcMain.handle('start:list', (e) => {
  if (!fromStartScreen(e)) return [];
  return startScreen.recentEntries(recentCompanyDirs(), {
    exists: (loc) => companyFile.locationExists(loc),
    readManifest: (loc) => companyFile.locationDetails(loc),
    companyName: (loc) => companyFile.locationName(loc),
    inUseBy: (loc) => {
      if (!companyFile.isSingleFile(loc)) return null;
      const h = companyLock.readHolder(loc);
      return h && !h.stale ? companyLock.describeOwner(h.owner) : null;
    },
  });
});
ipcMain.handle('start:open', (e, dir) => {
  if (!fromStartScreen(e) || !recentCompanyDirs().includes(dir) || !fs.existsSync(dir)) return false;
  openCompany(dir);
  return true;
});
ipcMain.handle('start:remove', (e, dir) => {
  if (!fromStartScreen(e)) return false;
  saveConfig({ recentCompanies: recentCompanyDirs().filter((d) => d !== dir) });
  buildStartMenu();
  return true;
});
ipcMain.handle('start:reveal', (e, dir) => {
  if (!fromStartScreen(e) || !recentCompanyDirs().includes(dir) || !fs.existsSync(dir)) return false;
  shell.showItemInFolder(dir);
  return true;
});
ipcMain.handle('start:new', (e) => {
  if (fromStartScreen(e)) createCompanyFlow();
  return true;
});
ipcMain.handle('start:convert', (e) => {
  if (fromStartScreen(e)) createCompanyFlow({ convertFromQuickBooks: true });
  return true;
});
ipcMain.handle('start:browse', (e) => {
  if (fromStartScreen(e)) openCompanyFlow();
  return true;
});

// Keep the manifest's display hint in sync after the file password is toggled in the UI, so
// Open/Recent can show a lock icon without opening the database.
ipcMain.handle('company:setProtected', (e, val) => {
  if (!fromLocalApp(e)) return false;
  companyFile.writeManifest(activeCompanyDir(), { passwordProtected: Boolean(val) });
  return true;
});

// ---------------------------------------------------------------------------
// Multi-user + network policy bridge (Multi-user and Privacy & Network pages)
// ---------------------------------------------------------------------------
ipcMain.handle('hosting:status', (e) => (fromAppOrigin(e) ? hostingStatus() : null));
ipcMain.handle('hosting:setEnabled', (e, enable, mode) => {
  if (!fromLocalApp(e)) return fromAppOrigin(e) ? hostingStatus() : null;
  if (enable && mode === 'office') return openFile ? switchToMultiUserFlow() : hostingStatus();
  return setHosting(Boolean(enable));
});
ipcMain.handle('hosting:openConnect', (e) => {
  if (fromAppOrigin(e)) openOnHostFlow();
  return true;
});
ipcMain.handle('hosting:disconnect', (e) => {
  if (fromAppOrigin(e) && remoteHostOrigin) disconnectFromHost();
  return true;
});
// After the Privacy & Network settings change, re-read what the window may load.

app.on('second-instance', (_event, rawArgv, workingDirectory) => {
  // An agent's connector looking for the app: it is already running (with or without a window).
  // Nothing to show, and the person at the screen is not interrupted. The server is asked once
  // more whether an agent may work with nobody signed in (the app may be sitting at its sign-in
  // screen); it decides, and answers no for a file with passwords.
  if (agentService.isAgentServiceLaunch(rawArgv)) {
    if (serverUrl && openFile && !remoteHostOrigin) {
      shellFetch(serverUrl, '/api/agent/service', { method: 'POST', signal: AbortSignal.timeout(60_000) }).catch(() => {});
    }
    return;
  }
  // A person started Ironbooks while it was running for an agent: show them the window.
  revealAgentServiceWindow();
  // A relative file argument ("Ironbooks.exe Books.ironbooks" from a shortcut or a terminal) is
  // relative to THAT launch's folder, not this instance's.
  const argv = osFiles.resolveLaunchArgv(rawArgv, workingDirectory);
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
  // A second launch with a .bka argument (e.g. double-clicking a backup while the
  // app is running) is forwarded here by the single-instance lock.
  const bka = extractBkaPath(argv || []);
  if (bka) {
    pendingBkaPath = bka;
    deliverPendingBka();
  }
  const bkp = extractBkpPath(argv || []);
  if (bkp) {
    pendingBkpPath = bkp;
    deliverPendingBkp();
  }
  const ibac = extractPathWithExt(argv || [], '.ibac');
  if (ibac) {
    pendingIbacPath = ibac;
    deliverPendingIbac();
  }
  const ibcx = extractPathWithExt(argv || [], '.ibcx');
  if (ibcx) {
    pendingIbcxPath = ibcx;
    deliverPendingIbcx();
  }
  const wc = extractWebConnectPath(argv || []);
  if (wc) {
    pendingWebConnectPath = wc;
    deliverPendingWebConnect();
  }
  // Double-clicking a company file while Ironbooks is running.
  const company = extractCompanyPath(argv || []);
  if (company) openCompanyFromOs(company).catch((err) => console.error('[open] company file:', err));
});

// ---- App updates (electron-updater + the GitHub Releases feed in package.json build.publish) ----
// Checks run at startup, every few hours, and from Help > Check for Updates. When a newer release
// is published the renderer shows an "Update available" banner (components/DesktopBridge.tsx);
// nothing is downloaded until the user clicks Download & install. Once downloaded they can restart
// now, or it installs the next time the app quits.
let autoUpdater = null;
/** { state: 'idle'|'checking'|'none'|'available'|'downloading'|'ready'|'error', version?, percent?, message? } */
let updateState = { state: 'idle' };
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/**
 * The open company file is protected with passwords and nobody had signed in when the last check
 * ran, so its Privacy & Network settings could not be read: check again at the sign-in
 * (company:signedIn) instead of four hours later (electron/updateChecks.js).
 */
let updateCheckAfterSignIn = false;
/**
 * The open company file is protected with passwords and started sealed, so the launch-time
 * memorized-transaction and scheduled-report runs found the books closed: run them once on the
 * first sign-in (company:signedIn) instead of waiting an hour.
 */
let recurringAfterSignIn = false;

function setUpdateState(next) {
  updateState = next;
  mainWindow?.webContents.send('update', next);
}

/** The release feed electron-updater will contact (package.json build.publish). */
function updateFeedUrl() {
  try {
    const pub = require('../package.json').build.publish[0];
    if (pub.provider === 'github') return `https://github.com/${pub.owner}/${pub.repo}/releases`;
    if (pub.url) return pub.url;
  } catch {
    /* no publish config */
  }
  return 'https://github.com/';
}

/**
 * Local-only: update checks contact the release feed on the internet (app version + platform
 * only), so they ask the company's Privacy & Network policy first. They are on by default and
 * blocked in offline mode or when the company turns them off. Never as a multi-user client
 * (the host computer updates itself). Resolves { allowed, reason, afterSignIn } (afterSignIn: a
 * protected file nobody has signed in to yet, see updateChecks.policyFromAnswer).
 */
async function updatesAllowed() {
  if (remoteHostOrigin) {
    return { allowed: false, reason: 'This computer is connected to a host; update the app on the host computer.' };
  }
  if (startScreenMode) {
    return { allowed: false, reason: "No company file is open. Update checks follow the open company file's Privacy & Network settings." };
  }
  if (!serverUrl) return { allowed: false, reason: 'The app has not finished starting.' };
  try {
    const q = new URLSearchParams({ purpose: 'updates', url: updateFeedUrl() });
    const res = await shellFetch(serverUrl, `/api/network-policy/check?${q}`, {
      signal: AbortSignal.timeout(5000),
    });
    const d = res.ok ? await res.json() : null;
    return updateChecks.policyFromAnswer(res.ok, d);
  } catch {
    return { allowed: false, reason: 'Could not read the Privacy & Network settings.' };
  }
}

function getUpdater() {
  if (autoUpdater) return autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return null; // electron-updater not bundled
  }
  autoUpdater.autoDownload = false; // ask first
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-available', (info) => {
    // A periodic re-check must not knock a download in progress (or a staged update) back.
    if (['downloading', 'ready'].includes(updateState.state) && updateState.version === info.version) return;
    setUpdateState({ state: 'available', version: info.version });
  });
  autoUpdater.on('download-progress', (p) => {
    setUpdateState({ state: 'downloading', version: updateState.version, percent: Math.round(p.percent || 0) });
  });
  autoUpdater.on('update-downloaded', (info) => {
    setUpdateState({ state: 'ready', version: info.version });
  });
  autoUpdater.on('error', (err) => {
    // Check failures (e.g. no internet) stay quiet; a failed download is reported.
    if (updateState.state === 'downloading') {
      setUpdateState({ state: 'error', version: updateState.version, message: String(err?.message || err) });
    }
  });
  return autoUpdater;
}

function updateDialog(message, detail) {
  if (mainWindow) dialog.showMessageBox(mainWindow, { noLink: true, type: 'info', message, detail, buttons: ['OK'] });
}

/** Help > Check for Updates with no company file open: the download page, if the person wants it. */
async function offerDownloadPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { response } = await dialog.showMessageBox(mainWindow, updateChecks.noCompanyOpenDialog(app.getVersion()));
  if (response === 0) shell.openExternal(updateChecks.downloadPageUrl(updateFeedUrl()));
}

/** Check the release feed. `manual` (Help menu) reports every outcome in a dialog. */
async function checkForUpdates({ manual = false } = {}) {
  if (isDev) {
    if (manual) updateDialog('Update checks are off in development builds.');
    return;
  }
  // Sandbox mode: no update prompts while practising on a copy (checked again after leaving).
  if (sandboxActive()) {
    if (manual) updateDialog('Update checks are paused in the sandbox.', 'Leave the sandbox to check for updates.');
    return;
  }
  // Started for an agent with no window: nothing is downloaded or installed with nobody there
  // (checked when a person opens the window).
  if (agentServiceHidden) return;
  // No company file open: there are no Privacy & Network settings to follow, so the app does not
  // contact the release feed itself. Help > Check for Updates offers the download page in the
  // browser instead (electron/updateChecks.js); the timer's checks stay quiet.
  if (startScreenMode) {
    if (manual) offerDownloadPage();
    else console.log('[updates] skipped: no company file is open');
    return;
  }
  // Already found / downloading / staged: just show the banner again.
  if (['available', 'downloading', 'ready'].includes(updateState.state)) {
    if (manual) mainWindow?.webContents.send('update', { ...updateState, reshow: true });
    return;
  }
  const policy = await updatesAllowed();
  // A protected file nobody has signed in to yet: asked again at the sign-in (company:signedIn).
  updateCheckAfterSignIn = !policy.allowed && policy.afterSignIn === true;
  if (!policy.allowed) {
    console.log(`[updates] skipped: ${policy.reason}`);
    if (manual) updateDialog(policy.afterSignIn ? 'Sign in to check for updates.' : 'Update checks are turned off.', policy.reason);
    return;
  }
  const updater = getUpdater();
  if (!updater) {
    if (manual) updateDialog('Automatic updates are not available in this build.');
    return;
  }
  try {
    const result = await updater.checkForUpdates();
    // 'update-available' has already moved the state on when there is something new.
    if (manual && !result?.isUpdateAvailable) {
      updateDialog('You have the latest version.', `Ironbooks ${app.getVersion()} is up to date.`);
    }
  } catch (err) {
    console.log('[updates] check failed:', err?.message || err);
    if (manual) updateDialog('Could not check for updates.', String(err?.message || err));
  }
}

ipcMain.handle('app:updateStatus', (e) => (fromLocalApp(e) ? updateState : null));
ipcMain.handle('app:checkForUpdates', (e) => (fromLocalApp(e) ? checkForUpdates({ manual: true }) : null));

// Renderer "Download & install" -> download the update that was found.
ipcMain.handle('app:downloadUpdate', async (e) => {
  if (!fromLocalApp(e)) return false;
  if (!autoUpdater || !['available', 'error'].includes(updateState.state)) return false;
  // Privacy & Network may have gone offline since the update was found.
  if (!(await updatesAllowed()).allowed) return false;
  setUpdateState({ state: 'downloading', version: updateState.version, percent: 0 });
  autoUpdater.downloadUpdate().catch((err) => {
    if (updateState.state === 'downloading') {
      setUpdateState({ state: 'error', version: updateState.version, message: String(err?.message || err) });
    }
  });
  return true;
});

// Renderer "Restart & install now" -> apply the downloaded update immediately.
// Returns false if no update is staged (the UI then tells the user to restart manually).
ipcMain.handle('app:quitAndInstall', async (e) => {
  if (!fromLocalApp(e)) return false;
  if (!autoUpdater || updateState.state !== 'ready') return false;
  if (sandboxActive()) return false; // sandbox mode: no installs from a practice copy
  // A form being typed is lost by the restart: ask first, as closing the window does (the quit
  // below skips that question — the window closes with quittingAfterBackup set).
  if (mainWindow && !mainWindow.isDestroyed() && !(await confirmCloseOverUnsavedWork(mainWindow))) return 'cancelled';
  // Defer so the IPC reply is sent before the app tears down. The quit saves and releases the
  // company file first; before-quit then starts the installer (and relaunches after it).
  setImmediate(() => {
    installAfterClose = true;
    app.quit();
  });
  return true;
});

// ---------------------------------------------------------------------------
// Agent full access: what only this window can do, for an approved agent request
// (electron/agentShell.js, plan 5.5). A person approves the request in their own window; the
// company server then hands it here over a private local endpoint, with a one-time approval ticket
// only that server can make. Each operation runs the flow the File menu runs, its questions
// answered from the approval card instead of on screen. Nothing here runs without such a request.
// ---------------------------------------------------------------------------

/** Folders an agent's paths may be in without the Admin naming them (agentShell.defaultFolders). */
function agentShellFolders() {
  return agentShell.defaultFolders({ companyFile: openFile ? openFile.path : null, documents: app.getPath('documents') });
}

/** Documents as this shell knows it, for the company server's folder check of files.save ('' when unknown). */
function agentShellDocuments() {
  try {
    return app.getPath('documents');
  } catch {
    return '';
  }
}

/**
 * The company file (or older company folder) the restart a flow asked for opens, as the next
 * launch's config says it: the answer says what really opens, never only what was asked for (for
 * an agent the shell never presses "Save a Copy and Open It", which opens a copy in Documents).
 * Null when none is named.
 */
function agentShellOpening(next = configAfterClose || {}) {
  if (typeof next.companyFile === 'string' && next.companyFile) return next.companyFile;
  return typeof next.dataDir === 'string' && next.dataDir ? next.dataDir : null;
}

/**
 * A flow that restarts Ironbooks into another company file (or into none): done when it asked for
 * the restart. Some ask on the next turn of the event loop, so this waits one.
 */
async function agentShellRestartFlow(run, result = {}) {
  const before = relaunchAfterQuit;
  const changesBefore = inWindowChanges;
  await run();
  await new Promise((r) => setImmediate(r));
  const restarting = !before && relaunchAfterQuit;
  // Since one window opens, closes and switches company files without a restart, a flow that did
  // what it asked may change the window instead: that is done too, and this server stops as well.
  const inWindow = !restarting && inWindowChanges !== changesBefore;
  const opened = restarting ? agentShellOpening() : inWindow ? agentShellOpening(inWindowNext || {}) : null;
  return { done: restarting || inWindow, restarting: restarting || inWindow, result: opened ? { ...result, opened } : result };
}

/** A restore that writes a new company file at `target`: done when the file is there (it may also restart into it). */
async function agentShellNewFileFlow(run, target) {
  const file = agentShell.companyFilePath(target);
  const before = relaunchAfterQuit;
  await run();
  await new Promise((r) => setImmediate(r));
  const restarting = !before && relaunchAfterQuit;
  const opened = restarting ? agentShellOpening() : null;
  return { done: fs.existsSync(file), restarting, result: opened ? { file, opened } : { file } };
}

/**
 * The Recent Companies entry an agent's switch names: its path exactly as the list holds it, or
 * its company name as the list shows it (companyFile.locationName: the name saved in the file,
 * else the file's name), compared without regard to case. Refuses a name that is not on the list
 * or names two files, in words the agent can act on.
 */
function recentCompanyFor(input) {
  const recent = recentCompanyDirs();
  const file = typeof input.file === 'string' ? input.file.trim() : '';
  if (file) {
    if (recent.some((d) => samePath(d, file))) return file;
    throw new Error('That company file is not in Recent Companies. Ask to open it instead (shell.company.open).');
  }
  const wanted = typeof input.company === 'string' ? input.company.trim().toLowerCase() : '';
  if (!wanted) throw new Error('Name the company file to switch to: its company name as Recent Companies shows it, or its full path.');
  const named = recent.filter((d) => {
    try {
      return companyFile.locationName(d).trim().toLowerCase() === wanted;
    } catch {
      return false;
    }
  });
  if (named.length === 1) return named[0];
  if (named.length > 1) throw new Error(`More than one company file in Recent Companies is called "${input.company}". Ask the person which one, then send its full path.`);
  throw new Error(`No company file called "${input.company}" is in Recent Companies. Ask the person to open it once in Ironbooks (File > Open Company), then try again.`);
}

const AGENT_SHELL_FLOWS = {
  'shell.company.new': ({ input }) => agentShellRestartFlow(() => createCompanyFlow(), { file: agentShell.companyFilePath(input.file) }),
  'shell.company.open': ({ input }) => {
    if (!/\.ironbooks$/i.test(input.file)) {
      throw new Error("Choose a company file (.ironbooks). A backup, a portable company file and an Accountant's Copy each have a request of their own.");
    }
    return agentShellRestartFlow(() => openCompanyFlow(), { file: input.file });
  },
  'shell.company.switch': ({ input }) => {
    // As File > Recent Companies: only a company file on that list, named by its path or by its
    // company name as the list shows it.
    const file = recentCompanyFor(input);
    return agentShellRestartFlow(() => openCompany(file), { file });
  },
  'shell.company.close': () => agentShellRestartFlow(() => closeCompanyFlow()),
  'shell.company.saveCopyAs': async ({ input }) => {
    const file = agentShell.companyFilePath(input.file);
    // The save replaces a file that is there; an agent's request never does (agentShell.js checks too).
    if (fs.existsSync(file)) throw new Error(`There is already a file at "${file}". Choose a new name: Ironbooks never replaces a file for an agent.`);
    await saveCopyAsFlow();
    return { done: fs.existsSync(file), result: { file } };
  },
  'shell.portable.open': ({ input }) => {
    if (!/\.bkp$/i.test(input.file)) throw new Error('Choose a portable company file (.bkp).');
    return agentShellNewFileFlow(() => openPortableFlow(input.file), input.target);
  },
  'shell.accountantCopy.open': ({ input }) => {
    if (!/\.ibac$/i.test(input.file)) throw new Error("Choose an Accountant's Copy transfer file (.ibac).");
    return agentShellNewFileFlow(() => openAccountantCopyFlow(input.file), input.target);
  },
  'shell.backup.restoreAsNew': ({ input }) => {
    if (!/\.bka$/i.test(input.file)) throw new Error('Choose a backup file (.bka).');
    return agentShellNewFileFlow(() => restoreBackupAsNewFileFlow(input.file), input.target);
  },
  'shell.sandbox.enter': async () => {
    if (sandboxActive()) throw new Error('A practice copy is already open.');
    if (!serverUrl || remoteHostOrigin || startScreenMode || !mainWindow || mainWindow.isDestroyed()) {
      throw new Error('A practice copy can only be made of a company file open in this window.');
    }
    // As File > Try It on a Copy: the window makes the copy with the signed-in person's own rights,
    // then restarts into it. Answered with what is known: restarting once the window asked for
    // the restart, otherwise only that the window was asked (it says on screen if the copy fails).
    mainWindow.webContents.send('menu', 'sandbox-start');
    const before = relaunchAfterQuit;
    const restarting = () => !before && relaunchAfterQuit;
    for (let waited = 0; waited < 60_000 && !restarting(); waited += 250) await new Promise((r) => setTimeout(r, 250));
    if (restarting()) return { done: true, restarting: true, result: { entered: true } };
    return {
      done: true,
      restarting: false,
      result: { asked: 'The Ironbooks window was asked to make the practice copy and has not finished yet. It restarts into the copy once it is made, or says on screen why it could not.' },
    };
  },
  'shell.sandbox.leave': async () => {
    const sb = sandboxActive();
    if (!sb || sb.kind !== 'sandbox') throw new Error('Ironbooks is not in a practice copy.');
    // The person at the window chooses: discard the copy, or keep it as a training file.
    navigate('/sandbox');
    return { done: true, restarting: false, result: { page: '/sandbox' } };
  },
  'shell.hosting.start': async ({ input }) => {
    let st;
    if (input.network === 'office') {
      if (!openFile) throw new Error('Multi-user mode on the office network needs a company file open in this window.');
      st = await switchToMultiUserFlow();
    } else {
      st = await setHosting(true);
    }
    if (!st.hosting && st.error) throw new Error(st.error);
    return { done: st.hosting, result: { hosting: st.hosting, network: st.lan ? 'office' : 'tailnet', urls: st.urls, connectionCode: st.connectionCode } };
  },
  'shell.hosting.stop': async () => {
    const st = await switchToSingleUserFlow();
    return { done: !st.hosting, result: { hosting: st.hosting } };
  },
  'shell.hosting.connect': () => agentShellRestartFlow(() => openOnHostFlow()),
  'shell.hosting.disconnect': () => {
    if (!remoteHostOrigin) throw new Error('This computer is not connected to a host.');
    return agentShellRestartFlow(() => disconnectFromHost());
  },
  'shell.update.install': async () => {
    if (sandboxActive()) throw new Error('Updates are not installed from a practice copy. A person leaves the sandbox first.');
    if (autoUpdater && updateState.state === 'ready') {
      // As "Restart & install now": a form with typed work is asked about first.
      if (mainWindow && !mainWindow.isDestroyed() && !(await confirmCloseOverUnsavedWork(mainWindow))) return { done: false };
      const version = updateState.version || null;
      setImmediate(() => {
        installAfterClose = true;
        app.quit();
      });
      return { done: true, restarting: true, result: { installing: version } };
    }
    if (autoUpdater && ['available', 'error'].includes(updateState.state)) {
      // As "Download & install": the download first; installing is asked for once it is ready.
      const policy = await updatesAllowed();
      if (!policy.allowed) throw new Error(policy.reason);
      const version = updateState.version || null;
      setUpdateState({ state: 'downloading', version: updateState.version, percent: 0 });
      autoUpdater.downloadUpdate().catch((err) => {
        if (updateState.state === 'downloading') {
          setUpdateState({ state: 'error', version: updateState.version, message: String(err?.message || err) });
        }
      });
      return { done: true, result: { downloading: version, next: 'Ask again to install it once it has downloaded.' } };
    }
    throw new Error(
      updateState.state === 'downloading'
        ? 'The update is still downloading. Ask again once it is ready.'
        : 'There is no update waiting. Help > Check for Updates looks for one.',
    );
  },
  'shell.ollama.install': async () => {
    if (ollamaInstalling) throw new Error('Ollama is already being installed.');
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('The Ironbooks window is not open.');
    // Claimed before the flow, as the AI page's button does.
    ollamaInstalling = true;
    const run = installOllamaFlow({ sender: mainWindow.webContents }).finally(() => {
      ollamaInstalling = false;
      ollamaAbort = null;
    });
    run.catch(() => {});
    // About 1 GB outlasts the approval: answer once the download has started (or failed early).
    const early = await Promise.race([run, new Promise((r) => setTimeout(() => r(null), 20_000))]);
    if (!early) return { done: true, result: { started: true, progress: 'AI & Automation shows how far the download is.' } };
    if (early.ok) return { done: true, result: { installed: Boolean(early.done) } };
    if (early.cancelled) return { done: false };
    throw new Error(early.error || 'Ollama could not be installed.');
  },
  'shell.print.file': async ({ input, file }) => ({
    done: true,
    result: await agentShell.printPdf({ BrowserWindow, bytes: file.bytes, printer: input.printer || null, copies: input.copies ?? 1 }),
  }),
};

let agentShellEndpoint = null;
/**
 * The endpoint, opened once, as the company server's environment gets it: { endpoint, key }. If it
 * cannot be opened the server is told nothing (agents then hear that this needs the desktop app);
 * the server itself starts as always.
 */
function agentShellEnv() {
  if (!agentShellEndpoint) {
    const flows = {};
    for (const [id, flow] of Object.entries(AGENT_SHELL_FLOWS)) {
      flows[id] = (args) => {
        if (closingInProgress || quittingAfterBackup) throw new Error('Ironbooks is closing. Ask again once it has started again.');
        return flow(args);
      };
    }
    try {
      agentShellEndpoint = agentShell.openEndpoint({ flows, folders: agentShellFolders, log: (m) => console.log(`[agent-shell] ${m}`) });
    } catch (err) {
      console.error('[agent-shell] could not open the endpoint for agent requests:', err?.message || err);
      agentShellEndpoint = { env: { endpoint: '', key: '' }, close: () => Promise.resolve() };
    }
  }
  return agentShellEndpoint.env;
}

/**
 * Every file agents staged while this company file was open (statements, report PDFs: the server's
 * lib/agent/files.ts clearStagedFiles({ all: true }), done from here, where the server cannot be
 * asked any more). They never outlive the open company file: cleared as soon as it is saved and
 * released (before-quit, before an update's installer may close the app without a will-quit), and
 * again at will-quit for anything staged in the moment before the server stopped. In a working copy
 * (electron/companySession.js clearAgentFiles; opening a file clears any a crash left); with a
 * company folder open, in this computer's app data folder instead (not in client mode, where this
 * computer ran no server of its own). The hourly clear of old files stays the server's own.
 */
function clearStagedAgentFiles() {
  // Clean-up only: it never stops a quit or a close (a file still held, a folder already gone).
  try {
    if (openFile && openFile.workDir) companySession.clearAgentFiles(openFile.workDir);
    else if (!remoteHostOrigin) companySession.clearAppDataAgentFiles();
  } catch (err) {
    console.error('[agent] could not clear staged files:', err?.message || err);
  }
}

app.on('will-quit', () => {
  if (agentShellEndpoint) agentShellEndpoint.close().catch(() => {});
  // The company file closes with the app: agents' staged files go with it.
  clearStagedAgentFiles();
});

/**
 * What the title bar's count says right now (AgentRequestCount), asked by this process with the
 * window's own sign-in: null when it cannot be told (no window, client mode, no answer in time).
 */
async function agentRequestCountForNotice() {
  if (!serverUrl || remoteHostOrigin || !mainWindow || mainWindow.isDestroyed()) return null;
  try {
    const ses = mainWindow.webContents.session;
    if (!ses || typeof ses.fetch !== 'function') return null;
    const countUrl = new URL('/api/agent-requests/count', serverUrl).toString();
    const res = await Promise.race([
      ses.fetch(countUrl, { credentials: 'include', cache: 'no-store', redirect: 'error' }),
      new Promise((resolve) => setTimeout(() => resolve(null), 10_000)),
    ]);
    return res && res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// The desktop notice when an agent asks while the window is not in front: minimized, in the tray
// or behind others (lib/desktop/agentNotice.ts, plan 7.2). The page only says when; the words come
// from this app's own server (the newest request's agent and the summary the server built, never
// the agent's own words), so no text of the page reaches the notice. The page may say which request
// it found new (its id): the agent and the summary are named only when this app's own read finds
// that same one newest, and each request is announced once (agentShell.noticeFromCount, showNotice).
// Clicking it brings the window forward on the approval center. Never while the app runs hidden for
// an agent.
ipcMain.handle('agent:notice', async (e, ask) => {
  if (!fromLocalApp(e) || agentServiceHidden) return false;
  const count = await agentRequestCountForNotice();
  return agentShell.showNotice({
    Notification: require('electron').Notification,
    win: mainWindow,
    notice: agentShell.noticeFromCount(count, ask && typeof ask === 'object' ? ask.href : null, ask && typeof ask === 'object' ? ask.id : null),
    open: (route) => agentShell.showWindowOn(mainWindow, route, navigate),
  });
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return; // a second launch (see the lock)
  // Before any window exists: navigation/new-window guards, renderer request filter, no
  // permission prompts, no spellcheck downloads (electron/security.js).
  security.install({
    getAppOrigin: () => serverUrl,
    isDev,
  });
  try {
    await createWindow();
  } catch (err) {
    // Without this the app kept running with no window (and the company file locked): starting
    // it again only focused the missing window. Say what happened and quit (before-quit releases
    // the company file).
    console.error('[startup] could not start:', err);
    if (endOpening()) return;
    dialog.showErrorBox(
      'Ironbooks could not start',
      `${String((err && err.message) || err)}\n\nClose any other Ironbooks windows and start it again. If this keeps happening, restart the computer.`,
    );
    app.quit();
    return;
  }
  if (endOpening()) return;
  checkForUpdates();
  setInterval(() => checkForUpdates(), UPDATE_CHECK_INTERVAL_MS).unref?.();
});

app.on('window-all-closed', () => {
  // macOS keeps apps open without windows — but not while a local server holds a company folder:
  // the Dock icon would start a second server (a second Postgres) on the same folder.
  if (process.platform !== 'darwin' || serverProcess) app.quit();
});

app.on('activate', () => {
  revealAgentServiceWindow();
  if (BrowserWindow.getAllWindows().length === 0 && !serverProcess) {
    createWindow()
      .catch((err) => console.error('[startup] could not reopen the window:', err))
      .finally(() => endOpening());
  }
});

/**
 * Windows is signing out, restarting or shutting down while the company file still has to be saved
 * and released (the window's 'query-session-end', electron/sessionEnd.js): quit the usual way, with
 * what suits a session end. The quit-time versioned backup is left for the next quit or the backup
 * schedule, so the save into the company file starts at once: Windows shows Ironbooks as holding up
 * the sign-out meanwhile, and the person may end it anyway. Nothing restarts and no downloaded update
 * installs on the way out (Windows would stop the new start or the installer halfway; the update
 * installs at a later quit). A save that fails closes anyway, as when running hidden for an agent
 * (closeOpenCompanyFile): the changes stay on this computer and the lock says so.
 */
function beginSessionEndQuit() {
  sessionEnding = true;
  relaunchAfterQuit = false;
  installAfterClose = false;
  if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
  app.quit();
}

app.on('before-quit', (event) => {
  // First pass: hold the quit open long enough to snapshot the company file, save a single
  // company file into itself and release its lock, then re-enter quit with the flag set. Data
  // safety: a rotating local auto-backup means a bad restore / disk hiccup never costs more than
  // one session, and the company file on the server is complete when the app is gone.
  // A second launch (no single-instance lock) has no company file open and no servers to stop.
  if (!gotSingleInstanceLock) return;
  if (!quittingAfterBackup) {
    event.preventDefault();
    // A quit request while a company file is still opening: it runs once the file is open, so the
    // file is saved and released the usual way instead of being left locked halfway (endOpening).
    if (openingCompany) {
      deferCloseUntilOpened();
      return;
    }
    // A quit request while the save is running: that save finishes the quit (a relaunch or next
    // config asked for meanwhile is applied when it does).
    if (closingInProgress) return;
    closingInProgress = true;
    // Windows is ending the session (beginSessionEndQuit): the save into the company file goes first.
    (sessionEnding ? Promise.resolve() : runAutoBackup())
      .catch((err) => console.error('[auto-backup] skipped:', err?.message || err))
      .then(() => closeOpenCompanyFile())
      .catch((err) => {
        console.error('[company-file] closing failed:', err?.message || err);
        return true;
      })
      .then((goOn) => {
        closingInProgress = false;
        if (goOn === false) {
          // The person chose to keep working (the save failed): don't quit, don't relaunch, and
          // keep the config pointing at the file they are still working in.
          relaunchAfterQuit = false;
          installAfterClose = false;
          resumeBackgroundJobs();
          configAfterClose = null;
          return;
        }
        quittingAfterBackup = true;
        // The company file is saved and released: what agents staged while it was open goes now.
        clearStagedAgentFiles();
        if (configAfterClose) {
          saveConfig(configAfterClose);
          configAfterClose = null;
        }
        // Windows is ending the session: no restart and no installer, also when one was asked for
        // while the file was being saved (a person starting Ironbooks again, Restart & install now).
        // Windows would stop either halfway; the next start opens what was asked for.
        if (sessionEnding) {
          relaunchAfterQuit = false;
          installAfterClose = false;
          if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
        }
        // "Restart & install now": only now, with the company file saved and released — the
        // installer force-closes the app (and its server) about a second after it starts.
        if (installAfterClose && autoUpdater) {
          // It never throws: with nothing to install it just returns. Quit either way — the
          // company file is already saved and released, so the window must not stay open on it.
          try {
            autoUpdater.quitAndInstall(false, true);
          } catch {
            /* nothing staged */
          }
          app.quit();
          return;
        }
        if (relaunchAfterQuit) {
          // A staged update installs on quit and its installer would kill the relaunched app while
          // it starts (taking the lock, unpacking the working copy): install it on a real quit.
          if (autoUpdater) autoUpdater.autoInstallOnAppQuit = false;
          app.relaunch({ args: relaunchArgs() });
        }
        app.quit();
      });
    return;
  }
  // Second pass: backup done (or skipped) — stop hosting and shut the servers down for real.
  if (typeof closeAllTearOffWindows === 'function') closeAllTearOffWindows();
  if (hostingState) hosting.stopHosting(hostingState).catch(() => {});
  if (serverProcess) serverProcess.kill();
  for (const child of scratchChildren) {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
  }
});
