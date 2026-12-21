/**
 * Gap audit F31-04: the Print right of report activities was asked for by nothing on the server.
 * Every file a report makes now needs it:
 *  - the W-2, W-3, 940 and 941 PDFs need Payroll Tax Forms: Print (their figures as JSON still
 *    need only View);
 *  - the Physical Inventory Worksheet file needs Stock Status & Worksheets: Print;
 *  - "Export all (CSV)" of the Transaction Log needs Audit Trail & Transaction Log: Print;
 *  - the Process Multiple Reports workbook leaves out a report whose Print right the caller lacks.
 * Built-in roles all hold Print wherever they hold View on reports, so none of them loses a file.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B038-printright');
process.env.BKA_DATA_DIR = TEST_DIR;

const current = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => current.ctx) }));

import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { BUILTIN_ROLES, builtinRole, unionRoles, type PermissionGrant } from '@/lib/permissions/model';
import { authorizeRequest } from '@/lib/permissions/enforce';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { saveMemorizedReport } from './memorizedReports';
import { GET as w2GET } from '@/app/api/payroll/w2/route';
import { GET as w3GET } from '@/app/api/payroll/w3/route';
import { GET as f940GET } from '@/app/api/payroll/940/route';
import { GET as f941GET } from '@/app/api/payroll/941/route';
import { GET as worksheetGET } from '@/app/api/inventory/worksheet/route';
import { POST as processPOST } from '@/app/api/memorized-reports/process/route';

let db: DB;
let base: ServiceContext;
const UUID = '11111111-2222-4333-8444-555555555555';

const custom = (grant: PermissionGrant) =>
  unionRoles([{ key: 'custom', name: 'Custom', description: '', builtin: false, permissions: grant, flags: {} }]);
const as = (access: ServiceContext['access']) => {
  current.ctx = { ...base, access };
};
const get = (url: string) => new NextRequest(`http://localhost${url}`);
const post = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@printright.test', name: 'Pat Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Print Right Co', ownerId: u.id });
  base = { db, companyId: company.id, userId: u.id };
}, 180_000);

beforeEach(() => {
  current.ctx = base;
});

afterAll(async () => {
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows */
  }
});

describe('F31-04: payroll tax forms as PDFs need Payroll Tax Forms: Print', () => {
  // Every Payroll Reports activity viewed (so the area is viewed), Print only on Payroll Reports.
  const viewForms = () => custom({ 'reports_payroll.payroll': ['view', 'print'], 'reports_payroll.tax_forms': ['view'] });
  const printForms = () => custom({ 'reports_payroll.payroll': ['view'], 'reports_payroll.tax_forms': ['view', 'print'] });

  it('View alone: every PDF is refused, naming the right; the figures as JSON still answer', async () => {
    as(viewForms());
    for (const [handler, url] of [
      [w2GET, `/api/payroll/w2?employeeId=${UUID}&year=2026`],
      [w3GET, '/api/payroll/w3?year=2026'],
      [f940GET, '/api/payroll/940?year=2026'],
      [f941GET, '/api/payroll/941?quarter=1&year=2026'],
    ] as const) {
      const res = await handler(get(url));
      expect(res.status, url).toBe(403);
      const body = await res.json();
      expect(body.code, url).toBe('FORBIDDEN');
      expect(body.error, url).toMatch(/print or export Payroll Tax Forms/);
    }
    for (const [handler, url] of [
      [w3GET, '/api/payroll/w3?year=2026&format=json'],
      [f940GET, '/api/payroll/940?year=2026&format=json'],
      [f941GET, '/api/payroll/941?quarter=1&year=2026&format=json'],
    ] as const) {
      const res = await handler(get(url));
      expect(res.status, url).toBe(200);
      expect(res.headers.get('content-type'), url).toMatch(/json/);
    }
  }, 120_000);

  it('with Print the PDFs are made (a W-2 of no employee is a 404, not a refusal)', async () => {
    as(printForms());
    for (const [handler, url] of [
      [w3GET, '/api/payroll/w3?year=2026'],
      [f940GET, '/api/payroll/940?year=2026'],
      [f941GET, '/api/payroll/941?quarter=1&year=2026'],
    ] as const) {
      const res = await handler(get(url));
      expect(res.status, url).toBe(200);
      expect(res.headers.get('content-type'), url).toBe('application/pdf');
    }
    expect((await w2GET(get(`/api/payroll/w2?employeeId=${UUID}&year=2026`))).status).not.toBe(403);
    // The built-in roles that see the forms all print them.
    for (const key of ['payroll_processor', 'view_only', 'reports_only', 'accountant', 'external_accountant']) {
      as(unionRoles([builtinRole(key)!]));
      expect((await w3GET(get('/api/payroll/w3?year=2026'))).status, key).toBe(200);
    }
  }, 120_000);
});

