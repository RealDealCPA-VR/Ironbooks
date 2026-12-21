/**
 * Gap audit 2026-12-20, F47-07: opening a file by double-click or "Open with" had no automated
 * test. The five file types (.ironbooks company file, .bka backup, .bkp portable file, .ibac
 * Accountant's Copy, .ibcx accountant's changes) reach the app three ways:
 *  - first launch: the file is on process.argv;
 *  - second launch while Ironbooks runs: the single-instance lock forwards that launch's command
 *    line and folder through 'second-instance';
 *  - No Company Open (first run, a closed company, a file that would not open): the start window
 *    takes the file over.
 * The command line is read by electron/osFiles.js (tested here directly); what electron/main.js
 * does with each type at each entry point is pinned against its source, as the other shell
 * tests do (Electron itself is not started here).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OS_FILE_TYPES, fileArgWithExt, resolveLaunchArgv } = require('../electron/osFiles.js');

const root = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/** The text of the block that starts at `start` (up to its matching closing brace). */
function blockAt(start: string): string {
  const at = main.indexOf(start);
  expect(at, start).toBeGreaterThan(-1);
  const open = main.indexOf('{', at + start.length - 1);
  let depth = 0;
  for (let i = open; i < main.length; i++) {
    if (main[i] === '{') depth++;
    else if (main[i] === '}' && --depth === 0) return main.slice(at, i + 1);
  }
  throw new Error(`unclosed block: ${start}`);
}

const EXE = path.resolve('/Program Files/Ironbooks/Ironbooks.exe');
const books = (name: string) => path.resolve('/Users/pat/Documents', name);

/** How main.js names each type: its pending variable, the call that reads it, its delivery. */
const WIRING = {
  backup: { pending: 'pendingBkaPath', read: 'extractBkaPath(', deliver: 'deliverPendingBka' },
  portable: { pending: 'pendingBkpPath', read: 'extractBkpPath(', deliver: 'deliverPendingBkp' },
  accountantCopy: { pending: 'pendingIbacPath', read: "extractPathWithExt(argv || [], '.ibac')", deliver: 'deliverPendingIbac' },
  accountantChanges: { pending: 'pendingIbcxPath', read: "extractPathWithExt(argv || [], '.ibcx')", deliver: 'deliverPendingIbcx' },
} as const;

describe('the five file types', () => {
  it('are the ones the installer registers', () => {
    const registered = (pkg.build.fileAssociations as Array<{ ext: string }>).map((a) => `.${a.ext}`).sort();
    expect(OS_FILE_TYPES.map((t: { ext: string }) => t.ext).sort()).toEqual(registered);
  });
});

describe('reading the command line (electron/osFiles.js)', () => {
  it('first launch: finds each type after the program, whatever its letter case', () => {
    for (const { ext } of OS_FILE_TYPES as Array<{ ext: string }>) {
      const file = books(`ABC Company${ext.toUpperCase()}`);
      expect(fileArgWithExt([EXE, file], ext), ext).toBe(file);
      // Only that type: a file of another type is not taken for it.
      for (const other of OS_FILE_TYPES as Array<{ ext: string }>) {
        if (other.ext !== ext) expect(fileArgWithExt([EXE, file], other.ext), `${ext} as ${other.ext}`).toBeNull();
      }
    }
  });

  it('skips the program itself and every switch', () => {
    expect(fileArgWithExt([books('odd.bka'), '--remote-debugging-port=9222'], '.bka')).toBeNull();
    const file = books('March.bka');
    expect(fileArgWithExt([EXE, '--allow-file-access-from-files', '--x=y.bka', file], '.bka')).toBe(file);
    expect(fileArgWithExt([EXE, '.', file], '.bka')).toBe(file); // `electron .` in development
    expect(fileArgWithExt([EXE], '.bka')).toBeNull();
    expect(fileArgWithExt(undefined, '.bka')).toBeNull();
    expect(fileArgWithExt([EXE, 42, null, file], '.bka')).toBe(file);
  });

  it('a second launch: a relative file is taken from that launch\'s folder', () => {
    const there = path.resolve('/Users/pat/Desktop');
    for (const { ext } of OS_FILE_TYPES as Array<{ ext: string }>) {
      const argv = resolveLaunchArgv([EXE, `Books${ext}`], there);
      expect(argv[1], ext).toBe(path.join(there, `Books${ext}`));
      expect(fileArgWithExt(argv, ext), ext).toBe(path.join(there, `Books${ext}`));
    }
  });

  it('a second launch: absolute files, other arguments and switches are left as they are', () => {
    const there = path.resolve('/Users/pat/Desktop');
    const abs = books('ABC Company.ironbooks');
    expect(resolveLaunchArgv([EXE, abs, 'notes.txt', '--flag', '--y=z.bka'], there)).toEqual([EXE, abs, 'notes.txt', '--flag', '--y=z.bka']);
    // A switch ending in a file extension is never made into a file to open.
    expect(fileArgWithExt(resolveLaunchArgv([EXE, '--y=z.bka'], there), '.bka')).toBeNull();
    // No folder reported: nothing is resolved (main.js then uses the path as given).
    expect(resolveLaunchArgv([EXE, 'Books.bka'], undefined)).toEqual([EXE, 'Books.bka']);
    expect(resolveLaunchArgv(null, there)).toEqual([]);
  });
});

