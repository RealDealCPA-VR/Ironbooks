/**
 * Desktop end-to-end test: a whole "Start fresh" conversion from QuickBooks in the PACKAGED app
 * (Windows), on the sample files of test/fixtures/conversionSample.ts:
 *
 *   npm run build && npx electron-builder --dir && npm run test:e2e:conversion
 *
 * Runs in a throwaway settings folder (IRONBOOKS_USER_DATA) and working-copy folder (LOCALAPPDATA),
 * never the person's own Ironbooks data, and never types through Windows' keyboard: the pages are
 * driven over the DevTools protocol, and the files are given to the screen's own file chooser.
 * Steps:
 *  1. a new company file opens, the Admin is set up, Migrate from QuickBooks shows the assistant;
 *  2. the four files are chosen: each is recognised and ticked on the checklist;
 *  3. Rehearse: the report card says Ironbooks would match QuickBooks to the penny, and nothing
 *     is saved (no account, no conversion);
 *  4. Convert: the books are converted, the report card matches;
 *  5. the saved card opens under Reports; it is signed off; its PDF downloads;
 *  6. Close Company and open it again: the conversion and the signature are in the company file;
 *  7. a second company, with a lists file that lacks an account the Trial Balance has: Rehearse
 *     stops to ask for the account, the answer is chosen, and the rehearsal goes through.
 * Screenshots go to E2E_SHOTS (default: a folder in the temp directory).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { appCount, connect, makeAssert, sleep, stopApps, until } from './e2e-helpers.mjs';

const require = createRequire(import.meta.url);
const root = process.cwd();
const format = require(path.join(root, 'electron', 'companyFileFormat.js'));

const EXE = process.env.E2E_EXE || path.join(root, 'release', 'win-unpacked', 'Ironbooks.exe');
const PORT = Number(process.env.E2E_CDP_PORT || 9478);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ib-e2e-conversion-'));
const SHOTS = process.env.E2E_SHOTS || path.join(tmp, 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const userData = path.join(tmp, 'userData');
const local = path.join(tmp, 'Local');
const share = path.join(tmp, 'Server', 'Accounting');
const samples = path.join(tmp, 'QuickBooks exports');
const companyFile = path.join(share, 'Rock Castle.ironbooks');
const otherFile = path.join(share, 'Second Client.ironbooks');
const FILE_NAMES = ['Lists.IIF', 'Trial Balance.csv', 'Open Invoices.csv', 'Unpaid Bills.csv'];
const { assert, state } = makeAssert();

const isStart = (u) => u.startsWith('data:text/html');
const isCompany = (u) => /^http:\/\/localhost:\d+\//.test(u);

function launch() {
  const env = { ...process.env, IRONBOOKS_USER_DATA: userData, LOCALAPPDATA: local, ELECTRON_ENABLE_LOGGING: '' };
  delete env.BKA_AUTH_SECRET;
  spawn(EXE, [`--remote-debugging-port=${PORT}`], { env, stdio: 'ignore', detached: false });
}

/** A new company file, as File > New Company writes it. */
async function newCompanyFile(file, companyName) {
  const fileId = randomBytes(8).toString('hex');
  await format.writeCompanyFile(file, {
    manifest: { formatVersion: 1, fileId, companyName, saveId: 'new', previousSaveId: null, savedAt: new Date().toISOString() },
    entries: [
      { name: 'bookkeeper-company.json', data: Buffer.from(JSON.stringify({ schema: 'bookkeeper-company/v1', name: companyName })) },
      { name: '.file-id', data: Buffer.from(fileId) },
    ],
  });
}

const heading = (page) => page.eval(`(document.querySelector('h1') || {}).textContent || ''`);
const text = (page, selector = 'body') => page.eval(`(document.querySelector(${JSON.stringify(selector)}) || {}).innerText || ''`);
const has = (page, selector) => page.eval(`!!document.querySelector(${JSON.stringify(selector)})`);
const json = (page, url) => page.eval(`fetch(${JSON.stringify(url)}).then((r) => r.json())`);

/** A screenshot with this part of the page scrolled into view (the window shows one screenful). */
async function shot(page, name, selector) {
  if (selector) {
    await page.eval(`(document.querySelector(${JSON.stringify(selector)}) || document.body).scrollIntoView({ block: 'start' })`);
    await sleep(400);
  }
  return page.shot(SHOTS, name);
}

