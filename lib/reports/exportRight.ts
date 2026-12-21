/**
 * Who may make a copy of a report on screen: a CSV, Excel or PDF file, a print or an email (the
 * report toolbar, app/reports/_components/ReportToolbar.tsx). It takes the Print right of the report.
 *
 * The request names the report (`report`): a key of the report catalog (lib/reports/catalog.ts; the
 * standard report viewer sends it) or the path of the page the report is on (/reports/ar-aging,
 * /transaction-log). Nothing named asks for the Print right of Company & Financial reports, and that
 * right still saves any report (the rule before reports were named, gap audit F31-03), so naming the
 * report only ever lets more people in.
 *
 * Excel, PDF and Email are made on the server, which applies mayExportReport
 * (lib/services/reportExport.ts). CSV and Print are made in the browser from rows the person may
 * already see, so the toolbar greys them out with mayCopyReportInBrowser (gap audit F31-04: unticking
 * Print in the role editor used to leave CSV and Excel live on every report).
 *
 * Pure (no DB / Node imports): the server and the screens use the same rule.
 */
import { can, canRef, type Area } from '@/lib/permissions/model';
import { activityDef, supportedActions, type ActivityKey } from '@/lib/permissions/activities';
import { pageAccessFor } from '@/lib/permissions/routes';
import { CATALOG_BY_KEY, reportActivity } from '@/lib/reports/catalog';

/** The Print right asked of a request that names no report (the one rule before reports were named). */
export const DEFAULT_EXPORT_ACTIVITY: ActivityKey = 'reports_financial.company';

/** The rights of the person asking (an EffectiveAccess, or the map /api/auth/me answers). */
export type ExportAccess = NonNullable<Parameters<typeof can>[0]>;

function decoded(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * What a report export needs the Print right of: one of these activities, or for a page mapped
 * only to areas (a report hub such as Commented Reports) one of these whole areas.
 */
export function exportNeeds(report: string | null | undefined): { activities: ActivityKey[] } | { areas: Area[] } {
  const ref = (report ?? '').trim();
  if (ref.startsWith('/')) {
    const page = ref.split(/[?#]/)[0];
    // The standard viewer of one catalog report.
    const std = /^\/reports\/std\/([^/]+)\/?$/.exec(page);
    const key = std ? decoded(std[1]) : null;
    if (key && CATALOG_BY_KEY[key]) return { activities: [reportActivity(CATALOG_BY_KEY[key])] };
    if (!page.startsWith('/api/') && page !== '/api') {
      const need = pageAccessFor(page);
      if (need?.activities?.length) return { activities: need.activities };
      if (need?.areas.length) return { areas: need.areas };
    }
  } else if (ref && CATALOG_BY_KEY[ref]) {
    return { activities: [reportActivity(CATALOG_BY_KEY[ref])] };
  }
  return { activities: [DEFAULT_EXPORT_ACTIVITY] };
}

/**
 * May this person save, print or email the named report as a file? The Print right of the report
 * (an activity without a Print right of its own asks for its whole area's), or Company & Financial
 * reports' Print right, which saves any report as before: no role loses an export it had (View Only
 * saves Time by Job and Sales Tax Liability, Full Access saves Closing Date Exceptions).
 */
export function mayExportReport(access: ExportAccess, report: string | null | undefined): boolean {
  const need = exportNeeds(report);
  if ('activities' in need) {
    if (need.activities.some((k) => canRef(access, k, 'print'))) return true;
  } else if (need.areas.some((a) => can(access, a, 'print'))) {
    return true;
  }
  return canRef(access, DEFAULT_EXPORT_ACTIVITY, 'print');
}

/**
 * May this person use CSV and Print on the named report? Only a Print box the role editor shows for
 * the report can take them away: when the report's own activity has a Print right, the rule of the
 * files applies (mayExportReport). A report whose activity has no Print right of its own (Sales Tax
 * Reports, Time by Job) or a report hub mapped to whole areas keeps them for everyone who can view
 * it, as before, as the page's Print buttons do (lib/permissions/buttonRights.ts rightAllowed).
 */
export function mayCopyReportInBrowser(access: ExportAccess, report: string | null | undefined): boolean {
  const need = exportNeeds(report);
  if (!('activities' in need)) return true;
  const withPrint = need.activities.filter((k) => {
    const def = activityDef(k);
    return def ? supportedActions(def).includes('print') : false;
  });
  if (!withPrint.length) return true;
  return mayExportReport(access, report);
}