describe('what main.js does with each type', () => {
  it('first launch: every type is read from process.argv', () => {
    expect(main).toContain('pendingCompanyPath = extractCompanyPath(process.argv);');
    expect(main).toContain('pendingBkaPath = extractBkaPath(process.argv);');
    expect(main).toContain('pendingBkpPath = extractBkpPath(process.argv);');
    expect(main).toContain("pendingIbacPath = extractPathWithExt(process.argv, '.ibac');");
    expect(main).toContain("pendingIbcxPath = extractPathWithExt(process.argv, '.ibcx');");
    // Each reader is the tested one.
    expect(blockAt('function extractBkaPath(argv) {')).toContain("osFiles.fileArgWithExt(argv, '.bka')");
    expect(blockAt('function extractBkpPath(argv) {')).toContain("osFiles.fileArgWithExt(argv, '.bkp')");
    expect(blockAt('function extractPathWithExt(argv, ext) {')).toContain('osFiles.fileArgWithExt(argv, ext)');
    expect(blockAt('function extractCompanyPath(argv) {')).toMatch(/osFiles\.fileArgWithExt\(argv, '\.ironbooks'\);\s*return arg \? path\.resolve\(arg\) : null;/);
  });

  it('first launch: a company file wins over the last one used; the others go to the window once it is up', () => {
    const launch = main.slice(main.indexOf('// A company file the OS asked us to open (double-click, Open with) wins'));
    expect(launch).toMatch(/^[^\n]*\n\s*if \(pendingCompanyPath\) \{\s*\/\/[^\n]*\n\s*const p = await confirmCompanyFileLocation\(pendingCompanyPath\);\s*pendingCompanyPath = null;\s*if \(p\) \{\s*saveConfig\(\{ companyFile: p,[^}]*companyClosed: false/);
    // After the company opened: each of the other four, a moment after the page has mounted.
    const opened = main.slice(main.indexOf('// Deliver a double-clicked .bka after the renderer has had a moment'));
    for (const w of Object.values(WIRING)) expect(opened, w.pending).toContain(`if (${w.pending}) setTimeout(${w.deliver}, 1200);`);
  });

  it('No Company Open: the start window takes every waiting file, on each way it is reached', () => {
    const start = blockAt('function deliverPendingFilesToStartScreen() {');
    for (const w of Object.values(WIRING)) expect(start, w.pending).toContain(`if (${w.pending}) setTimeout(${w.deliver}, 300);`);
    // A closed company, the first run, and a company file that would not open.
    expect(main.match(/await createStartWindow\((\{ firstRun: true \})?\);\n\s*deliverPendingFilesToStartScreen\(\);/g)).toHaveLength(3);
    // With no company open, a changes file asks for the company file first instead of failing.
    expect(blockAt('function deliverPendingIbcx() {')).toMatch(/if \(startScreenMode \|\| !serverUrl \|\| remoteHostOrigin\) \{[\s\S]*Open your company file first/);
  });

  it('a delivery waits while a company is being opened, and runs each file once', () => {
    for (const w of Object.values(WIRING)) {
      const body = blockAt(`function ${w.deliver}() {`);
      expect(body, w.deliver).toContain(`if (!${w.pending} || !mainWindow || openingCompany) return;`);
      expect(body, w.deliver).toContain(`${w.pending} = null;`);
    }
    expect(blockAt('function deliverPendingBka() {')).toContain('restoreBackupChoiceFlow(filePath)');
    expect(blockAt('function deliverPendingBkp() {')).toContain('openPortableFlow(filePath)');
    expect(blockAt('function deliverPendingIbac() {')).toContain('openAccountantCopyFlow(filePath)');
    expect(blockAt('function deliverPendingIbcx() {')).toContain('navigate(`/accountant/accountants-copy?changes=${changesToImport.token}`)');
  });

  it('a second launch: its folder is used, and every type is delivered', () => {
    const second = blockAt("app.on('second-instance', (_event, rawArgv, workingDirectory) => {");
    expect(second).toContain('const argv = osFiles.resolveLaunchArgv(rawArgv, workingDirectory);');
    for (const w of Object.values(WIRING)) {
      const read = second.indexOf(w.read);
      expect(read, w.read).toBeGreaterThan(-1);
      expect(second.slice(read), w.deliver).toMatch(new RegExp(`\\{\\s*${w.pending} = \\w+;\\s*${w.deliver}\\(\\);\\s*\\}`));
    }
    expect(second).toMatch(/const company = extractCompanyPath\(argv \|\| \[\]\);\s*if \(company\) openCompanyFromOs\(company\)/);
  });

  it('macOS: the open-file event handles every type', () => {
    const handler = blockAt("app.on('open-file', (event, filePath) => {");
    for (const { ext } of OS_FILE_TYPES as Array<{ ext: string }>) expect(handler, ext).toContain(`'${ext}'`);
    expect(handler.match(/event\.preventDefault\(\);/g)).toHaveLength(OS_FILE_TYPES.length);
  });
});
