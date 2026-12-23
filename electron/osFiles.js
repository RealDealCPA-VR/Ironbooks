'use strict';
/**
 * Files the operating system asks Ironbooks to open: a double-click, "Open with", a shortcut or a
 * terminal argument. On Windows and Linux the file arrives on the command line, at the first
 * launch (process.argv) or, when Ironbooks is already running, on the second launch's command line
 * forwarded through 'second-instance'; on macOS it arrives as the 'open-file' event.
 * electron/main.js decides what to do with each kind; the reading of the command line is here so
 * tests can check it without starting Electron (test/osFiles.gf-B069.test.ts).
 */
const path = require('node:path');

/**
 * Each file type package.json build.fileAssociations registers, and what main.js does with it.
 * The order is the order a second launch delivers them in.
 */
const OS_FILE_TYPES = Object.freeze([
  { ext: '.bka', kind: 'backup' }, // restore: as a new company file, or into the open one (asked)
  { ext: '.bkp', kind: 'portable' }, // restore a portable company file as a new company file
  { ext: '.ibac', kind: 'accountantCopy' }, // open an Accountant's Copy as the accountant's working copy
  { ext: '.ibcx', kind: 'accountantChanges' }, // import an accountant's changes into the open company file
  { ext: '.ironbooks', kind: 'company' }, // open the company file
  { ext: '.ofx', kind: 'webConnect' }, // import OFX bank feed into Banking
  { ext: '.qbo', kind: 'webConnect' }, // import QuickBooks Web Connect (.qbo) into Banking
  { ext: '.qfx', kind: 'webConnect' }, // import Quicken Web Connect (.qfx) into Banking
]);

const EXT_PATTERN = new RegExp(`(${OS_FILE_TYPES.map((t) => t.ext.replace('.', '\\.')).join('|')})$`, 'i');

/**
 * The first argument after the program that names a file ending in `ext` (any letter case).
 * Switches (Chromium's, or --remote-debugging-port and the like) are skipped.
 * @param {unknown} argv
 * @param {string} ext such as '.bka'
 * @returns {string | null}
 */
function fileArgWithExt(argv, ext) {
  const want = String(ext).toLowerCase();
  for (const arg of (Array.isArray(argv) ? argv : []).slice(1)) {
    if (typeof arg === 'string' && !arg.startsWith('-') && arg.toLowerCase().endsWith(want)) return arg;
  }
  return null;
}

/**
 * A second launch's command line, with each relative file argument ("Ironbooks.exe Books.ironbooks"
 * from a shortcut or a terminal) made absolute against THAT launch's folder, not this instance's.
 * Switches are left as they are, so one that happens to end in a file extension is never taken
 * for a file.
 * @param {unknown} rawArgv
 * @param {string | undefined} workingDirectory
 * @returns {unknown[]}
 */
function resolveLaunchArgv(rawArgv, workingDirectory) {
  return (Array.isArray(rawArgv) ? rawArgv : []).map((a) =>
    typeof a === 'string' && workingDirectory && !a.startsWith('-') && EXT_PATTERN.test(a) && !path.isAbsolute(a)
      ? path.resolve(workingDirectory, a)
      : a,
  );
}

module.exports = { OS_FILE_TYPES, fileArgWithExt, resolveLaunchArgv };
