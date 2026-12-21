/**
 * The multi-user proxy (electron/hosting.js createProxyHandler) and large request bodies.
 *
 * Next.js copies a request body into memory, up to next.config.js middlewareClientMaxBodySize
 * (256 MB), before middleware.ts or any route has looked at who sent it. Before this, a device on
 * the tailnet or office network that had never signed in could make the host hold 256 MB per
 * request (the route's own sign-in check ran only after the copy). Now the proxy forwards a body
 * over 1 MB, or one of unknown length, only once the app server says the device has signed in (or,
 * on the phone receipt link, that the link is good), and refuses one over the app server's limit.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { MAX_REQUEST_BODY_BYTES } from '@/lib/net/requestBody';
import { API_ROUTE_PERMISSIONS } from '@/lib/permissions/routes';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const hosting = require('../electron/hosting.js');
const { createProxyHandler, BODY_LIMITS } = hosting as {
  createProxyHandler: (port: number, opts: Record<string, unknown>) => http.RequestListener;
  BODY_LIMITS: { max: number; unchecked: number };
};

const MB = 1024 * 1024;
const SECRET = 'c3'.repeat(32);

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; bytes: number; complete: boolean };

const servers: http.Server[] = [];
afterAll(async () => {
  for (const s of servers) s.closeAllConnections?.();
  await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r(null)))));
});

function listen(server: http.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** A stand-in for the app server: who is signed in, which phone links are good, and what arrived. */
async function appServer() {
  const seen: Seen[] = [];
  const port = await listen(
    http.createServer((req, res) => {
      const entry: Seen = { method: req.method || '', url: req.url || '', headers: req.headers, bytes: 0, complete: false };
      seen.push(entry);
      req.on('data', (c: Buffer) => (entry.bytes += c.length));
      req.on('aborted', () => (entry.complete = false));
      req.on('end', () => {
        entry.complete = true;
        const json = (status: number, body: unknown, extra: Record<string, string> = {}) => {
          res.writeHead(status, { 'content-type': 'application/json', ...extra });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'GET' && req.url === '/api/auth/me') {
          if (/bka_session=broken/.test(String(req.headers.cookie))) return json(500, { error: 'Something went wrong.' });
          return json(200, /bka_session=good/.test(String(req.headers.cookie)) ? { id: 'u1', email: 'a@b.c' } : null);
        }
        if (req.method === 'GET' && req.url === '/api/receipts/mobile/goodlink') return json(200, { companyName: 'Acme', remaining: 5 });
        if (req.method === 'GET' && req.url === '/api/receipts/mobile/badlink') {
          return json(404, { error: 'This upload link is not valid.', code: 'invalid' });
        }
        if (req.method === 'GET' && req.url === '/api/receipts/mobile/busylink') {
          return json(429, { error: 'Too many attempts.' }, { 'retry-after': '120' });
        }
        json(200, { received: entry.bytes });
      });
    }),
  );
  return { port, seen, posts: () => seen.filter((s) => s.method !== 'GET') };
}

async function proxyTo(upstreamPort: number, extra: Record<string, unknown> = {}) {
  return listen(http.createServer(createProxyHandler(upstreamPort, { secure: false, proxySecret: SECRET, ...extra })));
}

async function post(proxyPort: number, path: string, bytes: number, cookie?: string) {
  const res = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', ...(cookie ? { cookie } : {}) },
    body: Buffer.alloc(bytes, 7),
  });
  return { status: res.status, body: await res.text(), headers: res.headers };
}

/** A body sent in chunks with no Content-Length (Transfer-Encoding: chunked). */
function postChunked(proxyPort: number, path: string, chunks: number, chunkBytes: number, cookie?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: 'POST', path, headers: cookie ? { cookie } : {} },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode || 0, body }));
      },
    );
    req.on('error', reject);
    let i = 0;
    const next = () => {
      while (i < chunks) {
        i++;
        if (!req.write(Buffer.alloc(chunkBytes, 1))) return void req.once('drain', next);
      }
      req.end();
    };
    next();
  });
}

