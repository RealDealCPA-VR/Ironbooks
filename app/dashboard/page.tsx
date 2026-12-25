import Link from 'next/link';
import {
  AlertTriangle,
  Banknote,
  BookOpen,
  CalendarClock,
  CheckCircle2,
  DollarSign,
  FilePlus2,
  FileText,
  HandCoins,
  LifeBuoy,
  PackageSearch,
  PenLine,
  TrendingUp,
  Wallet,
} from 'lucide-react';
import { getPageContext } from '@/lib/context';
import { getDashboardInsights, type DashboardInsights } from '@/lib/services/dashboard';
import { listAccounts } from '@/lib/services/accounts';
import { trialBalance } from '@/lib/services/reports';
import { allWorkflowHrefs, buildAccountBalances } from '@/lib/homeWorkflow';
import { getPreferences } from '@/lib/services/company';
import { featureHiddenPaths, homeIconHiddenHrefs } from '@/lib/preferences';
import { pageAccessFor } from '@/lib/permissions/routes';
import type { ServiceContext } from '@/lib/services/_base';
import HomeWorkflow from '@/components/HomeWorkflow';
import RemindersList from '@/components/RemindersList';
import { getMyPreferences } from '@/lib/services/preferences';
import { Help } from '@/components/Help';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/utils';
import { Card, PageHeader } from '@/components/ui';
import { canActivity, canSomeActivity } from '@/lib/permissions/model';
// team home: "Needs attention" is Home's first tab (Simple mode lands on it).
import HomeTabs from '@/components/HomeTabs';
import AttentionInbox from '@/components/AttentionInbox';
import { getAttention } from '@/lib/services/attention';
import { homeTabFor } from '@/lib/homeTabs';
import { aiActivity } from '@/lib/services/aiActivity';
import { getRequestOrigin } from '@/lib/net/requestInfo';
import AiActivityCard from '@/components/AiActivityCard';

export const dynamic = 'force-dynamic';

/**
 * Single documented chart palette — the theme variables behind tailwind.config.ts (so the charts
 * follow light / dark), plus the kit's red scale for negative/at-risk values. Applied through
 * `style` (SVG presentation attributes do not read CSS variables).
 */
const CHART = {
  positive: 'rgb(var(--success))', // brand emerald
  negative: 'rgb(var(--red-500))', // matches kit danger
  warning: 'rgb(var(--gold))', // brand gold
  axis: 'rgb(var(--ink))', // brand navy
} as const;

/**
 * Workflow steps this member can open: pages their roles can view (Users & Roles) and whose
 * feature is on (Preferences). The Home diagram shows only these, like QB hides icons.
 */
