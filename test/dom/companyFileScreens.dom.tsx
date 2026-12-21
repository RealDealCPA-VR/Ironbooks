// Gap audit F45-12: the Back Up & Restore, Company File, Sandbox and Accountant's Copy pages had
// no screen test, so their restore flow (look inside the backup, then confirm), the loop that asks
// for a protected file's passwords, the restore of one company as new, the portable file open
// flow, the sandbox hand-offs and the Accountant's Copy review / import / open were only covered on
// the server side. Driven here with a stubbed fetch; every request's path, body and credential
// headers are checked.
import * as React from 'react';
import BackupPage from '@/app/backup/page';
import CompanyFilePage from '@/app/company-file/page';
import SandboxPage from '@/app/sandbox/page';
import AccountantsCopyPage from '@/app/accountant/accountants-copy/page';
import { Toaster } from '@/components/ui';
import { encodePasswordHeader } from '@/components/FileProtection';
import { LOCAL_FILE_HEADER } from '@/lib/net/requestBody';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchAnswer, type FetchCall } from './kit';

const VERSION = {
  id: 'v-2026-03-01', at: '2026-03-01T09:00:00.000Z', source: 'scheduled', kind: 'full', filename: 'Ironbooks 2026-03-01.bka',
  path: 'C:/Backups/Ironbooks 2026-03-01.bka', sizeBytes: 4096, available: true,
};

const BACKUPS = {
  settings: { schedule: 'daily', everyHours: 24, keep: 14, folder: null },
  folder: null,
  defaultFolder: null,
  canManage: true,
  status: {
    state: 'ok', lastBackupAt: '2026-03-01T09:00:00.000Z', lastBackupSource: 'scheduled', daysSince: 0, upToDate: true, warn: false,
    schedule: 'daily', nextDueAt: null, running: false,
  },
  history: [VERSION],
};

const PREVIEW = {
  backupDate: '2026-03-01T09:00:00.000Z', appVersion: '1.9.0', label: null, sizeBytes: 4096,
  companies: [
    { name: 'Harbor Books LLC', transactions: 412, invoices: 120, bills: 64, lastTransactionDate: '2026-02-27', trialBalance: { totalDebit: '91000.00', totalCredit: '91000.00', balanced: true } },
  ],
  balanced: true,
  problems: [],
};

const PROTECTED = 'This backup is protected with the passwords of the company file it was made from.';
const WRONG = 'The user name or password is not right for the company file this backup came from.';

/** Headers of every request since `watchHeaders` (the kit's log keeps method, path and body). */
let sentHeaders: Array<{ method: string; path: string; headers: Headers }> = [];
function watchHeaders() {
  sentHeaders = [];
  const stubbed = window.fetch;
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.href);
    const pathname = url.protocol === 'file:' ? url.pathname.replace(/^\/[A-Za-z]:/, '') : url.pathname;
    sentHeaders.push({ method: (init?.method ?? 'GET').toUpperCase(), path: `${pathname}${url.search}`, headers: new Headers(init?.headers) });
    return stubbed(input, init);
  }) as typeof window.fetch;
}
const headersOf = (method: string, path: string) => sentHeaders.filter((h) => h.method === method && h.path === path).map((h) => h.headers);

function stubBackup(over: Record<string, FetchAnswer> = {}) {
  const calls = stubFetch({
    'GET /api/backups': BACKUPS,
    'GET /api/companies': [{ id: 'c1', name: 'Harbor Books LLC' }],
    'GET /api/condense/archives': { archives: [] },
    'POST /api/backups/preview': PREVIEW,
    'POST /api/backup': { ok: true },
    'POST /api/backups/restore': { ok: true },
    ...over,
  });
  watchHeaders();
  return calls;
}

/**
 * The page reloads itself 1.5 s after a restore (so every screen shows the restored books). That
 * would reload the test page, so the timer is held and only checked for.
 */
function holdReload(): { reloads: () => number; release: () => void } {
  const real = window.setTimeout;
  let held = 0;
  window.setTimeout = ((fn: TimerHandler, ms?: number, ...rest: unknown[]) => {
    if (ms === 1500) {
      held++;
      return 0;
    }
    return real(fn, ms, ...rest);
  }) as typeof window.setTimeout;
  return { reloads: () => held, release: () => void (window.setTimeout = real) };
}

async function mountBackup() {
  await mount(
    <>
      <Toaster />
      <BackupPage />
    </>,
  );
  await until(() => textOf().includes('Restore Full Backup') && textOf().includes('Look inside'), 'the Backup & Restore page');
}

/**
 * Pick `file` in a hidden file field: by its number on the page (Back Up & Restore: 0 is Restore
 * Company as New, 1 is Restore from File) or by a selector.
 */
