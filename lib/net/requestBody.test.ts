/**
 * Uploads over 10 MB used to arrive cut off: Next gives a route only the first
 * `experimental.middlewareClientMaxBodySize` bytes of a body when middleware runs (10 MB when the
 * setting is missing), and middleware.ts runs on every /api route. A larger backup being restored
 * then read as "damaged". These tests keep the setting present, equal to the app's own constant,
 * and above every upload limit the app has.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MAX_REQUEST_BODY_BYTES, MAX_REQUEST_BODY_MB, readUpload } from './requestBody';
import { MAX_QB_IMPORT_BODY_BYTES } from '@/lib/services/qbImport';
import { MAX_ATTACHMENT_BYTES } from '@/lib/services/attachments';
import { RECEIPT_MAX_BYTES } from '@/lib/receipts/files';
import { MAX_STATEMENT_BYTES } from '@/lib/services/statementImport';
import { UPLOAD_CHUNK_BYTES } from '@/lib/agent/contract';

const require_ = createRequire(import.meta.url);
const nextConfig = require_(path.join(process.cwd(), 'next.config.js')) as {
  experimental?: { middlewareClientMaxBodySize?: string | number };
};
// Next's own body-cloning code: what a route really receives.
const { getCloneableBody } = require_('next/dist/server/body-streams.js') as {
  getCloneableBody: (readable: NodeJS.ReadableStream, sizeLimit?: number) => { cloneBodyStream(): NodeJS.ReadableStream };
};

const MB = 1024 * 1024;
/** A file sent as base64 inside JSON takes four thirds of its size, plus the rest of the body. */
const asBase64Json = (bytes: number) => Math.ceil((bytes * 4) / 3) + MB;

function configuredBytes(): number {
  const v = nextConfig.experimental?.middlewareClientMaxBodySize;
  if (typeof v === 'number') return v;
  const m = /^(\d+)\s*mb$/i.exec(String(v ?? ''));
  if (!m) throw new Error(`next.config.js experimental.middlewareClientMaxBodySize is ${JSON.stringify(v)}; write it as "<n>mb"`);
  return Number(m[1]) * MB;
}

describe('request body limit (uploads over 10 MB)', () => {
  it('next.config.js sets the limit, equal to MAX_REQUEST_BODY_MB', () => {
    expect(configuredBytes()).toBe(MAX_REQUEST_BODY_BYTES);
    expect(MAX_REQUEST_BODY_MB).toBeGreaterThanOrEqual(256);
  });

  it('is above every upload limit the app has', () => {
    const needs = {
      quickBooksImport: MAX_QB_IMPORT_BODY_BYTES,
      attachment: asBase64Json(MAX_ATTACHMENT_BYTES),
      receipt: asBase64Json(RECEIPT_MAX_BYTES),
      statement: asBase64Json(MAX_STATEMENT_BYTES),
      agentUploadPart: asBase64Json(UPLOAD_CHUNK_BYTES),
    };
    for (const [what, bytes] of Object.entries(needs)) {
      expect(MAX_REQUEST_BODY_BYTES, what).toBeGreaterThan(bytes);
    }
  });

  it("with that limit Next's own code hands a route all of a 12 MB body (10 MB without it)", async () => {
    const { Readable } = await import('node:stream');
    const received = (limit: number | undefined) =>
      new Promise<number>((resolve) => {
        const body = getCloneableBody(Readable.from(Array.from({ length: 12 }, () => Buffer.alloc(MB, 1))), limit);
        body.cloneBodyStream().resume(); // the copy the middleware gets
        let n = 0;
        const forRoute = body.cloneBodyStream();
        forRoute.on('data', (c: Buffer) => (n += c.length));
        forRoute.on('end', () => resolve(n));
      });
    expect(await received(undefined)).toBe(10 * MB); // the defect: cut off
    expect(await received(configuredBytes())).toBe(12 * MB);
  });
});

describe('readUpload', () => {
  const request = (bytes: number, declared: number) =>
    new Request('http://localhost/api/backup', {
      method: 'POST',
      body: new Uint8Array(bytes),
      headers: { 'content-length': String(declared) },
    });

  it('returns the whole body', async () => {
    const got = await readUpload(request(1000, 1000), 'backup');
    expect(got.length).toBe(1000);
  });

  it('a body that arrived shorter than it was sent says so, and says the file is not damaged', async () => {
    await expect(readUpload(request(1000, 5000), 'backup')).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Only part of this backup arrived .* over 256 MB .* not damaged/),
    });
  });

  it('no declared length is not an error', async () => {
    const req = new Request('http://localhost/api/backup', { method: 'POST', body: new Uint8Array(10) });
    req.headers.delete('content-length');
    expect((await readUpload(req)).length).toBe(10);
  });
});