describe('proxy body limits', () => {
  it("refuses at the app server's own limit, and lets only a small form through before sign-in", () => {
    expect(BODY_LIMITS.max).toBe(MAX_REQUEST_BODY_BYTES);
    expect(BODY_LIMITS.unchecked).toBeLessThanOrEqual(MB);
    // Big enough for every form that works before sign-in (an email, a password, a recovery key).
    expect(BODY_LIMITS.unchecked).toBeGreaterThanOrEqual(64 * 1024);
  });

  it('every route that takes a body without a sign-in is a small form, or the phone receipt link the proxy checks', () => {
    // A new public route that takes a file needs the proxy taught about it (electron/hosting.js
    // uploadCheck), or a teammate's device that has not signed in cannot send it more than 1 MB.
    const smallForms = new Set([
      '/api/auth/login',
      '/api/auth/logout',
      '/api/auth/signup',
      '/api/auth/request-reset',
      '/api/auth/reset',
      '/api/auth/recover',
      '/api/unlock',
      '/api/unlock/admin',
      '/api/portal/login',
      '/api/portal/logout',
      // Only the desktop shell on this computer (its internal token, which the proxy strips).
      '/api/agent/service',
      '/api/company-file/close',
      '/api/company-file/save-as',
    ]);
    const publicWithBody = Object.entries(API_ROUTE_PERMISSIONS)
      .filter(([, rules]) => Object.entries(rules).some(([m, rule]) => m !== 'GET' && rule === 'public'))
      .map(([route]) => route);
    const others = publicWithBody.filter((r) => !smallForms.has(r));
    expect(others).toEqual(['/api/receipts/mobile/[token]']);
  });
});