async function pickFile(which: number | string, file: File) {
  const input = typeof which === 'number' ? $$<HTMLInputElement>('input[type="file"]')[which] : $<HTMLInputElement>(which);
  check(input, `missing file field ${which}`);
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const restoreDialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Check this backup before restoring')) ?? null;
const credentialsDialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Protected backup')) ?? null;
const bytesOf = (body: unknown) => (body instanceof ArrayBuffer ? new TextDecoder().decode(body) : `not bytes: ${typeof body}`);

async function typeInto(el: HTMLInputElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

domTest('Restore from File: the backup is looked inside first, then restored only on confirm', async () => {
  const calls = stubBackup();
  const timer = holdReload();
  try {
    await mountBackup();
    await pickFile(1, new File(['BKA-BYTES-1'], 'Harbor March.bka'));
    const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes('Harbor Books LLC') ? restoreDialog() : null), 'the preview');
    const previews = calls.filter((c) => c.method === 'POST' && c.path === '/api/backups/preview');
    equal(previews.length, 1, 'one preview request');
    equal(bytesOf(previews[0].body), 'BKA-BYTES-1', 'the preview carries the file');
    check(textOf(dlg).includes('Harbor March.bka'), 'the file is named');
    check(textOf(dlg).includes('passed the safety checks'), 'the checks are reported');
    check(!calls.some((c) => c.method === 'POST' && c.path === '/api/backup'), 'nothing is restored before the confirm');

    await click(button('Restore this backup', dlg), 'Restore this backup');
    await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/backup') || null, 'the restore request');
    const restore = calls.filter((c) => c.method === 'POST' && c.path === '/api/backup');
    equal(restore.length, 1, 'one restore');
    equal(bytesOf(restore[0].body), 'BKA-BYTES-1', 'the restore carries the same file');
    equal(headersOf('POST', '/api/backup')[0].get('content-type'), 'application/octet-stream', 'sent as bytes');
    await until(() => !restoreDialog() || null, 'the dialog closed');
    check(textOf().includes('Restore complete'), 'the result is said');
    equal(timer.reloads(), 1, 'the page reloads with the restored books');
  } finally {
    timer.release();
  }
});

domTest('Restore from File: Cancel in the preview sends nothing more', async () => {
  const calls = stubBackup();
  await mountBackup();
  await pickFile(1, new File(['BKA-BYTES-2'], 'old.bka'));
  const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes('Harbor Books LLC') ? restoreDialog() : null), 'the preview');
  await click(button('Cancel', dlg), 'Cancel');
  await until(() => !restoreDialog() || null, 'the dialog closed');
  check(!calls.some((c) => c.method === 'POST' && (c.path === '/api/backup' || c.path === '/api/backups/restore')), 'nothing restored');
});

domTest('A damaged backup cannot be restored: the problems are listed and the button stays off', async () => {
  stubBackup({ 'POST /api/backups/preview': { ...PREVIEW, balanced: false, problems: ['Harbor Books LLC: debits and credits differ by $12.00.'] } });
  await mountBackup();
  await pickFile(1, new File(['BKA-BAD'], 'bad.bka'));
  const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes('cannot be restored') ? restoreDialog() : null), 'the refusal');
  check(textOf(dlg).includes('debits and credits differ by $12.00'), 'the problem is named');
  equal(button('Restore this backup', dlg)?.disabled, true, 'the restore button is off');
});

domTest('A protected backup: the passwords are asked, asked again when wrong, and sent with the restore', async () => {
  let previewAsks = 0;
  const calls = stubBackup({
    'POST /api/backups/preview': () => {
      previewAsks++;
      if (previewAsks === 1) return reply(403, { error: PROTECTED, code: 'FORBIDDEN', details: { credentialsRequired: true } });
      if (previewAsks === 2) return reply(403, { error: WRONG, code: 'FORBIDDEN', details: { credentialsRequired: true, wrongCredentials: true } });
      return PREVIEW;
    },
  });
  const timer = holdReload();
  try {
    await mountBackup();
    await pickFile(1, new File(['SEALED'], 'sealed.bka'));

    // First answer: protected. The dialog asks for a user name and password of that file.
    let creds = await until(() => credentialsDialog(), 'the passwords dialog');
    check(!textOf(creds).includes(WRONG), 'no error the first time');
    await typeInto($<HTMLInputElement>('input[id$="-login"]', creds), 'owner', 'User name');
    await typeInto($<HTMLInputElement>('input[id$="-pw"]', creds), 'wrong-one', 'Password');
    await click(button('Open', creds), 'Open');

    // Second answer: wrong. The dialog comes back with the server's words.
    creds = await until(() => (credentialsDialog() && textOf(credentialsDialog()).includes(WRONG) ? credentialsDialog() : null), 'the wrong-password message');
    equal($<HTMLInputElement>('input[id$="-pw"]', creds)?.value, '', 'the password is cleared');
    await typeInto($<HTMLInputElement>('input[id$="-pw"]', creds), 'pässwörd', 'Password');
    await click(button('Open', creds), 'Open');

    const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes('Harbor Books LLC') ? restoreDialog() : null), 'the preview');
    const sent = headersOf('POST', '/api/backups/preview');
    equal(sent.length, 3, 'three preview requests');
    check(!sent[0].has('x-ironbooks-login'), 'the first carries no credentials');
    equal(sent[1].get('x-ironbooks-login'), 'owner', 'then the user name');
    equal(sent[1].get('x-ironbooks-password'), encodePasswordHeader('wrong-one'), 'and the first password');
    equal(sent[2].get('x-ironbooks-password'), encodePasswordHeader('pässwörd'), 'then the second password');
    check(!sent[2].get('x-ironbooks-password')!.includes('pässwörd'), 'never the password as typed');

    await click(button('Restore this backup', dlg), 'Restore this backup');
    await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/backup') || null, 'the restore request');
    const restoreHeaders = headersOf('POST', '/api/backup')[0];
    equal(restoreHeaders.get('x-ironbooks-login'), 'owner', 'the restore carries the user name that opened it');
    equal(restoreHeaders.get('x-ironbooks-password'), encodePasswordHeader('pässwörd'), 'and the password that opened it');
    check(!calls.some((c) => c.path.includes('owner') || c.path.includes('w%C3%B6rd')), 'credentials never go in an address');
  } finally {
    timer.release();
  }
});

