/**
 * Gap audit B011: the report toolbar's Excel / PDF / Email.
 *
 *  - F31-03: every Excel or PDF export needed the Print right of Company & Financial reports, so six
 *    built-in roles that view and print their own reports (A/R Clerk, A/P Clerk, Payroll Processor,
 *    Sales, Purchasing, Inventory) got "not allowed" on A/R Aging, A/P Aging, Payroll Summary and
 *    Inventory Valuation files. The export now asks for the Print right of the report it names.
 *  - F10-03 / F55-02 / F41-06: the Email button only opened an empty draft in the person's email
 *    program. It now sends the PDF or Excel file through the company's mail server (sendMail).
 *
 * Nothing leaves the machine: lib/services/emailSettings.ts `mailTransport.create` is replaced by a
 * recorder, as in prefsperms.email.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B011-reportexport');
process.env.BKA_DATA_DIR = TEST_DIR;
const SMTP_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of SMTP_KEYS) {
  savedEnv[k] = process.env[k];
  delete process.env[k];
}

const current = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => current.ctx) }));

import { closeDb, getDb, type DB } from '@/lib/db';
import { users } from '@/lib/db/schema';
import { builtinRole, unionRoles, type PermissionGrant } from '@/lib/permissions/model';
import { authorizeRequest } from '@/lib/permissions/enforce';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { mailTransport, saveEmailSetup } from './emailSettings';
import { emailReportFile, exportNeeds, requireReportExportAccess, type ReportEmailInput } from './reportExport';
import { POST as exportPOST } from '@/app/api/export/reports/route';
import { POST as emailPOST } from '@/app/api/export/reports/email/route';

const role = (key: string) => ({ access: unionRoles([builtinRole(key)!]) });
const custom = (grant: PermissionGrant) => ({
  access: unionRoles([{ key: 'custom', name: 'Custom', description: '', builtin: false, permissions: grant, flags: {} }]),
});
const allowed = (who: { access: ServiceContext['access'] }, report?: string) => {
  try {
    requireReportExportAccess(who, report);
    return true;
  } catch (err) {
    expect(err).toMatchObject({ code: 'FORBIDDEN' });
    return false;
  }
};

describe('F31-03: an export needs the Print right of its own report', () => {
  it('names the report by catalog key, standard-viewer path or page path; nothing named is Company & Financial', () => {
    expect(exportNeeds('ar-aging-summary')).toEqual({ activities: ['reports_sales.receivables'] });
    expect(exportNeeds('/reports/std/ar-aging-summary')).toEqual({ activities: ['reports_sales.receivables'] });
    expect(exportNeeds('/reports/ar-aging')).toEqual({ activities: ['reports_sales.receivables'] });
    expect(exportNeeds('/reports/ap-aging?asOf=2026-01-31')).toEqual({ activities: ['reports_purchases.payables'] });
    expect(exportNeeds('payroll-summary')).toEqual({ activities: ['reports_payroll.payroll'] });
    expect(exportNeeds('/reports/inventory-valuation')).toEqual({ activities: ['reports_inventory.valuation'] });
    expect(exportNeeds(undefined)).toEqual({ activities: ['reports_financial.company'] });
    expect(exportNeeds('no-such-report')).toEqual({ activities: ['reports_financial.company'] });
    expect(exportNeeds('/api/reports/std/profit-loss')).toEqual({ activities: ['reports_financial.company'] });
    expect(exportNeeds('__proto__')).toEqual({ activities: ['reports_financial.company'] });
  });

  it('the six roles that print their own reports can now export them, and still not other reports', () => {
    const own: Array<[string, string[]]> = [
      ['ar_clerk', ['ar-aging-summary', '/reports/ar-aging', '/reports/std/ar-aging-detail', '/reports/open-invoices']],
      ['ap_clerk', ['ap-aging-summary', '/reports/ap-aging', 'purchases-by-vendor-summary']],
      ['payroll_processor', ['payroll-summary', '/reports/payroll-summary']],
      ['sales', ['sales-by-customer-summary', '/reports/ar-aging']],
      ['purchasing', ['ap-aging-summary', 'inventory-valuation-summary']],
      ['inventory', ['inventory-valuation-summary', '/reports/inventory-valuation']],
    ];
    for (const [key, reports] of own) {
      for (const r of reports) expect(allowed(role(key), r), `${key} ${r}`).toBe(true);
      // Company & Financial is not theirs: by key, by page, or with no report named (the old rule).
      expect(allowed(role(key), 'profit-loss'), `${key} profit-loss`).toBe(false);
      expect(allowed(role(key), '/reports/balance-sheet'), `${key} balance sheet`).toBe(false);
      expect(allowed(role(key)), `${key} nothing named`).toBe(false);
    }
    // Before: every one of these was refused (the route asked for Company & Financial: Print).
    expect(allowed(role('ar_clerk'), 'ap-aging-summary')).toBe(false);
    expect(allowed(role('inventory'), 'payroll-summary')).toBe(false);
  });

  it('View without Print is still refused; roles with Company & Financial Print keep every export', () => {
    expect(allowed(custom({ 'reports_sales.receivables': ['view'] }), 'ar-aging-summary')).toBe(false);
    expect(allowed(custom({ 'reports_sales.receivables': ['view', 'print'] }), 'ar-aging-summary')).toBe(true);
    // Receivables reports' Print is not Sales reports' Print.
    expect(allowed(custom({ 'reports_sales.receivables': ['view', 'print'] }), 'sales-by-customer-summary')).toBe(false);
    for (const key of ['admin', 'bookkeeper', 'reports_only', 'view_only']) {
      expect(allowed(role(key)), key).toBe(true);
      expect(allowed(role(key), 'profit-loss'), key).toBe(true);
    }
    // A trusted context (no access: tests, the desktop shell's own jobs) passes.
    expect(allowed({ access: undefined }, 'profit-loss')).toBe(true);
  });

  it('no role loses an export it had: Company & Financial Print still saves any report (the old rule)', () => {
    // These reports have no Print right of their own that these roles hold (Time, Sales Tax and
    // Closing Date have no report Print), yet the roles see them and could save them before.
    for (const r of ['time-by-job', 'mileage-by-vehicle', 'sales-tax-liability', 'sales-tax-revenue-summary', 'closing-date-exceptions']) {
      expect(allowed(role('view_only'), r), `view_only ${r}`).toBe(true);
    }
    for (const key of ['full_access', 'external_accountant']) expect(allowed(role(key), 'closing-date-exceptions'), key).toBe(true);
    // A custom role with Company & Financial Print and only View on A/R reports, as before.
    expect(allowed(custom({ 'reports_financial.company': ['view', 'print'], 'reports_sales.receivables': ['view'] }), 'ar-aging-summary')).toBe(true);
    expect(allowed(custom({ 'reports_financial.company': ['view', 'print'] }), '/reports/commented')).toBe(true);
  });

  it('the route map lets the request through to that check (it asked for Company & Financial: Print)', () => {
    for (const key of ['ar_clerk', 'ap_clerk', 'payroll_processor', 'sales', 'purchasing', 'inventory']) {
      for (const path of ['/api/export/reports', '/api/export/reports/email']) {
        expect(() => authorizeRequest({ path, method: 'POST' }, role(key).access), `${key} ${path}`).not.toThrow();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Email through the company's mail server, and the two routes
// ---------------------------------------------------------------------------

interface Sent {
  message: Record<string, unknown>;
}
const sent: Sent[] = [];
const realCreate = mailTransport.create;
let db: DB;
let ctx: ServiceContext;
let companyId: string;
let ownerId: string;

const TABLE = {
  filename: 'ar-aging-summary',
  title: 'A/R Aging Summary',
  subtitle: 'As of January 31, 2026',
  columns: [{ header: 'Customer' }, { header: 'Current', numeric: true }, { header: 'Total', numeric: true }],
  rows: [
    ['Globex LLC', 120.5, 120.5],
    ['Initech', null, 80],
  ],
  totals: [['TOTAL', 120.5, 200.5]],
  report: 'ar-aging-summary',
};
const email = (extra: Partial<ReportEmailInput>): ReportEmailInput => ({ format: 'pdf', ...TABLE, to: 'ap@globex.test', ...extra }) as ReportEmailInput;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'owner@acme.test', name: 'Olivia Owner', passwordHash: 'x' }).returning();
  ownerId = u.id;
  const company = await createCompany(db, { name: 'Acme Reports Co', ownerId });
  companyId = company.id;
  ctx = { db, companyId, userId: ownerId };
  mailTransport.create = () =>
    ({
      sendMail: async (message: Record<string, unknown>) => {
        sent.push({ message });
        return { messageId: 'test' };
      },
    }) as never;
}, 180_000);

beforeEach(() => {
  sent.length = 0;
  current.ctx = ctx;
});

afterAll(async () => {
  mailTransport.create = realCreate;
  for (const k of SMTP_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await closeDb(TEST_DIR).catch(() => undefined);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows */
  }
});

