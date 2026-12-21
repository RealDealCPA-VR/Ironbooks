/**
 * A backup, portable company file or Accountant's Copy larger than one request may carry
 * (MAX_REQUEST_BODY_MB, 256) could be made but never opened: Next.js cuts every body off there.
 * The desktop shell now names such a file with a ticket signed with its per-launch secret
 * (electron/localFileTicket.js) and the server reads it from disk (lib/net/localFile.ts).
 *
 * These tests: a file over 256 MB is read whole; only a ticket signed with this launch's secret
 * counts, and only for the shell or the Ironbooks window on this computer; a file that changed,
 * went away or is over 2 GB is refused in plain words; with no ticket the body is read as before.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { LOCAL_FILE_HEADER, MAX_REQUEST_BODY_BYTES } from './requestBody';
import { MAX_LOCAL_FILE_BYTES, readUploadOrLocalFile } from './localFile';
import { REMOTE_ADDR_HEADER } from './requestInfo';

const ticketLib = createRequire(import.meta.url)('../../electron/localFileTicket.js') as {
  LOCAL_FILE_HEADER: string;
  TICKET_TTL_MS: number;
  makeTicket: (secret: string, filePath: string, opts?: { now?: number; ttlMs?: number }) => string;
  readTicket: (secret: string | undefined, ticket: string, opts?: { now?: number }) => { path: string; size: number; mtimeMs: number } | null;
  readHead: (filePath: string, bytes?: number) => Buffer;
};

const DIR = path.resolve(process.cwd(), '.bookkeeper-data', `test-gf-B002-local-file-${process.pid}`);
/** The shell's per-launch ticket key (BKA_FILE_TICKET_SECRET) and its internal token. */
const SECRET = 'gf-b002-ticket-secret';
const INTERNAL = 'gf-b002-internal-token';
const MB = 1024 * 1024;

function request(headers: Record<string, string>, body?: Uint8Array) {
  return new Request('http://127.0.0.1/api/backup', { method: 'POST', headers, body: body ? new Blob([new Uint8Array(body)]) : null });
}
const named = (file: string, extra: Record<string, string> = {}) => request({ [LOCAL_FILE_HEADER]: ticketLib.makeTicket(SECRET, file), ...extra });

