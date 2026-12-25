'use client';

/**
 * Report Center (QB Reports menu / Report Center): every report Ironbooks has.
 *  - "Recently viewed & Memorized": instant 1-click access to your memorized reports and recent runs.
 *  - Smart alias search (GL, P&L, BS, TB, A/R, A/P, CF) with `/` focus, `Enter` top-match launch,
 *    `Esc` clear, and a proper empty state when nothing matches.
 *  - Unified category pills covering both featured cards and all standard catalog reports without duplicates.
 *  - "Start here": the three questions most owners ask, in plain language.
 *  - "All reports": every report of the standard catalog (lib/reports/catalog.ts), by group.
 * Reports the user may not run, or whose feature is turned off in Preferences, are left out
 * (cosmetic — the server refuses them anyway). lib/reports/reportCenter.test.ts checks that every
 * report page and every catalog report is listed here.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { BarChart2, Bookmark, Clock, Search, X } from 'lucide-react';
import {
  REPORT_CATALOG,
  REPORT_GROUPS,
  listedReports,
  reportActivity,
  reportFeatureOff,
  type ReportGroup,
} from '@/lib/reports/catalog';
import { searchReports } from '@/lib/reports/reportSearch';
import { canDoActivity, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';
import { featureHiddenPaths } from '@/lib/preferences';
import { api } from '@/lib/client';
import { withBackHref } from '@/lib/returnNav';
import { isEditableTarget } from '@/lib/shortcuts';
import { Button, Card, EmptyState, Input, PageHeader } from '@/components/ui';
import { Help } from '@/components/Help';
import { REPORT_CENTER_SECTIONS, type ReportCardProps } from './_components/reportCenterSections';
import { memorizedReportHref, type MemorizedLink } from './_components/memorizedHref';
import { readRecentReports, type RecentReportItem } from './_components/useReportViewState';

/** Map each Report Center card section pill to the matching REPORT_GROUPS in the standard catalog. */
const SECTION_TO_CATALOG_GROUPS: Readonly<Record<string, readonly ReportGroup[]>> = {
  Financial: ['Company & Financial', 'Multiple Companies'],
  'Accountant & Taxes': ['Accountant & Taxes', 'Lists'],
  'Receivables / Payables': ['Customers & Receivables', 'Vendors & Payables'],
  'Sales / Purchases': ['Sales', 'Purchases', 'Jobs, Time & Mileage'],
  Inventory: ['Inventory'],
  'Employees & Payroll': ['Employees & Payroll'],
  Banking: ['Banking'],
  Planning: ['Budgets & Forecasts'],
  'Report tools': [],
};

// ---------------------------------------------------------------------------
// Report link card
// ---------------------------------------------------------------------------

function ReportCard({ href, icon: Icon, name, description }: ReportCardProps) {
  return (
    <Link href={href} className="group focus:outline-none">
      <Card className="flex items-start gap-4 p-5 transition-all duration-150 hover:shadow-2xl hover:border-electric/40 group-focus:ring-2 group-focus:ring-electric/40 cursor-pointer h-full">
        <div className="flex-shrink-0 rounded-xl bg-electric/10 p-2.5 group-hover:bg-electric/20 transition-colors">
          <Icon className="h-5 w-5 text-electric" />
        </div>
        <div className="min-w-0">
          <p className="font-semibold text-navy text-sm leading-snug mb-0.5 group-hover:text-electric transition-colors">
            {name}
          </p>
          <p className="text-xs text-navy/50 leading-snug">{description}</p>
        </div>
      </Card>
    </Link>
  );
}

function SectionHeading({ children }: { children: React.ReactNode }) {
  return (
    <h2 className="text-xs font-bold uppercase tracking-widest text-navy/40 mb-3 mt-8 first:mt-0">
      {children}
    </h2>
  );
}

// ---------------------------------------------------------------------------
// Standard catalog list (deduplicated against cards already shown above)
// ---------------------------------------------------------------------------