const post = (url: string, body: unknown) =>
  new NextRequest(`http://localhost${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('F10-03 / F55-02 / F41-06: Email sends the report file through the mail server', () => {
  it('with no mail server it says how to set one up, and sends nothing', async () => {
    await expect(emailReportFile(ctx, email({}))).rejects.toMatchObject({
      code: 'VALIDATION',
      message: expect.stringMatching(/Preferences > Send Forms/),
      fixes: [expect.objectContaining({ href: '/settings?tab=sendForms' })],
    });
    expect(sent).toHaveLength(0);
  });

  it('sends the PDF as an attachment, from the company sender, with a subject and a note by default', async () => {
    await saveEmailSetup(ctx, {
      host: '127.0.0.1',
      port: 2525,
      security: 'starttls',
      username: 'billing@acme.test',
      password: 'S3cret-mail-pass!',
      fromName: 'Acme Billing',
      fromEmail: 'billing@acme.test',
    });
    const r = await emailReportFile(ctx, email({ to: 'ap@globex.test; AP@globex.test, cfo@globex.test' }));
    expect(r).toEqual({ to: 'ap@globex.test, cfo@globex.test', from: 'billing@acme.test', filename: 'ar-aging-summary.pdf' });
    expect(sent).toHaveLength(1);
    const m = sent[0].message;
    expect(m.to).toBe('ap@globex.test, cfo@globex.test');
    expect(m.subject).toBe('A/R Aging Summary from Acme Reports Co');
    expect(m.text).toContain('Attached: A/R Aging Summary (As of January 31, 2026), as a PDF file.');
    const [att] = m.attachments as Array<{ filename: string; content: Buffer; contentType: string }>;
    expect(att.filename).toBe('ar-aging-summary.pdf');
    expect(att.contentType).toBe('application/pdf');
    expect(att.content.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('sends Excel with the typed subject (one line) and message', async () => {
    await emailReportFile(ctx, email({ format: 'xlsx', subject: 'Aging\r\nBcc: x@evil.test', message: 'Here is the aging you asked for.' }));
    const m = sent[0].message;
    expect(m.subject).toBe('Aging Bcc: x@evil.test');
    expect(m.text).toBe('Here is the aging you asked for.');
    const [att] = m.attachments as Array<{ filename: string; content: Buffer; contentType: string }>;
    expect(att.filename).toBe('ar-aging-summary.xlsx');
    expect(att.contentType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    // An .xlsx is a zip file.
    expect(att.content.subarray(0, 2).toString('latin1')).toBe('PK');
  });

  it('refuses a recipient that is not an email address, and more than 20, before sending', async () => {
    await expect(emailReportFile(ctx, email({ to: 'Globex <ap@globex.test>' }))).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(emailReportFile(ctx, email({ to: '   ' }))).rejects.toMatchObject({ code: 'VALIDATION', message: /Type the email address/ });
    const many = Array.from({ length: 21 }, (_, i) => `p${i}@globex.test`).join(', ');
    await expect(emailReportFile(ctx, email({ to: many }))).rejects.toMatchObject({ code: 'VALIDATION', message: /at most 20/ });
    expect(sent).toHaveLength(0);
  });

  it("needs the report's Print right, as the download does", async () => {
    const clerk: ServiceContext = { ...ctx, ...role('ar_clerk') };
    await expect(emailReportFile(clerk, email({ report: 'profit-loss', title: 'Profit & Loss' }))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(sent).toHaveLength(0);
    await emailReportFile(clerk, email({}));
    expect(sent).toHaveLength(1);
  });
});

describe('the routes', () => {
  it('POST /api/export/reports: an A/R Clerk downloads A/R Aging (by key or page); Company & Financial stays refused', async () => {
    current.ctx = { ...ctx, ...role('ar_clerk') };
    const xlsx = { format: 'xlsx', ...TABLE };
    expect((await exportPOST(post('/api/export/reports', xlsx))).status).toBe(200);
    expect((await exportPOST(post('/api/export/reports', { ...xlsx, report: '/reports/ar-aging' }))).status).toBe(200);
    const refused = await exportPOST(post('/api/export/reports', { ...xlsx, report: undefined }));
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toMatch(/print or export/);
    expect((await exportPOST(post('/api/export/reports', { ...xlsx, report: 'balance-sheet' }))).status).toBe(403);
  });

  it('POST /api/export/reports/email: sends, answers who it went to; a bad body is a 400', async () => {
    const ok = await emailPOST(post('/api/export/reports/email', { format: 'pdf', ...TABLE, to: 'ap@globex.test' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, to: 'ap@globex.test', from: 'billing@acme.test', filename: 'ar-aging-summary.pdf' });
    expect(sent).toHaveLength(1);
    const noTo = await emailPOST(post('/api/export/reports/email', { format: 'pdf', ...TABLE }));
    expect(noTo.status).toBe(400);
    const empty = await emailPOST(post('/api/export/reports/email', { format: 'pdf', ...TABLE, to: '  ' }));
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe('Type the email address to send the report to');
    const garbage = await emailPOST(new NextRequest('http://localhost/api/export/reports/email', { method: 'POST', body: '{"a":' }));
    expect(garbage.status).toBe(400);
    current.ctx = { ...ctx, ...role('ar_clerk') };
    expect((await emailPOST(post('/api/export/reports/email', { format: 'pdf', ...TABLE, report: 'profit-loss', to: 'a@b.test' }))).status).toBe(403);
    expect(sent).toHaveLength(1);
  });
});
