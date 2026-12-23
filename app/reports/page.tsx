'use client';

/**
 * Report Center (QB Reports menu / Report Center): every report Ironbooks has.
 *  - "Start here": the three questions most owners ask, in plain language.
 *  - Report cards by QB menu group (financial, accountant & taxes, receivables / payables, sales /
 *    purchases, inventory, payroll, banking, planning, and the report tools).
 *  - "All reports": every report of the standard catalog (lib/reports/catalog.ts), by group.
 * Reports the user may not run, or whose feature is turned off in Preferences, are left out
 * (cosmetic — the server refuses them anyway). lib/reports/reportCenter.test.ts checks that every
 * report page and every catalog report is listed here.
 */
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { BarChart2, Search, X } from 'lucide-react';
import { REPORT_CATALOG, REPORT_GROUPS, listedReports, reportFeatureOff } from '@/lib/reports/catalog';
import { canDoActivity, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';
import { featureHiddenPaths } from '@/lib/preferences';
import { Card, Input, PageHeader } from '@/components/ui';
import { Help } from '@/components/Help';
import { REPORT_CENTER_SECTIONS, type ReportCardProps } from './_components/reportCenterSections';

// ---------------------------------------------------------------------------
// Report link card
// ---------------------------------------------------------------------------

/**
 * Reports offered on both bases open on the company's Reports preference ("Default report
 * basis"); the report's own Accrual / Cash toggle switches it.
 */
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
// Page
// ---------------------------------------------------------------------------

function AllStandardReports({ hidden, query }: { hidden: (key: string) => boolean; query: string }) {
  const { me } = useMe();
  const visible = listedReports((activity) => canDoActivity(me, activity, 'view'), (r) => hidden(r.key));
  const q = query.trim().toLowerCase();
  const filtered = q
    ? visible.filter(
        (r) =>
          r.title.toLowerCase().includes(q) ||
          r.description.toLowerCase().includes(q) ||
          r.group.toLowerCase().includes(q),
      )
    : visible;
  if (q && filtered.length === 0) return null;
  return (
    <>
      <SectionHeading>All reports</SectionHeading>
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

export default function ReportsPage() {
  const prefs = usePreferences();
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string>('');
  // Preferences feature switches: inventory, payroll and sales tax reports drop out while off.
  const hiddenPaths = featureHiddenPaths(prefs.company);
  const offFeature = (key: string) => {
    const e = REPORT_CATALOG.find((r) => r.key === key);
    return !!e && reportFeatureOff(e, prefs.company);
  };
  const cardHidden = (href: string) => {
    if (hiddenPaths.has(href)) return true;
    const std = /^\/reports\/std\/([a-z0-9-]+)/.exec(href);
    return std ? offFeature(std[1]) : false;
  };
  const q = query.trim().toLowerCase();
  const visibleSections = useMemo(
    () =>
      REPORT_CENTER_SECTIONS.map((s) => ({
        title: s.title,
        cards: s.cards.filter((c) => {
          if (cardHidden(c.href)) return false;
          if (!q) return true;
          return (
            c.name.toLowerCase().includes(q) ||
            c.description.toLowerCase().includes(q) ||
            s.title.toLowerCase().includes(q)
          );
        }),
      })).filter((s) => s.cards.length > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [q, prefs.company],
  );
  const sectionTitles = useMemo(
    () =>
      REPORT_CENTER_SECTIONS.filter((s) => s.cards.some((c) => !cardHidden(c.href))).map((s) => s.title),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [prefs.company],
  );
  const shownSections = category ? visibleSections.filter((s) => s.title === category) : visibleSections;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Reports" icon={BarChart2} />

      {/* QuickBooks Report Center search + category pills */}
      <Card className="p-4 mb-6">
        <div className="relative max-w-lg">
          <Search className="h-4 w-4 text-navy/35 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
          <Input
            id="reports-search"
            aria-label="Search reports"
            className="pl-9 pr-8"
            placeholder="Find a report by name, topic, or category…"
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

      {!category && <AllStandardReports hidden={offFeature} query={query} />}
    </main>
  );
}