domTest('A protected backup: Cancel at the passwords shows why it could not be opened, and restores nothing', async () => {
  const calls = stubBackup({
    'POST /api/backups/preview': reply(403, { error: PROTECTED, code: 'FORBIDDEN', details: { credentialsRequired: true } }),
  });
  await mountBackup();
  await pickFile(1, new File(['SEALED'], 'sealed.bka'));
  const creds = await until(() => credentialsDialog(), 'the passwords dialog');
  await click(button('Cancel', creds), 'Cancel');
  const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes(PROTECTED) ? restoreDialog() : null), 'the reason');
  equal(button('Restore this backup', dlg)?.disabled, true, 'nothing to restore');
  equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/backups/preview').length, 1, 'asked once');
  check(!calls.some((c) => c.method === 'POST' && c.path === '/api/backup'), 'nothing restored');
});

domTest('A version from the backup history is looked inside and restored by its id', async () => {
  const calls = stubBackup();
  const timer = holdReload();
  try {
    await mountBackup();
    await click(button(/Look inside/), 'Look inside & restore');
    const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes('Harbor Books LLC') ? restoreDialog() : null), 'the preview');
    check(calls.some((c) => c.method === 'POST' && c.path === `/api/backups/preview?id=${VERSION.id}`), 'the preview names the version');
    check(textOf(dlg).includes(VERSION.filename), 'the version is named');
    await click(button('Restore this backup', dlg), 'Restore this backup');
    await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/backups/restore') || null, 'the restore request');
    equal(JSON.stringify(calls.find((c) => c.method === 'POST' && c.path === '/api/backups/restore')!.body), JSON.stringify({ id: VERSION.id }), 'restored by id');
    check(!calls.some((c) => c.method === 'POST' && c.path === '/api/backup'), 'no file is uploaded');
  } finally {
    timer.release();
  }
});

domTest('A backup handed over by the desktop shell is read from disk by its ticket, not uploaded', async () => {
  const calls = stubBackup();
  const bridge = window as unknown as { bookkeeper?: unknown };
  const before = bridge.bookkeeper;
  const taken: string[] = [];
  bridge.bookkeeper = { backup: { takePending: async (token: string) => (taken.push(token), { name: 'From File Open.bka', ticket: 'ticket-77' }) } };
  window.history.replaceState(null, '', `${window.location.pathname}?restore=tok-1`);
  const timer = holdReload();
  try {
    await mountBackup();
    const dlg = await until(() => (restoreDialog() && textOf(restoreDialog()).includes('Harbor Books LLC') ? restoreDialog() : null), 'the preview');
    equal(taken.join(','), 'tok-1', 'the token from the address is used');
    check(textOf(dlg).includes('From File Open.bka'), 'the file is named');
    const preview = calls.find((c) => c.method === 'POST' && c.path === '/api/backups/preview')!;
    equal(preview.body, null, 'no bytes are sent');
    equal(headersOf('POST', '/api/backups/preview')[0].get(LOCAL_FILE_HEADER), 'ticket-77', 'the ticket names the file');
    await click(button('Restore this backup', dlg), 'Restore this backup');
    await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/backup') || null, 'the restore request');
    equal(headersOf('POST', '/api/backup')[0].get(LOCAL_FILE_HEADER), 'ticket-77', 'the restore reads the same file');
  } finally {
    timer.release();
    window.history.replaceState(null, '', window.location.pathname);
    bridge.bookkeeper = before;
  }
});

domTest('Restore Company as New sends the file and the new name, and lists the companies again', async () => {
  const calls = stubBackup({
    'POST /api/backup/company': { companyId: 'c9', name: 'Harbor (restored)', tableCounts: {}, notices: ['Bank feeds were left switched off.'] },
  });
  await mountBackup();
  const before = calls.filter((c) => c.method === 'GET' && c.path === '/api/companies').length;
  await pickFile(0, new File(['ONE-COMPANY'], 'harbor.bka'));
  const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Restore Company as New?')) ?? null, 'the confirm');
  check(textOf(dlg).includes('harbor.bka'), 'the file is named');
  await typeInto($<HTMLInputElement>('input', dlg), 'Harbor (restored)', 'New company name');
  await click(button('Restore as New Company', dlg), 'Restore as New Company');
  const path = `/api/backup/company?name=${encodeURIComponent('Harbor (restored)')}`;
  await until(() => calls.some((c) => c.method === 'POST' && c.path === path) || null, 'the restore request');
  equal(bytesOf(calls.find((c) => c.method === 'POST' && c.path === path)!.body), 'ONE-COMPANY', 'the file is sent');
  await until(() => textOf().includes('Restored as new company "Harbor (restored)"') || null, 'the result');
  check(textOf().includes('Bank feeds were left switched off.'), 'the notes from the restore are shown');
  await until(() => calls.filter((c) => c.method === 'GET' && c.path === '/api/companies').length > before || null, 'the companies listed again');
});

