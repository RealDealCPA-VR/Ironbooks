// Secure bridge between the renderer (React UI) and Electron main.
// Exposes a minimal, audited API on window.bookkeeper — no direct Node access in the renderer.
const { contextBridge, ipcRenderer } = require('electron');

// The one window shows two kinds of pages, and each gets only its own calls. The shell's own
// self-contained pages (electron/startScreen.js: "No Company Open" and "Opening…", data: URLs)
// get the start-screen bridge; the main process accepts those calls only while no company is
// open, and only for folders on the recent list. The company's pages (the local server, or a
// multi-user host) get window.bookkeeper below, whose calls the main process accepts only from
// the app's own origin. Opening a company navigates this same window from one to the other.
const shellPage = location.protocol === 'data:';

if (shellPage) {
  contextBridge.exposeInMainWorld('startScreen', {
    /** Recent company files: [{ dir, name, exists, lastOpenedAt, passwordProtected }]. */
    list: () => ipcRenderer.invoke('start:list'),
    open: (dir) => ipcRenderer.invoke('start:open', String(dir)),
    remove: (dir) => ipcRenderer.invoke('start:remove', String(dir)),
    reveal: (dir) => ipcRenderer.invoke('start:reveal', String(dir)),
    newCompany: () => ipcRenderer.invoke('start:new'),
    browse: () => ipcRenderer.invoke('start:browse'),
    /** Create a company file, then the QuickBooks import wizard. */
    convert: () => ipcRenderer.invoke('start:convert'),
  });
}

// Whether this window draws its own title bar (the main window has no system frame). Asked
// synchronously so the page's first paint already reserves the title bar (lib/theme.ts).
let chromeInfo = { frameless: false, platform: 'unknown' };
try {
  const info = shellPage ? null : ipcRenderer.sendSync('chrome:info');
  if (info && typeof info === 'object') chromeInfo = { frameless: Boolean(info.frameless), platform: String(info.platform) };
} catch {
  /* keep the defaults: a normal framed window */
}

