'use client';

import { Suspense, useEffect, useState, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Building2, ChevronRight } from 'lucide-react';
import { Button, Card, PageHeader, Table, Th, Td, Tr, Badge, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { Money, toAmountString } from '@/lib/money';
import { MoneyProvider, useMoney, useReportNumbers } from '@/app/reports/_components/NumberFormatPanel';
import ReportToolbar, { type ExportTable } from '@/app/reports/_components/ReportToolbar';
import { recordRecentReport, useReportWindowTitle } from '@/app/reports/_components/useReportViewState';
import type { ConsolidatedPL, ConsolidatedBS } from '@/lib/services/consolidation';
import { AsOfControl, RangeControls } from '../_components/shared';

// ---------------------------------------------------------------------------
// Types (mirrored from service layer; avoid direct server import in client)
// ---------------------------------------------------------------------------

type ReportType = 'pl' | 'bs';

/** MM/DD/YYYY of the calendar day an API date names (its UTC day — the stored-date convention). */
const dayLabel = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function SectionHeader({ label, colSpan }: { label: string; colSpan: number }) {
  return (
    <tr className="bg-navy/5">
      <td className="py-2 px-3 font-bold text-navy" colSpan={colSpan}>
        {label}
      </td>
    </tr>
  );
}

function TotalRow({
  label,
  values,
  className = '',
}: {
  label: string;
  values: string[];
  className?: string;
}) {
  const money = useMoney();
  return (
    <tr className={`border-t border-navy/20 font-semibold text-navy/80 ${className}`}>
      <td className="py-2 px-3">{label}</td>
      {values.map((v, i) => (
        <td key={i} className="py-2 px-3 text-right tabular-nums">
          {money(v)}
        </td>
      ))}
    </tr>
  );
}

// ---------------------------------------------------------------------------
// P&L table
// ---------------------------------------------------------------------------

function PLTable({ data }: { data: ConsolidatedPL }) {
  const money = useMoney();
  const { companies, consolidated } = data;
  const colSpan = companies.length + 2; // label + one per company + consolidated

  return (
    <div className="overflow-x-auto">
      <Table>
        <thead>
          <tr>
            <Th className="min-w-[160px]">Account</Th>
            {companies.map((c) => (
              <Th key={c.companyId} className="text-right min-w-[140px]">
                {c.companyName}
              </Th>
            ))}
            <Th className="text-right min-w-[140px] bg-navy/5">Consolidated</Th>
          </tr>
        </thead>
        <tbody>
          {/* ---- Income ---- */}
          <SectionHeader label="Income" colSpan={colSpan} />
          {companies.some((c) => c.report.income.length > 0) ? (
            // Collect all unique account codes across all companies.
            Array.from(
              new Map(
                companies.flatMap((c) => c.report.income.map((l) => [l.code, l.name])),
              ).entries(),
            )
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([code, name]) => (
                <Tr key={code}>
                  <Td className="pl-8 text-navy">
                    <span className="text-navy/40 text-xs mr-2">{code}</span>
                    {name}
                  </Td>
                  {companies.map((c) => {
                    const line = c.report.income.find((l) => l.code === code);
                    return (
                      <Td key={c.companyId} className="text-right tabular-nums text-navy">
                        {line ? money(line.amount) : '-'}
                      </Td>
                    );
                  })}
                  <Td className="text-right tabular-nums text-navy bg-navy/5">
                    {money(
                      Money.add(
                        ...companies.map((c) => c.report.income.find((l) => l.code === code)?.amount),
                      ),
                    )}
                  </Td>
                </Tr>
              ))
          ) : (
            <Tr>
              <Td className="pl-8 text-navy/40 italic" colSpan={colSpan}>
                No income accounts with activity
              </Td>
            </Tr>
          )}
          <TotalRow
            label="Total Income"
            values={[...companies.map((c) => c.report.totalIncome), consolidated.totalIncome]}
          />

          {/* ---- Spacer ---- */}
          <tr>
            <td className="py-1" colSpan={colSpan} />
          </tr>

          {/* ---- Expenses ---- */}
          <SectionHeader label="Expenses" colSpan={colSpan} />
          {companies.some((c) => c.report.expenses.length > 0) ? (
            Array.from(
              new Map(
                companies.flatMap((c) => c.report.expenses.map((l) => [l.code, l.name])),
              ).entries(),
            )
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([code, name]) => (
                <Tr key={code}>
                  <Td className="pl-8 text-navy">
                    <span className="text-navy/40 text-xs mr-2">{code}</span>
                    {name}
                  </Td>
                  {companies.map((c) => {
                    const line = c.report.expenses.find((l) => l.code === code);
                    return (
                      <Td key={c.companyId} className="text-right tabular-nums text-navy">
                        {line ? money(line.amount) : '-'}
                      </Td>
                    );
                  })}
                  <Td className="text-right tabular-nums text-navy bg-navy/5">
                    {money(
                      Money.add(
                        ...companies.map((c) => c.report.expenses.find((l) => l.code === code)?.amount),
                      ),
                    )}
                  </Td>
                </Tr>
              ))
          ) : (
            <Tr>
              <Td className="pl-8 text-navy/40 italic" colSpan={colSpan}>
                No expense accounts with activity
              </Td>
            </Tr>
          )}
          <TotalRow
            label="Total Expenses"
            values={[...companies.map((c) => c.report.totalExpenses), consolidated.totalExpenses]}
          />
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-navy/30 text-base font-bold">
            <td className="py-3 px-3 text-navy">Net Income</td>
            {companies.map((c) => {
              const net = parseFloat(c.report.netIncome);
              return (
                <td
                  key={c.companyId}
                  className={`py-3 px-3 text-right tabular-nums ${
                    net >= 0 ? 'text-emerald' : 'text-red-600'
                  }`}
                >
                  {money(c.report.netIncome)}
                </td>
              );
            })}
            <td
              className={`py-3 px-3 text-right tabular-nums bg-navy/5 ${
                parseFloat(consolidated.netIncome) >= 0 ? 'text-emerald' : 'text-red-600'
              }`}
            >
              {money(consolidated.netIncome)}
            </td>
          </tr>
        </tfoot>
      </Table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Balance Sheet table
// ---------------------------------------------------------------------------

function BSSection({
  label,
  companies,
  consolidated,
  getLines,
  getTotal,
  colSpan,
}: {
  label: string;
  companies: ConsolidatedBS['companies'];
  consolidated: ConsolidatedBS['consolidated'];
  getLines: (r: ConsolidatedBS['companies'][0]['report']) => { code: string; name: string; amount: string }[];
  getTotal: (r: ConsolidatedBS['consolidated']) => string;
  colSpan: number;
}) {
  const money = useMoney();
  const allCodes = Array.from(
    new Map(
      companies.flatMap((c) => getLines(c.report).map((l) => [l.code, l.name])),
    ).entries(),
  ).sort(([a], [b]) => a.localeCompare(b));

  return (
    <>
      <SectionHeader label={label} colSpan={colSpan} />
      {allCodes.length === 0 ? (
        <Tr>
          <Td className="pl-8 text-navy/40 italic" colSpan={colSpan}>
            No accounts with activity
          </Td>
        </Tr>
      ) : (
        allCodes.map(([code, name]) => (
          <Tr key={code}>
            <Td className="pl-8 text-navy">
              <span className="text-navy/40 text-xs mr-2">{code}</span>
              {name}
            </Td>
            {companies.map((c) => {
              const line = getLines(c.report).find((l) => l.code === code);
              return (
                <Td key={c.companyId} className="text-right tabular-nums text-navy">
                  {line ? money(line.amount) : '-'}
                </Td>
              );
            })}
            <Td className="text-right tabular-nums text-navy bg-navy/5">
              {money(
                Money.add(
                  ...companies.map((c) => getLines(c.report).find((l) => l.code === code)?.amount),
                ),
              )}
            </Td>
          </Tr>
        ))
      )}
      <TotalRow
        label={`Total ${label}`}
        values={[
          ...companies.map((c) =>
            toAmountString(Money.add(...getLines(c.report).map((l) => l.amount))),
          ),
          getTotal(consolidated),
        ]}
      />
    </>
  );
}

function BSTable({ data }: { data: ConsolidatedBS }) {
  const money = useMoney();
  const { companies, consolidated } = data;
  const colSpan = companies.length + 2;

  return (
    <div className="overflow-x-auto">
      <Table>
        <thead>
          <tr>
            <Th className="min-w-[160px]">Account</Th>
            {companies.map((c) => (
              <Th key={c.companyId} className="text-right min-w-[140px]">
                {c.companyName}
              </Th>
            ))}
            <Th className="text-right min-w-[140px] bg-navy/5">Consolidated</Th>
          </tr>
        </thead>
        <tbody>
          <BSSection
            label="Assets"
            companies={companies}
            consolidated={consolidated}
            getLines={(r) => r.assets}
            getTotal={(r) => r.totalAssets}
            colSpan={colSpan}
          />
          <tr>
            <td className="py-1" colSpan={colSpan} />
          </tr>
          <BSSection
            label="Liabilities"
            companies={companies}
            consolidated={consolidated}
            getLines={(r) => r.liabilities}
            getTotal={(r) => r.totalLiabilities}
            colSpan={colSpan}
          />
          <tr>
            <td className="py-1" colSpan={colSpan} />
          </tr>
          <BSSection
            label="Equity"
            companies={companies}
            consolidated={consolidated}
            getLines={(r) => r.equity}
            getTotal={(r) => r.totalEquity}
            colSpan={colSpan}
          />
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-navy/30 text-sm font-bold text-navy/70">
            <td className="py-2 px-3">Retained Earnings (net income)</td>
            {companies.map((c) => (
              <td key={c.companyId} className="py-2 px-3 text-right tabular-nums">
                {money(c.report.retainedEarnings)}
              </td>
            ))}
            <td className="py-2 px-3 text-right tabular-nums bg-navy/5">
              {money(consolidated.retainedEarnings)}
            </td>
          </tr>
          <tr className="border-t-2 border-navy/30 text-base font-bold">
            <td className="py-3 px-3 text-navy">Total Equity (incl. retained earnings)</td>
            {companies.map((c) => (
              <td key={c.companyId} className="py-3 px-3 text-right tabular-nums text-navy">
                {money(c.report.totalEquity)}
              </td>
            ))}
            <td className="py-3 px-3 text-right tabular-nums text-navy bg-navy/5">
              {money(consolidated.totalEquity)}
            </td>
          </tr>
          <tr className="border-t border-navy/20 font-semibold text-navy/80">
            <td className="py-2 px-3 text-navy">Balanced?</td>
            {companies.map((c) => (
              <td key={c.companyId} className="py-2 px-3 text-right">
                {c.report.balanced ? (
                  <Badge tone="success">Yes</Badge>
                ) : (
                  <Badge tone="danger">No</Badge>
                )}
              </td>
            ))}
            <td className="py-2 px-3 text-right bg-navy/5">
              {consolidated.balanced ? (
                <Badge tone="success">Yes</Badge>
              ) : (
                <Badge tone="danger">No</Badge>
              )}
            </td>
          </tr>
        </tfoot>
      </Table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ConsolidatedReportPage() {
  return (
    <Suspense fallback={null}>
      <ConsolidatedReportView />
    </Suspense>
  );
}

function ConsolidatedReportView() {
  const router = useRouter();
  const pathname = usePathname() || '/reports/consolidated';
  const search = useSearchParams();
  // Fonts & Numbers (the same remembered format as the standard reports).
  const nums = useReportNumbers();
  const [reportType, setReportType] = useState<ReportType>(() => (search?.get('type') === 'bs' ? 'bs' : 'pl'));
  const [plData, setPlData] = useState<ConsolidatedPL | null>(null);
  const [bsData, setBsData] = useState<ConsolidatedBS | null>(null);
  const [loading, setLoading] = useState(false);
  // Blank = the server's defaults (fiscal year to date / as of today), shown in the subtitle.
  const [from, setFrom] = useState(() => search?.get('from') ?? '');
  const [to, setTo] = useState(() => search?.get('to') ?? '');
  const [asOf, setAsOf] = useState(() => search?.get('asOf') ?? '');

  useReportWindowTitle(reportType === 'pl' ? 'Consolidated Profit & Loss' : 'Consolidated Balance Sheet');
  useEffect(() => {
    recordRecentReport({ key: 'consolidated', title: 'Consolidated Reports', href: '/reports/consolidated' });
  }, []);

  const fetchReport = useCallback(
    async (type: ReportType, dates: { from: string; to: string; asOf: string }, syncUrl = true) => {
      if (syncUrl) {
        const u = new URLSearchParams({ type });
        if (type === 'pl') {
          if (dates.from) u.set('from', dates.from);
          if (dates.to) u.set('to', dates.to);
        } else if (dates.asOf) {
          u.set('asOf', dates.asOf);
        }
        router.replace(`${pathname}?${u.toString()}`, { scroll: false });
      }
      setLoading(true);
      try {
        if (type === 'pl') {
          const qs = new URLSearchParams({ type: 'pl' });
          if (dates.from) qs.set('from', dates.from);
          if (dates.to) qs.set('to', dates.to);
          const data = await api.get<ConsolidatedPL>(`/api/reports/consolidated?${qs.toString()}`);
          setPlData(data);
        } else {
          const qs = new URLSearchParams({ type: 'bs' });
          if (dates.asOf) qs.set('asOf', dates.asOf);
          const data = await api.get<ConsolidatedBS>(`/api/reports/consolidated?${qs.toString()}`);
          setBsData(data);
        }
      } catch (err) {
        toast(err instanceof ApiError ? err.message : 'Failed to load report', 'danger');
      } finally {
        setLoading(false);
      }
    },
    [pathname, router],
  );

  useEffect(() => {
    void fetchReport(reportType, { from, to, asOf }, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportType, fetchReport]);

  const period =
    reportType === 'pl'
      ? plData?.consolidated.from && plData.consolidated.to
        ? `${dayLabel(plData.consolidated.from)} – ${dayLabel(plData.consolidated.to)}`
        : ''
      : bsData?.consolidated.asOf
        ? `As of ${dayLabel(bsData.consolidated.asOf)}`
        : '';

  const exportTable: ExportTable | null = useMemo(() => {
    if (reportType === 'pl' && plData && plData.companies.length > 0) {
      const companies = plData.companies;
      const columns = [
        { header: 'Account' },
        ...companies.map((c) => ({ header: c.companyName, numeric: true })),
        { header: 'Consolidated', numeric: true },
      ];
      const rows: (string | number | null)[][] = [];
      const addSection = (label: string, getLines: (c: ConsolidatedPL['companies'][number]) => { code: string; name: string; amount: string }[], totalLabel: string, getTotal: (c: ConsolidatedPL['companies'][number]) => string, consTotal: string) => {
        rows.push([label, ...companies.map(() => ''), '']);
        const codes = Array.from(new Map(companies.flatMap((c) => getLines(c).map((l) => [l.code, l.name]))).entries()).sort(([a], [b]) => a.localeCompare(b));
        for (const [code, name] of codes) {
          rows.push([
            `  ${code} ${name}`,
            ...companies.map((c) => getLines(c).find((l) => l.code === code)?.amount ?? '0.00'),
            toAmountString(Money.add(...companies.map((c) => getLines(c).find((l) => l.code === code)?.amount))),
          ]);
        }
        rows.push([totalLabel, ...companies.map(getTotal), consTotal]);
      };
      addSection('Income', (c) => c.report.income, 'Total Income', (c) => c.report.totalIncome, plData.consolidated.totalIncome);
      addSection('Expenses', (c) => c.report.expenses, 'Total Expenses', (c) => c.report.totalExpenses, plData.consolidated.totalExpenses);
      return {
        filename: 'consolidated-profit-loss',
        title: 'Consolidated Profit & Loss',
        subtitle: period,
        columns,
        rows,
        totals: [['Net Income', ...companies.map((c) => c.report.netIncome), plData.consolidated.netIncome]],
      };
    }
    if (reportType === 'bs' && bsData && bsData.companies.length > 0) {
      const companies = bsData.companies;
      const columns = [
        { header: 'Account' },
        ...companies.map((c) => ({ header: c.companyName, numeric: true })),
        { header: 'Consolidated', numeric: true },
      ];
      const rows: (string | number | null)[][] = [];
      const addSection = (label: string, getLines: (c: ConsolidatedBS['companies'][number]) => { code: string; name: string; amount: string }[], consTotal: string) => {
        rows.push([label, ...companies.map(() => ''), '']);
        const codes = Array.from(new Map(companies.flatMap((c) => getLines(c).map((l) => [l.code, l.name]))).entries()).sort(([a], [b]) => a.localeCompare(b));
        for (const [code, name] of codes) {
          rows.push([
            `  ${code} ${name}`,
            ...companies.map((c) => getLines(c).find((l) => l.code === code)?.amount ?? '0.00'),
            toAmountString(Money.add(...companies.map((c) => getLines(c).find((l) => l.code === code)?.amount))),
          ]);
        }
        rows.push([
          `Total ${label}`,
          ...companies.map((c) => toAmountString(Money.add(...getLines(c).map((l) => l.amount)))),
          consTotal,
        ]);
      };
      addSection('Assets', (c) => c.report.assets, bsData.consolidated.totalAssets);
      addSection('Liabilities', (c) => c.report.liabilities, bsData.consolidated.totalLiabilities);
      addSection('Equity', (c) => c.report.equity, bsData.consolidated.totalEquity);
      return {
        filename: 'consolidated-balance-sheet',
        title: 'Consolidated Balance Sheet',
        subtitle: period,
        columns,
        rows,
        totals: [
          ['Retained Earnings (net income)', ...companies.map((c) => c.report.retainedEarnings), bsData.consolidated.retainedEarnings],
          ['Total Equity (incl. retained earnings)', ...companies.map((c) => c.report.totalEquity), bsData.consolidated.totalEquity],
        ],
      };
    }
    return null;
  }, [reportType, plData, bsData, period]);

  const companyCount =
    reportType === 'pl' ? (plData?.companies.length ?? 0) : (bsData?.companies.length ?? 0);

  return (
    <MoneyProvider value={nums.money}>
    <main className={`min-h-screen bg-offwhite p-8 ${nums.tableClass}`}>
      <nav aria-label="Report breadcrumb" className="mb-2 flex items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <span>Multiple Companies</span>
      </nav>
      <nav aria-label="More combined reports" className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-sm print-hidden">
        <span className="text-navy/50">More combined reports:</span>
        <Link className="text-electric hover:underline" href="/reports/std/combined-trial-balance">Trial Balance</Link>
        <Link className="text-electric hover:underline" href="/reports/std/combined-cash-flow">Cash Flow</Link>
        <Link className="text-electric hover:underline" href="/reports/std/combined-pl-by-month">P&amp;L by Month</Link>
        <Link className="text-electric hover:underline" href="/reports/std/combined-ar-aging">A/R Aging</Link>
        <Link className="text-electric hover:underline" href="/reports/std/combined-ap-aging">A/P Aging</Link>
      </nav>
      <PageHeader
        title="Consolidated Reports"
        icon={Building2}
        action={
          <div className="flex items-center gap-2 print-hidden">
            <Button
              variant={reportType === 'pl' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => {
                setReportType('pl');
                void fetchReport('pl', { from, to, asOf }, true);
              }}
            >
              Profit &amp; Loss
            </Button>
            <Button
              variant={reportType === 'bs' ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => {
                setReportType('bs');
                void fetchReport('bs', { from, to, asOf }, true);
              }}
            >
              Balance Sheet
            </Button>
          </div>
        }
      />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 print-hidden">
        <ReportToolbar table={exportTable} disabled={loading} className="mb-0" />
        {nums.button}
      </div>
      {nums.panel}

      <Card className="p-4 mb-4 print-hidden" data-filter-form="">
        {reportType === 'pl' ? (
          <RangeControls from={from} to={to} onFrom={setFrom} onTo={setTo} onRun={() => void fetchReport('pl', { from, to, asOf }, true)} />
        ) : (
          <AsOfControl asOf={asOf} onChange={setAsOf} onRun={() => void fetchReport('bs', { from, to, asOf }, true)} />
        )}
      </Card>

      {/* Subtitle */}
      <p className="text-navy/50 text-sm mb-6">
        {period && <span className="font-semibold text-navy/70">{period}. </span>}
        Multi-entity view across{' '}
        <span className="font-semibold text-navy/70">{companyCount}</span>{' '}
        {companyCount === 1 ? 'company' : 'companies'}. The last column shows the arithmetic
        consolidated total.
      </p>

      <Card>
        {loading ? (
          <div className="p-12 text-center text-navy/40 text-sm">Loading report...</div>
        ) : reportType === 'pl' && plData ? (
          plData.companies.length === 0 ? (
            <div className="p-12 text-center">
              <Building2 className="mx-auto h-10 w-10 text-navy/20 mb-3" />
              <p className="text-navy/50 text-sm">No companies you can report on were found.</p>
            </div>
          ) : (
            <PLTable data={plData} />
          )
        ) : reportType === 'bs' && bsData ? (
          bsData.companies.length === 0 ? (
            <div className="p-12 text-center">
              <Building2 className="mx-auto h-10 w-10 text-navy/20 mb-3" />
              <p className="text-navy/50 text-sm">No companies you can report on were found.</p>
            </div>
          ) : (
            <BSTable data={bsData} />
          )
        ) : null}
      </Card>
    </main>
    </MoneyProvider>
  );
}