// ── Company File: the portable company file (.bkp) and the file password ────────────────────────

const SUMMARY = {
  companyName: 'Harbor Books LLC', createdAt: '2026-03-02T10:00:00.000Z', appVersion: '1.9.0',
  rowCounts: { journal_entries: 412, customers: 30, vendors: 12, items: 40, users: 2 }, transactionLogRecords: 900, files: 3,
};
const RESTORED = {
  dataDir: null, packed: 'C:/Books/Harbor Books LLC (restored).ironbooks', companyName: 'Harbor Books LLC',
  verified: { tables: 88, rows: 5120, files: 3, transactionLogRecords: 900 },
};
const PORTABLE_PROTECTED = 'This portable company file is protected with a password.';
const PORTABLE_WRONG = 'That password does not open this portable company file.';

function stubCompanyFile(over: Record<string, FetchAnswer> = {}) {
  const calls = stubFetch({
    'GET /api/file-lock': { enabled: false, companyName: 'Harbor Books LLC' },
    'POST /api/file-lock': { enabled: true },
    'POST /api/portable/restore': (c: FetchCall) => (c.path.includes('inspect=1') ? SUMMARY : { __status: 201, body: RESTORED }),
    ...over,
  });
  watchHeaders();
  return calls;
}

async function mountCompanyFile() {
  await mount(
    <>
      <Toaster />
      <CompanyFilePage />
    </>,
  );
  await until(() => textOf().includes('Open Portable File') && textOf().includes('Not protected'), 'the Company File page');
}

const portableDialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Open portable company file?')) ?? null;
const inspects = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/portable/restore?inspect=1');
const restores = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/portable/restore');

domTest('Open Portable File: the file is checked first and restored as a new company file only on confirm', async () => {
  const calls = stubCompanyFile();
  await mountCompanyFile();
  await pickFile(0, new File(['BKP-1'], 'Harbor.bkp'));
  const dlg = await until(() => portableDialog(), 'the summary');
  equal(inspects(calls).length, 1, 'one check');
  equal(bytesOf(inspects(calls)[0].body), 'BKP-1', 'the check carries the file');
  check(textOf(dlg).includes('Harbor Books LLC') && textOf(dlg).includes('412 journal entries'), `what is inside is shown: ${textOf(dlg)}`);
  equal(restores(calls).length, 0, 'nothing restored before the confirm');
  await click(button('Restore as a new company file', dlg), 'Restore as a new company file');
  const done = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Portable file restored and verified')) ?? null, 'the result');
  equal(restores(calls).length, 1, 'one restore');
  equal(bytesOf(restores(calls)[0].body), 'BKP-1', 'the restore carries the same file');
  check(!headersOf('POST', '/api/portable/restore')[0].has('x-ironbooks-password'), 'no password for an open file');
  check(textOf(done).includes('5,120 records in 88 tables'), 'the check is reported');
  check(textOf(done).includes('File → Open Company'), 'outside the desktop app it says how to open it');
});

domTest('Open Portable File: a protected file asks for its password, again when wrong, and the restore sends it', async () => {
  let asks = 0;
  const calls = stubCompanyFile({
    'POST /api/portable/restore': (c: FetchCall) => {
      if (!c.path.includes('inspect=1')) return { __status: 201, body: RESTORED };
      asks++;
      if (asks === 1) return reply(403, { error: PORTABLE_PROTECTED, code: 'FORBIDDEN', details: { passwordRequired: true } });
      if (asks === 2) return reply(403, { error: PORTABLE_WRONG, code: 'FORBIDDEN', details: { passwordRequired: true, wrongPassword: true } });
      return SUMMARY;
    },
  });
  await mountCompanyFile();
  await pickFile(0, new File(['BKP-SEALED'], 'Harbor.bkp'));
  const askDialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Protected portable file')) ?? null;
  let ask = await until(() => askDialog(), 'the password dialog');
  check(!$('input[id$="-login"]', ask), 'only a password is asked');
  await typeInto($<HTMLInputElement>('input[id$="-pw"]', ask), 'nope', 'Password');
  await click(button('Open', ask), 'Open');
  ask = await until(() => (askDialog() && textOf(askDialog()).includes(PORTABLE_WRONG) ? askDialog() : null), 'the wrong-password message');
  await typeInto($<HTMLInputElement>('input[id$="-pw"]', ask), 'right-one', 'Password');
  await click(button('Open', ask), 'Open');
  const dlg = await until(() => portableDialog(), 'the summary');
  const sent = headersOf('POST', '/api/portable/restore?inspect=1');
  equal(sent.length, 3, 'three checks');
  check(!sent[0].has('x-ironbooks-password'), 'the first carries no password');
  equal(sent[1].get('x-ironbooks-password'), encodePasswordHeader('nope'), 'then the first password');
  equal(sent[2].get('x-ironbooks-password'), encodePasswordHeader('right-one'), 'then the second');
  await click(button('Restore as a new company file', dlg), 'Restore as a new company file');
  await until(() => restores(calls).length === 1 || null, 'the restore');
  equal(headersOf('POST', '/api/portable/restore')[0].get('x-ironbooks-password'), encodePasswordHeader('right-one'), 'the restore sends the password that opened it');
  check(!calls.some((c) => c.path.includes('right-one')), 'the password never goes in an address');
});

