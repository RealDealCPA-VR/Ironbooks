/**
 * The sidebar's "Find a page" box (components/AppShell.tsx): the menus' page search
 * (lib/nav.ts searchPages) plus every report by its name, as the command bar (Ctrl+K) offers them.
 * Help says the box "finds any screen by its name" (lib/kb/articles.ts 'find-a-screen'), but it
 * searched only the menus, so Trial Balance, General Ledger, Statement of Cash Flows and most of
 * the Report Center were not found there (gap audit F29-01).
 *
 * Reports follow the command bar's rules (components/CommandPalette.tsx findReports): a report
 * this person may not open, or whose feature is switched off in Preferences, is left out, as the
 * Report Center leaves it out. A report named in full ("trial balance") comes first.
 * PURE module (client + server).
 */
import { searchPages, type PageSearchResult } from '@/lib/nav';
import { searchReports, type ReportCardRef } from '@/lib/reports/reportSearch';
import { reportActivity, reportFeatureOff } from '@/lib/reports/catalog';
import { canOpenHref, type PermissionMap } from '@/lib/commands/actions';
import { canUseActivity } from '@/lib/permissions/pageAccess';
import type { CompanyPreferences, FeatureKey } from '@/lib/preferences';

/** At most this many reports, so the pages keep most of the list. */
const MAX_REPORTS = 4;

const basePath = (href: string) => href.split('?')[0].split('#')[0];

export function searchScreens(
  query: string,
  opts: {
    permissions?: PermissionMap;
    /** Pages this window hides (features switched off). */
    hiddenPaths?: ReadonlySet<string>;
    /** The company's feature switches (Preferences), for catalog reports of a feature that is off. */
    company?: Partial<Pick<CompanyPreferences, FeatureKey>>;
    /** The Report Center's cards (app/reports/_components/reportCenterSections.ts). */
    cards?: readonly ReportCardRef[];
    limit?: number;
  } = {},
): PageSearchResult[] {
  const limit = opts.limit ?? 8;
  const hidden = (href: string) => opts.hiddenPaths?.has(basePath(href)) ?? false;
  const reports = searchReports(query, {
    cards: opts.cards,
    canOpen: (href) => canOpenHref(href, opts.permissions) && !hidden(href),
    canView: (e) => canUseActivity(opts.permissions as Partial<Record<string, readonly string[]>> | null | undefined, reportActivity(e), 'view'),
    off: (e) => reportFeatureOff(e, opts.company ?? {}),
    limit: MAX_REPORTS,
  });
  const pages = searchPages(query, { permissions: opts.permissions, hiddenPaths: opts.hiddenPaths, limit });
  const reportRows: PageSearchResult[] = reports.map((r) => ({ label: r.label, href: r.href, description: r.description, group: 'Reports' }));
  // A report named in full is what was asked for; otherwise the pages come first, leaving room
  // at the end of the list for the reports the pages do not already hold.
  const pageKeys = new Set(pages.map((p) => basePath(p.href)));
  const newReports = reportRows.filter((r) => !pageKeys.has(basePath(r.href)));
  const ordered = reports.some((r) => r.exact)
    ? [...reportRows, ...pages]
    : [...pages.slice(0, Math.max(0, limit - newReports.length)), ...newReports];
  const out: PageSearchResult[] = [];
  const seen = new Set<string>();
  for (const r of ordered) {
    const key = basePath(r.href);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out.slice(0, limit);
}
