/**
 * Gap audit F21-04: sub-screens showed their parent's "What is this page?" help. Print & Send
 * Forms, Retainage and Statement Charges showed the Invoices help ("Click New Invoice…"), Payroll
 * setup showed Employees, the phone link page showed Receipts, and about 45 report screens (and
 * every /reports/std/<key> report) showed the Report Center's text.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_HELP, REPORT_PAGE_KEYS, SUB_PAGE_HELP, pageHelpFor, reportHelp } from './pageHelp';
import { REPORT_CATALOG } from './reports/catalog';

const APP = path.join(process.cwd(), 'app');
const pageFile = (p: string) => path.join(APP, ...p.split('/').filter(Boolean), 'page.tsx');

describe('sub-screens have their own help', () => {
  it('the screens beside Invoices, Payroll setup and the phone link page', () => {
    const invoices = pageHelpFor('/invoices');
    for (const [p, title] of [
      ['/invoices/send-forms', 'Print & Send Forms'],
      ['/invoices/retainage', 'Retainage'],
      ['/invoices/statement-charges', 'Statement Charges'],
      ['/employees/setup', 'Payroll setup'],
      ['/receipts/phone', 'Send receipts from your phone'],
      ['/lists/billing-rates', 'Billing Rate Levels'],
    ] as const) {
      const h = pageHelpFor(p);
      expect(h?.title, p).toBe(title);
      expect(h, p).not.toBe(invoices);
    }
    expect(pageHelpFor('/invoices/statement-charges')?.what).toMatch(/without sending an invoice/);
    expect(pageHelpFor('/invoices/send-forms')?.first).not.toMatch(/New Invoice/);
    // Parents and other sub-addresses keep theirs.
    expect(pageHelpFor('/invoices')?.title).toBe('Invoices');
    expect(pageHelpFor('/employees')?.title).toBe('Employees & payroll');
    expect(pageHelpFor('/receipts')?.title).toBe('Receipts');
    expect(pageHelpFor('/receipts/abc')?.title).toBe('Receipts');
    expect(pageHelpFor('/registers/123')?.title).toBe('Registers');
    expect(pageHelpFor('/reports/reconciliation/abc')?.title).toBe('Reconciliation Reports');
  });

  it('no report screen under app/reports shows the Report Center text', () => {
    const center = pageHelpFor('/reports');
    // These two only redirect to /reports/std/<key>, whose help is checked below.
    const redirects = new Set(['/reports/sales-tax', '/reports/voided-deleted']);
    const screens = fs
      .readdirSync(path.join(APP, 'reports'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('['))
      .map((e) => `/reports/${e.name}`)
      .filter((p) => fs.existsSync(pageFile(p)) && !redirects.has(p));
    expect(screens.length).toBeGreaterThan(40);
    const parent = screens.filter((p) => pageHelpFor(p) === center);
    expect(parent).toEqual([]);
    for (const p of redirects) expect(fs.readFileSync(pageFile(p), 'utf8')).toMatch(/redirect\(`\/reports\/std\//);
  });

  it('a report screen showing one standard report gets that report’s own help', () => {
    for (const [p, key] of Object.entries(REPORT_PAGE_KEYS)) {
      const src = fs.readFileSync(pageFile(p), 'utf8');
      expect(src, p).toContain(`<StdReportView reportKey="${key}"`);
      const entry = REPORT_CATALOG.find((e) => e.key === key);
      expect(entry, key).toBeTruthy();
      expect(pageHelpFor(p)).toMatchObject({ title: entry!.title, what: entry!.description });
    }
    expect(pageHelpFor('/reports/ar-aging')?.title).toBe('A/R Aging Summary');
    expect(pageHelpFor('/reports/trial-balance')?.what).toMatch(/debit and credit balance/i);
  });

  it('every catalog report at /reports/std/<key> shows its own title, description and first step', () => {
    for (const e of REPORT_CATALOG) {
      const h = pageHelpFor(`/reports/std/${e.key}?from=2026-01-01`);
      expect(h, e.key).toMatchObject({ title: e.title, what: e.description });
      expect(h!.first.length, e.key).toBeLessThanOrEqual(130);
      if (e.controls.includes('range') || e.controls.includes('optionalRange')) expect(h!.first, e.key).toMatch(/^Choose the dates/);
      else if (e.controls.includes('asOf')) expect(h!.first, e.key).toMatch(/^Pick the date/);
    }
    expect(pageHelpFor('/reports/std/profit-loss')).toBe(pageHelpFor('/reports/std/profit-loss')); // same object each time
    expect(reportHelp('no-such-report')).toBeNull();
    expect(reportHelp('constructor')).toBeNull();
    // An unknown report still gets the Report Center's help, as before.
    expect(pageHelpFor('/reports/std/no-such-report')?.title).toBe('Report Center');
  });

  it('the sub-screen help is short and plain, for a page that exists, and not listed twice', () => {
    for (const [p, h] of Object.entries(SUB_PAGE_HELP)) {
      expect(h.what.length, p).toBeLessThanOrEqual(200);
      expect(h.first.length, p).toBeLessThanOrEqual(130);
      expect((h.what.match(/[.!?](\s|$)/g) ?? []).length, p).toBeLessThanOrEqual(2);
      expect(fs.existsSync(pageFile(p)), p).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(PAGE_HELP, p), p).toBe(false);
    }
    for (const p of Object.keys(REPORT_PAGE_KEYS)) {
      expect(Object.prototype.hasOwnProperty.call(PAGE_HELP, p) || Object.prototype.hasOwnProperty.call(SUB_PAGE_HELP, p), p).toBe(false);
    }
  });
});
