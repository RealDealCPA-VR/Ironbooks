// Secondary tear-off BrowserWindow factory (Pillar 1 multi-monitor workflow).
// Kept in its own module so electron/main.js maintains the single-main-BrowserWindow invariant
// (test/closeCompany.test.ts) while enforcing hardened webPreferences on every popped-out window.
const path = require('node:path');
const { BrowserWindow } = require('electron');

function createTearOffWindow({ boundsOpts = {}, title = 'Ironbooks', icon, backgroundColor, preloadPath } = {}) {
  return new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 760,
    minHeight: 540,
    ...boundsOpts,
    title,
    icon,
    backgroundColor,
    webPreferences: {
      preload: preloadPath || path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: true,
      navigateOnDragDrop: false,
    },
  });
}

module.exports = { createTearOffWindow };
