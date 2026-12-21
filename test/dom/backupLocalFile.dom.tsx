// Gap audit F45-01: a backup over 256 MB could be made but never restored Into the Open Company.
// The desktop shell handed the Back Up and Restore page the whole file, and the page posted it;
// Next.js cuts every request body off at 256 MB. The shell now names the file with a ticket
// (electron/localFileTicket.js), the page sends only that ticket for the preview and the restore,
// and the server reads the file from disk. A file picked on the page itself that is too large to
// send is not sent: the page says to open it from the desktop app's File menu instead.
import * as React from 'react';
import BackupPage from '@/app/backup/page';
import { Toaster } from '@/components/ui';
import { LOCAL_FILE_HEADER, MAX_REQUEST_BODY_BYTES } from '@/lib/net/requestBody';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';

const TICKET = 'v1.payload.signature';
const PREVIEW = {
  backupDate: '2026-12-01',
  appVersion: '1.8.15',
  label: null,
  sizeBytes: 300 * 1024 * 1024,
  companies: [{ name: 'Big Bakery', transactions: 12, invoices: 3, bills: 2, lastTransactionDate: '2026-11-30', trialBalance: null }],
  balanced: true,
  problems: [],
};

interface Sent {
  method: string;
  path: string;
  headers: Record<string, string>;
  hasBody: boolean;
}

/** Stub the server, and record what each request carried (headers, whether it had a body). */
function serve(routes: Parameters<typeof stubFetch>[0]): Sent[] {
  stubFetch(routes);
  const answered = window.fetch;
  const sent: Sent[] = [];
  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.href);
    const pathname = url.protocol === 'file:' ? url.pathname.replace(/^\/[A-Za-z]:/, '') : url.pathname;
    sent.push({
      method: (init?.method ?? 'GET').toUpperCase(),
      path: `${pathname}${url.search}`,
      headers: Object.fromEntries(new Headers(init?.headers ?? {}).entries()),
      hasBody: init?.body != null,
    });
    return answered(input, init);
  }) as typeof window.fetch;
  return sent;
}

const posts = (sent: Sent[], path: string) => sent.filter((s) => s.method === 'POST' && s.path === path);

domTest('Into the Open Company: the backup the shell names is previewed and restored by its ticket, with no bytes sent', async () => {
  const sent = serve({
    'POST /api/backups/preview': PREVIEW,
    // Refused, so the page does not reload itself in the middle of the test.
    'POST /api/backup': { __status: 409, body: { error: 'Someone else is signed in.' } },
  });
  const asked: string[] = [];
  (window as unknown as { bookkeeper?: unknown }).bookkeeper = {
    backup: {
      takePending: async (token: string) => {
        asked.push(token);
        return token === 'tok-1' ? { name: 'Big backup.bka', ticket: TICKET } : null;
      },
    },
  };
  window.history.replaceState(null, '', `${window.location.pathname}?restore=tok-1`);
  try {
    await mount(
      <>
        <Toaster />
        <BackupPage />
      </>,
    );
    await until(() => textOf().includes('Big Bakery'), 'the preview of the named backup');
    equal(asked[0], 'tok-1', 'the page asked the shell for the backup by its token');
    const [preview] = posts(sent, '/api/backups/preview');
    check(preview, 'a preview was asked for');
    equal(preview.headers[LOCAL_FILE_HEADER], TICKET, 'the preview names the backup by its ticket');
    check(!preview.hasBody, 'the preview sends no bytes');

    await click(await until(() => button('Restore this backup'), 'Restore this backup'), 'Restore this backup');
    await until(() => posts(sent, '/api/backup').length === 1, 'the restore request');
    const [restore] = posts(sent, '/api/backup');
    equal(restore.headers[LOCAL_FILE_HEADER], TICKET, 'the restore names the backup by its ticket');
    check(!restore.hasBody, 'the restore sends no bytes');
    await until(() => textOf().includes('Someone else is signed in.'), "the server's answer is shown");
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
    delete (window as unknown as { bookkeeper?: unknown }).bookkeeper;
    await unmount();
  }
});

domTest('Restore from File: a backup too large to send is not sent, and the page says how to open it', async () => {
  const sent = serve({ 'POST /api/backups/preview': PREVIEW });
  await mount(
    <>
      <Toaster />
      <BackupPage />
    </>,
  );
  const choose = await until(() => button('Restore from File…'), 'Restore from File…');
  const input = choose.previousElementSibling as HTMLInputElement | null;
  check(input && input.type === 'file', 'the file input of Restore from File');
  // A picked file over the limit (its size only: nothing that large is made here).
  const big = new File(['x'], 'Huge backup.bka');
  Object.defineProperty(big, 'size', { value: MAX_REQUEST_BODY_BYTES + 1 });
  Object.defineProperty(input, 'files', { value: [big], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  await until(() => textOf().includes('cannot be sent from this page'), 'the too-large message');
  check(textOf().includes('File > Open or Restore Company'), 'it says how to open it instead');
  equal(posts(sent, '/api/backups/preview').length, 0, 'nothing was sent for the preview');
  const restore = button('Restore this backup');
  check(restore && restore.disabled, 'Restore this backup cannot be pressed');
  check($('[role="dialog"]'), 'the preview window says so');
});

runDomTests();