describe('a file the desktop shell names instead of sending', () => {
  let small: string;
  beforeAll(() => {
    fs.rmSync(DIR, { recursive: true, force: true });
    fs.mkdirSync(DIR, { recursive: true });
    small = path.join(DIR, 'small.bka');
    fs.writeFileSync(small, Buffer.from('IRONBOOKS-PROTECTED\nrest of the file'));
    process.env.BKA_FILE_TICKET_SECRET = SECRET;
    process.env.BKA_INTERNAL_TOKEN = INTERNAL;
  });
  afterAll(() => {
    delete process.env.BKA_FILE_TICKET_SECRET;
    delete process.env.BKA_INTERNAL_TOKEN;
    vi.restoreAllMocks();
    fs.rmSync(DIR, { recursive: true, force: true });
  });

  it('the shell and the pages use the same header', () => {
    expect(ticketLib.LOCAL_FILE_HEADER).toBe(LOCAL_FILE_HEADER);
  });

  it('a file larger than one request may carry is read whole', async () => {
    const big = path.join(DIR, 'big.bkp');
    const fd = fs.openSync(big, 'w');
    try {
      fs.ftruncateSync(fd, MAX_REQUEST_BODY_BYTES + MB);
      fs.writeSync(fd, Buffer.from('end'), 0, 3, MAX_REQUEST_BODY_BYTES + MB - 3);
    } finally {
      fs.closeSync(fd);
    }
    try {
      const got = await readUploadOrLocalFile(named(big), 'company file');
      expect(got.length).toBe(MAX_REQUEST_BODY_BYTES + MB);
      expect(got.subarray(got.length - 3).toString()).toBe('end');
    } finally {
      fs.rmSync(big, { force: true });
    }
  }, 60_000);

  it('with no ticket, the request body as before', async () => {
    expect((await readUploadOrLocalFile(request({}, new Uint8Array(12)))).length).toBe(12);
  });

  it('only a ticket signed with this launch\'s secret, still good, counts', async () => {
    expect((await readUploadOrLocalFile(named(small))).toString()).toContain('rest of the file');
    const forged = ticketLib.makeTicket('another-launch', small);
    await expect(readUploadOrLocalFile(request({ [LOCAL_FILE_HEADER]: forged }), 'backup')).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Choose it again/),
    });
    // A ticket whose named path was swapped keeps its old signature: refused.
    const [v, payload, sig] = ticketLib.makeTicket(SECRET, small).split('.');
    const swapped = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    swapped.p = path.join(DIR, 'elsewhere.bka');
    const tampered = `${v}.${Buffer.from(JSON.stringify(swapped)).toString('base64url')}.${sig}`;
    expect(ticketLib.readTicket(SECRET, tampered)).toBeNull();
    const old = ticketLib.makeTicket(SECRET, small, { now: Date.now() - ticketLib.TICKET_TTL_MS - 1000 });
    expect(ticketLib.readTicket(SECRET, old)).toBeNull();
    await expect(readUploadOrLocalFile(request({ [LOCAL_FILE_HEADER]: old }))).rejects.toMatchObject({ code: 'VALIDATION' });
    for (const junk of ['', 'v1', 'v1.a.b', 'x'.repeat(20_000)]) expect(ticketLib.readTicket(SECRET, junk)).toBeNull();
    expect(ticketLib.readTicket(undefined, ticketLib.makeTicket(SECRET, small))).toBeNull();
  });

  it('never through multi-user hosting; the shell itself always', async () => {
    await expect(readUploadOrLocalFile(named(small, { [REMOTE_ADDR_HEADER]: '100.64.0.9' }), 'backup')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const shell = named(small, { [REMOTE_ADDR_HEADER]: '100.64.0.9', 'x-bka-internal': INTERNAL });
    expect((await readUploadOrLocalFile(shell)).length).toBeGreaterThan(0);
    // A ticket signed with the internal token instead of the ticket key is no ticket.
    const wrongKey = request({ [LOCAL_FILE_HEADER]: ticketLib.makeTicket(INTERNAL, small), 'x-bka-internal': INTERNAL });
    await expect(readUploadOrLocalFile(wrongKey)).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('a server the shell did not start (next dev) has no ticket key and accepts no ticket', async () => {
    delete process.env.BKA_FILE_TICKET_SECRET;
    try {
      await expect(readUploadOrLocalFile(named(small))).rejects.toMatchObject({ code: 'VALIDATION' });
    } finally {
      process.env.BKA_FILE_TICKET_SECRET = SECRET;
    }
  });

  it('a file that changed or went away after it was chosen is refused', async () => {
    const file = path.join(DIR, 'changing.bka');
    fs.writeFileSync(file, 'first');
    const req = named(file);
    fs.writeFileSync(file, 'second, longer');
    await expect(readUploadOrLocalFile(req, 'backup')).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/changed after it was chosen/) });
    const gone = named(file);
    fs.rmSync(file);
    await expect(readUploadOrLocalFile(gone, 'backup')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('a file over 2 GB is refused before it is read', async () => {
    const huge = path.join(DIR, 'huge.bka');
    fs.writeFileSync(huge, 'x');
    const size = MAX_LOCAL_FILE_BYTES + 1;
    const real = fs.statSync(huge);
    const asHuge = Object.assign(Object.create(Object.getPrototypeOf(real)), real, { size });
    const statSync = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike) => (String(p) === huge ? asHuge : real)) as never);
    const req = named(huge);
    statSync.mockRestore();
    const stat = vi.spyOn(fs.promises, 'stat').mockResolvedValue(asHuge);
    const readFile = vi.spyOn(fs.promises, 'readFile');
    try {
      await expect(readUploadOrLocalFile(req, 'backup')).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/up to 2 GB/) });
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
      readFile.mockRestore();
    }
  });

  it('readHead reads only the start (enough to tell a password-protected file)', () => {
    expect(ticketLib.readHead(small, 20).toString()).toBe('IRONBOOKS-PROTECTED\n');
  });
});
