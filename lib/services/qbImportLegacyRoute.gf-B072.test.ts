/**
 * Gap audit 2026-12-20, batch B072 (F43-09, F28-10): POST /api/qb-import, the older address of the
 * QuickBooks list import, imported IIF with none of the options the Import screen's route
 * (POST /api/import/qb) passes (open items, opening balances, replacing the starter chart) and took
 * only customer and vendor CSV files. No screen calls it, but agents (operation qb-import) still
 * do, so it now runs the same handler. This sends the same bodies to both addresses, with the
 * import services stubbed, and checks the services are called the same way and the answers match.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { ServiceError } from './_base';

vi.mock('@/lib/context', () => ({
  getServerContext: vi.fn(async () => ({ db: {}, companyId: 'company-1', userId: 'user-1' })),
}));
vi.mock('@/lib/services/sessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/sessions')>()),
  assertExclusiveAccess: vi.fn(async () => {}),
}));
vi.mock('@/lib/services/qbImport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/qbImport')>()),
  importIIF: vi.fn(async () => ({ service: 'iif' })),
  importCustomersCSV: vi.fn(async () => ({ service: 'customers-csv' })),
  importVendorsCSV: vi.fn(async () => ({ service: 'vendors-csv' })),
  importItemsCSV: vi.fn(async () => ({ service: 'items-csv' })),
  importAccountsCSV: vi.fn(async () => ({ service: 'accounts-csv' })),
  importListXlsx: vi.fn(async () => ({ service: 'xlsx' })),
}));

import { POST as legacyPOST } from '@/app/api/qb-import/route';
import { POST as importPOST } from '@/app/api/import/qb/route';
import { assertExclusiveAccess } from '@/lib/services/sessions';
import {
  MAX_QB_IMPORT_BODY_BYTES,
  importAccountsCSV,
  importIIF,
  importItemsCSV,
  importListXlsx,
} from '@/lib/services/qbImport';

type Handler = (req: NextRequest) => Promise<Response>;

const send = (handler: Handler, path: string, body: unknown, headers: Record<string, string> = {}) =>
  handler(
    new NextRequest(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
const legacy = (body: unknown, headers?: Record<string, string>) => send(legacyPOST, '/api/qb-import', body, headers);
const current = (body: unknown, headers?: Record<string, string>) => send(importPOST, '/api/import/qb', body, headers);

const IIF = '!ACCNT\tNAME\tACCNTTYPE\tOBAMOUNT\nACCNT\tChecking\tBANK\t1500.00\n';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertExclusiveAccess).mockResolvedValue(undefined);
});

/** The same body to both addresses: the same status, the same answer, the same service call. */
async function sameOnBoth(body: unknown, service: { mock: { calls: unknown[][] } }) {
  const a = await current(body);
  const before = service.mock.calls.length;
  const b = await legacy(body);
  expect(b.status).toBe(a.status);
  expect(await b.json()).toEqual(await a.json());
  if (a.status === 200) {
    expect(service.mock.calls.length).toBe(before + 1);
    expect(service.mock.calls[before].slice(1)).toEqual(service.mock.calls[before - 1].slice(1));
  }
}

describe('POST /api/qb-import runs the Import screen\'s import (POST /api/import/qb)', () => {
  it('an IIF import keeps the opening balances, their date and the starter-chart choice', async () => {
    const res = await legacy({
      format: 'iif',
      content: IIF,
      postOpeningBalances: true,
      openingBalanceDate: '2026-01-01',
      replaceStarterChart: true,
    });
    expect(res.status).toBe(200);
    // It used to be importIIF(ctx, content) with no options at all.
    expect(importIIF).toHaveBeenCalledWith(expect.anything(), IIF, {
      openItems: undefined,
      postOpeningBalances: true,
      openingBalanceDate: '2026-01-01',
      replaceStarterChart: true,
    });
    expect(assertExclusiveAccess).toHaveBeenCalledWith(expect.anything(), 'Import');
  });

  it('an IIF import can bring open invoices and bills in as documents', async () => {
    await legacy({ format: 'iif', content: IIF, openItems: { asDocuments: true } });
    expect(vi.mocked(importIIF).mock.calls[0][2]).toMatchObject({ openItems: { asDocuments: true, alreadyInGl: true } });
  });

  it('takes item and account CSV files and .xlsx lists, as the Import screen does', async () => {
    const items = await legacy({ format: 'csv', kind: 'items', content: 'Name\nWidget\n', mapping: { name: 'Name' } });
    expect(items.status).toBe(200);
    expect(importItemsCSV).toHaveBeenCalledWith(expect.anything(), 'Name\nWidget\n', { name: 'Name' });

    await legacy({ format: 'csv', kind: 'accounts', content: 'Account\nCash\n', replaceStarterChart: true });
    expect(importAccountsCSV).toHaveBeenCalledWith(expect.anything(), 'Account\nCash\n', {}, { replaceStarterChart: true });

    const xlsx = await legacy({ format: 'xlsx', kind: 'customers', data: Buffer.from('PK\u0003\u0004').toString('base64'), mapping: { displayName: 'Name' } });
    expect(xlsx.status).toBe(200);
    expect(importListXlsx).toHaveBeenCalledTimes(1);
  });

  it('answers the same as POST /api/import/qb, body for body', async () => {
    await sameOnBoth({ format: 'iif', content: IIF, replaceStarterChart: true }, vi.mocked(importIIF));
    await sameOnBoth({ format: 'iif', content: IIF, openItems: { asDocuments: true, alreadyInGl: false } }, vi.mocked(importIIF));
    await sameOnBoth({ format: 'csv', kind: 'accounts', content: 'Account\nCash\n', mapping: { name: 'Account' } }, vi.mocked(importAccountsCSV));
    // Refusals too: an unknown list, no content, an unknown format.
    await sameOnBoth({ format: 'csv', kind: 'employees', content: 'Name\nPat\n' }, vi.mocked(importIIF));
    await sameOnBoth({ format: 'iif' }, vi.mocked(importIIF));
    await sameOnBoth({ format: 'qbw', content: 'x' }, vi.mocked(importIIF));
  });

  it('refuses an oversized upload before reading it, and imports nothing without single-user access', async () => {
    const big = await legacy({ format: 'iif', content: IIF }, { 'content-length': String(MAX_QB_IMPORT_BODY_BYTES + 1) });
    expect(big.status).toBe(413);
    vi.mocked(assertExclusiveAccess).mockRejectedValueOnce(
      new ServiceError('CONFLICT', 'Others are working in this company.', { requiresSingleUser: true }),
    );
    const busy = await legacy({ format: 'iif', content: IIF });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: 'CONFLICT', details: { requiresSingleUser: true } });
    expect(importIIF).not.toHaveBeenCalled();
  });

  it('checks its own route-map entry in its own file, and a refusal there is a 403 that imports nothing', async () => {
    // lib/permissions/routes.test.ts and the agent registry read the check off this route's file.
    const src = (await import('node:fs')).readFileSync(
      (await import('node:path')).join(process.cwd(), 'app', 'api', 'qb-import', 'route.ts'),
      'utf8',
    );
    expect(src).toMatch(/getServerContext\s*\(/);
    const { getServerContext } = await import('@/lib/context');
    vi.mocked(getServerContext).mockRejectedValueOnce(new ServiceError('FORBIDDEN', 'You do not have access to File Utilities.'));
    const res = await legacy({ format: 'iif', content: IIF });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FORBIDDEN' });
    expect(importIIF).not.toHaveBeenCalled();
  });
});