describe('F31-04: the Physical Inventory Worksheet file needs Stock Status & Worksheets: Print', () => {
  it('View alone: the rows answer, the CSV is refused; with Print the CSV is made', async () => {
    as(custom({ 'reports_inventory.stock': ['view'], 'reports_inventory.valuation': ['view'] }));
    expect((await worksheetGET(get('/api/inventory/worksheet'))).status).toBe(200);
    const refused = await worksheetGET(get('/api/inventory/worksheet?format=csv'));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toMatch(/print or export Stock Status & Worksheets/);

    as(custom({ 'reports_inventory.stock': ['view', 'print'], 'reports_inventory.valuation': ['view'] }));
    const csv = await worksheetGET(get('/api/inventory/worksheet?format=csv'));
    expect(csv.status).toBe(200);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    as(unionRoles([builtinRole('inventory')!]));
    expect((await worksheetGET(get('/api/inventory/worksheet?format=csv'))).status).toBe(200);
  });
});

describe('F31-04: "Export all (CSV)" of the Transaction Log needs its Print right', () => {
  const allowed = (access: ReturnType<typeof custom>) => {
    try {
      authorizeRequest({ path: '/api/transaction-log/export', method: 'GET' }, access);
      return true;
    } catch {
      return false;
    }
  };

  it('View alone may read the log but not export it; Print exports it; built-in roles keep it', () => {
    const viewOnly = custom({ 'reports_financial.audit': ['view'] });
    expect(allowed(viewOnly)).toBe(false);
    expect(() => authorizeRequest({ path: '/api/transaction-log', method: 'GET' }, viewOnly)).not.toThrow();
    expect(allowed(custom({ 'reports_financial.audit': ['view', 'print'] }))).toBe(true);
    for (const role of BUILTIN_ROLES) {
      const access = unionRoles([role]);
      let views = true;
      try {
        authorizeRequest({ path: '/api/transaction-log', method: 'GET' }, access);
      } catch {
        views = false;
      }
      if (views) expect(allowed(access), role.key).toBe(true);
    }
  });
});

describe('F31-04: Process Multiple Reports as a workbook needs each report\'s Print right', () => {
  let arId: string;
  let apId: string;

  beforeAll(async () => {
    arId = (await saveMemorizedReport(base, { name: 'A/R for the bank', reportType: 'ar-aging-summary', config: {} })).id;
    apId = (await saveMemorizedReport(base, { name: 'A/P for the bank', reportType: 'ap-aging-summary', config: {} })).id;
  });

  it('a report the caller views but may not print is left out; none left is a refusal', async () => {
    // Prints A/R reports, only views A/P reports.
    as(custom({ 'reports_sales.receivables': ['view', 'print'], 'reports_purchases.payables': ['view'] }));
    const listed = await processPOST(post('/api/memorized-reports/process', { ids: [arId, apId] }));
    expect(listed.status).toBe(200);
    const results = (await listed.json()).results as Array<{ name: string; error?: string }>;
    expect(results.every((r) => !r.error)).toBe(true); // both still run on screen
    const book = await processPOST(post('/api/memorized-reports/process', { ids: [arId, apId], format: 'xlsx' }));
    expect(book.status).toBe(200);
    expect(book.headers.get('content-type')).toMatch(/spreadsheetml/);

    const refused = await processPOST(post('/api/memorized-reports/process', { ids: [apId], format: 'xlsx' }));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toMatch(/cannot print or export/);

    // Print on A/P reports: the workbook is made.
    as(custom({ 'reports_purchases.payables': ['view', 'print'] }));
    expect((await processPOST(post('/api/memorized-reports/process', { ids: [apId], format: 'xlsx' }))).status).toBe(200);
  }, 120_000);
});