/** Map featured card routes to the standard catalog key they render (avoids duplicate links in "All standard reports"). */
const CARD_HREF_TO_KEY: Readonly<Record<string, string>> = {
  '/reports/profit-loss': 'profit-loss',
  '/reports/pl-percent': 'profit-loss-percent',
  '/reports/pl-comparative': 'profit-loss-prev-year',
  '/reports/pl-monthly': 'profit-loss-by-month',
  '/reports/pl-by-class': 'pl-by-class',
  '/reports/balance-sheet': 'balance-sheet',
  '/reports/balance-sheet-classified': 'balance-sheet',
  '/reports/trial-balance': 'trial-balance',
  '/reports/general-ledger': 'general-ledger',
  '/reports/transaction-detail': 'transaction-detail-by-account',
  '/reports/cash-flow': 'statement-of-cash-flows',
  '/reports/ar-aging': 'ar-aging-summary',
  '/reports/ar-aging-detail': 'ar-aging-detail',
  '/reports/open-invoices': 'open-invoices',
  '/reports/collections': 'collections-report',
  '/reports/ap-aging': 'ap-aging-summary',
  '/reports/ap-aging-detail': 'ap-aging-detail',
  '/reports/sales-tax': 'sales-tax-liability',
  '/reports/sales-by-customer': 'sales-by-customer-summary',
  '/reports/sales-by-item': 'sales-by-item-summary',
  '/reports/sales-by-rep': 'sales-by-rep-summary',
  '/reports/purchases-by-vendor': 'purchases-by-vendor-summary',
  '/reports/purchases-by-item': 'purchases-by-item-summary',
  '/reports/inventory-valuation': 'inventory-valuation-summary',
  '/reports/inventory-sites': 'quantity-on-hand-by-site',
  '/reports/payroll-summary': 'payroll-summary',
  '/reports/check-detail': 'check-detail',
  '/reports/missing-checks': 'missing-checks',
  '/reports/deposit-detail': 'deposit-detail',
  '/reports/voided-deleted': 'voided-deleted-summary',
  '/reports/closing-date-exceptions': 'closing-date-exceptions',
};

function catalogKeyForHref(href: string): string | null {
  const std = /^\/reports\/std\/([a-z0-9-]+)$/.exec(href);
  if (std) return std[1];
  return CARD_HREF_TO_KEY[href] ?? null;
}

