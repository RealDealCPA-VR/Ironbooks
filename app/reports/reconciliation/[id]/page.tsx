'use client';
/**
 * Previous Reconciliation report — one session's summary & detail:
 *  - Summary: beginning balance, cleared checks/payments and deposits/credits
 *    (counts + totals), cleared balance vs statement balance, difference.
 *  - Detail: every cleared transaction; rows whose journal entry has since been
 *    voided are flagged as discrepancies.
 *  - Changed after reconciling (QB warns, then allows it): the reconciled amount, the amount now
 *    and the effect on the reconciled balance.
 *  - CSV export of the full report.
 * QuickZoom: a transaction's entry number (or a double-click on its row) opens its form, as on the
 * standard reports; Back returns to this report.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { CheckSquare, ChevronRight } from 'lucide-react';
import {
  Badge,
  Card,
  PageHeader,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
  useListKeys,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { formatShortDate } from '@/lib/format';
import { sourceFormHref } from '@/lib/reports/drilldown';
import { useReportNumbers } from '@/app/reports/_components/NumberFormatPanel';
import ReportToolbar, { type ExportTable } from '@/app/reports/_components/ReportToolbar';
import { useReportViewState, useReportWindowTitle } from '@/app/reports/_components/useReportViewState';

// ---------------------------------------------------------------------------
// Types (mirror lib/services/reconcile.ts ReconciliationReport)
// ---------------------------------------------------------------------------

interface ReportLine {
  lineId: string;
  journalEntryId: string;
  entryNumber: number;
  date: string;
  description: string;
  memo: string | null;
  debit: string | null;
  credit: string | null;
  amount: string;
  isVoided: boolean;
}

interface ReconciliationReport {
  id: string;
  bankAccountId: string;
  bankName: string;
  accountNumber: string;
  glAccountName: string;
  glAccountCode: string;
  glType: string;
  status: string;
  statementDate: string;
  statementBalance: string;
  reconciledBalance: string | null;
  createdAt: string;
  completedAt: string | null;
  beginningBalance: string;
  clearedTotal: string;
  clearedBalance: string;
  difference: string;
  depositsCount: number;
  depositsTotal: string;
  paymentsCount: number;
  paymentsTotal: string;
  lines: ReportLine[];
  discrepancies: ReportLine[];
  /** Reconciled transactions changed after this statement was reconciled. */
  changes?: ReportChange[];
  uncleared?: ReportLine[];
  unclearedTotal?: string;
  registerBalance?: string;
  currency?: string | null;
}

