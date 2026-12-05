/**
 * Import fix plan, package C, Phase 6: POST /api/qb-import/open-items refuses an upload that is
 * too large before it reads it, like the other QuickBooks import routes, and answers a file that
 * did not arrive whole with a plain 400.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ({ db: null, companyId: 'x', userId: 'u' })) }));
import { POST } from '@/app/api/qb-import/open-items/route';
import { MAX_QB_IMPORT_BODY_BYTES } from '@/lib/services/qbImport';

/** A request as the route sees it; `read` counts how often the body was read. */
function request(body: unknown, contentLength: number | null) {
  const text = JSON.stringify(body);
  let read = 0;
  const req = {
    headers: new Headers(contentLength === null ? {} : { 'content-length': String(contentLength) }),
    text: async () => {
      read++;
      return text;
    },
    json: async () => {
      read++;
      return JSON.parse(text);
    },
  } as unknown as NextRequest;
  return { req, read: () => read };
}

describe('POST /api/qb-import/open-items', () => {
  it('a body larger than the import routes accept is refused with 413 and is never read', async () => {
    const { req, read } = request({ action: 'preview' }, MAX_QB_IMPORT_BODY_BYTES + 1);
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'The file is larger than 60 MB.', code: 'VALIDATION' });
    expect(read()).toBe(0);
  });

  it('a file that is not base64 text is a 400 with a plain message, not "does not look like a report"', async () => {
    const { req } = request({ action: 'preview', file: { name: 'open-invoices.csv', data: 'VHlwZSxEYXRl<html>502 Bad Gateway</html>' } }, 200);
    const res = await POST(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('The file did not arrive whole. Choose it again.');
  });

  it('a body at the limit is read as before (an empty one asks for a file)', async () => {
    const { req, read } = request({ action: 'preview' }, MAX_QB_IMPORT_BODY_BYTES);
    const res = await POST(req);
    expect(read()).toBe(1);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Choose a report file or enter the balances.');
  });
});