domTest('Open Portable File in the desktop app: the shell opens the file, and the restored file can be opened', async () => {
  const calls = stubCompanyFile();
  const bridge = window as unknown as { bookkeeper?: unknown };
  const before = bridge.bookkeeper;
  const opened: string[] = [];
  const switched: string[] = [];
  bridge.bookkeeper = {
    isDesktop: true,
    portable: { open: async () => void opened.push('open') },
    company: {
      current: async () => ({ dir: 'C:/Books/Harbor Books LLC.ironbooks', name: 'Harbor Books LLC', passwordProtected: false }),
      recent: async () => [],
      switch: async (dir: string) => void switched.push(dir),
      setProtected: async () => undefined,
    },
  };
  try {
    await mountCompanyFile();
    await click(button(/Open Portable File/), 'Open Portable File');
    equal(opened.join(','), 'open', 'the desktop shell is asked to open the file');
    equal(inspects(calls).length, 0, 'the page sends nothing itself');
    // A file picked on the page in the desktop app (the picker is still there) offers to open the result.
    await pickFile(0, new File(['BKP-2'], 'Harbor.bkp'));
    await click(button('Restore as a new company file', await until(() => portableDialog(), 'the summary')), 'Restore');
    const done = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Portable file restored and verified')) ?? null, 'the result');
    await click(button('Open it now', done), 'Open it now');
    equal(switched.join(','), RESTORED.packed, 'the restored file is opened');
  } finally {
    bridge.bookkeeper = before;
  }
});

domTest('File password: Set a password sends it once, checked against the confirm, and the card says Protected', async () => {
  let enabled = false;
  const calls = stubCompanyFile({
    'GET /api/file-lock': () => ({ enabled, companyName: 'Harbor Books LLC' }),
    'POST /api/file-lock': () => ((enabled = true), { enabled: true }),
  });
  await mountCompanyFile();
  await click(button('Set a password'), 'Set a password');
  const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Set file password')) ?? null, 'the password form');
  await typeInto($<HTMLInputElement>('#new-pwd', dlg), 'harbor-2026', 'New password');
  await typeInto($<HTMLInputElement>('#confirm-pwd', dlg), 'harbor-2025', 'Confirm');
  await click(button('Save', dlg), 'Save');
  await until(() => textOf().includes('Passwords do not match') || null, 'the mismatch is said');
  equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/file-lock').length, 0, 'nothing sent while they differ');
  await typeInto($<HTMLInputElement>('#confirm-pwd', dlg), 'harbor-2026', 'Confirm');
  await click(button('Save', dlg), 'Save');
  await until(() => textOf().includes('Protected') && !textOf().includes('Not protected') || null, 'the card says Protected');
  const posts = calls.filter((c) => c.method === 'POST' && c.path === '/api/file-lock');
  equal(posts.length, 1, 'sent once');
  equal(JSON.stringify(posts[0].body), JSON.stringify({ action: 'set', password: 'harbor-2026' }), 'what was sent');
});

// ── Try it on a copy (sandbox) ───────────────────────────────────────────────────────────────────
// Run as the desktop app: the shell is told about the switch and relaunches, so the page does not
// reload itself (in a browser it goes to /dashboard, which would reload the test page).

const SANDBOX_STATUS = {
  active: true, kind: 'sandbox', sourceName: 'Harbor Books LLC', createdAt: '2026-03-02T10:00:00.000Z', trainingName: null,
  realFileFound: true, leftovers: [],
};

function withSandboxShell() {
  const bridge = window as unknown as { bookkeeper?: unknown };
  const before = bridge.bookkeeper;
  const entered: string[] = [];
  const left: Array<{ trainingDir?: string | null }> = [];
  bridge.bookkeeper = {
    isDesktop: true,
    sandbox: {
      entered: async (dir: string) => (entered.push(dir), true),
      left: async (opts: { trainingDir?: string | null }) => (left.push(opts), true),
    },
  };
  return { entered, left, restore: () => void (bridge.bookkeeper = before) };
}

async function mountSandbox(ready: string) {
  await mount(
    <>
      <Toaster />
      <SandboxPage />
    </>,
  );
  await until(() => textOf().includes(ready) || null, 'the sandbox page');
}

