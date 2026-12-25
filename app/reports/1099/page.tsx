'use client';

import { Suspense, useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ChevronRight, Receipt, Download, Printer, Settings2 } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  Label,
  Select,
  Table,
  Th,
  Td,
  Tr,
  PageHeader,
  Spinner,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency, Money, toAmountString } from '@/lib/money';
import { MoneyProvider, useMoney, useReportNumbers } from '@/app/reports/_components/NumberFormatPanel';
import { csvQuoted, withCsvBom } from '@/lib/csv';
import { lastCompletedYear } from '@/lib/formPeriods';
import { canDoActivity, useMe } from '@/lib/usePermissions';
import { withBackHref } from '@/lib/returnNav';
import { stdReportHref } from '@/lib/reports/catalog';
import { recordRecentReport, useReportWindowTitle } from '@/app/reports/_components/useReportViewState';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Tax1099Box = 'nec_1' | 'misc_1' | 'misc_3';

interface WorksheetRow {
  vendorId: string;
  vendorName: string;
  taxId: string | null;
  nec1: string;
  misc1: string;
  misc3: string;
  total: string;
  necEligible: boolean;
  miscEligible: boolean;
}

interface Worksheet {
  year: number;
  mapped: boolean;
  /** Amount at which a form is required for the year (lib/form1099Threshold.ts). */
  threshold?: string;
  /** Set when the IRS has not published the year's amount yet (`threshold` is the latest one). */
  thresholdNote?: string | null;
  rows: WorksheetRow[];
  /** Bank Review payments of the year that are in no vendor's total (no vendor is recorded). */
  feedPaymentsWithoutVendor?: { count: number; total: string };
}

/** "$2,000" — the worksheet's threshold for display (the $600 of years before 2026 by default). */
function thresholdLabel(threshold: string | undefined): string {
  return formatCurrency(threshold ?? '600').replace(/\.00$/, '');
}

interface MappingBoxMeta {
  box: Tax1099Box;
  label: string;
}

interface Tax1099Mapping {
  boxes: Array<{ box: Tax1099Box; accountIds: string[] }>;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
}

// ---------------------------------------------------------------------------
// CSV download
// ---------------------------------------------------------------------------

