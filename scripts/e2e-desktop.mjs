/**
 * Desktop end-to-end test of the single company file, driving the PACKAGED app (Windows):
 *
 *   npm run build && npx electron-builder --dir && npm run test:e2e:desktop
 *
 * Runs in a throwaway settings folder (IRONBOOKS_USER_DATA) and working-copy folder (LOCALAPPDATA),
 * never the person's own Ironbooks data. Steps:
 *  1. a new company file on a "file server" folder opens: lock next to it, Admin setup screen;
 *  2. the Admin is set up, a customer and an invoice are entered; autosave writes the file;
 *  3. "another workstation" asks to come in: the request dialog appears on screen and "Not Now"
 *     answers it (Windows UI Automation clicks the native dialog);
 *  4. it asks again and "Hand It Over" saves, closes and releases the file (No Company Open);
 *  5. reopening from the No Company Open list shows the sign-in screen with the company name,
 *     the file's location and the user name filled in; signing in shows the invoice;
 *  6. closing the window saves and releases the file; the invoice is in the company file.
 *  7. the password belongs to the company file (filecrypto): the file the Admin set up is
 *     protected (encrypted; its raw encrypted entries hold no company or customer name). It is
 *     reopened by a FRESH install (a brand-new IRONBOOKS_USER_DATA and LOCALAPPDATA): the sign-in
 *     screen shows, a wrong password is refused, the right one opens the file with ONE sign-in
 *     and the invoice is there.
 * Screenshots go to E2E_SHOTS (default: a folder in the temp directory). Keys are pressed through
 * DevTools input, never Windows' keyboard, unless E2E_REAL_KEYS=1 (step 2b). The asking
 * workstation's side of a hand-over (it opens the file by itself) is in e2e-multiuser.mjs.
 */
import { spawn, execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { clickNativeButton as clickHelper, nativeButtonShown, onFileServer, ownProcs, powershell } from './e2e-helpers.mjs';

const require = createRequire(import.meta.url);
const root = process.cwd();
const format = require(path.join(root, 'electron', 'companyFileFormat.js'));
const companyLock = require(path.join(root, 'electron', 'companyLock.js'));
const fileCrypto = require(path.join(root, 'electron', 'fileCrypto.js'));
const { PGlite } = require('@electric-sql/pglite');

const EXE = process.env.E2E_EXE || path.join(root, 'release', 'win-unpacked', 'Ironbooks.exe');
const PORT = Number(process.env.E2E_CDP_PORT || 9333);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-e2e-desktop-'));
const SHOTS = process.env.E2E_SHOTS || path.join(tmp, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const userData = path.join(tmp, 'userData');
const local = path.join(tmp, 'Local');
const share = onFileServer(path.join(tmp, 'Server', 'Accounting'));
const companyFile = path.join(share, 'Acme Plumbing.ironbooks');
let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failures++;
    console.error(`  ✗ ${msg}`);
  }
}

async function until(fn, ms = 60_000, step = 500) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* not yet */
    }
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

// --- the app ---------------------------------------------------------------
let app = null;
function launch(dataDir = userData, localDir = local) {
  const env = { ...process.env, IRONBOOKS_USER_DATA: dataDir, LOCALAPPDATA: localDir, ELECTRON_ENABLE_LOGGING: '' };
  delete env.BKA_AUTH_SECRET; // nothing machine-bound: only the company file's own secrets
  app = spawn(EXE, [`--remote-debugging-port=${PORT}`], {
    env,
    stdio: 'ignore',
    detached: false,
  });
  return app;
}
/** This test's own app (by its executable path: an installed Ironbooks is never touched). */
function ownAppPs(action) {
  const exe = EXE.replace(/'/g, "''");
  return `Get-Process -Name Ironbooks -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exe}' } | ${action}`;
}
function appRunning() {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', ownAppPs('Measure-Object | Select-Object -ExpandProperty Count')], { windowsHide: true }, (_e, out) =>
      resolve(Number(String(out).trim()) > 0),
    );
  });
}
function stopApp() {
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-Command', ownAppPs('Stop-Process -Force')], { windowsHide: true }, () => resolve());
  });
}

