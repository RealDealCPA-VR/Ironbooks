'use client';

import { Suspense, useEffect, useState, useCallback, useRef } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ChevronRight, FileText, Printer, Download, Layers, FolderArchive } from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Label,
  Select,
  Table,
  Th,
  Td,
  Tr,
  PageHeader,
  Badge,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { todayISO } from '@/lib/dates';
import { withBackHref } from '@/lib/returnNav';
import { stdReportHref } from '@/lib/reports/catalog';
import { useReportNumbers } from '@/app/reports/_components/NumberFormatPanel';
import { recordRecentReport, useReportWindowTitle } from '@/app/reports/_components/useReportViewState';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
}

interface StatementLine {
  date: string;
  type:
    | 'invoice'
    | 'payment'
    | 'credit_memo'
    | 'statement_charge'
    | 'bounced_check'
    | 'discount'
    | 'general_journal'
    | 'refund'
    | 'exchange_adjustment';
  ref: string | null;
  amount: string;
  runningBalance: string;
}

interface CustomerStatement {
  customer: {
    id: string;
    displayName: string;
    companyName: string | null;
    email: string | null;
  };
  from: string | null;
  to: string | null;
  openingBalance: string;
  lines: StatementLine[];
  closingBalance: string;
}

interface OpenItemLine {
  invoiceId: string;
  docId?: string;
  type?: 'invoice' | 'credit_memo' | 'payment' | 'general_journal';
  label?: string;
  refNumber?: string;
  date: string;
  invoiceNumber: number;
  dueDate: string;
  total: string;
  amountPaid: string;
  balanceDue: string;
  daysPastDue: number;
  agingBucket: 'current' | '1-30' | '31-60' | '61-90' | '90+';
}

interface OpenItemStatement {
  customer: {
    id: string;
    displayName: string;
    companyName: string | null;
    email: string | null;
  };
  asOf: string;
  lines: OpenItemLine[];
  aging: {
    current: string;
    days1_30: string;
    days31_60: string;
    days61_90: string;
    days90Plus: string;
  };
  totalDue: string;
}