function downloadCsv(rows: WorksheetRow[], year: number, threshold?: string) {
  const headers = [
    'Vendor Name',
    'Tax ID (EIN/SSN)',
    'NEC Box 1 (Nonemployee Comp)',
    'MISC Box 1 (Rents)',
    'MISC Box 3 (Other Income)',
    'Total',
    'NEC Required',
    'MISC Required',
  ];
  const escape = (v: string) => csvQuoted(v); // formula-safe (lib/csv.ts)

  const lines = [
    `"1099 Worksheet — Calendar Year ${year}"`,
    `"Forms are required when a box reaches ${thresholdLabel(threshold)}. Card-settled payments are excluded (1099-K)."`,
    '',
    headers.map(escape).join(','),
    ...rows.map((r) =>
      [
        r.vendorName,
        r.taxId ?? '',
        r.nec1,
        r.misc1,
        r.misc3,
        r.total,
        r.necEligible ? 'Yes' : 'No',
        r.miscEligible ? 'Yes' : 'No',
      ]
        .map(escape)
        .join(','),
    ),
  ];

  const csv = lines.join('\r\n');
  const blob = new Blob([withCsvBom(csv)], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `1099-worksheet-${year}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// 1099-NEC PDF (GET /api/reports/1099-pdf: one vendor, or all=1 for every vendor that gets one)
// ---------------------------------------------------------------------------

function open1099NecPdf(year: number, vendorId: string | 'all') {
  const who = vendorId === 'all' ? 'all=1' : `vendorId=${encodeURIComponent(vendorId)}`;
  window.open(`/api/reports/1099-pdf?${who}&year=${year}`, '_blank');
}

// ---------------------------------------------------------------------------
// Year options (5 years back from current)
// ---------------------------------------------------------------------------

function buildYearOptions() {
  const current = new Date().getFullYear();
  const years: number[] = [];
  for (let y = current; y >= current - 5; y--) {
    years.push(y);
  }
  return years;
}

// ---------------------------------------------------------------------------
// Mapping editor
// ---------------------------------------------------------------------------

function MappingEditor({
  boxes,
  mapping,
  accounts,
  onSaved,
}: {
  boxes: MappingBoxMeta[];
  mapping: Tax1099Mapping | null;
  accounts: Account[];
  onSaved: () => void;
}) {
  // box -> Set of accountIds (local edit state)
  const [selection, setSelection] = useState<Record<string, string[]>>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const next: Record<string, string[]> = {};
    for (const b of boxes) next[b.box] = [];
    for (const entry of mapping?.boxes ?? []) next[entry.box] = [...entry.accountIds];
    setSelection(next);
  }, [mapping, boxes]);

  // Show expense accounts (the usual 1099 sources) plus anything already mapped.
  const mappedIds = new Set(Object.values(selection).flat());
  const candidates = accounts.filter((a) => a.type === 'expense' || mappedIds.has(a.id));

  function boxOf(accountId: string): string | null {
    for (const [box, ids] of Object.entries(selection)) {
      if (ids.includes(accountId)) return box;
    }
    return null;
  }

  function toggle(box: Tax1099Box, accountId: string, checked: boolean) {
    setSelection((prev) => {
      const next: Record<string, string[]> = {};
      for (const [b, ids] of Object.entries(prev)) {
        // An account feeds exactly one box: remove it everywhere, then add to the target.
        next[b] = ids.filter((id) => id !== accountId);
      }
      if (checked) next[box] = [...(next[box] ?? []), accountId];
      return next;
    });
  }

  async function handleSave() {
    setSaving(true);
    try {
      await api.patch('/api/reports/1099/mapping', {
        boxes: boxes.map((b) => ({ box: b.box, accountIds: selection[b.box] ?? [] })),
      });
      toast('1099 account mapping saved.', 'success');
      onSaved();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to save mapping.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  const anyMapped = Object.values(selection).some((ids) => ids.length > 0);

  return (
    <Card className="p-6 mb-6">
      <div className="flex items-center gap-2 mb-1">
        <Settings2 className="h-4 w-4 text-electric" />
        <h2 className="text-sm font-bold text-navy">Account-to-Box Mapping</h2>
      </div>
      <p className="text-xs text-navy/50 mb-4">
        Payments count toward a box only when the bill/expense line hits a mapped account.
        With no accounts mapped, everything counts as 1099-NEC Box 1. An account can feed
        only one box.
      </p>

      {candidates.length === 0 ? (
        <p className="text-sm text-navy/40">No expense accounts found.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {boxes.map((b) => (
            <div key={b.box} className="rounded-lg border border-slate-200 p-3">
              <p className="text-xs font-bold text-navy mb-2">{b.label}</p>
              <div className="max-h-48 overflow-y-auto space-y-1 pr-1">
                {candidates.map((a) => {
                  const currentBox = boxOf(a.id);
                  const checked = currentBox === b.box;
                  return (
                    <label
                      key={a.id}
                      className={`flex items-center gap-2 text-xs rounded px-1.5 py-1 cursor-pointer ${
                        checked ? 'bg-electric/10 text-navy font-semibold' : 'text-navy/70 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => toggle(b.box, a.id, e.target.checked)}
                      />
                      <span className="truncate">
                        {a.code} – {a.name}
                        {currentBox && currentBox !== b.box && (
                          <span className="ml-1 text-[10px] text-gold">(in another box)</span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="mt-4 flex items-center justify-between">
        <p className="text-xs text-navy/40">
          {anyMapped
            ? 'Mapping active — unmapped accounts are excluded from the worksheet.'
            : 'No mapping — all eligible payments count as NEC Box 1.'}
        </p>
        <Button size="sm" onClick={handleSave} loading={saving}>
          Save Mapping
        </Button>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Worksheet tables
// ---------------------------------------------------------------------------

function NecTable({
  rows,
  year,
  backHref,
  threshold,
  onPrint,
}: {
  rows: WorksheetRow[];
  year: number;
  backHref: string;
  threshold?: string;
  /** Opens one vendor's 1099-NEC PDF; left out when this person may not print 1099s. */
  onPrint?: (vendorId: string) => void;
}) {
  const money = useMoney();
  const visible = rows.filter((r) => Number(r.nec1) > 0);
  const total = toAmountString(Money.add(...visible.map((r) => r.nec1), 0));
  const columns = onPrint ? 5 : 4;
  return (
    <Card className="p-0 overflow-hidden mb-6">
      <div className="px-4 pt-4 pb-2">
        <h2 className="text-sm font-bold text-navy">1099-NEC Worksheet</h2>
        <p className="text-xs text-navy/50">Box 1 — Nonemployee compensation. Form required at {thresholdLabel(threshold)}.</p>
        {onPrint && (
          <p className="text-xs text-navy/50 print-hidden">
            Print opens a vendor&apos;s 1099-NEC as a PDF for your records. File Copy A with the IRS via official
            channels.
          </p>
        )}
      </div>
      <Table>
        <thead>
          <tr>
            <Th>Vendor Name</Th>
            <Th>Tax ID (EIN / SSN)</Th>
            <Th numeric>Box 1 — Nonemployee Comp</Th>
            <Th>Form Required</Th>
            {onPrint && <Th className="print-hidden">1099-NEC</Th>}
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr>
              <Td colSpan={columns} className="py-10 text-center text-navy/40">
                No NEC-reportable payments for this year.
              </Td>
            </tr>
          ) : (
            visible.map((row) => {
              const vendorHref = withBackHref(`/vendors?focus=${encodeURIComponent(row.vendorId)}`, backHref);
              const detailHref = withBackHref(
                stdReportHref('expenses-by-vendor-detail', {
                  vendorId: row.vendorId,
                  from: `${year}-01-01`,
                  to: `${year}-12-31`,
                }),
                backHref,
              );
              return (
                <Tr key={row.vendorId}>
                  <Td className="font-semibold text-navy">
                    <Link href={vendorHref} className="text-electric hover:underline" title="Edit vendor profile / Tax ID">
                      {row.vendorName}
                    </Link>
                  </Td>
                  <Td className="tabular-nums text-navy/70">
                    {row.taxId ?? (
                      <Link href={vendorHref} className="italic text-gold text-xs hover:underline" title="Add Tax ID on vendor">
                        Not on file — add
                      </Link>
                    )}
                  </Td>
                  <Td numeric className="font-semibold">
                    <Link href={detailHref} className="hover:text-electric hover:underline" title="View vendor payments for this year">
                      {money(row.nec1)}
                    </Link>
                  </Td>
                  <Td>
                    {row.necEligible ? (
                      <Badge tone="success">Required</Badge>
                    ) : (
                      <Badge tone="neutral">Under {thresholdLabel(threshold)}</Badge>
                    )}
                  </Td>
                  {onPrint && (
                    <Td className="print-hidden">
                      {/* Only a vendor that gets a 1099-NEC has a form to print (the PDF route
                          answers from the same worksheet rows). */}
                      {row.necEligible && (
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={`Print 1099-NEC for ${row.vendorName}`}
                          onClick={() => onPrint(row.vendorId)}
                        >
                          <Printer className="h-4 w-4" />
                          Print
                        </Button>
                      )}
                    </Td>
                  )}
                </Tr>
              );
            })
          )}
        </tbody>
        {visible.length > 0 && (
          <tfoot>
            <tr className="border-t-2 border-navy/20 bg-navy/5 font-bold text-navy">
              <td colSpan={2} className="py-3 px-4">
                Total — {visible.length} vendor{visible.length !== 1 ? 's' : ''}
              </td>
              <td className="py-3 px-4 text-right tabular-nums">{money(total)}</td>
              <td />
              {onPrint && <td className="print-hidden" />}
            </tr>
          </tfoot>
        )}
      </Table>
    </Card>
  );
}

function MiscTable({ rows, year, backHref, threshold }: { rows: WorksheetRow[]; year: number; backHref: string; threshold?: string }) {
  const money = useMoney();
  const visible = rows.filter((r) => Number(r.misc1) > 0 || Number(r.misc3) > 0);
  const totalRents = toAmountString(Money.add(...visible.map((r) => r.misc1), 0));
  const totalOther = toAmountString(Money.add(...visible.map((r) => r.misc3), 0));
  return (
    <Card className="p-0 overflow-hidden mb-6">
      <div className="px-4 pt-4 pb-2">
        <h2 className="text-sm font-bold text-navy">1099-MISC Worksheet</h2>
        <p className="text-xs text-navy/50">
          Box 1 — Rents; Box 3 — Other income. Form required when a box reaches {thresholdLabel(threshold)}. Map accounts
          to MISC boxes above to populate this worksheet.
        </p>
      </div>
      <Table>
        <thead>
          <tr>
            <Th>Vendor Name</Th>
            <Th>Tax ID (EIN / SSN)</Th>
            <Th numeric>Box 1 — Rents</Th>
            <Th numeric>Box 3 — Other Income</Th>
            <Th>Form Required</Th>
          </tr>
        </thead>
        <tbody>
          {visible.length === 0 ? (
            <tr>
              <Td colSpan={5} className="py-10 text-center text-navy/40">
                No MISC-reportable payments for this year.
              </Td>
            </tr>
          ) : (
            visible.map((row) => {
              const vendorHref = withBackHref(`/vendors?focus=${encodeURIComponent(row.vendorId)}`, backHref);
              const detailHref = withBackHref(
                stdReportHref('expenses-by-vendor-detail', {
                  vendorId: row.vendorId,
                  from: `${year}-01-01`,
                  to: `${year}-12-31`,
                }),
                backHref,
              );
              return (
                <Tr key={row.vendorId}>
                  <Td className="font-semibold text-navy">
                    <Link href={vendorHref} className="text-electric hover:underline" title="Edit vendor profile / Tax ID">
                      {row.vendorName}
                    </Link>
                  </Td>
                  <Td className="tabular-nums text-navy/70">
                    {row.taxId ?? (
                      <Link href={vendorHref} className="italic text-gold text-xs hover:underline" title="Add Tax ID on vendor">
                        Not on file — add
                      </Link>
                    )}
                  </Td>
                  <Td numeric className="font-semibold">
                    <Link href={detailHref} className="hover:text-electric hover:underline">
                      {money(row.misc1)}
                    </Link>
                  </Td>
                  <Td numeric className="font-semibold">
                    <Link href={detailHref} className="hover:text-electric hover:underline">
                      {money(row.misc3)}
                    </Link>
                  </Td>
                  <Td>
                    {row.miscEligible ? (
                      <Badge tone="success">Required</Badge>
                    ) : (
                      <Badge tone="neutral">Under {thresholdLabel(threshold)}</Badge>
                    )}
                  </Td>
                </Tr>
              );
            })
          )}
        </tbody>
        {visible.length > 0 && (
          <tfoot>
            <tr className="border-t-2 border-navy/20 bg-navy/5 font-bold text-navy">
              <td colSpan={2} className="py-3 px-4">
                Total — {visible.length} vendor{visible.length !== 1 ? 's' : ''}
              </td>
              <td className="py-3 px-4 text-right tabular-nums">{money(totalRents)}</td>
              <td className="py-3 px-4 text-right tabular-nums">{money(totalOther)}</td>
              <td />
            </tr>
          </tfoot>
        )}
      </Table>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Report1099Page() {
  return (
    <Suspense fallback={null}>
      <Report1099View />
    </Suspense>
  );
}

function Report1099View() {
  const router = useRouter();
  const pathname = usePathname() || '/reports/1099';
  const search = useSearchParams();
  // Fonts & Numbers (the same remembered format as the standard reports).
  const nums = useReportNumbers();
  const yearOptions = buildYearOptions();
  // The 1099-NEC PDF needs Print on 1099 Reports (the server checks it too).
  const { me } = useMe();
  const canPrint = canDoActivity(me, 'reports_purchases.tax_1099', 'print');

  // 1099s are prepared for the last finished calendar year (QB: "Last Calendar Year").
  const [selectedYear, setSelectedYear] = useState(() => {
    const y = search?.get('year');
    return y && /^\d{4}$/.test(y) ? y : String(lastCompletedYear());
  });
  const [worksheet, setWorksheet] = useState<Worksheet | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mappingOpen, setMappingOpen] = useState(false);

  // Mapping editor data
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [mapping, setMapping] = useState<Tax1099Mapping | null>(null);
  const [mappingBoxes, setMappingBoxes] = useState<MappingBoxMeta[]>([]);

  const backHref = `${pathname}?year=${selectedYear}`;
  useReportWindowTitle(`1099 Worksheets (${selectedYear})`);
  useEffect(() => {
    recordRecentReport({ key: '1099', title: '1099 Summary', href: '/reports/1099' });
  }, []);

  const loadReport = useCallback(async (yr: string = selectedYear, syncUrl = false) => {
    if (syncUrl) router.replace(`${pathname}?year=${yr}`, { scroll: false });
    setLoading(true);
    setError(null);
    setWorksheet(null);
    try {
      const data = await api.get<Worksheet>(
        `/api/reports/1099?year=${yr}&worksheet=1`,
      );
      setWorksheet(data);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to load 1099 worksheet.';
      setError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, [selectedYear, pathname, router]);

  const loadMapping = useCallback(async () => {
    try {
      const data = await api.get<{ mapping: Tax1099Mapping | null; boxes: MappingBoxMeta[] }>(
        '/api/reports/1099/mapping',
      );
      setMapping(data.mapping);
      setMappingBoxes(data.boxes);
    } catch {
      // Non-fatal: the worksheet still works without the editor.
    }
  }, []);

  // Auto-load on mount
  useEffect(() => {
    void loadReport(selectedYear, false);
    void loadMapping();
    api.get<Account[]>('/api/accounts').then(setAccounts).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleMappingSaved() {
    await loadMapping();
    await loadReport(selectedYear, false);
  }

  return (
    <MoneyProvider value={nums.money}>
    <main className={`min-h-screen bg-offwhite p-8 ${nums.tableClass}`}>
      <nav aria-label="Report breadcrumb" className="mb-2 flex items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <span>Receivables / Payables</span>
      </nav>
      <PageHeader
        title="1099 Worksheets (NEC + MISC)"
        icon={Receipt}
        action={
          <div className="flex items-center gap-2 print-hidden">
            {canPrint && (
              <Button
                variant="secondary"
                size="sm"
                disabled={!worksheet?.rows.some((r) => r.necEligible)}
                title="Every vendor that gets a 1099-NEC this year, one page each"
                onClick={() => worksheet && open1099NecPdf(worksheet.year, 'all')}
              >
                <Printer className="h-4 w-4" />
                Print all 1099-NEC
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              disabled={!worksheet?.rows.length}
              onClick={() => worksheet && downloadCsv(worksheet.rows, worksheet.year, worksheet.threshold)}
            >
              <Download className="h-4 w-4" />
              Download CSV
            </Button>
          </div>
        }
      />
      <div className="-mt-3 mb-4 flex justify-end print-hidden">{nums.button}</div>
      {nums.panel}

      {/* ---- Year picker ---- */}
      <Card className="p-4 mb-6 print-hidden" data-filter-form="">
        <div className="flex flex-wrap items-end gap-4">
          <div>
            <Label htmlFor="year">Calendar Year</Label>
            <Select
              id="year"
              value={selectedYear}
              onChange={(e) => {
                const yr = e.target.value;
                setSelectedYear(yr);
                void loadReport(yr, true);
              }}
            >
              {yearOptions.map((y) => (
                <option key={y} value={String(y)}>
                  {y}
                </option>
              ))}
            </Select>
          </div>
          <Button onClick={() => void loadReport(selectedYear, true)} disabled={loading}>
            {loading ? 'Loading…' : 'Run Report'}
          </Button>
          {mappingBoxes.length > 0 && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setMappingOpen((o) => !o)}
              aria-expanded={mappingOpen}
            >
              <Settings2 className="h-4 w-4" />
              {mappingOpen ? 'Hide account mapping' : 'Account mapping'}
            </Button>
          )}
          {worksheet && (
            <Badge tone={worksheet.mapped ? 'info' : 'neutral'}>
              {worksheet.mapped ? 'Account mapping active' : 'No mapping — all to NEC Box 1'}
            </Badge>
          )}
        </div>

        <p className="mt-3 text-xs text-navy/50">
          Sums payments to 1099 vendors (bill payments + direct expenses) for the calendar year,
          split into NEC / MISC boxes by the account mapping. Credit-card payments are
          excluded — those belong on the card processor&apos;s 1099-K.
        </p>
      </Card>

      {/* ---- Payments the worksheet cannot count (Bank Review records no vendor) ---- */}
      {!loading && worksheet && (worksheet.feedPaymentsWithoutVendor?.count ?? 0) > 0 && (
        <Card className="p-4 mb-6 border border-gold/30 bg-gold/10" data-feed-warning="">
          <p className="text-sm text-navy/80 leading-relaxed">
            <strong>
              {worksheet.feedPaymentsWithoutVendor!.count} payment
              {worksheet.feedPaymentsWithoutVendor!.count === 1 ? '' : 's'} added in Bank Review in {worksheet.year},{' '}
              {formatCurrency(worksheet.feedPaymentsWithoutVendor!.total)} in all,{' '}
              {worksheet.feedPaymentsWithoutVendor!.count === 1 ? 'is' : 'are'} not in these totals.
            </strong>{' '}
            Bank Review records no vendor on a payment it adds, so it cannot be counted toward anyone&apos;s 1099
            {worksheet.mapped ? ' (only payments on the accounts mapped below are counted here)' : ''}. If any of them
            went to a 1099 vendor, undo the Add in Bank Review, enter the payment as a check or an expense for that
            vendor, and match the bank line to it. Card payments are left out.
          </p>
        </Card>
      )}

      {/* ---- A year whose 1099 threshold the IRS has not published yet ---- */}
      {!loading && worksheet?.thresholdNote && (
        <Card className="p-4 mb-6 border border-gold/30 bg-gold/10" data-threshold-note="">
          <p className="text-sm text-navy/80 leading-relaxed">{worksheet.thresholdNote}</p>
        </Card>
      )}

      {/* ---- Collapsible mapping editor (kept out of the way of the worksheets until toggled) ---- */}
      {mappingOpen && mappingBoxes.length > 0 && (
        <MappingEditor
          boxes={mappingBoxes}
          mapping={mapping}
          accounts={accounts}
          onSaved={handleMappingSaved}
        />
      )}

      {/* ---- Results ---- */}
      {loading && (
        <Card>
          <div className="flex items-center justify-center gap-2 py-16 text-navy/50 text-sm">
            <Spinner className="h-4 w-4" /> Loading…
          </div>
        </Card>
      )}

      {!loading && error && (
        <Card>
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <p className="text-red-600 text-sm">{error}</p>
            <Button variant="secondary" size="sm" onClick={() => void loadReport(selectedYear, false)}>
              Retry
            </Button>
          </div>
        </Card>
      )}

      {!loading && !error && worksheet !== null && (
        <>
          <NecTable
            rows={worksheet.rows}
            year={worksheet.year}
            backHref={backHref}
            threshold={worksheet.threshold}
            onPrint={canPrint ? (vendorId) => open1099NecPdf(worksheet.year, vendorId) : undefined}
          />
          <MiscTable rows={worksheet.rows} year={worksheet.year} backHref={backHref} threshold={worksheet.threshold} />
        </>
      )}
    </main>
    </MoneyProvider>
  );
}