interface ReportChange {
  id: string;
  journalEntryId: string | null;
  entryNumber: number | null;
  date: string;
  description: string | null;
  reconciledAmount: string;
  newAmount: string;
  effect: string;
  changeType: 'amount' | 'removed';
  changedAt: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Short US date; calendar days (statement / entry dates) without the UTC off-by-one. */
const fmtDate = formatShortDate;

function statusTone(status: string): 'info' | 'success' | 'warning' | 'neutral' {
  if (status === 'in_progress') return 'info';
  if (status === 'completed') return 'success';
  if (status === 'undone') return 'warning';
  return 'neutral';
}

function statusLabel(status: string): string {
  if (status === 'in_progress') return 'In Progress';
  if (status === 'completed') return 'Completed';
  if (status === 'undone') return 'Undone';
  return status;
}

/** The entry number as a QuickZoom link to the transaction's form (plain text when there is none). */
function EntryLink({
  entryId,
  entryNumber,
  back,
  onNavigate,
}: {
  entryId: string | null;
  entryNumber: number | null;
  back: string;
  onNavigate?: () => void;
}) {
  if (entryNumber == null) return null;
  if (!entryId) return <>#{entryNumber}</>;
  return (
    <Link
      href={sourceFormHref(entryId, back)}
      onClick={onNavigate}
      className="text-electric hover:underline"
      title="Open this transaction (QuickZoom)"
    >
      #{entryNumber}
    </Link>
  );
}

function SummaryRow({
  label,
  value,
  bold,
  danger,
}: {
  label: string;
  value: React.ReactNode;
  bold?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="flex justify-between py-1.5 border-b border-slate-100 last:border-0">
      <span className={`text-sm ${bold ? 'font-bold text-navy' : 'text-navy/70'}`}>{label}</span>
      <span
        className={`text-sm tabular-nums ${bold ? 'font-bold' : ''} ${
          danger ? 'text-red-600' : 'text-navy'
        }`}
      >
        {value}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ReconciliationDetailReportPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const mainRef = useRef<HTMLElement | null>(null);
  const nums = useReportNumbers();
  const clearedKeys = useListKeys<HTMLDivElement>();
  const [report, setReport] = useState<ReconciliationReport | null>(null);
  const [loading, setLoading] = useState(true);
  // QuickZoom comes back to this report.
  const back = `/reports/reconciliation/${params?.id ?? ''}`;
  const { save: saveViewState } = useReportViewState({
    viewKey: back,
    ready: !loading && !!report,
    rootRef: mainRef,
  });
  useReportWindowTitle(report ? `Reconciliation — ${report.bankName} (${fmtDate(report.statementDate)})` : 'Reconciliation Report');

  /** Row props for QuickZoom on a double-click (QB opens the transaction from any report line). */
  const zoomRow = (rowId: string, entryId: string | null | undefined) =>
    entryId
      ? {
          'data-row-id': rowId,
          onDoubleClick: () => {
            saveViewState(rowId, entryId);
            router.push(sourceFormHref(entryId, back));
          },
          'data-journal-entry': entryId,
        }
      : { 'data-row-id': rowId };

  useEffect(() => {
    if (!params?.id) return;
    api
      .get<ReconciliationReport>(`/api/reconciliations/${params.id}/report`)
      .then(setReport)
      .catch((err) => {
        toast(err instanceof ApiError ? err.message : 'Failed to load report.', 'danger');
      })
      .finally(() => setLoading(false));
  }, [params?.id]);

  const exportTable: ExportTable | null = useMemo(() => {
    if (!report) return null;
    const rows: (string | number | null)[][] = [
      ['Beginning Balance', '', '', '', '', '', report.beginningBalance, ''],
      ...report.lines.map((l) => [
        fmtDate(l.date),
        `#${l.entryNumber}`,
        l.description,
        l.memo ?? '',
        l.debit ?? '',
        l.credit ?? '',
        l.amount,
        l.isVoided ? 'Voided' : 'Cleared',
      ]),
    ];
    if (report.uncleared?.length) {
      rows.push(['Uncleared Transactions', '', '', '', '', '', '', '']);
      for (const l of report.uncleared) {
        rows.push([fmtDate(l.date), `#${l.entryNumber}`, l.description, l.memo ?? '', l.debit ?? '', l.credit ?? '', l.amount, 'Uncleared']);
      }
    }
    return {
      filename: `reconciliation-${report.bankName.toLowerCase().replace(/\s+/g, '-')}-${fmtDate(report.statementDate).replace(/\//g, '-')}`,
      title: `Reconciliation Report — ${report.bankName}`,
      subtitle: `${report.glAccountCode} ${report.glAccountName} · Statement date ${fmtDate(report.statementDate)}`,
      columns: [
        { header: 'Date' },
        { header: 'Entry #' },
        { header: 'Description' },
        { header: 'Memo' },
        { header: 'Debit', numeric: true },
        { header: 'Credit', numeric: true },
        { header: 'Amount', numeric: true },
        { header: 'Status' },
      ],
      rows,
      totals: [
        ['Cleared Balance', '', '', '', '', '', report.clearedBalance, ''],
        ['Statement Ending Balance', '', '', '', '', '', report.statementBalance, ''],
        ['Difference', '', '', '', '', '', report.difference, ''],
        ...(report.registerBalance != null ? [['Register Balance', '', '', '', '', '', report.registerBalance, '']] : []),
      ],
    };
  }, [report]);

  const isBalanced = report ? Number(report.difference) === 0 : false;
  const fmtAmt = (v: string, cur?: string) => (cur ? formatCurrency(v, cur) : nums.money(v));

  return (
    <main ref={mainRef} className={`min-h-screen bg-offwhite p-8 ${nums.tableClass}`}>
      <nav aria-label="Report breadcrumb" className="mb-2 flex items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <Link href="/reports/reconciliation" className="font-medium text-electric hover:underline">
          Reconciliation Reports
        </Link>
        {report && (
          <>
            <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
            <span className="font-semibold text-navy">{report.bankName}</span>
          </>
        )}
      </nav>
      <PageHeader title="Reconciliation Report" icon={CheckSquare} />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 print-hidden">
        <ReportToolbar table={exportTable} disabled={loading} className="mb-0" />
        {nums.button}
      </div>
      {nums.panel}

      {loading ? (
        <Card className="p-12">
          <div className="flex items-center justify-center gap-2 text-navy/50 text-sm">
            <Spinner className="text-electric" />
            Loading…
          </div>
        </Card>
      ) : !report ? (
        <p className="text-navy/50">Report not found.</p>
      ) : (
        <div className="space-y-6">
          {/* Header / summary */}
          <Card className="p-6">
            <div className="flex items-start justify-between mb-4">
              <div>
                <h2 className="text-lg font-bold text-navy">
                  {report.bankName}{' '}
                  <span className="text-navy/40 text-sm">…{report.accountNumber.slice(-4)}</span>
                </h2>
                <p className="text-sm text-navy/60">
                  {report.glAccountCode} {report.glAccountName} · Statement date{' '}
                  {fmtDate(report.statementDate)}
                  {report.completedAt ? ` · Completed ${fmtDate(report.completedAt)}` : ''}
                </p>
              </div>
              <Badge tone={statusTone(report.status)}>{statusLabel(report.status)}</Badge>
            </div>

            {(() => {
              const cur = report.currency ?? undefined;
              return (
                <div className="max-w-xl">
                  <SummaryRow label="Beginning Balance" value={fmtAmt(report.beginningBalance, cur)} />
                  <SummaryRow
                    label={`Deposits and Credits Cleared (${report.depositsCount})`}
                    value={fmtAmt(report.depositsTotal, cur)}
                  />
                  <SummaryRow
                    label={`Checks and Payments Cleared (${report.paymentsCount})`}
                    value={<>-{fmtAmt(report.paymentsTotal, cur)}</>}
                  />
                  <SummaryRow label="Cleared Balance" value={fmtAmt(report.clearedBalance, cur)} bold />
                  <SummaryRow
                    label="Statement Ending Balance"
                    value={fmtAmt(report.statementBalance, cur)}
                  />
                  <SummaryRow
                    label="Difference"
                    value={fmtAmt(report.difference, cur)}
                    bold
                    danger={!isBalanced}
                  />
                </div>
              );
            })()}
          </Card>

          {/* Discrepancies */}
          {report.discrepancies.length > 0 && (
            <Card className="p-6 border border-red-200">
              <h3 className="text-base font-bold text-red-700 mb-2">
                Discrepancies — voided after reconciliation
              </h3>
              <p className="text-sm text-navy/60 mb-4">
                These cleared transactions were voided after this reconciliation completed. The
                reconciled balance no longer matches the books by the amounts below.
              </p>
              <Table>
                <thead>
                  <tr>
                    <Th>Date</Th>
                    <Th>Entry #</Th>
                    <Th>Description</Th>
                    <Th className="text-right">Amount</Th>
                  </tr>
                </thead>
                <tbody>
                  {report.discrepancies.map((l) => (
                    <Tr key={l.lineId} className="bg-red-50/50 cursor-pointer" {...zoomRow(`disc:${l.lineId}`, l.journalEntryId)}>
                      <Td>{fmtDate(l.date)}</Td>
                      <Td className="tabular-nums text-navy/60">
                        <EntryLink
                          entryId={l.journalEntryId}
                          entryNumber={l.entryNumber}
                          back={back}
                          onNavigate={() => saveViewState(`disc:${l.lineId}`, l.journalEntryId)}
                        />
                      </Td>
                      <Td>{l.description}</Td>
                      <Td numeric className="text-red-600">
                        {fmtAmt(l.amount, report.currency ?? undefined)}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}

          {/* Changed after reconciling (QB Previous Reconciliation Discrepancy) */}
          {(report.changes?.length ?? 0) > 0 && (
            <Card className="p-6 border border-amber-200">
              <h3 className="text-base font-bold text-navy mb-2">Changed after this reconciliation</h3>
              <p className="text-sm text-navy/60 mb-4">
                These cleared transactions were changed after this statement was reconciled. They stay
                reconciled at their new amount; the effect is why the next beginning balance does not match
                the bank statement.
              </p>
              <Table>
                <thead>
                  <tr>
                    <Th>Date</Th>
                    <Th>Entry #</Th>
                    <Th>Description</Th>
                    <Th className="text-right">Reconciled Amount</Th>
                    <Th>Type of Change</Th>
                    <Th className="text-right">Effect of Change</Th>
                    <Th>Changed On</Th>
                  </tr>
                </thead>
                <tbody>
                  {report.changes!.map((c) => (
                    <Tr key={c.id} className={c.journalEntryId ? 'cursor-pointer' : ''} {...zoomRow(`chg:${c.id}`, c.journalEntryId)}>
                      <Td>{fmtDate(c.date)}</Td>
                      <Td className="tabular-nums text-navy/60">
                        <EntryLink
                          entryId={c.journalEntryId}
                          entryNumber={c.entryNumber}
                          back={back}
                          onNavigate={() => saveViewState(`chg:${c.id}`, c.journalEntryId)}
                        />
                      </Td>
                      <Td>{c.description}</Td>
                      <Td numeric>{fmtAmt(c.reconciledAmount, report.currency ?? undefined)}</Td>
                      <Td>{c.changeType === 'removed' ? 'Moved to another account' : 'Amount changed'}</Td>
                      <Td numeric className="text-red-600">{fmtAmt(c.effect, report.currency ?? undefined)}</Td>
                      <Td>{fmtDate(c.changedAt)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </Card>
          )}

          {/* Cleared transaction detail */}
          <Card className="p-6">
            <h3 className="text-base font-bold text-navy mb-4">
              Cleared Transactions ({report.lines.length})
            </h3>
            {report.lines.length === 0 ? (
              <p className="text-navy/50 text-sm py-6 text-center">
                No transactions were cleared in this session.
              </p>
            ) : (
              <div {...clearedKeys}>
                <Table>
                  <thead>
                    <tr>
                      <Th>Date</Th>
                      <Th>Entry #</Th>
                      <Th>Description</Th>
                      <Th>Memo</Th>
                      <Th className="text-right">Debit</Th>
                      <Th className="text-right">Credit</Th>
                      <Th className="text-right">Amount</Th>
                      <Th></Th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.lines.map((l) => (
                      <Tr key={l.lineId} className={`cursor-pointer ${l.isVoided ? 'bg-red-50/50' : ''}`} {...zoomRow(`clr:${l.lineId}`, l.journalEntryId)}>
                        <Td className="whitespace-nowrap">{fmtDate(l.date)}</Td>
                        <Td className="tabular-nums text-navy/60">
                          <EntryLink
                            entryId={l.journalEntryId}
                            entryNumber={l.entryNumber}
                            back={back}
                            onNavigate={() => saveViewState(`clr:${l.lineId}`, l.journalEntryId)}
                          />
                        </Td>
                        <Td className="max-w-xs truncate">{l.description}</Td>
                        <Td className="text-navy/60">{l.memo ?? '—'}</Td>
                        <Td numeric>{l.debit ? fmtAmt(l.debit, report.currency ?? undefined) : ''}</Td>
                        <Td numeric>{l.credit ? fmtAmt(l.credit, report.currency ?? undefined) : ''}</Td>
                        <Td
                          numeric
                          className={Number(l.amount) < 0 ? 'text-red-500' : 'text-navy'}
                        >
                          {fmtAmt(l.amount, report.currency ?? undefined)}
                        </Td>
                        <Td>{l.isVoided && <Badge tone="danger">Voided</Badge>}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </Card>

          {/* QB Reconciliation Detail: uncleared transactions and the register tie-out */}
          {report.uncleared && report.registerBalance != null && (
            <Card className="p-6">
              <h3 className="text-base font-bold text-navy mb-1">
                Uncleared Transactions as of {fmtDate(report.statementDate)} ({report.uncleared.length})
              </h3>
              <p className="text-sm text-navy/60 mb-4">
                Cleared balance {formatCurrency(report.clearedBalance, report.currency ?? undefined)} + uncleared {formatCurrency(report.unclearedTotal ?? '0', report.currency ?? undefined)} ={' '}
                register balance {formatCurrency(report.registerBalance, report.currency ?? undefined)}.
              </p>
              {report.uncleared.length > 0 && (
                <Table>
                  <thead>
                    <tr>
                      <Th>Date</Th>
                      <Th>Entry #</Th>
                      <Th>Description</Th>
                      <Th>Memo</Th>
                      <Th className="text-right">Amount</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.uncleared.map((l) => (
                      <Tr key={l.lineId} className="cursor-pointer" {...zoomRow(`unclr:${l.lineId}`, l.journalEntryId)}>
                        <Td className="whitespace-nowrap">{fmtDate(l.date)}</Td>
                        <Td className="tabular-nums text-navy/60">
                          <EntryLink
                            entryId={l.journalEntryId}
                            entryNumber={l.entryNumber}
                            back={back}
                            onNavigate={() => saveViewState(`unclr:${l.lineId}`, l.journalEntryId)}
                          />
                        </Td>
                        <Td className="max-w-xs truncate">{l.description}</Td>
                        <Td className="text-navy/60">{l.memo ?? '—'}</Td>
                        <Td numeric className={Number(l.amount) < 0 ? 'text-red-500' : 'text-navy'}>
                          {fmtAmt(l.amount, report.currency ?? undefined)}
                        </Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
              )}
              <div className="mt-3">
                <SummaryRow label="Total uncleared" value={fmtAmt(report.unclearedTotal ?? '0', report.currency ?? undefined)} />
                <SummaryRow label={`Register balance as of ${fmtDate(report.statementDate)}`} value={fmtAmt(report.registerBalance, report.currency ?? undefined)} bold />
              </div>
            </Card>
          )}
        </div>
      )}
    </main>
  );
}
