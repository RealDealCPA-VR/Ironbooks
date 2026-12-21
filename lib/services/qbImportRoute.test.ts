/**
 * Gap audit F59-04: POST /api/import/qb — the QuickBooks list import the Import screen uses
 * (app/qb-import/ListImport.tsx) — had no test of its own. This checks the route's dispatch with
 * the import services stubbed: IIF / CSV / .xlsx go to the right service with the right options,
 * the .xlsx preview returns the first ten rows without taking the file for itself, an oversized
 * upload is refused with 413 before it is read, open invoices / bills default to "already in the
 * ledger", and an import refused for want of single-user access imports nothing.
 * The services themselves are tested in qbImport*.test.ts.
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
  // importBodyTooLarge stays the real one, so the 413 below is the real limit.
  ...(await importOriginal<typeof import('@/lib/services/qbImport')>()),
  importIIF: vi.fn(async () => ({ service: 'iif' })),
  importCustomersCSV: vi.fn(async () => ({ service: 'customers-csv' })),
  importVendorsCSV: vi.fn(async () => ({ service: 'vendors-csv' })),
  importItemsCSV: vi.fn(async () => ({ service: 'items-csv' })),
  importAccountsCSV: vi.fn(async () => ({ service: 'accounts-csv' })),
  importListXlsx: vi.fn(async () => ({ service: 'xlsx' })),
  xlsxRows: vi.fn(() => ({
    headers: ['Name', 'Email'],
    rows: Array.from({ length: 12 }, (_, i) => ({ Name: `Customer ${i + 1}`, Email: '' })),
    sheet: 'Customers',
  })),
}));

import { POST } from '@/app/api/import/qb/route';
import { assertExclusiveAccess } from '@/lib/services/sessions';
import {
  MAX_QB_IMPORT_BODY_BYTES,
  importAccountsCSV,
  importCustomersCSV,
  importIIF,
  importItemsCSV,
  importListXlsx,
  importVendorsCSV,
  xlsxRows,
} from '@/lib/services/qbImport';

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new NextRequest('http://localhost/api/import/qb', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );

const IIF = '!CUST\tNAME\nCUST\tAcme\n';
const XLSX_BYTES = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
const XLSX_B64 = Buffer.from(XLSX_BYTES).toString('base64');

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertExclusiveAccess).mockResolvedValue(undefined);
});

describe('POST /api/import/qb: IIF', () => {
  it('imports the file as IIF, with open items off unless asked for', async () => {
    const res = await post({ format: 'iif', content: IIF });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service: 'iif' });
    expect(assertExclusiveAccess).toHaveBeenCalledWith(expect.anything(), 'Import');
    expect(importIIF).toHaveBeenCalledWith(expect.anything(), IIF, { openItems: undefined, replaceStarterChart: false });
  });

  it('open invoices / bills as documents default to "already in the ledger"; false is kept', async () => {
    await post({ format: 'iif', content: IIF, openItems: { asDocuments: true } });
    expect(vi.mocked(importIIF).mock.calls[0][2]).toMatchObject({ openItems: { asDocuments: true, alreadyInGl: true } });
    await post({ format: 'iif', content: IIF, openItems: { asDocuments: true, alreadyInGl: false } });
    expect(vi.mocked(importIIF).mock.calls[1][2]).toMatchObject({ openItems: { asDocuments: true, alreadyInGl: false } });
    await post({ format: 'iif', content: IIF, openItems: { asDocuments: false, alreadyInGl: true } });
    expect(vi.mocked(importIIF).mock.calls[2][2]).toMatchObject({ openItems: undefined });
  });

  it('passes opening balances, their date and the starter-chart choice only when well formed', async () => {
    await post({
      format: 'iif',
      content: IIF,
      postOpeningBalances: true,
      openingBalanceDate: '2026-01-01',
      replaceStarterChart: true,
    });
    expect(vi.mocked(importIIF).mock.calls[0][2]).toEqual({
      openItems: undefined,
      postOpeningBalances: true,
      openingBalanceDate: '2026-01-01',
      replaceStarterChart: true,
    });
    await post({ format: 'iif', content: IIF, postOpeningBalances: 'yes', openingBalanceDate: 20260101, replaceStarterChart: 'true' });
    expect(vi.mocked(importIIF).mock.calls[1][2]).toEqual({ openItems: undefined, replaceStarterChart: false });
  });
});

describe('POST /api/import/qb: CSV', () => {
  it.each([
    ['customers', importCustomersCSV, 'customers-csv'],
    ['vendors', importVendorsCSV, 'vendors-csv'],
    ['items', importItemsCSV, 'items-csv'],
  ] as const)('a %s CSV goes to its own import with the column mapping', async (kind, fn, service) => {
    const mapping = { displayName: 'Name' };
    const res = await post({ format: 'csv', kind, content: 'Name\nAcme\n', mapping });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service });
    expect(fn).toHaveBeenCalledWith(expect.anything(), 'Name\nAcme\n', mapping);
    expect(assertExclusiveAccess).toHaveBeenCalledTimes(1);
  });

  it('an accounts CSV also carries the starter-chart choice; a missing mapping is an empty one', async () => {
    await post({ format: 'csv', kind: 'accounts', content: 'Account\nCash\n', replaceStarterChart: true });
    expect(importAccountsCSV).toHaveBeenCalledWith(expect.anything(), 'Account\nCash\n', {}, { replaceStarterChart: true });
  });

  it('refuses a CSV of an unknown list, and a body without content', async () => {
    const bad = await post({ format: 'csv', kind: 'employees', content: 'Name\nPat\n' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/kind must be one of: customers, vendors, items, accounts/);
    const empty = await post({ format: 'csv', kind: 'customers' });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toMatch(/content is required/);
    for (const fn of [importCustomersCSV, importVendorsCSV, importItemsCSV, importAccountsCSV]) expect(fn).not.toHaveBeenCalled();
  });

  it('refuses an unknown format', async () => {
    const res = await post({ format: 'qbw', content: 'x' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/format must be "iif", "csv" or "xlsx"/);
  });
});

describe('POST /api/import/qb: .xlsx', () => {
  it('a preview returns the headers and the first ten rows without taking the file for itself', async () => {
    const res = await post({ format: 'xlsx', kind: 'customers', data: `data:application/vnd.ms-excel;base64,${XLSX_B64}`, preview: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.headers).toEqual(['Name', 'Email']);
    expect(body.rows).toHaveLength(10);
    expect(body.rows[0]).toEqual({ Name: 'Customer 1', Email: '' });
    expect(body).toMatchObject({ total: 12, sheet: 'Customers' });
    // The data: URL prefix is dropped before the bytes are read.
    const [bytes, kind] = vi.mocked(xlsxRows).mock.calls[0];
    expect(Array.from(bytes)).toEqual(Array.from(XLSX_BYTES));
    expect(kind).toBe('customers');
    expect(assertExclusiveAccess).not.toHaveBeenCalled();
    expect(importListXlsx).not.toHaveBeenCalled();
  });

  it('an import goes to importListXlsx with the decoded bytes, mapping and starter-chart choice', async () => {
    const mapping = { name: 'Account', type: 'Type' };
    const res = await post({ format: 'xlsx', kind: 'accounts', data: XLSX_B64, mapping, replaceStarterChart: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ service: 'xlsx' });
    expect(assertExclusiveAccess).toHaveBeenCalledWith(expect.anything(), 'Import');
    const [, kind, bytes, sentMapping, opts] = vi.mocked(importListXlsx).mock.calls[0];
    expect(kind).toBe('accounts');
    expect(Array.from(bytes)).toEqual(Array.from(XLSX_BYTES));
    expect(sentMapping).toEqual(mapping);
    expect(opts).toEqual({ replaceStarterChart: true });
  });

  it('refuses an .xlsx without its bytes, or of an unknown list', async () => {
    const noData = await post({ format: 'xlsx', kind: 'customers' });
    expect(noData.status).toBe(400);
    expect((await noData.json()).error).toMatch(/data \(base64 \.xlsx bytes\) is required/);
    const badKind = await post({ format: 'xlsx', kind: 'payroll', data: XLSX_B64 });
    expect(badKind.status).toBe(400);
    expect(importListXlsx).not.toHaveBeenCalled();
  });
});

describe('POST /api/import/qb: refusals', () => {
  it('refuses an upload declared larger than the limit with 413, before reading it', async () => {
    const res = await post({ format: 'iif', content: IIF }, { 'content-length': String(MAX_QB_IMPORT_BODY_BYTES + 1) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: 'The file is larger than 60 MB.', code: 'VALIDATION' });
    expect(importIIF).not.toHaveBeenCalled();
    expect(assertExclusiveAccess).not.toHaveBeenCalled();
  });

  it('imports nothing when others are using the file (single-user access refused)', async () => {
    const message = 'Import needs single-user mode while other people are using this company file: Sam.';
    vi.mocked(assertExclusiveAccess).mockRejectedValue(new ServiceError('CONFLICT', message, { requiresSingleUser: true }));
    for (const body of [
      { format: 'iif', content: IIF },
      { format: 'csv', kind: 'customers', content: 'Name\nAcme\n' },
      { format: 'xlsx', kind: 'customers', data: XLSX_B64 },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: message, code: 'CONFLICT', details: { requiresSingleUser: true } });
    }
    expect(importIIF).not.toHaveBeenCalled();
    expect(importCustomersCSV).not.toHaveBeenCalled();
    expect(importListXlsx).not.toHaveBeenCalled();
  });
});