domTest('Sandbox: Try it on a copy makes the copy and hands it to the desktop app', async () => {
  const calls = stubFetch({
    'GET /api/sandbox/status': { active: false, kind: null, text: null },
    'GET /api/sandbox': { ...SANDBOX_STATUS, active: false, kind: null, sourceName: null, createdAt: null },
    'POST /api/sandbox': { dir: 'C:/Books/.sandbox/Harbor-copy' },
  });
  const shell = withSandboxShell();
  try {
    await mountSandbox('Practice or test a change without risk');
    await click(button(/Try it on a copy/), 'Try it on a copy');
    await until(() => shell.entered.length === 1 || null, 'the hand-off');
    equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/sandbox').length, 1, 'one copy made');
    equal(shell.entered[0], 'C:/Books/.sandbox/Harbor-copy', 'the shell opens the copy');
  } finally {
    shell.restore();
  }
});

domTest('Sandbox: someone who is not an Admin of every company is told so and has no button', async () => {
  stubFetch({
    'GET /api/sandbox/status': { active: false, kind: null, text: null },
    'GET /api/sandbox': reply(403, { error: 'Only an Admin can do this.', code: 'FORBIDDEN' }),
  });
  await mountSandbox('Only an Admin of every company in this file can make a sandbox copy.');
  check(!button(/Try it on a copy/), 'no start button');
});

domTest('Sandbox: Discard asks first, then goes back to the real books', async () => {
  const calls = stubFetch({
    'GET /api/sandbox/status': { active: true, kind: 'sandbox', text: 'SANDBOX' },
    'GET /api/sandbox': SANDBOX_STATUS,
    'POST /api/sandbox/discard': { ok: true },
  });
  const shell = withSandboxShell();
  try {
    await mountSandbox('You are working in the sandbox');
    await click(button('Discard sandbox'), 'Discard sandbox');
    const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Discard the sandbox?')) ?? null, 'the question');
    equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/sandbox/discard').length, 0, 'nothing discarded before the answer');
    await click(button('Discard sandbox', dlg), 'Discard sandbox in the question');
    await until(() => shell.left.length === 1 || null, 'the hand-off');
    equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/sandbox/discard').length, 1, 'discarded once');
    equal(JSON.stringify(shell.left[0]), JSON.stringify({ trainingDir: null }), 'back to the real books, no training file');
  } finally {
    shell.restore();
  }
});

domTest('Sandbox: Keep as a training file sends the name and hands the training file to the desktop app', async () => {
  const calls = stubFetch({
    'GET /api/sandbox/status': { active: true, kind: 'sandbox', text: 'SANDBOX' },
    'GET /api/sandbox': SANDBOX_STATUS,
    'POST /api/sandbox/keep': (c: FetchCall) => ({ trainingDir: 'C:/Books/Harbor Practice.ironbooks', name: (c.body as { name: string }).name }),
  });
  const shell = withSandboxShell();
  try {
    await mountSandbox('You are working in the sandbox');
    await click(button(/Keep as a training file/), 'Keep as a training file');
    const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Name for the training file')) ?? null, 'the name form');
    equal($<HTMLInputElement>('#sandbox-keep-name', dlg)?.value, 'Harbor Books LLC - Training', 'a name is suggested');
    await typeInto($<HTMLInputElement>('#sandbox-keep-name', dlg), '  ', 'Name');
    await click(button('Keep and go back to my books', dlg), 'Keep');
    await until(() => textOf(dlg).includes('Give the training file a name.') || null, 'a name is asked for');
    equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/sandbox/keep').length, 0, 'nothing sent without a name');
    await typeInto($<HTMLInputElement>('#sandbox-keep-name', dlg), '  Harbor Practice ', 'Name');
    await click(button('Keep and go back to my books', dlg), 'Keep');
    await until(() => shell.left.length === 1 || null, 'the hand-off');
    equal(JSON.stringify(calls.find((c) => c.method === 'POST' && c.path === '/api/sandbox/keep')!.body), JSON.stringify({ name: 'Harbor Practice' }), 'the trimmed name');
    equal(JSON.stringify(shell.left[0]), JSON.stringify({ trainingDir: 'C:/Books/Harbor Practice.ironbooks' }), 'the training file is named to the shell');
  } finally {
    shell.restore();
  }
});

domTest('Sandbox: when the copy could not be kept, the warning is shown before the app leaves', async () => {
  stubFetch({
    'GET /api/sandbox/status': { active: true, kind: 'sandbox', text: 'SANDBOX' },
    'GET /api/sandbox': SANDBOX_STATUS,
    'POST /api/sandbox/keep': { trainingDir: null, name: 'Harbor Practice', warning: 'The copy could not be moved; it is listed under Copies left over.' },
  });
  const shell = withSandboxShell();
  try {
    await mountSandbox('You are working in the sandbox');
    await click(button(/Keep as a training file/), 'Keep as a training file');
    const form = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Name for the training file')) ?? null, 'the name form');
    await click(button('Keep and go back to my books', form), 'Keep');
    const warn = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('The training file could not be saved')) ?? null, 'the warning');
    check(textOf(warn).includes('listed under Copies left over'), "the server's words");
    await settle(100);
    equal(shell.left.length, 0, 'the app waits for the warning to be read');
    await click(button('OK', warn), 'OK');
    await until(() => shell.left.length === 1 || null, 'the hand-off');
    equal(JSON.stringify(shell.left[0]), JSON.stringify({ trainingDir: null }), 'back to the real books, no training file');
  } finally {
    shell.restore();
  }
});