type StatementFormat = 'balance_forward' | 'open_item';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtDate(iso: string) {
  return new Date(iso + 'T00:00:00').toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

/**
 * Charges column: invoices, statement charges, returned (bounced) checks, refunds paid to the
 * customer and positive General
 * Journal lines raise the balance; everything else (payments, discounts, credit memos) is a credit.
 */
function isCharge(line: { type: string; amount: string }): boolean {
  return (
    line.type === 'invoice' ||
    line.type === 'statement_charge' ||
    line.type === 'bounced_check' ||
    line.type === 'refund' ||
    ((line.type === 'general_journal' || line.type === 'exchange_adjustment') && !line.amount.startsWith('-'))
  );
}

/** Direct QuickZoom link for an open-item statement line (with `?back=` to this statement). */
function openItemLineHref(line: OpenItemLine, backHref: string): string | null {
  const id = line.docId ?? line.invoiceId;
  if (!id) return null;
  if (line.type === 'credit_memo') return withBackHref(`/credit-memos?open=${encodeURIComponent(id)}`, backHref);
  if (line.type === 'payment') return withBackHref(`/payments?open=${encodeURIComponent(id)}`, backHref);
  if (line.type === 'general_journal') return withBackHref(`/journal?open=${encodeURIComponent(id)}`, backHref);
  return withBackHref(`/invoices?open=${encodeURIComponent(id)}`, backHref);
}

export default function CustomerStatementsPage() {
  return (
    <Suspense fallback={null}>
      <CustomerStatementsView />
    </Suspense>
  );
}

function CustomerStatementsView() {
  const router = useRouter();
  const pathname = usePathname() || '/reports/statements';
  const search = useSearchParams();
  const nums = useReportNumbers();
  const today = todayISO();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customersLoading, setCustomersLoading] = useState(true);

  const [format, setFormat] = useState<StatementFormat>(() => (search?.get('format') === 'open_item' ? 'open_item' : 'balance_forward'));
  const [selectedCustomerId, setSelectedCustomerId] = useState(() => search?.get('customerId') ?? '');
  const [fromDate, setFromDate] = useState(() => search?.get('from') ?? '');
  const [toDate, setToDate] = useState(() => search?.get('to') ?? '');
  const [asOfDate, setAsOfDate] = useState(() => search?.get('asOf') || today);

  const [statement, setStatement] = useState<CustomerStatement | null>(null);
  const [openItem, setOpenItem] = useState<OpenItemStatement | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const searchKey = search?.toString() ?? '';
  const currentHref = `${pathname}${searchKey ? `?${searchKey}` : ''}`;

  const activeCustomerName = statement?.customer.displayName ?? openItem?.customer.displayName ?? null;
  useReportWindowTitle(activeCustomerName ? `Statement — ${activeCustomerName}` : 'Customer Statements');
  useEffect(() => {
    recordRecentReport({ key: 'statements', title: 'Customer Statements', href: '/reports/statements' });
  }, []);

  // Load customer list for the picker
  useEffect(() => {
    setCustomersLoading(true);
    api
      .get<Customer[]>('/api/customers')
      .then(setCustomers)
      .catch((err) =>
        toast(err instanceof ApiError ? err.message : 'Failed to load customers', 'danger'),
      )
      .finally(() => setCustomersLoading(false));
  }, []);

  const loadStatement = useCallback(
    async (overrides?: { customerId?: string; format?: StatementFormat; from?: string; to?: string; asOf?: string; syncUrl?: boolean }) => {
      const cid = overrides?.customerId ?? selectedCustomerId;
      const fmt = overrides?.format ?? format;
      const f = overrides?.from ?? fromDate;
      const t = overrides?.to ?? toDate;
      const ao = overrides?.asOf ?? asOfDate;
      if (!cid) {
        toast('Please select a customer.', 'danger');
        return;
      }
      if (overrides?.syncUrl !== false) {
        const u = new URLSearchParams({ customerId: cid, format: fmt });
        if (fmt === 'open_item') u.set('asOf', ao);
        else {
          if (f) u.set('from', f);
          if (t) u.set('to', t);
        }
        router.replace(`${pathname}?${u.toString()}`, { scroll: false });
      }
      setLoading(true);
      setError(null);
      setStatement(null);
      setOpenItem(null);
      const isInitialDeepLink = overrides?.syncUrl === false;
      try {
        if (fmt === 'open_item') {
          const params = new URLSearchParams({ customerId: cid, asOf: ao });
          const res = await api
            .get<OpenItemStatement>(`/api/export/statements/open-item?${params}`)
            .then((data) => ({ ok: true as const, data }))
            .catch((err: unknown) => ({
              ok: false as const,
              message: err instanceof ApiError ? err.message : 'Failed to load statement.',
            }));
          if (res.ok) setOpenItem(res.data);
          else {
            setError(res.message);
            if (!isInitialDeepLink) toast(res.message, 'danger');
          }
        } else {
          const params = new URLSearchParams({ customerId: cid });
          if (f) params.set('from', f);
          if (t) params.set('to', t);
          const res = await api
            .get<CustomerStatement>(`/api/reports/customer-statement?${params}`)
            .then((data) => ({ ok: true as const, data }))
            .catch((err: unknown) => ({
              ok: false as const,
              message: err instanceof ApiError ? err.message : 'Failed to load statement.',
            }));
          if (res.ok) setStatement(res.data);
          else {
            setError(res.message);
            if (!isInitialDeepLink) toast(res.message, 'danger');
          }
        }
      } finally {
        setLoading(false);
      }
    },
    [selectedCustomerId, fromDate, toDate, asOfDate, format, pathname, router],
  );

  // Deep-link / Back support: if URL already carries ?customerId=, load automatically on open.
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    const cid = search?.get('customerId');
    if (cid) void loadStatement({ customerId: cid, syncUrl: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function openPdf() {
    if (format === 'open_item') {
      const params = new URLSearchParams({ customerId: selectedCustomerId, asOf: asOfDate });
      window.open(`/api/export/statements/open-item/pdf?${params}`, '_blank');
    } else {
      const params = new URLSearchParams({ customerId: selectedCustomerId });
      if (fromDate) params.set('from', fromDate);
      if (toDate) params.set('to', toDate);
      window.open(`/api/reports/customer-statement/pdf?${params}`, '_blank');
    }
  }

  function batchUrl(output: 'pdf' | 'zip') {
    const params = new URLSearchParams({ format, output });
    if (format === 'open_item') {
      params.set('asOf', asOfDate);
    } else {
      if (fromDate) params.set('from', fromDate);
      if (toDate) params.set('to', toDate);
    }
    return `/api/export/statements/batch?${params}`;
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const hasResult = Boolean(statement || openItem);

  const headerLabel = statement
    ? [
        statement.from ? `From: ${fmtDate(statement.from)}` : null,
        statement.to ? `To: ${fmtDate(statement.to)}` : null,
      ]
        .filter(Boolean)
        .join('  |  ') || 'All Dates'
    : openItem
      ? `As of ${fmtDate(openItem.asOf)}`
      : '';

  const activeCustomer = statement?.customer ?? openItem?.customer ?? null;
  const balanceDue = statement?.closingBalance ?? openItem?.totalDue ?? '0';

  return (
    <main className={`min-h-screen bg-offwhite p-8 ${nums.tableClass}`}>
      <nav aria-label="Report breadcrumb" className="mb-2 flex items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <span>Receivables / Payables</span>
      </nav>
      <PageHeader
        title="Customer Statement"
        icon={FileText}
        action={
          <div className="flex items-center gap-2 print-hidden">
            {nums.button}
            {hasResult && (
              <>
                <Button variant="secondary" size="sm" onClick={openPdf}>
                  <Download className="h-4 w-4" />
                  PDF
                </Button>
                <Button variant="secondary" size="sm" onClick={() => window.print()}>
                  <Printer className="h-4 w-4" />
                  Print
                </Button>
              </>
            )}
          </div>
        }
      />
      {nums.panel}

      {/* ---- Filter bar ---- */}
      <Card className="p-4 mb-6 print:hidden" data-filter-form="">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void loadStatement();
          }}
          className="flex flex-wrap items-end gap-4"
        >
          <div>
            <Label htmlFor="format">Format</Label>
            <Select
              id="format"
              value={format}
              onChange={(e) => {
                const nextFmt = e.target.value as StatementFormat;
                setFormat(nextFmt);
                setStatement(null);
                setOpenItem(null);
                if (selectedCustomerId) void loadStatement({ format: nextFmt });
              }}
            >
              <option value="balance_forward">Balance Forward</option>
              <option value="open_item">Open Item</option>
            </Select>
          </div>

          <div className="min-w-[220px] flex-1">
            <Label htmlFor="customer">Customer</Label>
            <Select
              id="customer"
              value={selectedCustomerId}
              onChange={(e) => {
                const nextId = e.target.value;
                setSelectedCustomerId(nextId);
                if (nextId) void loadStatement({ customerId: nextId });
              }}
              disabled={customersLoading}
            >
              <option value="">
                {customersLoading ? 'Loading…' : '— Select a customer —'}
              </option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.displayName}
                </option>
              ))}
            </Select>
          </div>

          {format === 'balance_forward' ? (
            <>
              <div>
                <Label htmlFor="from">From Date</Label>
                <Input
                  id="from"
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="to">To Date</Label>
                <Input
                  id="to"
                  type="date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                />
              </div>
            </>
          ) : (
            <div>
              <Label htmlFor="asOf">Statement Date</Label>
              <Input
                id="asOf"
                type="date"
                value={asOfDate}
                onChange={(e) => setAsOfDate(e.target.value)}
              />
            </div>
          )}

          <Button type="submit" disabled={loading || !selectedCustomerId}>
            {loading ? 'Loading…' : 'View Statement'}
          </Button>
        </form>

        {/* ---- Batch generation ---- */}
        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-slate-100 pt-4">
          <span className="text-sm font-semibold text-navy/60">
            Batch — all customers with balances:
          </span>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => window.open(batchUrl('pdf'), '_blank')}
          >
            <Layers className="h-4 w-4" />
            Combined PDF
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => window.open(batchUrl('zip'), '_blank')}
          >
            <FolderArchive className="h-4 w-4" />
            ZIP (one PDF per customer)
          </Button>
          <span className="text-xs text-navy/40">
            Uses the selected format{format === 'open_item' ? ' and statement date' : ' and date range'}.
          </span>
        </div>
      </Card>

      {/* ---- Empty / loading / error states ---- */}
      {!hasResult && !loading && !error && (
        <Card>
          <div className="flex flex-col items-center justify-center py-16 text-navy/40 text-sm gap-2">
            <FileText className="h-10 w-10 opacity-30" />
            <p>Select a customer and click View Statement.</p>
          </div>
        </Card>
      )}

      {loading && (
        <Card>
          <div className="flex items-center justify-center py-16 text-navy/50 text-sm">
            Loading…
          </div>
        </Card>
      )}

      {!loading && error && (
        <Card>
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <p className="text-red-600 text-sm">{error}</p>
            <Button variant="secondary" size="sm" onClick={() => void loadStatement()}>
              Retry
            </Button>
          </div>
        </Card>
      )}

      {/* ---- Shared customer header ---- */}
      {hasResult && !loading && activeCustomer && (
        <div className="mb-4 flex items-start justify-between">
          <div>
            <h2 className="text-xl font-bold text-navy">
              <Link
                href={withBackHref(`/customers?focus=${encodeURIComponent(activeCustomer.id)}`, currentHref)}
                className="hover:text-electric hover:underline"
              >
                {activeCustomer.displayName}
              </Link>
            </h2>
            {activeCustomer.companyName && (
              <p className="text-sm text-navy/60">{activeCustomer.companyName}</p>
            )}
            {activeCustomer.email && (
              <p className="text-sm text-navy/60">{activeCustomer.email}</p>
            )}
            <Link
              href={withBackHref(
                stdReportHref('customer-balance-detail', {
                  customerId: activeCustomer.id,
                  from: format === 'balance_forward' && fromDate ? fromDate : undefined,
                  to: format === 'balance_forward' ? (toDate || undefined) : asOfDate,
                }),
                currentHref,
              )}
              className="mt-1 inline-block text-xs font-medium text-electric hover:underline print-hidden"
            >
              Open full transaction detail →
            </Link>
          </div>
          <div className="text-right text-sm text-navy/60">
            {headerLabel && <p>{headerLabel}</p>}
            <p className="mt-1 text-base font-semibold text-navy">
              Balance Due: <span className="tabular-nums">{nums.money(balanceDue)}</span>
            </p>
          </div>
        </div>
      )}

      {/* ---- Balance-forward statement ---- */}
      {statement && !loading && (
        <Card className="p-0 overflow-hidden">
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Type</Th>
                <Th>Reference</Th>
                <Th className="text-right">Charges</Th>
                <Th className="text-right">Credits</Th>
                <Th className="text-right">Balance</Th>
              </tr>
            </thead>
            <tbody>
              {statement.from && (
                <tr className="bg-slate-50 text-navy/60 text-sm">
                  <Td colSpan={5} className="italic">
                    Opening balance — {fmtDate(statement.from)}
                  </Td>
                  <Td className="text-right tabular-nums font-semibold">
                    {nums.money(statement.openingBalance)}
                  </Td>
                </tr>
              )}

              {statement.lines.length === 0 ? (
                <tr>
                  <Td colSpan={6} className="py-12 text-center text-navy/40">
                    No activity in this period.
                  </Td>
                </tr>
              ) : (
                statement.lines.map((line, idx) => {
                  const detailHref = withBackHref(
                    stdReportHref('transaction-list-by-customer', {
                      customerId: statement.customer.id,
                      from: line.date,
                      to: line.date,
                      number: line.ref ?? undefined,
                    }),
                    currentHref,
                  );
                  return (
                    <Tr key={idx}>
                      <Td className="tabular-nums">{fmtDate(line.date)}</Td>
                      <Td>
                        {line.type === 'invoice' ? (
                          <Badge tone="info">Invoice</Badge>
                        ) : line.type === 'statement_charge' ? (
                          <Badge tone="info">Statement Charge</Badge>
                        ) : line.type === 'bounced_check' ? (
                          <Badge tone="danger">Returned Check</Badge>
                        ) : line.type === 'discount' ? (
                          <Badge tone="neutral">Discount</Badge>
                        ) : line.type === 'credit_memo' ? (
                          <Badge tone="neutral">Credit Memo</Badge>
                        ) : line.type === 'general_journal' ? (
                          <Badge tone="neutral">General Journal</Badge>
                        ) : line.type === 'refund' ? (
                          <Badge tone="warning">Refund</Badge>
                        ) : line.type === 'exchange_adjustment' ? (
                          <Badge tone="neutral">Exchange Rate Adjustment</Badge>
                        ) : (
                          <Badge tone="success">Payment</Badge>
                        )}
                      </Td>
                      <Td className="text-navy/70">
                        <Link href={detailHref} className="text-electric hover:underline" title="QuickZoom: view transaction">
                          {line.type === 'invoice' && line.ref ? `#${line.ref}` : (line.ref ?? 'View')}
                        </Link>
                      </Td>
                      <Td className="text-right tabular-nums">
                        {isCharge(line) ? nums.money(line.amount) : ''}
                      </Td>
                      <Td className="text-right tabular-nums text-emerald">
                        {!isCharge(line) ? nums.money(line.amount.replace(/^-/, '')) : ''}
                      </Td>
                      <Td className="text-right tabular-nums font-semibold">
                        {nums.money(line.runningBalance)}
                      </Td>
                    </Tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-navy/20 bg-navy/5 font-bold text-navy">
                <td colSpan={5} className="py-3 px-4">
                  Closing Balance
                </td>
                <td className="py-3 px-4 text-right tabular-nums">
                  {nums.money(statement.closingBalance)}
                </td>
              </tr>
            </tfoot>
          </Table>
        </Card>
      )}

      {/* ---- Open-item statement ---- */}
      {openItem && !loading && (
        <>
          <Card className="p-0 overflow-hidden">
            <Table>
              <thead>
                <tr>
                  <Th>Date</Th>
                  <Th>Document</Th>
                  <Th>Due Date</Th>
                  <Th className="text-right">Amount</Th>
                  <Th className="text-right">Paid</Th>
                  <Th className="text-right">Days Past Due</Th>
                  <Th className="text-right">Open Balance</Th>
                </tr>
              </thead>
              <tbody>
                {openItem.lines.length === 0 ? (
                  <tr>
                    <Td colSpan={7} className="py-12 text-center text-navy/40">
                      Nothing open on this date — account is current.
                    </Td>
                  </tr>
                ) : (
                  openItem.lines.map((line) => {
                    const href = openItemLineHref(line, currentHref);
                    const docLabel = line.label ?? `#${line.refNumber || line.invoiceNumber}`;
                    return (
                      <Tr key={line.docId ?? line.invoiceId}>
                        <Td className="tabular-nums">{fmtDate(line.date)}</Td>
                        <Td className="text-navy/70">
                          {href ? (
                            <Link href={href} className="font-medium text-electric hover:underline" title="QuickZoom: open document">
                              {docLabel}
                            </Link>
                          ) : (
                            docLabel
                          )}
                        </Td>
                        <Td className="tabular-nums text-navy/70">{fmtDate(line.dueDate)}</Td>
                        <Td className="text-right tabular-nums">{nums.money(line.total)}</Td>
                        <Td className="text-right tabular-nums text-emerald">
                          {nums.money(line.amountPaid)}
                        </Td>
                        <Td className="text-right">
                          {line.daysPastDue > 0 ? (
                            <Badge tone="danger">{line.daysPastDue} days</Badge>
                          ) : (
                            <Badge tone="success">Current</Badge>
                          )}
                        </Td>
                        <Td className="text-right tabular-nums font-semibold">
                          {nums.money(line.balanceDue)}
                        </Td>
                      </Tr>
                    );
                  })
                )}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-navy/20 bg-navy/5 font-bold text-navy">
                  <td colSpan={6} className="py-3 px-4">
                    Total Due
                  </td>
                  <td className="py-3 px-4 text-right tabular-nums">
                    {nums.money(openItem.totalDue)}
                  </td>
                </tr>
              </tfoot>
            </Table>
          </Card>

          {/* Aging summary footer */}
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
            {(
              [
                ['Current', openItem.aging.current],
                ['1–30 Days', openItem.aging.days1_30],
                ['31–60 Days', openItem.aging.days31_60],
                ['61–90 Days', openItem.aging.days61_90],
                ['Over 90 Days', openItem.aging.days90Plus],
              ] as const
            ).map(([label, amount], i) => (
              <Card key={label} className="p-4 text-center">
                <p className="text-xs font-semibold uppercase tracking-wide text-navy/50">
                  {label}
                </p>
                <p
                  className={`mt-1 text-lg font-bold tabular-nums ${
                    i === 0 ? 'text-navy' : parseFloat(amount) > 0 ? 'text-red-600' : 'text-navy/40'
                  }`}
                >
                  {nums.money(amount)}
                </p>
              </Card>
            ))}
          </div>
        </>
      )}
    </main>
  );
}