/** Click the enabled button with exactly this text. False when there is none. */
const clickButton = (page, label) =>
  page.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)} && !x.disabled);
    if (!b) return false;
    b.click();
    return true;
  })()`);
const buttonDisabled = (page, label) =>
  page.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
    return b ? b.disabled : null;
  })()`);

/** Type into a React input, or choose in a React select, the way the page's own events would. */
const setValue = (page, selector, value) =>
  page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    return true;
  })()`);

/** Give files to the assistant's own "Choose files" input (what the file dialog would hand it). */
async function chooseFiles(page, dir) {
  const input = await page.send('Runtime.evaluate', { expression: `document.querySelector('input[aria-label="Choose QuickBooks files"]')` });
  if (!input.result.objectId) throw new Error('the assistant has no file chooser');
  await page.send('DOM.setFileInputFiles', { files: FILE_NAMES.map((n) => path.join(dir, n)), objectId: input.result.objectId });
}

/** On No Company Open: choose the listed company file with this name, and wait for its first screen. */
async function openFromStartScreen(page, name) {
  await until(() => page.eval(`document.querySelectorAll('#list li').length`).then((n) => n > 0), 30_000);
  await page.eval(`(() => {
    const li = [...document.querySelectorAll('#list li')].find((x) => x.textContent.includes(${JSON.stringify(name)}));
    if (li) li.click();
    document.getElementById('open').click();
  })()`);
  return until(() => page.eval('location.href').then(isCompany), 180_000, 200);
}

async function setUpAdmin(page, companyName) {
  const atSignup = await until(() => page.eval('location.pathname').then((p) => p === '/signup'), 120_000);
  assert(atSignup, `${companyName}: a new company file opens on the Admin setup screen`);
  const signup = await page.eval(`fetch('/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Pat Owner', email: 'Admin', password: 'secret123', companyName: ${JSON.stringify(companyName)},
      challengeQuestion: 'Name of your first pet', challengeAnswer: 'Rex' }) }).then(r => r.status)`);
  assert(signup === 201, 'the Admin is set up (and signed in)');
  await page.eval(`window.bookkeeper.company.signedIn('Admin')`);
}

async function openAssistant(page) {
  await page.eval(`location.assign('/qb-import')`);
  const there = await until(() => has(page, '[data-testid="conversion-drop"]'), 120_000);
  assert(there, 'Migrate from QuickBooks shows the assistant, with its drop box');
  // Hydrated: the checklist is drawn and the file chooser answers.
  await until(() => page.eval(`document.querySelectorAll('[aria-label="not yet"]').length`).then((n) => n === 4), 30_000);
  await sleep(1500);
}

async function signIn(page) {
  await until(() => page.eval(`location.pathname === '/login' && !!document.getElementById('login-password')`), 180_000);
  await until(() => page.eval(`document.getElementById('login-user').value === 'Admin'`), 15_000);
  await setValue(page, '#login-password', 'secret123');
  await page.eval(`document.querySelector('form button[type="submit"]').click()`);
  return until(() => page.eval('location.pathname').then((p) => p !== '/login'), 60_000);
}

async function main() {
  if (!fs.existsSync(EXE)) throw new Error(`Packaged app not found: ${EXE} (run npx electron-builder --dir)`);
  if ((await appCount(EXE)) > 0) throw new Error('The test build of Ironbooks is already running; close it first.');
  console.log(`E2E conversion: ${companyFile}`);

  // The QuickBooks exports, written from the same sample the unit tests convert.
  const wrote = spawnSync(process.execPath, [path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(root, 'scripts', 'write-conversion-sample.ts'), samples], { cwd: root, encoding: 'utf8' });
  if (wrote.status !== 0) throw new Error(`could not write the sample files: ${wrote.stderr || wrote.stdout}`);

  fs.mkdirSync(share, { recursive: true });
  await newCompanyFile(companyFile, 'Rock Castle');
  await newCompanyFile(otherFile, 'Second Client');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'config.json'),
    JSON.stringify({ companyFile, companyClosed: true, recentCompanies: [companyFile, otherFile], theme: { mode: 'light', accent: 'blue' } }),
  );

  // 1. A new company, and the assistant.
  console.log(' 1. new company, Migrate from QuickBooks');
  launch();
  const page = await connect(PORT, isStart);
  await until(() => heading(page).then((t) => t === 'No company open'), 30_000);
  assert(await openFromStartScreen(page, 'Rock Castle'), 'the company file opens');
  await setUpAdmin(page, 'Rock Castle');
  const accountsBefore = (await json(page, '/api/accounts')).length;
  assert(accountsBefore > 0, `the new company has Ironbooks' starter chart (${accountsBefore} accounts)`);
  await openAssistant(page);
  await shot(page, '01-assistant');
  assert((await buttonDisabled(page, 'Rehearse')) === true, 'Rehearse waits for files');

  // 2. The four files.
  console.log(' 2. choose the four files');
  await chooseFiles(page, samples);
  const recognised = await until(() => page.eval(`document.querySelectorAll('[aria-label="received"]').length`).then((n) => n === 4), 120_000);
  assert(recognised, 'all four files are recognised and ticked on the checklist');
  const files = await text(page, '[aria-label="Files"]');
  assert(/Trial Balance as of Mar 31, 2024/.test(files), 'the Trial Balance is read with its date');
  assert(/Open Invoices as of Mar 31, 2024/.test(files) && /Unpaid Bills as of Mar 31, 2024/.test(files), 'and so are Open Invoices and Unpaid Bills');
  assert(!/Needs a new export/.test(files), 'no file needs a new export');
  await shot(page, '02-files-recognised', '[aria-label="Files"]');
  assert((await buttonDisabled(page, 'Convert')) === true, 'Convert waits for a rehearsal');

  // 3. Rehearse.
  console.log(' 3. Rehearse');
  assert(await clickButton(page, 'Rehearse'), 'Rehearse is ready');
  const rehearsed = await until(() => has(page, '[data-testid="conversion-rehearsal"]'), 300_000);
  assert(rehearsed, 'the rehearsal finishes');
  if (!rehearsed) console.error(`    (the screen says: ${await text(page, '[role="alert"]')})`);
  const rehearsal = await text(page, '[data-testid="conversion-rehearsal"]');
  assert(/Ironbooks would match QuickBooks to the penny as of 2024-03-31/.test(rehearsal), 'its report card says Ironbooks would match QuickBooks to the penny');
  assert(/Open invoices: 1 invoice\b/.test(rehearsal) && /Unpaid bills: 1 bill\b/.test(rehearsal), 'it would bring the open invoice and the unpaid bill');
  assert(/24 accounts \(12 new, 12 already there\), 1 customer, 1 vendor/.test(rehearsal), 'and the whole chart, saying how many accounts are new');
  await shot(page, '03-rehearsal', '[data-testid="conversion-rehearsal"]');
  assert((await json(page, '/api/accounts')).length === accountsBefore, 'the rehearsal changed no account');
  assert((await json(page, '/api/conversion')).runs.length === 0, 'and saved no conversion');

  // 4. Convert.
  console.log(' 4. Convert');
  assert(await clickButton(page, 'Convert'), 'Convert is ready after the rehearsal');
  const converted = await until(() => has(page, '[data-testid="conversion-done"]'), 300_000);
  assert(converted, 'the conversion finishes');
  if (!converted) console.error(`    (the screen says: ${await text(page, '[role="alert"]')})`);
  const done = await text(page, '[data-testid="conversion-done"]');
  assert(/Your books are converted/.test(done) && /Ironbooks matches QuickBooks to the penny as of 2024-03-31/.test(done), 'the books are converted and match QuickBooks to the penny');
  await shot(page, '04-converted', '[data-testid="conversion-done"]');
  const runs = (await json(page, '/api/conversion')).runs;
  assert(runs.length === 1 && runs[0].matches === true, 'the conversion is saved with its report card');
  const chart = await json(page, '/api/accounts');
  assert(chart.some((a) => a.code === '10100' && a.name === 'Checking') && chart.some((a) => a.code === '40100'), "the chart is QuickBooks' chart, with its numbers");
  const left = (await until(() => text(page, '[data-testid="conversion-done"] [data-testid="after-conversion"]').then((t) => t || null), 30_000)) || '';
  assert(/What's left after converting \(0 of 5 done\)/.test(left), 'the result ends with what is left to do: 5 steps, none done yet');
  assert(/Bring in bank activity from Apr 1, 2024/.test(left) && /Set the closing date to Mar 31, 2024/.test(left), "with this conversion's own days");
  assert(!/Set up payroll|Check inventory/.test(left), 'payroll and inventory are not listed: no employees or inventory items came over');
  await shot(page, '04b-whats-left', '[data-testid="after-conversion"]');

  // 5. The saved card: open, sign, PDF.
  console.log(' 5. the saved report card');
  await page.eval(`document.querySelector('[data-testid="conversion-done"] a').click()`);
  const onCard = await until(() => page.eval(`location.pathname === '/reports/conversion-report-card'`).then(async (ok) => ok && (await has(page, '[data-testid="conversion-report-card"]'))), 120_000);
  assert(onCard, 'the link opens the saved card under Reports');
  const card = await text(page, 'main');
  assert(/Ironbooks matches QuickBooks to the penny as of 2024-03-31/.test(card), 'the saved card gives the same verdict');
  assert(/Already in Ironbooks, so not added a second time: 12 accounts\./.test(card) && !/already exists/.test(card), 'accounts the starter chart already had are one line, not one each');
  const tbRows = await page.eval(`document.querySelectorAll('[aria-label="Trial Balance, line by line"] tbody tr').length`);
  assert(tbRows >= 20, `the Trial Balance is printed line by line (${tbRows} lines)`);
  assert((await buttonDisabled(page, 'Sign off')) === true, 'Sign off waits for a name');
  await setValue(page, '[aria-label="Reviewed by"]', 'Dana Reyes');
  assert(await clickButton(page, 'Sign off'), 'Sign off is ready once a name is typed');
  assert(await until(() => text(page, '[data-testid="conversion-sign-off"]').then((t) => /Reviewed by Dana Reyes on /.test(t)), 30_000), 'the card shows who reviewed it');
  await shot(page, '05-report-card');
  await shot(page, '05b-report-card-signed', '[data-testid="conversion-sign-off"]');
  fs.writeFileSync(path.join(SHOTS, 'report-card.txt'), await text(page, 'main'));
  const pdf = await page.eval(`fetch(document.querySelector('a[download]').getAttribute('href')).then(async (r) => {
    const b = new Uint8Array(await r.arrayBuffer());
    return { type: r.headers.get('content-type'), head: String.fromCharCode(...b.slice(0, 5)), size: b.length };
  })`);
  assert(pdf.type === 'application/pdf' && pdf.head === '%PDF-' && pdf.size > 2000, `Download PDF gives a PDF (${pdf.size} bytes)`);

  // 5b. Back on Migrate from QuickBooks: what is left, at the top; a tick is saved.
  console.log(' 5b. what is left after converting');
  await page.eval(`location.assign('/qb-import')`);
  const top = (await until(() => text(page, '[data-testid="after-conversion"]').then((t) => (/of 5 done/.test(t) ? t : null)), 120_000)) || '';
  assert(/\(1 of 5 done\)/.test(top), 'the list is at the top of the page, and the signed report card is ticked');
  await page.eval(`document.querySelector('[aria-label="Done: Check sales tax"]').click()`);
  assert(await until(() => text(page, '[data-testid="after-conversion"]').then((t) => /\(2 of 5 done\)/.test(t)), 30_000), 'ticking a step counts it as done');
  await shot(page, '05c-whats-left');

  // 6. It is in the company file: close, open again.
  console.log(' 6. close the company and open it again');
  await page.eval(`window.bookkeeper.company.close()`);
  assert(await until(() => heading(page).then((t) => t === 'No company open'), 180_000, 100), 'Close Company saves the file');
  assert(await openFromStartScreen(page, 'Rock Castle'), 'the company file opens again');
  assert(await signIn(page), 'the Admin signs in');
  const again = await until(() => json(page, '/api/conversion').then((r) => (Array.isArray(r.runs) ? r.runs : null)), 60_000);
  assert(again && again.length === 1 && again[0].signedOffName === 'Dana Reyes', 'the conversion and its signature are in the company file');
  const invoices = await json(page, '/api/invoices');
  const list = Array.isArray(invoices) ? invoices : invoices.invoices || invoices.items || [];
  assert(list.length === 1, `the open invoice is a real invoice (${list.length})`);
  const kept = ((await json(page, '/api/conversion?checklist=1')).checklist?.steps ?? []).filter((s) => s.done).map((s) => s.key);
  assert(kept.includes('sign') && kept.includes('sales-tax'), `the ticks are in the company file too (done: ${kept.join(', ')})`);

  // 7. Another company: the lists file lacks an account the Trial Balance has.
  console.log(' 7. a Trial Balance line with no account');
  await page.eval(`window.bookkeeper.company.switch(${JSON.stringify(otherFile)})`);
  await until(() => heading(page).then((t) => /^Opening Second Client/.test(t)), 120_000, 40);
  await setUpAdmin(page, 'Second Client');
  await openAssistant(page);
  await chooseFiles(page, path.join(samples, 'unmatched'));
  assert(await until(() => page.eval(`document.querySelectorAll('[aria-label="received"]').length`).then((n) => n === 4), 120_000), 'the files are recognised');
  assert(!(await has(page, '[data-testid="conversion-questions"]')), 'nothing to ask yet: the chart is in the lists file');
  assert(await clickButton(page, 'Rehearse'), 'Rehearse is ready');
  const asked = await until(() => has(page, '[data-testid="conversion-questions"]'), 300_000);
  assert(asked, 'the rehearsal stops to ask for an account');
  const question = await text(page, '[data-testid="conversion-questions"]');
  assert(/The rehearsal stopped here/.test(question) && /10200 · Savings/.test(question), 'it names the Trial Balance line (10200 · Savings)');
  assert(!(await has(page, '[role="alert"]')), 'as a question, not an error');
  const inView = await page.eval(`(() => { const r = document.querySelector('[data-testid="conversion-questions"]').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; })()`);
  assert(inView, 'the question is brought into view');
  assert(await page.eval(`document.activeElement === document.querySelector('[aria-label^="Account for"]')`), 'with the cursor on its drop-down');
  assert(/5,012\.34/.test(question), 'the amount reads as money (5,012.34)');
  assert(await page.eval(`(() => { const help = [...document.querySelectorAll('[data-window-titlebar] nav button')].find((b) => b.textContent.trim() === 'Help'); if (!help) return false; const r = help.getBoundingClientRect(); const n = help.closest('nav').getBoundingClientRect(); return r.right <= n.right + 1; })()`), 'the Help menu is not cut off by the page title');
  await page.shot(SHOTS, '06-question-as-it-appears');
  await shot(page, '06b-question', '[data-testid="conversion-questions"]');
  assert((await buttonDisabled(page, 'Rehearse')) === true, 'Rehearse waits for the answer');
  const options = await page.eval(`[...document.querySelector('[aria-label^="Account for"]').options].map((o) => o.value)`);
  assert(options.includes('code:10100') && !options.includes('code:10200'), 'the choices are the chart from the lists file');
  assert(await setValue(page, '[aria-label^="Account for"]', 'code:10100'), 'Checking is chosen');
  await sleep(500);
  assert(await clickButton(page, 'Rehearse'), 'Rehearse is ready again');
  const second = await until(() => has(page, '[data-testid="conversion-rehearsal"]'), 300_000);
  assert(second, 'the rehearsal goes through with the answer');
  if (!second) console.error(`    (the screen says: ${await text(page, '[role="alert"]')})`);
  assert(/Trial Balance: total debits/.test(await text(page, '[data-testid="conversion-rehearsal"]')), 'and ends with the report card');
  await shot(page, '07-rehearsal-after-answer', '[data-testid="conversion-rehearsal"]');
  assert((await json(page, '/api/conversion')).runs.length === 0, 'nothing is saved in the second company');

  // Leave: closing the window saves and releases the file.
  await page.send('Runtime.evaluate', { expression: 'window.close()' }).catch(() => {});
  page.close();
  assert(await until(async () => (await appCount(EXE)) === 0, 120_000), 'closing the window quits the app');

  console.log(`\nScreenshots: ${SHOTS}`);
  console.log(state.failures === 0 ? 'E2E CONVERSION PASSED' : `E2E CONVERSION FAILED (${state.failures} assertion(s))`);
}

main()
  .catch((e) => {
    console.error('E2E ERROR:', e.stack || e.message);
    state.failures++;
  })
  .finally(async () => {
    if ((await appCount(EXE)) > 0) {
      await stopApps(EXE);
      await sleep(1500);
    }
    if (!process.env.E2E_KEEP) {
      try {
        fs.rmSync(local, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    process.exit(state.failures === 0 ? 0 : 1);
  });