if (!shellPage) contextBridge.exposeInMainWorld('bookkeeper', {
  /** Open a native file picker; returns { filePath, content } or null. */
  openFile: (filters) => ipcRenderer.invoke('dialog:openFile', filters),
  /** Save binary data (ArrayBuffer) to a user-chosen path; returns the path or null. */
  saveBytes: (opts) => ipcRenderer.invoke('file:saveBytes', opts),
  /**
   * Back Up and Restore: the backup chosen in File > Open or Restore Company (or double-clicked),
   * handed over once for the token in /backup?restore=<token>. Resolves { name, data } or null.
   */
  backup: {
    takePending: (token) => ipcRenderer.invoke('backup:takePending', String(token)),
  },
  /**
   * Accountant's Copy: the accountant's changes file (.ibcx) double-clicked or chosen in File >
   * Open, handed over once for the token in /accountant/accountants-copy?changes=<token>.
   */
  accountantCopy: {
    takePendingChanges: (token) => ipcRenderer.invoke('accountantCopy:takePendingChanges', String(token)),
    /** Choose a transfer file (.ibac) and open it as a new company file (main process flow). */
    open: () => ipcRenderer.invoke('accountantCopy:open'),
  },
  /** Portable Company File (.bkp): open/restore flow runs in the main process. */
  portable: {
    open: () => ipcRenderer.invoke('portable:open'),
  },
  /**
   * Web Connect bank statement (.qbo / .ofx / .qfx) double-clicked in Explorer / Finder, handed
   * over once for the token in /banking?webconnectToken=<token>.
   */
  webConnect: {
    takePending: (token) => ipcRenderer.invoke('webConnect:takePending', String(token)),
  },
  /** Active company data directory. */
  dataDir: () => ipcRenderer.invoke('app:dataDir'),
  /** Subscribe to main->renderer messages (menu actions, navigation). Returns an unsubscribe. */
  onMenu: (cb) => {
    const handler = (_e, action) => cb(action);
    ipcRenderer.on('menu', handler);
    return () => ipcRenderer.removeListener('menu', handler);
  },
  onNavigate: (cb) => {
    const handler = (_e, route) => cb(route);
    ipcRenderer.on('navigate', handler);
    return () => ipcRenderer.removeListener('navigate', handler);
  },
  /** "Set up free AI": install Ollama (asks first; Windows runs its signed installer). */
  ollama: {
    install: () => ipcRenderer.invoke('ollama:install'),
    cancel: () => ipcRenderer.invoke('ollama:cancel'),
    onProgress: (cb) => {
      const handler = (_e, p) => cb(p);
      ipcRenderer.on('ollama:progress', handler);
      return () => ipcRenderer.removeListener('ollama:progress', handler);
    },
  },
  /** App updates: current state, subscribe to changes, and the user's choices. */
  updates: {
    status: () => ipcRenderer.invoke('app:updateStatus'),
    onChange: (cb) => {
      const handler = (_e, state) => cb(state);
      ipcRenderer.on('update', handler);
      return () => ipcRenderer.removeListener('update', handler);
    },
    check: () => ipcRenderer.invoke('app:checkForUpdates'),
    download: () => ipcRenderer.invoke('app:downloadUpdate'),
  },
  /** Apply a downloaded update now (quit, install, relaunch). Resolves false if none is staged. */
  quitAndInstall: () => ipcRenderer.invoke('app:quitAndInstall'),
  /** Company-file management (the "file lives wherever you put it" model). */
  company: {
    current: () => ipcRenderer.invoke('company:current'),
    recent: () => ipcRenderer.invoke('company:recent'),
    newFile: () => ipcRenderer.invoke('company:new'),
    open: () => ipcRenderer.invoke('company:open'),
    switch: (dir) => ipcRenderer.invoke('company:switch', dir),
    setProtected: (val) => ipcRenderer.invoke('company:setProtected', val),
    /** Show the open company file's folder in Explorer / Finder. */
    reveal: () => ipcRenderer.invoke('company:reveal'),
    /** File > Close Company: release the file and show "No Company Open". */
    close: () => ipcRenderer.invoke('company:close'),
    /** Record the open company's name in the file (shown in recent-file lists). */
    setDisplayName: (name) => ipcRenderer.invoke('company:displayName', String(name)),
    /** Tell the shell who is signed in (other workstations see it; the sign-in screen pre-fills it). */
    signedIn: (name) => ipcRenderer.invoke('company:signedIn', String(name)),
    /** The user name last used to sign in to this company file on this computer, or null. */
    lastUser: () => ipcRenderer.invoke('company:lastUser'),
    /** File > Save Company File Now. */
    saveNow: () => ipcRenderer.invoke('company:saveNow'),
    /** File > Save Copy As… ({ convert: true } turns an older company folder into a single file). */
    saveCopyAs: (opts) => ipcRenderer.invoke('company:saveCopyAs', opts || {}),
  },
  /**
   * Sandbox mode ("Try it on a copy"): after the local server made the copy (POST /api/sandbox)
   * or left it, tell the shell so it relaunches into the right company file with its sandbox flag.
   * Resolve false when the shell refused (the page then just reloads).
   */
  sandbox: {
    entered: (dir) => ipcRenderer.invoke('sandbox:entered', dir),
    left: (opts) => ipcRenderer.invoke('sandbox:left', opts || {}),
  },
  /** Multi-user hosting (QB Enterprise "Host multi-user access") — see electron/hosting.js. */
  hosting: {
    status: () => ipcRenderer.invoke('hosting:status'),
    setEnabled: (enable, mode) => ipcRenderer.invoke('hosting:setEnabled', enable, mode),
    openConnect: () => ipcRenderer.invoke('hosting:openConnect'),
    disconnect: () => ipcRenderer.invoke('hosting:disconnect'),
  },
  /** My Preferences > Spelling: turn the (local-only) spell checker on or off. */
  spellcheck: {
    setEnabled: (enabled) => ipcRenderer.invoke('spellcheck:setEnabled', Boolean(enabled)),
  },
  /** Window frame: theme colors, and the menu bar drawn in the page's title bar. */
  chrome: {
    frameless: chromeInfo.frameless,
    platform: chromeInfo.platform,
    setTheme: (theme) => ipcRenderer.invoke('chrome:theme', theme),
    menus: () => ipcRenderer.invoke('chrome:menus'),
    popupMenu: (index, x, y) => ipcRenderer.invoke('chrome:popupMenu', Number(index), Number(x), Number(y)),
    // The Favorites menu's pages (components/FavoritesMenu.tsx): [{ label, route }].
    setFavorites: (items) =>
      ipcRenderer.invoke(
        'chrome:setFavorites',
        Array.isArray(items) ? items.map((f) => ({ label: String(f && f.label), route: String(f && f.route) })) : [],
      ),
    // Pages the sidebar hides (features turned off in Preferences, components/AppShell.tsx): the
    // application menus leave them off too.
    setHiddenMenuPaths: (paths) =>
      ipcRenderer.invoke('chrome:setHiddenMenuPaths', Array.isArray(paths) ? paths.map((p) => String(p)) : []),
  },
  /**
   * window.confirm / window.alert replacements (components/DesktopBridge.tsx installs them): the
   * main process shows the message box and gives the keyboard back to the window. Chromium's own
   * dialogs in Electron on Windows left the window refusing clicks and keystrokes until it was
   * switched away from and back (a register "froze" after a save-time warning).
   */
  dialogs: {
    confirm: (message) => ipcRenderer.sendSync('dialog:confirm-sync', String(message ?? '')),
    alert: (message) => {
      ipcRenderer.sendSync('dialog:alert-sync', String(message ?? ''));
    },
  },
  /**
   * Agent full access (lib/desktop/agentNotice.ts): a desktop notice when an agent asks while this
   * window is not in front. Only the page to open and the id of the request the window found new go
   * to the main process: it words the notice itself from the app's own server (the newest request's
   * agent and summary, named only when that is the same request), so no text of the page is ever
   * shown in it. Clicking it brings the window forward on the approval center. Resolves true when
   * it was shown.
   */
  agentNotice: (notice) =>
    ipcRenderer.invoke('agent:notice', {
      href: String((notice && notice.href) ?? ''),
      id: String((notice && notice.id) ?? ''),
    }),
  /**
   * Multi-monitor tear-off window (Pillar 1): spawn a secondary themed BrowserWindow at a strictly
   * validated same-origin path.
   */
  tearOffWindow: (href, title) =>
    ipcRenderer.invoke('window:tearOff', {
      href: String(href ?? ''),
      title: title == null ? '' : String(title),
    }),
  isDesktop: true,
});