// ── Accountant's Copy ────────────────────────────────────────────────────────────────────────────

const OUT_WITH_ACCOUNTANT = {
  mode: 'client',
  current: {
    id: 'ac1', side: 'client', status: 'outstanding', dividingDate: '2025-12-31', createdAt: '2026-01-05T10:00:00.000Z', openedAt: null,
    exportedAt: null, exportCount: 0, importedAt: null, cancelledAt: null, accountantNote: null, result: null,
  },
  history: [],
  closingDate: null,
};
const NO_COPY = { mode: 'none', current: null, history: [], closingDate: null };
const CHANGES_FILE = { format: 'ironbooks-accountant-changes', formatVersion: 3, copyId: 'ac1', changes: [{ op: 'add', kind: 'journal_entry' }] };
const REVIEW = {
  companyName: 'Harbor Books LLC', dividingDate: '2025-12-31', preparedBy: 'Pat Reyes, CPA', createdAt: '2026-02-01T10:00:00.000Z',
  note: 'Fixed the December accruals.', warnings: [],
  items: [
    { key: 't1', group: 'transaction', op: 'add', kind: 'Journal entry', date: '2025-12-31', title: 'Accrue December rent', amount: '1500.00', before: null, after: ['Rent 1,500.00'], problem: null },
    {
      key: 'n7', group: 'name', op: 'edit', kind: 'Customer', date: null, title: 'Acme Corp', amount: null, before: ['Phone 555-0100'], after: ['Phone 555-0199'],
      problem: 'You changed this customer too.', keepable: true, conflictFields: ['phone'],
    },
  ],
  counts: { added: 1, changed: 1, voided: 0, lists: 1 },
  canImport: false,
  canImportKeepingMine: true,
  closingDate: null,
  needsClosingPassword: false,
  formatVersion: 3,
};
const TRANSFER_INFO = { companyName: 'Harbor Books LLC', dividingDate: '2025-12-31', createdAt: '2026-01-05T10:00:00.000Z', createdBy: 'Dana Owner', journalEntries: 412, users: 2 };
const OPENED = { dataDir: 'C:/Books/Harbor Books LLC (Accountant).ironbooks', companyName: 'Harbor Books LLC', dividingDate: '2025-12-31' };
const TRANSFER_PROTECTED = "This Accountant's Copy transfer file is protected with a password.";
const TRANSFER_WRONG = 'That password does not open this transfer file.';

async function mountAccountantsCopy(ready: string) {
  await mount(
    <>
      <Toaster />
      <AccountantsCopyPage />
    </>,
  );
  await until(() => textOf().includes(ready) || null, "the Accountant's Copy page");
}

domTest("Accountant's Copy: the changes file is reviewed first; a shared edit needs Keep mine; the import sends the same file", async () => {
  let status: unknown = OUT_WITH_ACCOUNTANT;
  const calls = stubFetch({
    'GET /api/accountant-copy': () => status,
    'POST /api/accountant-copy/changes/review': REVIEW,
    'POST /api/accountant-copy/changes/import': () => {
      status = NO_COPY;
      return { applied: { accounts: 0, classes: 0, names: 1, added: 1, changed: 0, voided: 0 }, keptYours: ['Acme Corp (phone)'] };
    },
  });
  await mountAccountantsCopy('Your accountant has a copy of your books');
  await pickFile('input[aria-label="Accountant\'s changes file"]', new File([JSON.stringify(CHANGES_FILE)], 'Changes.ibcx'));
  await until(() => textOf().includes('Review your accountant') || null, 'the review');
  const reviews = calls.filter((c) => c.method === 'POST' && c.path === '/api/accountant-copy/changes/review');
  equal(JSON.stringify(reviews[0]?.body), JSON.stringify(CHANGES_FILE), 'the file is sent for review as it is');
  check(textOf().includes('Fixed the December accruals.') && textOf().includes('Accrue December rent'), 'the note and the changes are shown');
  const importButton = () => button('Import these changes');
  equal(importButton()?.disabled, true, 'nothing can be imported while a shared edit is open');
  check(textOf().includes('Tick "Keep mine"'), 'it says what to do');

  const keepMine = $$<HTMLLabelElement>('label').find((l) => textOf(l).startsWith('Keep mine'));
  check(keepMine, 'missing Keep mine');
  check(textOf(keepMine).includes('(phone)'), 'the field both changed is named');
  await click(keepMine.querySelector('input'), 'Keep mine');
  await until(() => importButton()?.disabled === false || null, 'import allowed once Keep mine is ticked');
  await click(importButton(), 'Import these changes');
  const path = `/api/accountant-copy/changes/import?keep=${encodeURIComponent('n7')}`;
  await until(() => calls.some((c) => c.method === 'POST' && c.path === path) || null, 'the import request');
  equal(JSON.stringify(calls.find((c) => c.method === 'POST' && c.path === path)!.body), JSON.stringify(CHANGES_FILE), 'the import sends the reviewed file');
  await until(() => textOf().includes('Imported: 1 added, 0 changed, 0 voided, 1 list change(s)') || null, 'the result');
  check(textOf().includes('Kept your version: Acme Corp (phone).'), 'what was kept is said');
  await until(() => textOf().includes('Send your books to your accountant') || null, 'the page shows the books unlocked');
});

