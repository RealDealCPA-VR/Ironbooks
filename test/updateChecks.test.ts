/**
 * Update checks in the desktop shell (electron/updateChecks.js, wired into electron/main.js).
 *
 *  - A protected company file starts sealed, so the check made when it opens cannot read its
 *    Privacy & Network settings: the shell checks again at the sign-in, not four hours later.
 *  - With no company file open (where a file refused as made by a newer version leaves the person,
 *    whose message says "Update Ironbooks (Help > Check for Updates)"), Help has Check for Updates:
 *    it offers the download page in the browser, and the app itself contacts nothing.
 *
 * main.js starts the app when it is loaded, so its wiring is checked by reading it, the way the
 * other shell tests do (test/agentService.test.ts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/* eslint-disable @typescript-eslint/no-require-imports */
const updateChecks = require('../electron/updateChecks.js');
/* eslint-enable @typescript-eslint/no-require-imports */

const main = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'main.js'), 'utf8').replace(/\r\n/g, '\n');
/** The body of a top-level function in main.js (up to the next top-level declaration). */
const fnBody = (signature: string) => {
  const at = main.indexOf(signature);
  expect(at, signature).toBeGreaterThan(-1);
  const rest = main.slice(at + signature.length);
  const end = rest.search(/\n(?:async function |function |const |let |ipcMain\.|app\.on\(|app\.whenReady\()/);
  return main.slice(at, at + signature.length + (end < 0 ? rest.length : end));
};
const before = (body: string, first: string, second: string) => {
  const a = body.indexOf(first);
  const b = body.indexOf(second);
  expect(a, first).toBeGreaterThan(-1);
  expect(b, second).toBeGreaterThan(-1);
  expect(a, `${first} comes before ${second}`).toBeLessThan(b);
};

describe('policyFromAnswer: the server answer about update checks', () => {
  it('allowed only on an explicit yes', () => {
    expect(updateChecks.policyFromAnswer(true, { allowed: true })).toEqual({ allowed: true, reason: '', afterSignIn: false });
    expect(updateChecks.policyFromAnswer(true, { allowed: 'yes' })).toMatchObject({ allowed: false });
    expect(updateChecks.policyFromAnswer(false, { allowed: true })).toMatchObject({ allowed: false });
  });

  it('a sealed file waits for the sign-in; any other no does not', () => {
    expect(updateChecks.policyFromAnswer(true, { allowed: false, sealed: true, reason: 'Protected.' })).toEqual({
      allowed: false,
      reason: 'Protected.',
      afterSignIn: true,
    });
    expect(updateChecks.policyFromAnswer(true, { allowed: false, reason: 'Offline mode is on.' })).toEqual({
      allowed: false,
      reason: 'Offline mode is on.',
      afterSignIn: false,
    });
    // A refusal (the old answer on a sealed file) or no answer at all.
    expect(updateChecks.policyFromAnswer(false, null)).toEqual({ allowed: false, reason: updateChecks.NOT_ALLOWED, afterSignIn: false });
    expect(updateChecks.policyFromAnswer(false, { sealed: true })).toMatchObject({ afterSignIn: false });
  });
});

describe('main.js: a protected file is checked again at the sign-in', () => {
  it('the check notes a sealed answer, and the sign-in runs the check once', () => {
    const check = fnBody('async function checkForUpdates(');
    before(check, 'const policy = await updatesAllowed();', 'updateCheckAfterSignIn = !policy.allowed && policy.afterSignIn === true;');
    before(check, 'updateCheckAfterSignIn = !policy.allowed && policy.afterSignIn === true;', 'if (!policy.allowed) {');
    expect(fnBody('async function updatesAllowed()')).toContain('return updateChecks.policyFromAnswer(res.ok, d);');
    const signedIn = main.slice(main.indexOf("ipcMain.handle('company:signedIn'"), main.indexOf("ipcMain.handle('company:lastUser'"));
    expect(signedIn).toMatch(/if \(updateCheckAfterSignIn\) \{\n\s+updateCheckAfterSignIn = false;\n\s+setImmediate\(\(\) => checkForUpdates\(\)\);\n\s+\}/);
  });
});

describe('Help > Check for Updates with no company file open', () => {
  it('is on the No Company Open menu', () => {
    const start = fnBody('function buildStartMenu()');
    const help = start.slice(start.indexOf("label: 'Help'"));
    expect(help).toContain("{ label: 'Check for Updates…', click: () => { checkForUpdates({ manual: true }); } }");
  });

  it('offers the download page instead of contacting the release feed', () => {
    const check = fnBody('async function checkForUpdates(');
    // After the agent-service guard (nothing for nobody), before the feed is ever asked about.
    before(check, 'if (agentServiceHidden) return;', 'if (startScreenMode) {');
    before(check, 'if (startScreenMode) {', 'await updatesAllowed()');
    before(check, 'if (startScreenMode) {', 'updater.checkForUpdates()');
    expect(check).toMatch(/if \(startScreenMode\) \{\n\s+if \(manual\) offerDownloadPage\(\);/);
    const offer = fnBody('async function offerDownloadPage()');
    before(offer, 'updateChecks.noCompanyOpenDialog(app.getVersion())', 'if (response === 0) shell.openExternal(updateChecks.downloadPageUrl(updateFeedUrl()));');
  });

  it('the question and the page', () => {
    const d = updateChecks.noCompanyOpenDialog('1.8.15');
    expect(d.buttons).toEqual(['Open the Download Page', 'Cancel']);
    expect(d.cancelId).toBe(1);
    expect(d.detail).toContain('1.8.15');
    expect(d.detail).toMatch(/does not check for updates by itself/);
    expect(updateChecks.downloadPageUrl('https://github.com/RealDealCPA-VR/Ironbooks/releases')).toBe(
      'https://github.com/RealDealCPA-VR/Ironbooks/releases/latest',
    );
    expect(updateChecks.downloadPageUrl('https://updates.example.com/feed')).toBe('https://updates.example.com/feed');
  });

  it('the newer-version messages name a menu item that is there with no company open', () => {
    const format = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'companyFileFormat.js'), 'utf8');
    const session = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'companySession.js'), 'utf8');
    for (const text of [format, session]) expect(text).toContain('Update Ironbooks (Help > Check for Updates)');
    expect(fnBody('function buildStartMenu()')).toContain("label: 'Check for Updates…'");
  });
});