describe('proxy: a large body goes on only from a device that has signed in', () => {
  it('a device that has not signed in cannot send 3 MB: refused, and the app server never gets the body', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);
    const r = await post(proxyPort, '/api/backup', 3 * MB);
    expect(r.status).toBe(403);
    // The words the app server itself uses, so the app's pages send the person to sign in.
    expect(JSON.parse(r.body)).toEqual({ error: 'Authentication required.', code: 'FORBIDDEN' });
    expect(app.posts()).toEqual([]);
    // The app server was asked who the device is, with the proxy's own stamps and no body.
    const asked = app.seen.find((s) => s.url === '/api/auth/me');
    expect(asked?.method).toBe('GET');
    expect(asked?.headers['x-bka-remote-addr']).toBe('127.0.0.1');
    expect(asked?.headers['sec-bka-proxy']).toBe('1');
    expect(asked?.headers['x-bka-proxy-secret']).toBe(SECRET);
    expect(asked?.headers['content-length']).toBeUndefined();
    expect(asked?.headers['transfer-encoding']).toBeUndefined();
  });

  it('a forged session cookie does not count: the app server decides', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);
    const r = await post(proxyPort, '/api/portable/restore', 2 * MB, 'bka_session=forged');
    expect(r.status).toBe(403);
    expect(app.posts()).toEqual([]);
  });

  it('a signed-in device sends 3 MB whole', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);
    const r = await post(proxyPort, '/api/backup', 3 * MB, 'bka_session=good');
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ received: 3 * MB });
    const [sent] = app.posts();
    expect(sent).toMatchObject({ url: '/api/backup', bytes: 3 * MB, complete: true });
    expect(sent.headers['cookie']).toBe('bka_session=good');
  });

  it('a small form goes straight through before sign-in, with no question first', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);
    const r = await post(proxyPort, '/api/auth/login', 400);
    expect(r.status).toBe(200);
    expect(app.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['POST /api/auth/login']);
    expect(app.posts()[0].bytes).toBe(400);
  });

  it('a body over the limit is refused at once, signed in or not, without asking or forwarding', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);
    // Claim 300 MB, send a few bytes: the answer comes without the rest.
    const answer = await new Promise<string>((resolve, reject) => {
      let text = '';
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(
          'POST /api/accountant-copy/open HTTP/1.1\r\n' +
            'Host: 100.64.0.1:47800\r\n' +
            'Cookie: bka_session=good\r\n' +
            `Content-Length: ${300 * MB}\r\n\r\n` +
            'PK\u0003\u0004',
        );
      });
      // Without the limit the proxy waits for the rest of the 300 MB: give up rather than hang.
      sock.setTimeout(10_000, () => sock.destroy());
      sock.on('data', (d) => (text += d.toString()));
      sock.on('close', () => resolve(text));
      sock.on('error', (e) => (text ? resolve(text) : reject(e)));
    });
    expect(answer).toMatch(/^HTTP\/1\.1 413/);
    expect(answer.toLowerCase()).toContain('connection: close');
    expect(answer).toContain('over 256 MB');
    expect(answer).toContain('File > Open or Restore Company');
    expect(app.seen).toEqual([]);
  });

  it('a body of unknown length is held to the same rule: refused before sign-in, counted after it', async () => {
    const app = await appServer();
    const small = { max: 64 * 1024, unchecked: 1024 };
    const proxyPort = await proxyTo(app.port, { bodyLimits: small });

    const before = await postChunked(proxyPort, '/api/backup', 4, 8 * 1024);
    expect(before.status).toBe(403);
    expect(app.posts()).toEqual([]);

    const within = await postChunked(proxyPort, '/api/backup', 4, 8 * 1024, 'bka_session=good');
    expect(within.status).toBe(200);
    expect(JSON.parse(within.body)).toEqual({ received: 32 * 1024 });

    const over = await postChunked(proxyPort, '/api/backup', 40, 8 * 1024, 'bka_session=good');
    expect(over.status).toBe(413);
    // What reached the app server was cut off before the end, never the whole 320 KB.
    const last = app.posts().at(-1)!;
    expect(last.bytes).toBeLessThan(40 * 8 * 1024);
  });

  it('the phone receipt link: a good link sends its photo; a bad or busy one gets the app server\'s answer and sends nothing', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);

    const good = await post(proxyPort, '/api/receipts/mobile/goodlink', 3 * MB);
    expect(good.status).toBe(200);
    expect(app.posts()).toMatchObject([{ url: '/api/receipts/mobile/goodlink', bytes: 3 * MB }]);
    // The link was checked, not a sign-in.
    expect(app.seen.some((s) => s.url === '/api/auth/me')).toBe(false);

    const bad = await post(proxyPort, '/api/receipts/mobile/badlink', 3 * MB);
    expect(bad.status).toBe(404);
    expect(JSON.parse(bad.body)).toEqual({ error: 'This upload link is not valid.', code: 'invalid' });

    const busy = await post(proxyPort, '/api/receipts/mobile/busylink', 3 * MB);
    expect(busy.status).toBe(429);
    expect(busy.headers.get('retry-after')).toBe('120');

    expect(app.posts().map((p) => p.url)).toEqual(['/api/receipts/mobile/goodlink']);
  });

  it('an app server that fails to answer the question is not taken for "not signed in"', async () => {
    const app = await appServer();
    const proxyPort = await proxyTo(app.port);
    const r = await post(proxyPort, '/api/backup', 2 * MB, 'bka_session=broken');
    // Not 403 "Authentication required.", which would send a signed-in teammate to the sign-in page.
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body).error).toMatch(/could not check this sign-in/);
    expect(app.posts()).toEqual([]);
  });

  it('when the app server cannot answer the question, nothing is forwarded', async () => {
    // A port nothing listens on.
    const probe = await listen(http.createServer());
    await new Promise((r) => servers.pop()!.close(() => r(null)));
    const proxyPort = await proxyTo(probe);
    const r = await post(proxyPort, '/api/backup', 2 * MB, 'bka_session=good');
    expect(r.status).toBe(502);
    expect(r.body).toBe('The Ironbooks host is not responding.');
  });
});