function AllStandardReports({
  hidden,
  query,
  allowedGroups,
  excludeKeys,
  matchingHrefs,
}: {
  hidden: (key: string) => boolean;
  query: string;
  allowedGroups: readonly ReportGroup[] | null;
  excludeKeys: Set<string>;
  matchingHrefs: Set<string> | null;
}) {
  const { me } = useMe();
  const visible = listedReports((activity) => canDoActivity(me, activity, 'view'), (r) => hidden(r.key));
  const q = query.trim().toLowerCase();
  const filtered = visible.filter((r) => {
    if (allowedGroups && !allowedGroups.includes(r.group)) return false;
    const href = `/reports/std/${r.key}`;
    if (excludeKeys.has(r.key)) return false;
    if (!q) return true;
    if (matchingHrefs?.has(href)) return true;
    return (
      r.title.toLowerCase().includes(q) ||
      r.description.toLowerCase().includes(q) ||
      r.group.toLowerCase().includes(q)
    );
  });
  if (filtered.length === 0) return null;
  return (
    <>
      <SectionHeading>{allowedGroups ? 'More reports in this category' : 'All standard reports'}</SectionHeading>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {REPORT_GROUPS.map((g) => {
          const list = filtered.filter((r) => r.group === g);
          if (list.length === 0) return null;
          return (
            <Card key={g} className="p-5">
              <h3 className="text-sm font-bold text-navy mb-2">{g}</h3>
              <ul className="space-y-1.5">
                {list.map((r) => (
                  <li key={r.key}>
                    <Link href={`/reports/std/${r.key}`} className="text-sm font-medium text-electric hover:underline">
                      {r.title}
                    </Link>
                    <span className="block text-xs text-navy/50">{r.description}</span>
                  </li>
                ))}
              </ul>
            </Card>
          );
        })}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

interface MemorizedSummary extends MemorizedLink {
  name: string;
}

export default function ReportsPage() {
  const router = useRouter();
  const { me } = useMe();
  const prefs = usePreferences();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('');
  const [recents, setRecents] = useState<RecentReportItem[]>([]);
  const [memorized, setMemorized] = useState<MemorizedSummary[]>([]);

  // Load recently viewed (localStorage) + memorized reports (best-effort) for the quick-launch shelf.
  useEffect(() => {
    setRecents(readRecentReports());
    let live = true;
    api
      .get<{ reports?: MemorizedSummary[] } | MemorizedSummary[]>('/api/memorized-reports?withGroups=1')
      .then((d) => {
        if (!live) return;
        const rows = Array.isArray(d) ? d : Array.isArray(d?.reports) ? d.reports : [];
        setMemorized(rows.slice(0, 6));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  // Keyboard shortcut: `/` focuses Report Center search; `Esc` clears search when focused or non-empty.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(target) && !document.querySelector('[role="dialog"]')) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && query && !document.querySelector('[role="dialog"]')) {
        e.preventDefault();
        e.stopPropagation();
        setQuery('');
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [query]);

  // Preferences feature switches: inventory, payroll and sales tax reports drop out while off.
  const hiddenPaths = useMemo(() => featureHiddenPaths(prefs.company), [prefs.company]);
  const offFeature = (key: string) => {
    const e = REPORT_CATALOG.find((r) => r.key === key);
    return !!e && reportFeatureOff(e, prefs.company);
  };
  const cardHidden = (href: string) => {
    if (hiddenPaths.has(href)) return true;
    const std = /^\/reports\/std\/([a-z0-9-]+)/.exec(href);
    return std ? offFeature(std[1]) : false;
  };
  const allCards = useMemo(() => REPORT_CENTER_SECTIONS.flatMap((s) => s.cards), []);

  const q = query.trim().toLowerCase();
  // Smart alias-aware search results (handles GL, P&L, PL, BS, TB, AR, AP, CF, etc.)
  const smartMatches = useMemo(() => {
    if (q.length < 2) return [];
    return searchReports(query, {
      cards: allCards,
      limit: 50,
      canOpen: (href) => !cardHidden(href),
      canView: (e) => canDoActivity(me, reportActivity(e), 'view'),
      off: (e) => reportFeatureOff(e, prefs.company),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, query, allCards, me, prefs.company]);

  const matchingHrefs = useMemo(
    () => (smartMatches.length > 0 ? new Set(smartMatches.map((m) => m.href)) : null),
    [smartMatches],
  );

  const visibleSections = useMemo(
    () =>
      REPORT_CENTER_SECTIONS.map((s) => ({
        title: s.title,
        cards: s.cards.filter((c) => {
          if (cardHidden(c.href)) return false;
          if (!q) return true;
          if (matchingHrefs?.has(c.href)) return true;
          return (
            c.name.toLowerCase().includes(q) ||
            c.description.toLowerCase().includes(q) ||
            s.title.toLowerCase().includes(q)
          );
        }),
      })).filter((s) => s.cards.length > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [q, prefs.company, matchingHrefs],
  );
  const sectionTitles = useMemo(
    () =>
      REPORT_CENTER_SECTIONS.filter((s) => s.cards.some((c) => !cardHidden(c.href))).map((s) => s.title),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [prefs.company],
  );
  const shownSections = category ? visibleSections.filter((s) => s.title === category) : visibleSections;
  const shownCardKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const s of shownSections) {
      for (const c of s.cards) {
        const k = catalogKeyForHref(c.href);
        if (k) keys.add(k);
      }
    }
    return keys;
  }, [shownSections]);
  const allowedGroups = category ? (SECTION_TO_CATALOG_GROUPS[category] ?? null) : null;

  // Compute whether ANY standard catalog report matches (for EmptyState when both cards & catalog are empty).
  const hasAnyCatalogMatch = useMemo(() => {
    const vis = listedReports((activity) => canDoActivity(me, activity, 'view'), (r) => offFeature(r.key));
    return vis.some((r) => {
      if (allowedGroups && !allowedGroups.includes(r.group)) return false;
      const href = `/reports/std/${r.key}`;
      if (shownCardKeys.has(r.key)) return false;
      if (!q) return true;
      if (matchingHrefs?.has(href)) return true;
      return r.title.toLowerCase().includes(q) || r.description.toLowerCase().includes(q) || r.group.toLowerCase().includes(q);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me, prefs.company, allowedGroups, shownCardKeys, q, matchingHrefs]);

  const topHit = smartMatches[0] ?? (shownSections[0]?.cards[0] ? { href: shownSections[0].cards[0].href, label: shownSections[0].cards[0].name } : null);
  const nothingFound = Boolean(q) && shownSections.length === 0 && !hasAnyCatalogMatch;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Reports" icon={BarChart2} />

      {/* QuickBooks Report Center search + category pills */}
      <Card className="p-4 mb-6" data-filter-form="">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (q && topHit) router.push(topHit.href);
          }}
        >
          <div className="relative max-w-xl">
            <Search className="h-4 w-4 text-navy/35 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <Input
              ref={searchRef}
              id="reports-search"
              type="search"
              aria-label="Search reports"
              className="pl-9 pr-8"
              placeholder="Find a report by name or shorthand (GL, P&L, BS, TB, A/R, A/P)… (/)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                aria-label="Clear report search"
                onClick={() => setQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-navy/40 hover:text-navy"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          {q && topHit && (
            <p className="mt-1.5 text-xs text-navy/50">
              Press <kbd className="rounded border border-slate-200 bg-slate-50 px-1 py-0.5 text-[10px] font-semibold">Enter</kbd> to open{' '}
              <Link href={topHit.href} className="font-semibold text-electric hover:underline">
                {topHit.label}
              </Link>
              .
            </p>
          )}
        </form>
        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Report categories">
          <button
            type="button"
            onClick={() => setCategory('')}
            aria-pressed={category === ''}
            className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
              category === ''
                ? 'bg-electric text-white'
                : 'bg-slate-100 text-navy/70 hover:bg-slate-200'
            }`}
          >
            All categories
          </button>
          {sectionTitles.map((title) => (
            <button
              key={title}
              type="button"
              onClick={() => setCategory(category === title ? '' : title)}
              aria-pressed={category === title}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                category === title
                  ? 'bg-electric text-white'
                  : 'bg-slate-100 text-navy/70 hover:bg-slate-200'
              }`}
            >
              {title}
            </button>
          ))}
        </div>
      </Card>

      {/* Recently viewed & Memorized quick-launch shelf */}
      {!q && !category && (recents.length > 0 || memorized.length > 0) && (
        <section aria-label="Quick access" className="mb-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {recents.length > 0 && (
            <Card className="p-4">
              <div className="flex items-center gap-2 mb-2.5">
                <Clock className="h-4 w-4 text-electric" aria-hidden="true" />
                <h2 className="text-xs font-bold uppercase tracking-wider text-navy/60">Recently viewed</h2>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {recents.slice(0, 6).map((r) => (
                  <Link
                    key={`${r.key}-${r.href}`}
                    href={r.href}
                    className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs font-semibold text-navy hover:border-electric/40 hover:bg-electric/5 hover:text-electric transition-colors"
                  >
                    {r.title}
                  </Link>
                ))}
              </div>
            </Card>
          )}
          <Card className="p-4">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <div className="flex items-center gap-2">
                <Bookmark className="h-4 w-4 text-electric" aria-hidden="true" />
                <h2 className="text-xs font-bold uppercase tracking-wider text-navy/60">Memorized reports</h2>
              </div>
              <Link href="/reports/memorized" className="text-xs font-semibold text-electric hover:underline">
                Manage all →
              </Link>
            </div>
            {memorized.length === 0 ? (
              <p className="text-xs text-navy/50">
                Save any customized report with <strong>Memorize (Ctrl+M)</strong> for one-click access here.
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {memorized.map((m) => (
                  <Link
                    key={m.id}
                    href={withBackHref(memorizedReportHref(m), '/reports')}
                    className="rounded-lg border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs font-semibold text-navy hover:border-electric/40 hover:bg-electric/5 hover:text-electric transition-colors"
                  >
                    {m.name}
                  </Link>
                ))}
              </div>
            )}
          </Card>
        </section>
      )}

      {/* Start here: the three questions most owners ask, in plain language. */}
      {!q && !category && (
        <section aria-labelledby="reports-start" className="mb-8 rounded-2xl border border-slate-200/70 bg-white p-5 shadow-xl">
          <h2 id="reports-start" className="text-sm font-bold uppercase tracking-wide text-navy/70 mb-3">
            New to reports? Start here
          </h2>
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-3 text-sm">
            <li>
              <Link href="/reports/profit-loss" className="font-semibold text-electric hover:underline">
                Am I making money?
              </Link>
              <span className="block text-navy/50">Profit &amp; Loss: income minus expenses for a period.</span>
            </li>
            <li>
              <Link href="/reports/balance-sheet" className="font-semibold text-electric hover:underline">
                What do I own and owe?
              </Link>
              <span className="block text-navy/50">Balance Sheet: your accounts on a single date.</span>
            </li>
            <li>
              <Link href="/reports/ar-aging" className="font-semibold text-electric hover:underline">
                Who owes me money?
              </Link>
              <span className="block text-navy/50">A/R Aging: unpaid invoices by how late they are.</span>
            </li>
          </ul>
          <p className="mt-3 flex items-center gap-1 text-xs text-navy/50">
            Most reports can be viewed on an accrual or cash basis.
            <Help term="accrual-vs-cash" side="bottom" />
          </p>
        </section>
      )}

      {nothingFound ? (
        <Card className="p-0">
          <EmptyState
            icon={Search}
            title="No matching reports"
            message={`No reports match “${query.trim()}”. Try searching by report name or shorthand like GL, P&L, BS, TB, A/R, or A/P.`}
            action={
              <Button variant="secondary" size="sm" onClick={() => setQuery('')}>
                Clear search
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          {shownSections.map((s) => (
            <section key={s.title} aria-label={s.title}>
              <SectionHeading>{s.title}</SectionHeading>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {s.cards.map((r) => (
                  <ReportCard key={r.href} {...r} />
                ))}
              </div>
            </section>
          ))}

          <AllStandardReports
            hidden={offFeature}
            query={query}
            allowedGroups={allowedGroups}
            excludeKeys={shownCardKeys}
            matchingHrefs={matchingHrefs}
          />
        </>
      )}
    </main>
  );
}