// --- Chrome DevTools protocol (the page) ------------------------------------
class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${method} timed out`));
        }
      }, 60_000);
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'evaluate failed');
    return r.result.value;
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOTS, `${name}.png`);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* gone */
    }
  }
}

/** Connect to the app's page whose URL matches `test` (the app window, not DevTools). */
async function connect(test) {
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    return list.find((t) => t.type === 'page' && test(t.url));
  }, 90_000);
  if (!target) throw new Error('no app window to connect to');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const page = new Page(ws);
  await page.send('Page.enable');
  return page;
}

// --- Windows UI Automation: click a button in one of the app's native dialogs (e2e-helpers) ---
function clickNativeButton(name, timeoutSec = 40) {
  return clickHelper(EXE, name, timeoutSec);
}

/** The bytes of the company file after its plain first entry (the manifest): the encrypted part. */
function bytesAfterManifest(file) {
  const buf = fs.readFileSync(file);
  return buf.subarray(30 + buf.readUInt16LE(26) + buf.readUInt16LE(28) + buf.readUInt32LE(18));
}

/** True when a decrypted database (a PG_VERSION file) is anywhere under `dir`. */
function hasPlainBooks(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true }).some((n) => String(n).endsWith('PG_VERSION'));
  } catch {
    return false;
  }
}

async function invoicesInFile() {
  const out = path.join(tmp, `check-${randomBytes(3).toString('hex')}`);
  // A protected company file opens with its own user name and password (its key slot).
  const m = format.readCompanyManifest(companyFile);
  const fileKey = format.isSealedManifest(m) ? await fileCrypto.unlockWith(m.encryption, { kind: 'password', login: 'Admin', secret: 'secret123' }) : undefined;
  await format.extractCompanyFile(companyFile, out, { fileKey });
  const pg = new PGlite(out);
  try {
    return (await pg.query("select total::text as total from invoices")).rows.map((r) => r.total);
  } finally {
    await pg.close();
  }
}

async function main() {
  if (!fs.existsSync(EXE)) throw new Error(`Packaged app not found: ${EXE} (run npx electron-builder --dir)`);
  if (await appRunning()) throw new Error('The test build of Ironbooks is already running; close it first.');
  console.log(`E2E desktop: single company file on ${share}`);

  // A new company file on the "file server", as File > New Company writes it.
  fs.mkdirSync(share, { recursive: true });
  const fileId = randomBytes(8).toString('hex');
  await format.writeCompanyFile(companyFile, {
    manifest: { formatVersion: 1, fileId, companyName: 'Acme Plumbing', saveId: 'new', previousSaveId: null, savedAt: new Date().toISOString() },
    entries: [
      { name: 'bookkeeper-company.json', data: Buffer.from(JSON.stringify({ schema: 'bookkeeper-company/v1', name: 'Acme Plumbing' })) },
      { name: '.file-id', data: Buffer.from(fileId) },
    ],
  });
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'config.json'),
    JSON.stringify({ companyFile, recentCompanies: [companyFile], theme: { mode: 'light', accent: 'blue' } }),
  );

  // 1. Open.
  launch();
  let page = await connect((u) => /^http:\/\/localhost:\d+\//.test(u));
  const atSignup = await until(() => page.eval('location.pathname').then((p) => p === '/signup'), 90_000);
  assert(atSignup, 'a new company file opens on the Admin setup screen');
  await sleep(1500);
  await page.shot('01-admin-setup');
  const suggested = await page.eval(`document.getElementById('su-company').value`);
  assert(suggested === 'Acme Plumbing', `the setup screen suggests the company file's name, nothing else ("${suggested}")`);
  const holder = companyLock.readHolder(companyFile);
  assert(holder && !holder.stale && holder.owner.computer === os.hostname(), 'the company file is locked by this computer');

  // 2. Admin + work.
  const signup = await page.eval(`fetch('/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Pat Owner', email: 'Admin', password: 'secret123', companyName: 'Acme Plumbing',
      challengeQuestion: 'Name of your first pet', challengeAnswer: 'Rex' }) }).then(r => r.status)`);
  assert(signup === 201, 'the Admin is set up');
  await page.eval(`window.bookkeeper && window.bookkeeper.company.signedIn('Admin')`);
  const made = await page.eval(`(async () => {
    const j = (r) => r.json();
    const accts = await fetch('/api/accounts').then(j);
    const income = accts.find((a) => a.code === '4000');
    const c = await fetch('/api/customers', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'Oak Street Apartments' }) }).then(j);
    const inv = await fetch('/api/invoices', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ customerId: c.id, date: '2026-10-20', lines: [{ description: 'Water heater install', quantity: 1, rate: 1850, accountId: income.id }] }) }).then(j);
    return inv.total;
  })()`);
  assert(made === '1850.00', 'an invoice is entered');
  await page.eval(`location.assign('/dashboard')`);
  await sleep(4000);
  await page.shot('02-home');
  const saved = await until(async () => format.readCompanyManifest(companyFile)?.saveId !== 'new', 60_000);
  assert(saved, 'autosave wrote the company file');

  // 2b. confirm() / alert() go through the main process's message box (preload `dialogs`): after
  //     Chromium's own dialog the window on Windows took no clicks or keys (a register "froze"
  //     after a save-time date warning). Answer one, then type into the page: key presses through
  //     DevTools input by default (never Windows' keyboard, which reaches whatever window is in
  //     front, so the test is safe to run while someone uses the computer). E2E_REAL_KEYS=1 types
  //     with the real Windows keyboard instead, the check closest to a person's own typing; it
  //     sends the keys only once Windows says this test's window is in front, and is meant for a
  //     run nobody else is using the computer during (RELEASING.md).
  const bridged = await page.eval(
    `typeof window.bookkeeper?.dialogs?.confirm === 'function' && !String(window.confirm).includes('[native code]')`,
  );
  assert(bridged, 'confirm() goes through the desktop message box');
  void page.send('Runtime.evaluate', {
    expression: `setTimeout(() => { window.__ibConfirm = window.confirm('Ironbooks test: keep working?'); }, 0); 1`,
  });
  const clickedOk = await clickNativeButton('OK');
  assert(clickedOk, 'the message box appears and OK answers it');
  const answered = await until(() => page.eval('window.__ibConfirm === true'), 15_000);
  assert(answered, 'the page gets OK back');
  await page.eval(`(() => { const i = document.querySelector('input[type=search]'); if (!i) return false; i.value = ''; i.focus(); return document.activeElement === i; })()`);
  const realKeys = process.env.E2E_REAL_KEYS === '1';
  if (realKeys) {
    const sent = await powershell(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Namespace IbNs2 -Name IbWin -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h); [DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);'
$pids = @(${ownProcs(EXE)} | ForEach-Object { $_.Id })
$p = ${ownProcs(EXE)} | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { 'nowindow'; exit 0 }
[IbNs2.IbWin]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 400
$fgPid = [uint32]0
[IbNs2.IbWin]::GetWindowThreadProcessId([IbNs2.IbWin]::GetForegroundWindow(), [ref]$fgPid) | Out-Null
# Another program is in front (Windows refused to bring this window forward): send nothing.
if ($pids -notcontains [int]$fgPid) { 'notinfront'; exit 0 }
[System.Windows.Forms.SendKeys]::SendWait('pay bills'); 'sent'`);
    assert(/sent/.test(sent.out), `E2E_REAL_KEYS: the app's window is in front and the keys were sent (${sent.out || 'no answer'})`);
  } else {
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    for (const ch of 'pay bills') {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    }
  }
  const typed = await until(() => page.eval(`document.querySelector('input[type=search]')?.value === 'pay bills'`), 10_000);
  assert(typed, `after the message box the window still takes typing (${realKeys ? 'the Windows keyboard' : 'DevTools key presses'})`);
  await page.eval(`(() => { const i = document.querySelector('input[type=search]'); if (i) { i.value = ''; i.blur(); } return true; })()`);

  // 3. Another workstation asks; Not Now.
  const r1 = companyLock.requestAccess(companyFile, { appUser: 'Bob', computer: 'BACK-OFFICE', osUser: 'bob' });
  const clickedNo = await clickNativeButton('Not Now');
  assert(clickedNo, 'the request appears on screen and can be answered');
  const a1 = await until(() => companyLock.readResponse(companyFile, r1), 15_000);
  assert(a1?.decision === 'deny', 'Not Now tells the other workstation');

  // 3b. Asks, then gives up before an answer: the question closes by itself, and nothing is handed over.
  const r1b = companyLock.requestAccess(companyFile, { appUser: 'Bob', computer: 'BACK-OFFICE', osUser: 'bob' });
  const shown = await until(() => nativeButtonShown(EXE, 'Hand It Over'), 30_000);
  assert(shown, 'a second request appears on screen');
  companyLock.cancelRequest(companyFile, r1b);
  const closed = await until(async () => !(await nativeButtonShown(EXE, 'Hand It Over')), 20_000);
  assert(closed, 'when the other workstation stops asking, the question closes by itself');
  await sleep(3000);
  assert(companyLock.readHolder(companyFile)?.owner && !companyLock.readResponse(companyFile, r1b), 'and the file stays open here, with no answer sent');

  // 4. Asks again; Hand It Over.
  const r2 = companyLock.requestAccess(companyFile, { appUser: 'Bob', computer: 'BACK-OFFICE', osUser: 'bob' });
  const clickedHand = await clickNativeButton('Hand It Over');
  assert(clickedHand, 'Hand It Over can be chosen');
  // The answer, or the lock already gone (the answer leaves with it once the file is saved and
  // released) — the requesting workstation treats both as "open it now" (askForAccessFlow; a real
  // asking app doing so is step 6 of e2e-multiuser.mjs).
  const a2 = await until(() => companyLock.readResponse(companyFile, r2) || (companyLock.readHolder(companyFile) === null && { decision: 'released' }), 15_000);
  assert(a2?.decision === 'handoff' || a2?.decision === 'released', `the other workstation is told the file is being handed over (${a2?.decision})`);
  page.close();
  const released = await until(() => companyLock.readHolder(companyFile) === null, 90_000);
  assert(released, 'the file is saved, closed and released');
  const totals = await invoicesInFile();
  assert(totals.includes('1850.00'), 'the invoice is in the company file on the file server');

  // 5. No Company Open, then reopen it.
  page = await connect((u) => u.startsWith('data:text/html'));
  await until(() => page.eval(`document.querySelectorAll('#list li').length`).then((n) => n > 0), 30_000);
  await page.shot('03-no-company-open');
  const listed = await page.eval(`document.querySelector('#list li .path').textContent`);
  assert(listed === companyFile, 'No Company Open lists the company file with its full location');
  await page.eval(`document.getElementById('open').click()`);
  page.close();
  page = await connect((u) => /^http:\/\/localhost:\d+\/login/.test(u));
  await until(() => page.eval(`!!document.getElementById('login-password') && document.getElementById('login-user').value === 'Admin'`), 60_000);
  await sleep(800);
  await page.shot('04-sign-in');
  const loginInfo = await page.eval(`document.querySelector('main').innerText`);
  assert(/Acme Plumbing/.test(loginInfo) && loginInfo.includes(companyFile), 'the sign-in screen names the company and the file location');
  const prefilled = await page.eval(`document.getElementById('login-user').value`);
  assert(prefilled === 'Admin', 'the user name is filled in');
  await page.eval(`(() => {
    const el = document.getElementById('login-password');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(el, 'secret123');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('form button[type="submit"]').click();
  })()`);
  const signedIn = await until(() => page.eval('location.pathname').then((p) => p !== '/login'), 30_000);
  assert(signedIn, 'signing in opens the company');
  await sleep(3000);
  const where = await page.eval('location.pathname');
  if (where.startsWith('/security')) await page.eval(`location.assign('/invoices')`);
  else await page.eval(`location.assign('/invoices')`);
  await sleep(4000);
  await page.shot('05-invoices');
  const listedInvoice = await page.eval(`document.body.innerText.includes('Oak Street Apartments')`);
  assert(listedInvoice, 'the invoice is there after reopening');

  // 6. Close the window: saved and released.
  await page.send('Runtime.evaluate', { expression: 'window.close()' }).catch(() => {});
  page.close();
  const gone = await until(async () => !(await appRunning()), 90_000);
  assert(gone, 'closing the window quits the app');
  assert(companyLock.readHolder(companyFile) === null, 'the lock is released when the app quits');

  // 7. Protected with its passwords, and portable to a fresh install.
  const sealed = format.readCompanyManifest(companyFile);
  assert(format.isSealedManifest(sealed) && sealed.encryption.slots.length >= 2, 'the company file is protected with passwords (encrypted, key slots in its manifest)');
  const encrypted = bytesAfterManifest(companyFile);
  assert(!encrypted.includes(Buffer.from('Acme Plumbing')) && !encrypted.includes(Buffer.from('Oak Street Apartments')), 'its raw encrypted entries contain no plain-text company or customer name');
  assert(!hasPlainBooks(path.join(local, 'Ironbooks', 'Working')), 'after the clean close the plain-text working copy is gone from this computer');
  const userData2 = path.join(tmp, 'fresh-install', 'userData');
  const local2 = path.join(tmp, 'fresh-install', 'Local');
  fs.mkdirSync(userData2, { recursive: true });
  fs.writeFileSync(path.join(userData2, 'config.json'), JSON.stringify({ companyFile, recentCompanies: [companyFile], theme: { mode: 'light', accent: 'blue' } }));
  launch(userData2, local2);
  page = await connect((u) => /^http:\/\/localhost:\d+\//.test(u));
  const atLogin = await until(() => page.eval(`location.pathname === '/login' && !!document.getElementById('login-password')`), 90_000);
  assert(atLogin, 'a fresh install opens the protected file at the sign-in screen');
  await sleep(800);
  await page.shot('06-fresh-install-sign-in');
  const typeAndSubmit = (user, pass) =>
    page.eval(`(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      const u = document.getElementById('login-user'); set.call(u, ${JSON.stringify(user)}); u.dispatchEvent(new Event('input', { bubbles: true }));
      const p = document.getElementById('login-password'); set.call(p, ${JSON.stringify(pass)}); p.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('form button[type="submit"]').click();
    })()`);
  await typeAndSubmit('Admin', 'wrong-password');
  const refusedMsg = await until(() => page.eval(`document.getElementById('login-error')?.textContent || ''`), 30_000);
  assert(/not correct/i.test(refusedMsg || ''), 'a wrong password is refused');
  assert(!hasPlainBooks(local2), 'nothing was decrypted for the wrong password');
  await typeAndSubmit('Admin', 'secret123');
  const in2 = await until(() => page.eval('location.pathname').then((p) => p !== '/login'), 60_000);
  assert(in2, 'the right password opens the file with one sign-in');
  await sleep(2000);
  await page.eval(`location.assign('/invoices')`);
  await sleep(4000);
  await page.shot('07-fresh-install-invoices');
  assert(await page.eval(`document.body.innerText.includes('Oak Street Apartments')`), 'the invoice is there on the fresh install');
  await page.send('Runtime.evaluate', { expression: 'window.close()' }).catch(() => {});
  page.close();
  assert(await until(async () => !(await appRunning()), 90_000), 'the fresh install quits and releases the file');
  console.log(`\nScreenshots: ${SHOTS}`);
  console.log(failures === 0 ? 'E2E DESKTOP PASSED' : `E2E DESKTOP FAILED (${failures} assertion(s))`);
}

main()
  .catch((e) => {
    console.error('E2E ERROR:', e.stack || e.message);
    failures++;
  })
  .finally(async () => {
    if (await appRunning()) {
      await stopApp();
      await sleep(1500);
    }
    if (!process.env.E2E_KEEP) {
      try {
        fs.rmSync(path.join(tmp, 'Local'), { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    process.exit(failures === 0 ? 0 : 1);
  });
