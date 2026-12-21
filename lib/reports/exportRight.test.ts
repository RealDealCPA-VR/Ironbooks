/**
 * Gap audit F31-04: the Print right of eleven report activities was asked for by nothing on the
 * server, and on a report window unticking it greyed out at most PDF / Print / Email while CSV and
 * Excel stayed live. lib/reports/exportRight.ts is now the one rule: the server applies it to Excel,
 * PDF and Email, and the report toolbar applies it to every one of its five buttons.
 */
import { describe, expect, it } from 'vitest';
import { BUILTIN_ROLES, canRef, unionRoles, type PermissionGrant } from '@/lib/permissions/model';
import { authorizeRequest } from '@/lib/permissions/enforce';
import { REPORT_CATALOG, reportActivity } from '@/lib/reports/catalog';
import { exportNeeds, mayCopyReportInBrowser, mayExportReport, type ExportAccess } from './exportRight';

const custom = (grant: PermissionGrant): ExportAccess =>
  unionRoles([{ key: 'custom', name: 'Custom', description: '', builtin: false, permissions: grant, flags: {} }]);

/** A report window of each of the eleven activities the audit named. */
const ELEVEN: Array<[string, string]> = [
  ['reports_financial.accountant', '/reports/general-ledger'],
  ['reports_financial.banking', '/reports/check-detail'],
  ['reports_financial.custom', '/reports/pivot'],
  ['reports_financial.audit', '/transaction-log'],
  ['reports_sales.sales', 'sales-by-customer-summary'],
  ['reports_purchases.payables', 'ap-aging-summary'],
  ['reports_purchases.purchases', 'purchases-by-vendor-summary'],
  ['reports_payroll.payroll', 'payroll-summary'],
  ['reports_payroll.tax_forms', '/payroll-forms'],
  ['reports_inventory.valuation', 'inventory-valuation-summary'],
  ['reports_inventory.stock', '/reports/inventory-sites'],
];

describe('F31-04: the Print right of a report decides every way of copying it', () => {
  it('each of the eleven reports names its own activity', () => {
    for (const [activity, ref] of ELEVEN) expect(exportNeeds(ref), ref).toEqual({ activities: [activity] });
  });

  it('View without Print: no file, no CSV, no print; with Print: all of them', () => {
    for (const [activity, ref] of ELEVEN) {
      const viewOnly = custom({ [activity]: ['view'] } as PermissionGrant);
      expect(mayExportReport(viewOnly, ref), `${activity} file`).toBe(false);
      expect(mayCopyReportInBrowser(viewOnly, ref), `${activity} CSV / Print`).toBe(false);
      const printer = custom({ [activity]: ['view', 'print'] } as PermissionGrant);
      expect(mayExportReport(printer, ref), `${activity} file with Print`).toBe(true);
      expect(mayCopyReportInBrowser(printer, ref), `${activity} CSV / Print with Print`).toBe(true);
    }
  });

  it("one report's Print is not another's", () => {
    const ar = custom({ 'reports_sales.receivables': ['view', 'print'], 'reports_sales.sales': ['view'] });
    expect(mayCopyReportInBrowser(ar, 'ar-aging-summary')).toBe(true);
    expect(mayCopyReportInBrowser(ar, 'sales-by-customer-summary')).toBe(false);
    expect(mayExportReport(ar, '/reports/sales-by-customer')).toBe(false);
  });

  it('Company & Financial Print still copies any report, as the files did before (F31-03)', () => {
    const cf = custom({ 'reports_financial.company': ['view', 'print'], 'reports_purchases.payables': ['view'] });
    expect(mayExportReport(cf, 'ap-aging-summary')).toBe(true);
    expect(mayCopyReportInBrowser(cf, 'ap-aging-summary')).toBe(true);
  });

  it('a report with no Print box of its own keeps CSV and Print for whoever views it', () => {
    // Sales Tax Reports and Time have no Print right in the role editor: nothing to untick.
    const salesTax = custom({ sales_tax: ['view'] });
    expect(mayCopyReportInBrowser(salesTax, 'sales-tax-liability')).toBe(true);
    expect(mayExportReport(salesTax, 'sales-tax-liability')).toBe(false); // the files, as before
    expect(mayCopyReportInBrowser(custom({ time: ['view'] }), 'time-by-job')).toBe(true);
    // A report hub mapped to whole areas (Commented Reports).
    expect(mayCopyReportInBrowser(custom({ 'reports_sales.receivables': ['view'] }), '/reports/commented')).toBe(true);
  });

  it('no built-in role loses CSV or Print on a report it can open', () => {
    const lost: string[] = [];
    const pages = ELEVEN.map(([, ref]) => ref).filter((r) => r.startsWith('/'));
    for (const role of BUILTIN_ROLES) {
      const access = unionRoles([role]);
      const canOpen = (path: string) => {
        try {
          authorizeRequest({ path, method: 'GET' }, access);
          return true;
        } catch {
          return false;
        }
      };
      // A catalog report opens for whoever may view its activity (the standard viewer checks it).
      for (const e of REPORT_CATALOG) {
        if (canRef(access, reportActivity(e), 'view') && !mayCopyReportInBrowser(access, e.key)) lost.push(`${role.key}: ${e.key}`);
      }
      for (const page of pages) if (canOpen(page) && !mayCopyReportInBrowser(access, page)) lost.push(`${role.key}: ${page}`);
    }
    expect(lost).toEqual([]);
  });
});