domTest("Accountant's Copy: a file that is not a changes file is refused on the page and nothing is sent", async () => {
  const calls = stubFetch({ 'GET /api/accountant-copy': OUT_WITH_ACCOUNTANT });
  await mountAccountantsCopy('Your accountant has a copy of your books');
  await pickFile('input[aria-label="Accountant\'s changes file"]', new File(['not json at all'], 'Changes.ibcx'));
  await until(() => textOf().includes("This is not an accountant's changes file (.ibcx).") || null, 'the refusal');
  equal(calls.filter((c) => c.method === 'POST').length, 0, 'nothing sent');
});

domTest("Accountant's Copy: Cancel the copy asks first, then unlocks the books", async () => {
  let status: unknown = OUT_WITH_ACCOUNTANT;
  const calls = stubFetch({
    'GET /api/accountant-copy': () => status,
    'POST /api/accountant-copy/cancel': () => ((status = NO_COPY), { ok: true }),
  });
  await mountAccountantsCopy('Your accountant has a copy of your books');
  await click(button(/Cancel Accountant's Copy/), "Cancel Accountant's Copy");
  const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes("Cancel the Accountant's Copy?")) ?? null, 'the question');
  equal(calls.filter((c) => c.method === 'POST').length, 0, 'nothing sent before the answer');
  await click(button('Cancel the copy', dlg), 'Cancel the copy');
  await until(() => textOf().includes('Send your books to your accountant') || null, 'the books unlocked');
  equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/accountant-copy/cancel').length, 1, 'cancelled once');
});

domTest("Accountant's Copy: a protected transfer file asks for its password, then opens as a new company file", async () => {
  let asks = 0;
  const calls = stubFetch({
    'GET /api/accountant-copy': NO_COPY,
    'POST /api/accountant-copy/open': (c: FetchCall) => {
      if (!c.path.includes('inspect=1')) return { __status: 201, body: OPENED };
      asks++;
      if (asks === 1) return reply(403, { error: TRANSFER_PROTECTED, code: 'FORBIDDEN', details: { passwordRequired: true } });
      if (asks === 2) return reply(403, { error: TRANSFER_WRONG, code: 'FORBIDDEN', details: { passwordRequired: true, wrongPassword: true } });
      return TRANSFER_INFO;
    },
  });
  watchHeaders();
  await mountAccountantsCopy("open a client's Accountant's Copy");
  await pickFile('input[aria-label="Accountant\'s Copy transfer file"]', new File(['IBAC'], 'Company.ibac'));
  const askDialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Protected transfer file')) ?? null;
  let ask = await until(() => askDialog(), 'the password dialog');
  await typeInto($<HTMLInputElement>('input[id$="-pw"]', ask), 'guess', 'Password');
  await click(button('Open', ask), 'Open');
  ask = await until(() => (askDialog() && textOf(askDialog()).includes(TRANSFER_WRONG) ? askDialog() : null), 'the wrong-password message');
  await typeInto($<HTMLInputElement>('input[id$="-pw"]', ask), 'client-gave-me', 'Password');
  await click(button('Open', ask), 'Open');
  const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes("Open this Accountant's Copy?")) ?? null, 'the summary');
  check(textOf(dlg).includes('Harbor Books LLC') && textOf(dlg).includes('412 journal entries') && textOf(dlg).includes('by Dana Owner'), `what is inside: ${textOf(dlg)}`);
  const inspected = headersOf('POST', '/api/accountant-copy/open?inspect=1');
  equal(inspected.length, 3, 'three checks');
  check(!inspected[0].has('x-ironbooks-password'), 'the first carries no password');
  equal(inspected[2].get('x-ironbooks-password'), encodePasswordHeader('client-gave-me'), 'the last carries the right password');
  equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/accountant-copy/open').length, 0, 'nothing opened before the confirm');
  await click(button('Open as a new company file', dlg), 'Open as a new company file');
  const done = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes("Accountant's Copy opened and verified")) ?? null, 'the result');
  const open = calls.filter((c) => c.method === 'POST' && c.path === '/api/accountant-copy/open');
  equal(open.length, 1, 'opened once');
  equal(bytesOf(open[0].body), 'IBAC', 'the same file');
  equal(headersOf('POST', '/api/accountant-copy/open')[0].get('x-ironbooks-password'), encodePasswordHeader('client-gave-me'), 'with the password that opened it');
  check(textOf(done).includes(OPENED.dataDir), 'where it is');
});

runDomTests();