async function allowedWorkflowHrefs(ctx: ServiceContext): Promise<string[]> {
  const prefs = await getPreferences(ctx);
  const hidden = featureHiddenPaths(prefs);
  // prefsperms A2: Preferences > Desktop View "Show icons on the Home page".
  const iconsOff = homeIconHiddenHrefs(prefs);
  return allWorkflowHrefs().filter((href) => {
    if (href.startsWith('#')) return true;
    const path = href.split('?')[0];
    if (hidden.has(path) || iconsOff.has(path)) return false;
    // prefsperms: the step's activity (Invoices, Pay Bills, …), else its area.
    const need = pageAccessFor(path);
    if (!ctx.access || !need) return true;
    if (need.activities) return need.activities.some((k) => canActivity(ctx.access!, k, 'view'));
    return need.areas.some((a) => canSomeActivity(ctx.access!, a, 'view')); // as enforce.ts for area-only pages
  });
}

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const ctx = await getPageContext('/dashboard');
  if (homeTabFor((await searchParams).tab, (await getMyPreferences(ctx)).navMode) === 'attention') {
    return <AttentionHome data={await getAttention(ctx)} />;
  }
  const allowedHrefs = await allowedWorkflowHrefs(ctx);
  // Users & Roles: the financial snapshot needs Reports — Financial (QB Company Snapshot parity).
  // Everyone else gets the Home workflow (only the tasks they can do) and their reminders.
  // prefsperms: the same activity GET /api/dashboard needs (Company & Financial reports).
  if (ctx.access && !canActivity(ctx.access, 'reports_financial.company', 'view')) {
    const [myPrefs, att] = await Promise.all([
      getMyPreferences(ctx),
      getAttention(ctx).catch(() => null),
    ]);
    return <LimitedHome allowedHrefs={myPrefs.showHomeWorkflow ? allowedHrefs : null} attentionCount={att?.total} />;
  }
  // Whether this is the Ironbooks window on the computer that holds the company file, by the test
  // the title bar badge is answered with (app/api/agent-requests/_guards.ts atHostWindow): in a
  // teammate's window the AI card then leaves out host-only agent requests, as the badge does.
  const { remote } = await getRequestOrigin();
  // Single aggregated read model (also served as GET /api/dashboard). KPI cards keep
  // the fiscal-YTD scoping from lib/ytd.ts (settings.fiscalYearEnd; defaults Jan 1).
  const [d, accountRows, tb, myPrefs, ai, attentionCount] = await Promise.all([
    getDashboardInsights(ctx),
    listAccounts(ctx),
    trialBalance(ctx),
    getMyPreferences(ctx),
    // The AI card never blocks Home: a failure just leaves it out.
    aiActivity(ctx, new Date(), { atHost: !remote }).catch(() => null),
    getAttention(ctx).then((r) => r.total).catch(() => 0),
  ]);
  // prefsperms: QB "View Balance" on Bank Accounts decides whether the balances show.
  const showBalances = !ctx.access || canActivity(ctx.access, 'banking.bank_accounts', 'view_balance');
  // QB "Account Balances" panel: bank + credit card balances straight from the ledger.
  const balances = buildAccountBalances(accountRows, tb.rows);
  const canArReport = !ctx.access || canActivity(ctx.access, 'reports_sales.receivables', 'view');
  const canApReport = !ctx.access || canActivity(ctx.access, 'reports_purchases.payables', 'view');

  const kpiCards = [
    { icon: DollarSign, label: 'Revenue (YTD)', value: d.kpis.revenueYtd, href: '/reports/profit-loss' },
    { icon: TrendingUp, label: 'Net Profit (YTD)', value: d.kpis.netProfitYtd, href: '/reports/profit-loss' },
    { icon: Wallet, label: 'Cash on Hand', value: d.kpis.cash, href: '/reports/balance-sheet' },
    { icon: FileText, label: 'Accounts Receivable', value: d.kpis.accountsReceivable, help: 'ar' as const, href: canArReport ? '/reports/ar-aging' : undefined },
    { icon: BookOpen, label: 'Accounts Payable', value: d.kpis.accountsPayable, help: 'ap' as const, href: canApReport ? '/reports/ap-aging' : undefined },
  ];

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Home" action={<QuickActions access={ctx.access} />} />
      <HomeTabs active="overview" attentionCount={attentionCount} />

      {/* QuickBooks-style workflow diagram: click any step to start that task
          (My Preferences > Desktop View can hide it). */}
      {myPrefs.showHomeWorkflow && (
        <HomeWorkflow balances={balances} allowedHrefs={allowedHrefs} showBalances={showBalances} />
      )}

      {/* What the AI did and what it needs from you (lib/services/aiActivity.ts). */}
      {ai && <AiActivityCard a={ai} />}

      {/* Reminders (Preferences > Reminders decides what shows). */}
      <Card id="reminders" className="mt-8 p-6 max-w-3xl scroll-mt-6">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-lg font-bold text-navy">Reminders</h2>
          <span className="flex gap-4 text-sm">
            <Link href="/calendar" className="font-semibold text-electric hover:underline">
              Calendar
            </Link>
            <Link href="/reminders" className="font-semibold text-electric hover:underline">
              All reminders
            </Link>
          </span>
        </div>
        <RemindersList compact />
      </Card>

      <h2 className="mt-10 mb-4 text-xl font-bold text-navy">Insights</h2>

      {/* KPI tiles */}
      <div className="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-5 gap-6">
        {kpiCards.map((c) => {
          const Icon = c.icon;
          return (
            <div
              key={c.label}
              className="relative rounded-2xl p-6 bg-white border border-slate-200/70 shadow-xl flex flex-col items-start hover:-translate-y-0.5 hover:shadow-lg transition duration-200 group"
            >
              <Icon className="h-7 w-7 text-electric mb-2" aria-hidden="true" />
              {c.href ? (
                <Link
                  href={c.href}
                  className="text-2xl font-semibold text-navy tabular-nums group-hover:text-electric transition-colors outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-electric/50"
                >
                  {formatCurrency(c.value)}
                </Link>
              ) : (
                <span className="text-2xl font-semibold text-navy tabular-nums">
                  {formatCurrency(c.value)}
                </span>
              )}
              <span className="mt-1 text-sm text-navy/50 font-medium inline-flex items-center gap-1">
                {c.label}
                {'help' in c && c.help && (
                  <span className="relative z-10">
                    <Help term={c.help} />
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>

      {/* Insight cards */}
      <div className="mt-8 grid grid-cols-1 lg:grid-cols-3 gap-6">
        <PlTrendCard trend={d.plTrend} />
        <ArAgingCard aging={d.arAging} />
        <StatusCard d={d} />
        <OverdueInvoicesCard d={d} />
        <BillsDueCard d={d} />
      </div>

      <p className="mt-8 text-sm text-navy/40">
        Live figures from your company ledger. Post invoices, bills, and payments to see them update.
      </p>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Quick actions
// ---------------------------------------------------------------------------

/** Home's "Needs attention" tab: the inbox (lib/services/attention.ts). */
function AttentionHome({ data }: { data: Awaited<ReturnType<typeof getAttention>> }) {
  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Home" />
      <HomeTabs active="attention" attentionCount={data.total} />
      <AttentionInbox initial={data} />
    </main>
  );
}

function LimitedHome({ allowedHrefs, attentionCount }: { allowedHrefs: string[] | null; attentionCount?: number }) {
  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Home" />
      <HomeTabs active="overview" attentionCount={attentionCount} />
      <Card className="p-6 max-w-xl mb-6">
        <p className="text-navy/70 text-sm">
          Welcome! Click a task below, or use the menu on the left, to get to the parts of the
          company file your role gives you access to. Ask your administrator if you need access to
          something else.
        </p>
      </Card>
      {allowedHrefs && <HomeWorkflow balances={[]} allowedHrefs={allowedHrefs} showBalances={false} />}
      <Card id="reminders" className="mt-8 p-6 max-w-3xl scroll-mt-6">
        <h2 className="mb-2 text-lg font-bold text-navy">Reminders</h2>
        <RemindersList compact />
      </Card>
    </main>
  );
}

function QuickActions({ access }: { access?: ServiceContext['access'] }) {
  const allActions = [
    // ?new=1 opens each page's create form directly (same deep links as the command palette).
    { href: '/invoices?new=1', label: 'New Invoice', icon: FilePlus2, activity: 'customers.invoices' as const, title: 'New Invoice (Ctrl+I)' },
    { href: '/expenses?new=1', label: 'Write Check', icon: PenLine, activity: 'banking.write_checks' as const, title: 'Write Check (Ctrl+W)' },
    { href: '/payments?new=1', label: 'Receive Payment', icon: HandCoins, activity: 'customers.payments' as const, title: 'Receive Payment' },
    { href: '/deposits?new=1', label: 'Make Deposit', icon: Banknote, activity: 'banking.deposits' as const, title: 'Make Deposit' },
  ];
  const actions = allActions.filter((a) => !access || canActivity(access, a.activity, 'create'));
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((a) => {
        const Icon = a.icon;
        return (
          <Link
            key={a.href}
            href={a.href}
            title={a.title}
            className="inline-flex items-center gap-2 rounded-lg bg-electric text-white text-sm font-semibold px-4 py-2 shadow hover:bg-electric/90 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50 focus-visible:ring-offset-1"
          >
            <Icon className="h-4 w-4" aria-hidden="true" />
            {a.label}
          </Link>
        );
      })}
      <Link
        href="/help"
        className="inline-flex items-center gap-2 rounded-lg bg-white border border-slate-200 text-navy text-sm font-semibold px-4 py-2 hover:bg-slate-50 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50 focus-visible:ring-offset-1"
      >
        <LifeBuoy className="h-4 w-4" aria-hidden="true" />
        Help
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------------------
// P&L trend sparkline (inline SVG, no chart deps)
// ---------------------------------------------------------------------------

function PlTrendCard({ trend }: { trend: DashboardInsights['plTrend'] }) {
  const nets = trend.map((t) => Number(t.net));
  const max = Math.max(...nets, 0);
  const min = Math.min(...nets, 0);
  const span = max - min || 1;
  const W = 260;
  const H = 64;
  const PAD = 4;
  const x = (i: number) => PAD + (i * (W - PAD * 2)) / Math.max(trend.length - 1, 1);
  const y = (v: number) => PAD + (H - PAD * 2) * (1 - (v - min) / span);
  const points = nets.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const zeroY = y(0);
  const latest = trend[trend.length - 1];

  return (
    <div className="rounded-2xl p-6 bg-white shadow-xl border border-slate-200/70">
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-bold text-navy/70 uppercase tracking-wide">
          P&amp;L Trend (6 months)
        </h2>
        <Link href="/reports/profit-loss" className="text-xs font-semibold text-electric hover:underline">
          Full report →
        </Link>
      </div>
      <div className="text-2xl font-semibold text-navy tabular-nums">
        {latest ? formatCurrency(latest.net) : '—'}
        <span className="ml-2 text-xs font-medium text-navy/40">net this month</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-3 w-full h-16" role="img" aria-label="Net income sparkline, last 6 months">
        <line x1={PAD} y1={zeroY} x2={W - PAD} y2={zeroY} style={{ stroke: CHART.axis }} strokeOpacity="0.15" strokeDasharray="3 3" />
        <polyline points={points} fill="none" style={{ stroke: CHART.positive }} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
        {nets.map((v, i) => (
          <circle key={i} cx={x(i)} cy={y(v)} r="2.5" style={{ fill: v < 0 ? CHART.negative : CHART.positive }} />
        ))}
      </svg>
      <div className="mt-1 flex justify-between text-[10px] text-navy/40 font-medium">
        {trend.map((t) => (
          <span key={t.month}>{t.month.slice(5)}</span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// A/R aging mini-bar
// ---------------------------------------------------------------------------

// Severity ramp: brand emerald -> brand gold -> kit red scale (red-400/500/800).
const AGING_SEGMENTS = [
  { key: 'current', label: 'Current', color: CHART.positive },
  { key: 'days1_30', label: '1–30', color: CHART.warning },
  { key: 'days31_60', label: '31–60', color: 'rgb(var(--red-400))' },
  { key: 'days61_90', label: '61–90', color: CHART.negative },
  { key: 'days91plus', label: '91+', color: 'rgb(var(--red-700))' },
] as const;

function ArAgingCard({ aging }: { aging: DashboardInsights['arAging'] }) {
  const values = AGING_SEGMENTS.map((s) => Math.max(Number(aging[s.key]), 0));
  const total = values.reduce((a, b) => a + b, 0);

  return (
    <div className="rounded-2xl p-6 bg-white shadow-xl border border-slate-200/70">
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-bold text-navy/70 uppercase tracking-wide">A/R Aging</h2>
        <Link href="/reports/ar-aging" className="text-xs font-semibold text-electric hover:underline">
          Full report →
        </Link>
      </div>
      <div className="text-2xl font-semibold text-navy tabular-nums">{formatCurrency(aging.total)}</div>
      <div className="mt-3 flex h-3 w-full overflow-hidden rounded-full bg-slate-100" role="img" aria-label="A/R aging buckets">
        {total > 0 &&
          AGING_SEGMENTS.map((s, i) =>
            values[i] > 0 ? (
              <div
                key={s.key}
                style={{ width: `${(values[i] / total) * 100}%`, backgroundColor: s.color }}
                title={`${s.label}: ${formatCurrency(aging[s.key])}`}
              />
            ) : null,
          )}
      </div>
      <div className="mt-3 grid grid-cols-5 gap-1 text-center">
        {AGING_SEGMENTS.map((s, i) => (
          <div key={s.key}>
            <div className="flex items-center justify-center gap-1 text-[10px] font-semibold text-navy/50">
              <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} />
              {s.label}
            </div>
            <div className="text-[11px] tabular-nums text-navy/80">{formatCurrency(values[i])}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status card: AP due soon, low stock, last reconciliation
// ---------------------------------------------------------------------------

function StatusCard({ d }: { d: DashboardInsights }) {
  const rec = d.lastReconciliation;
  return (
    <div className="rounded-2xl p-6 bg-white shadow-xl border border-slate-200/70 space-y-4">
      <h2 className="text-sm font-bold text-navy/70 uppercase tracking-wide">Quick Status</h2>

      <Link href="/bills" className="flex items-center gap-3 group">
        <CalendarClock className="h-6 w-6 text-electric shrink-0" />
        <div>
          <div className="text-lg font-semibold text-navy tabular-nums group-hover:text-electric">
            {formatCurrency(d.apDueSoon.total)}
          </div>
          <div className="text-xs text-navy/50">
            A/P due within {d.apDueSoon.horizonDays} days ({d.apDueSoon.count} bill{d.apDueSoon.count === 1 ? '' : 's'}, incl. overdue)
          </div>
        </div>
      </Link>

      <Link href="/items" className="flex items-center gap-3 group">
        <PackageSearch className={`h-6 w-6 shrink-0 ${d.lowStockCount > 0 ? 'text-gold' : 'text-emerald'}`} />
        <div>
          <div className="text-lg font-semibold text-navy tabular-nums group-hover:text-electric">
            {d.lowStockCount}
          </div>
          <div className="text-xs text-navy/50">inventory item{d.lowStockCount === 1 ? '' : 's'} at or below reorder point</div>
        </div>
      </Link>

      <Link href="/reconcile" className="flex items-center gap-3 group">
        {rec?.status === 'completed' ? (
          <CheckCircle2 className="h-6 w-6 text-emerald shrink-0" />
        ) : (
          <AlertTriangle className="h-6 w-6 text-gold shrink-0" />
        )}
        <div>
          <div className="text-sm font-semibold text-navy group-hover:text-electric">
            {rec
              ? `${rec.accountName} — ${rec.status === 'completed' ? 'reconciled' : rec.status.replace('_', ' ')}`
              : 'No reconciliations yet'}
          </div>
          <div className="text-xs text-navy/50">
            {rec
              ? `Statement ${formatDate(rec.statementDate)}`
              : 'Reconcile your bank accounts monthly'}
          </div>
        </div>
      </Link>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overdue invoices / bills due lists
// ---------------------------------------------------------------------------

function OverdueInvoicesCard({ d }: { d: DashboardInsights }) {
  return (
    <div className="rounded-2xl p-6 bg-white shadow-xl border border-slate-200/70 lg:col-span-2">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-bold text-navy/70 uppercase tracking-wide">
          Overdue Invoices{' '}
          <span className="text-navy/40 normal-case font-semibold">
            ({d.overdueInvoiceCount} · {formatCurrency(d.overdueInvoiceTotal)})
          </span>
        </h2>
        <Link href="/invoices" className="text-xs font-semibold text-electric hover:underline">
          All invoices →
        </Link>
      </div>
      {d.overdueInvoices.length === 0 ? (
        <p className="text-sm text-navy/40 py-4">Nothing overdue. Nice work.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {d.overdueInvoices.map((inv) => (
            <li key={inv.id}>
              <Link
                href={`/invoices?focus=${inv.id}`}
                className="flex items-center justify-between py-2 hover:bg-slate-50 rounded px-1"
              >
                <span className="text-sm text-navy">
                  <span className="font-semibold">#{inv.invoiceNumber}</span>{' '}
                  <span className="text-navy/60">{inv.customerName}</span>
                </span>
                <span className="text-sm tabular-nums">
                  <span className="text-red-600 font-semibold">{formatCurrency(inv.balanceDue)}</span>
                  <span className="ml-2 text-xs text-navy/40">{inv.daysOverdue}d late</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function BillsDueCard({ d }: { d: DashboardInsights }) {
  return (
    <div className="rounded-2xl p-6 bg-white shadow-xl border border-slate-200/70">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-bold text-navy/70 uppercase tracking-wide">
          Bills Due This Week{' '}
          <span className="text-navy/40 normal-case font-semibold">({d.billsDueThisWeekCount})</span>
        </h2>
        <Link href="/bills" className="text-xs font-semibold text-electric hover:underline">
          All bills →
        </Link>
      </div>
      {d.billsDueThisWeek.length === 0 ? (
        <p className="text-sm text-navy/40 py-4">No bills coming due in the next 7 days.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {d.billsDueThisWeek.map((b) => (
            <li key={b.id}>
              <Link
                href={`/bills?focus=${b.id}`}
                className="flex items-center justify-between py-2 hover:bg-slate-50 rounded px-1"
              >
                <span className="text-sm text-navy">
                  <span className="font-semibold">{b.billNumber || 'Bill'}</span>{' '}
                  <span className="text-navy/60">{b.vendorName}</span>
                </span>
                <span className="text-sm tabular-nums">
                  <span className="font-semibold text-navy">{formatCurrency(b.balanceDue)}</span>
                  <span className="ml-2 text-xs text-navy/40">{formatDate(b.dueDate)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 text-right text-sm font-semibold text-navy tabular-nums">
        Total: {formatCurrency(d.billsDueThisWeekTotal)}
      </div>
    </div>
  );
}
