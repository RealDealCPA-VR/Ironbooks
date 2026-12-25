'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { FileSpreadsheet, Plus, Trash2, Send, CheckCircle, Pencil, XCircle, Ban } from 'lucide-react';
import {
  AmountInput,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  Select,
  Label,
  Badge,
  Spinner,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  toast,
  useGridKeys,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { useOpenParam } from '@/lib/useOpenParam';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/utils';
import { isBankAccount } from '@/lib/accountTypes';
import { localDateISO } from '@/lib/dates';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  isActive: boolean;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
  isActive?: boolean;
}

interface ExpenseReport {
  id: string;
  employeeId: string;
  title: string | null;
  status: string;
  total: string;
  submittedAt: string | null;
  postedEntryId: string | null;
  createdAt: string;
}

interface ExpenseReportLine {
  id: string;
  accountId: string;
  date: string | null;
  description: string | null;
  amount: string;
}

interface ExpenseReportDetail extends ExpenseReport {
  lines: ExpenseReportLine[];
}

interface LineFormState {
  accountId: string;
  date: string;
  description: string;
  amount: string;
}

const EMPTY_LINE: LineFormState = {
  accountId: '',
  date: '',
  description: '',
  amount: '',
};

// ---------------------------------------------------------------------------
// Status helpers
// ---------------------------------------------------------------------------

const STATUS_TONE: Record<string, 'neutral' | 'info' | 'warning' | 'success' | 'danger'> = {
  draft: 'neutral',
  submitted: 'info',
  approved: 'warning',
  reimbursed: 'success',
  rejected: 'danger',
  void: 'neutral',
};

/** A report that was not reimbursed has nothing posted: it can be changed or deleted. */
const UNPOSTED = new Set(['draft', 'submitted', 'rejected']);

function statusLabel(s: string) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function lineTotal(lines: LineFormState[]): number {
  return lines.reduce((sum, l) => sum + (parseFloat(l.amount) || 0), 0);
}

// ---------------------------------------------------------------------------
// New Report modal
// ---------------------------------------------------------------------------

function NewReportModal({
  open,
  onClose,
  employees,
  accounts,
  onCreated,
  editing = null,
  nav = null,
}: {
  open: boolean;
  onClose: () => void;
  employees: Employee[];
  accounts: Account[];
  onCreated: () => void;
  /** A report that was not reimbursed, opened to change it (saved with PATCH). */
  editing?: ExpenseReportDetail | null;
  /** QB Previous / Next / Revert / Journal toolbar. */
  nav?: React.ReactNode;
}) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const [employeeId, setEmployeeId] = useState('');
  const [title, setTitle] = useState('');
  const [lines, setLines] = useState<LineFormState[]>([{ ...EMPTY_LINE }]);
  const [saving, setSaving] = useState(false);

  // Opened to change a report: start from what it holds.
  useEffect(() => {
    if (!open || !editing) return;
    setEmployeeId(editing.employeeId);
    setTitle(editing.title ?? '');
    setLines(
      editing.lines.length
        ? editing.lines.map((l) => ({
            accountId: l.accountId,
            date: l.date ? l.date.slice(0, 10) : '',
            description: l.description ?? '',
            amount: l.amount,
          }))
        : [{ ...EMPTY_LINE }],
    );
  }, [open, editing]);

  function reset() {
    setEmployeeId('');
    setTitle('');
    setLines([{ ...EMPTY_LINE }]);
  }

  function handleClose() {
    reset();
    onClose();
  }

  function addLine() {
    setLines((prev) => [...prev, { ...EMPTY_LINE }]);
  }

  function removeLine(idx: number) {
    setLines((prev) => prev.filter((_, i) => i !== idx));
  }

  // Line-grid keys: Enter / Down next line (adds one at the end), Ctrl+Insert, Ctrl+D.
  const grid = useGridKeys({ addRow: addLine, removeRow: removeLine, disabled: saving });

  function updateLine(idx: number, field: keyof LineFormState, value: string) {
    setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, [field]: value } : l)));
  }

  async function handleSave() {
    if (!employeeId) {
      toast('Please select an employee.', 'danger');
      return;
    }
    for (const [i, line] of lines.entries()) {
      if (!line.accountId) {
        toast(`Line ${i + 1}: account is required.`, 'danger');
        return;
      }
      // The field takes QuickMath and text, so anything that is not a number is refused here too.
      if (!(Number(line.amount) > 0)) {
        toast(`Line ${i + 1}: amount must be greater than zero.`, 'danger');
        return;
      }
    }

    setSaving(true);
    try {
      const lineBody = lines.map((l) => ({
        accountId: l.accountId,
        date: l.date || undefined,
        description: l.description.trim() || undefined,
        amount: l.amount,
      }));
      if (editing) {
        // The whole report as the window shows it: the lines replace the ones it had.
        await api.patch(`/api/expense-reports/${editing.id}`, { employeeId, title: title.trim() || null, lines: lineBody });
        toast(editing.status === 'rejected' ? 'Expense report saved. It is a draft again: submit it when it is ready.' : 'Expense report saved.', 'success');
      } else {
        await api.post('/api/expense-reports', {
          employeeId,
          title: title.trim() || undefined,
          lines: lineBody,
        });
        toast('Expense report created.', 'success');
      }
      reset();
      onCreated();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : editing ? 'Failed to save report.' : 'Failed to create report.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  // An account a saved line already uses stays on offer, even if it is not an expense account.
  const usedIds = new Set(lines.map((l) => l.accountId).filter(Boolean));
  const expenseAccounts = accounts.filter((a) => a.type === 'expense' || usedIds.has(a.id));
  const total = lineTotal(lines);

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={editing ? 'Edit Expense Report' : 'New Expense Report'}
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            Cancel
          </Button>
          <SaveAndNewButton disabled={saving} />
          <Button
            data-shortcut="save-close"
            onClick={() => {
              returnAfterSaveRef.current = false;
              void handleSave();
            }}
            loading={saving}
          >
            {editing ? 'Save Changes' : 'Create Report'}
          </Button>
          <SaveAndReturnButton
            target={returnTarget}
            onClick={() => {
              returnAfterSaveRef.current = true;
              void handleSave();
            }}
            loading={saving}
          />
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {nav}
        {/* Employee */}
        <div>
          <Label htmlFor="nr-employee">Employee *</Label>
          <Select
            id="nr-employee"
            autoFocus
            value={employeeId}
            onChange={(e) => setEmployeeId(e.target.value)}
          >
            <option value="">Select employee...</option>
            {employees
              .filter((e) => e.isActive || e.id === editing?.employeeId)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.firstName} {e.lastName}
                </option>
              ))}
          </Select>
        </div>

        {/* Title */}
        <div>
          <Label htmlFor="nr-title">Title</Label>
          <Input
            id="nr-title"
            placeholder="e.g. Q1 Travel Expenses"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>

        {/* Lines */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <Label className="mb-0">Expense Lines *</Label>
            <Button variant="ghost" size="sm" onClick={addLine}>
              <Plus className="h-3.5 w-3.5" />
              Add Line
            </Button>
          </div>

          <div className="flex flex-col gap-2" onKeyDown={grid.onKeyDown}>
            {lines.map((line, idx) => (
              <div
                key={idx}
                data-grid-row
                className="grid grid-cols-[1.4fr_140px_1.4fr_110px_auto] gap-2 items-start rounded-lg border border-slate-100 bg-slate-50 p-2"
              >
                {/* Account */}
                <div>
                  <Label htmlFor={`nr-acc-${idx}`} className="text-xs">
                    Account *
                  </Label>
                  <Select
                    id={`nr-acc-${idx}`}
                    value={line.accountId}
                    onChange={(e) => updateLine(idx, 'accountId', e.target.value)}
                  >
                    <option value="">Select...</option>
                    {expenseAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code} {a.name}
                      </option>
                    ))}
                  </Select>
                </div>
                {/* Date */}
                <div>
                  <Label htmlFor={`nr-date-${idx}`} className="text-xs">
                    Date
                  </Label>
                  <Input
                    id={`nr-date-${idx}`}
                    type="date"
                    value={line.date}
                    onChange={(e) => updateLine(idx, 'date', e.target.value)}
                  />
                </div>
                {/* Description */}
                <div>
                  <Label htmlFor={`nr-desc-${idx}`} className="text-xs">
                    Description
                  </Label>
                  <Input
                    id={`nr-desc-${idx}`}
                    placeholder="e.g. Hotel stay"
                    value={line.description}
                    onChange={(e) => updateLine(idx, 'description', e.target.value)}
                  />
                </div>
                {/* Amount */}
                <div>
                  <Label htmlFor={`nr-amt-${idx}`} className="text-xs">
                    Amount *
                  </Label>
                  <AmountInput
                    id={`nr-amt-${idx}`}
                    placeholder="0.00"
                    value={line.amount}
                    onChange={(e) => updateLine(idx, 'amount', e.target.value)}
                  />
                </div>
                {/* Remove */}
                <div className="pt-5">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => removeLine(idx)}
                    disabled={lines.length === 1}
                    className="text-red-400 hover:bg-red-50"
                    title="Remove line"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {/* Total preview */}
          <div className="mt-2 text-right text-sm font-semibold text-navy">
            Total: {formatCurrency(total)}
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Report detail modal (view lines)
// ---------------------------------------------------------------------------

function ReportDetailModal({
  report,
  accounts,
  onClose,
}: {
  report: ExpenseReportDetail | null;
  accounts: Account[];
  onClose: () => void;
}) {
  if (!report) return null;
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  return (
    <Modal
      open={!!report}
      onClose={onClose}
      title={report.title ?? 'Expense Report'}
      footer={
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex gap-4 text-sm text-navy/70">
          <span>
            Status:{' '}
            <Badge tone={STATUS_TONE[report.status] ?? 'neutral'}>
              {statusLabel(report.status)}
            </Badge>
          </span>
          {report.submittedAt && (
            <span>Submitted: {formatDate(report.submittedAt, 'MMM d, yyyy')}</span>
          )}
        </div>

        <Table>
          <thead>
            <tr>
              <Th>Account</Th>
              <Th>Date</Th>
              <Th>Description</Th>
              <Th numeric>Amount</Th>
            </tr>
          </thead>
          <tbody>
            {report.lines.map((line) => {
              const acc = accountById.get(line.accountId);
              return (
                <Tr key={line.id}>
                  <Td className="text-sm">
                    {acc ? `${acc.code} ${acc.name}` : '—'}
                  </Td>
                  <Td className="text-sm text-navy/70">
                    {line.date ? formatDate(line.date, 'MMM d, yyyy') : '—'}
                  </Td>
                  <Td className="text-sm text-navy/70">{line.description ?? '-'}</Td>
                  <Td numeric className="text-sm">{formatCurrency(line.amount)}</Td>
                </Tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td
                colSpan={3}
                className="py-2.5 px-4 text-right font-semibold text-navy/70 text-sm border-t-2 border-navy/10"
              >
                Total
              </td>
              <td className="py-2.5 px-4 text-right font-bold text-navy tabular-nums border-t-2 border-navy/10">
                {formatCurrency(report.total)}
              </td>
            </tr>
          </tfoot>
        </Table>

        {report.postedEntryId && (
          <p className="text-xs text-navy/40">
            {report.status === 'void' ? 'Voided: its reimbursement entry is reversed' : 'Posted to the general ledger'} —{' '}
            <Link href="/journal" className="text-electric hover:underline">
              view in Journal
            </Link>
          </p>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Reimburse modal (bank account and date)
// ---------------------------------------------------------------------------

/**
 * The account the window starts on: the one the server would use when none is sent (1000 when it
 * is a bank account, else the first checking account, else the first bank account).
 */
function defaultBankAccountId(banks: Account[]): string {
  const sorted = [...banks].sort((a, b) => (a.code ?? '').localeCompare(b.code ?? ''));
  return (sorted.find((a) => a.code === '1000') ?? sorted.find((a) => a.subtype === 'checking') ?? sorted[0])?.id ?? '';
}

function ReimburseModal({
  report,
  employeeName,
  accounts,
  loading,
  onConfirm,
  onClose,
}: {
  report: ExpenseReport | null;
  employeeName: string;
  accounts: Account[];
  loading: boolean;
  onConfirm: (choice: { bankAccountId: string; date: string }) => void;
  onClose: () => void;
}) {
  const banks = accounts.filter((a) => a.isActive !== false && isBankAccount({ type: a.type, subtype: a.subtype ?? null }));
  const [bankAccountId, setBankAccountId] = useState('');
  const [date, setDate] = useState('');

  // Each report starts on the usual account and today.
  useEffect(() => {
    if (!report) return;
    setBankAccountId(defaultBankAccountId(banks));
    setDate(localDateISO(new Date()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report?.id]);
  // The accounts arrived after the window opened.
  useEffect(() => {
    if (report && !bankAccountId && banks.length) setBankAccountId(defaultBankAccountId(banks));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts]);

  function confirm() {
    // With no list (no right to see the chart of accounts) the server's usual account is used.
    if (!bankAccountId && banks.length) {
      toast('Choose the bank account the reimbursement is paid from.', 'danger');
      return;
    }
    if (!date) {
      toast('Enter the date of the reimbursement.', 'danger');
      return;
    }
    onConfirm({ bankAccountId, date });
  }

  return (
    <Modal
      open={!!report}
      onClose={onClose}
      title="Reimburse report?"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button onClick={confirm} loading={loading}>
            Reimburse
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-sm text-navy/70">
          Reimburse {employeeName} for {formatCurrency(report?.total ?? '0')}? This posts a journal entry
          (the expenses against the bank account below). To take it back later, void the report.
        </p>
        <div>
          <Label htmlFor="rb-account">Pay from *</Label>
          <Select id="rb-account" value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)}>
            <option value="">Select bank account...</option>
            {banks.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code ? `${a.code} ${a.name}` : a.name}
              </option>
            ))}
          </Select>
          {banks.length === 0 && (
            <p className="text-xs text-navy/50 mt-1">
              The bank accounts could not be listed, so it is paid from the usual account: 1000 when that is a bank
              account, else the first checking account.
            </p>
          )}
        </div>
        <div>
          <Label htmlFor="rb-date">Date *</Label>
          <Input id="rb-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ExpenseReportsPage() {
  const [reports, setReports] = useState<ExpenseReport[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);

  // New report modal
  const [newOpen, setNewOpen] = useState(false);

  // Detail modal
  const [detailReport, setDetailReport] = useState<ExpenseReportDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Action loading ids
  const [actionId, setActionId] = useState<string | null>(null);

  // Reimburse confirm
  const [pendingReimburse, setPendingReimburse] = useState<ExpenseReport | null>(null);

  // Edit (a report that was not reimbursed), and Delete / Void confirm
  const [editing, setEditing] = useState<ExpenseReportDetail | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [pendingRemove, setPendingRemove] = useState<ExpenseReport | null>(null);
  const editableReports = reports.filter((r) => UNPOSTED.has(r.status));
  const nav = useAdjacentTransactions(editableReports, editing?.id ?? null, (r) => r.createdAt);
  async function goToReport(r: ExpenseReport) {
    await openEdit(r);
    setNewOpen(false);
    setFormKey((k) => k + 1);
  }

  // ---------------------------------------------------------------------------
  // Data fetching
  // ---------------------------------------------------------------------------

  const fetchReports = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.get<ExpenseReport[]>('/api/expense-reports');
      setReports(data);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load reports.', 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchReports();
    api.get<Employee[]>('/api/employees').then(setEmployees).catch(() => {});
    api.get<Account[]>('/api/accounts').then(setAccounts).catch(() => {});
  }, [fetchReports]);

  // ---------------------------------------------------------------------------
  // View detail
  // ---------------------------------------------------------------------------

  // QuickZoom from a report line (/reports/open → ?open=<id>): open that expense report.
  useOpenParam((id) => void openDetail({ id } as ExpenseReport), !loading);

  async function openDetail(report: ExpenseReport) {
    setDetailLoading(true);
    try {
      const detail = await api.get<ExpenseReportDetail>(`/api/expense-reports/${report.id}`);
      setDetailReport(detail);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load report details.', 'danger');
    } finally {
      setDetailLoading(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Submit
  // ---------------------------------------------------------------------------

  async function handleSubmit(report: ExpenseReport) {
    setActionId(report.id);
    try {
      await api.post(`/api/expense-reports/${report.id}`, { action: 'submit' });
      toast('Report submitted for approval.', 'success');
      await fetchReports();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to submit report.', 'danger');
    } finally {
      setActionId(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Reimburse
  // ---------------------------------------------------------------------------

  async function handleReimburse(report: ExpenseReport, choice: { bankAccountId: string; date: string }) {
    setActionId(report.id);
    try {
      // The bank account and date chosen in the window; they used to be left to the server
      // (1000 or the first checking account, today), and a wrong one could only be fixed by hand.
      await api.post(`/api/expense-reports/${report.id}`, {
        action: 'reimburse',
        ...(choice.bankAccountId ? { bankAccountId: choice.bankAccountId } : {}),
        date: choice.date,
      });
      toast('Report approved and reimbursed. GL entry posted.', 'success');
      setPendingReimburse(null);
      await fetchReports();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to reimburse report.', 'danger');
    } finally {
      setActionId(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Edit, Reject, Delete / Void
  // ---------------------------------------------------------------------------

  async function openEdit(report: ExpenseReport) {
    setActionId(report.id);
    try {
      setEditing(await api.get<ExpenseReportDetail>(`/api/expense-reports/${report.id}`));
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load report details.', 'danger');
    } finally {
      setActionId(null);
    }
  }

  async function handleReject(report: ExpenseReport) {
    setActionId(report.id);
    try {
      await api.post(`/api/expense-reports/${report.id}`, { action: 'reject' });
      toast('Report rejected. Edit it to fix it (it goes back to draft), or delete it.', 'success');
      await fetchReports();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to reject report.', 'danger');
    } finally {
      setActionId(null);
    }
  }

  // A report that was never reimbursed is deleted; a reimbursed one is voided (the server decides
  // the same way, so the button only names what will happen).
  async function handleRemove(report: ExpenseReport) {
    setActionId(report.id);
    try {
      await api.del(`/api/expense-reports/${report.id}`);
      toast(report.status === 'reimbursed' ? 'Report voided. Its reimbursement entry is reversed.' : 'Report deleted.', 'success');
      setPendingRemove(null);
      await fetchReports();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : report.status === 'reimbursed' ? 'Failed to void report.' : 'Failed to delete report.', 'danger');
    } finally {
      setActionId(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  const employeeById = new Map(employees.map((e) => [e.id, e]));

  function employeeName(id: string) {
    const e = employeeById.get(id);
    return e ? `${e.firstName} ${e.lastName}` : '—';
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Expense Reports"
        icon={FileSpreadsheet}
        action={
          <Button onClick={() => setNewOpen(true)}>
            <Plus className="h-4 w-4" />
            New Report
          </Button>
        }
      />

      <Card>
        {loading ? (
          <div className="p-12 flex items-center justify-center gap-2 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading expense reports...
          </div>
        ) : reports.length === 0 ? (
          <EmptyState
            icon={FileSpreadsheet}
            title="No expense reports yet"
            message="Create a report to track and reimburse employee expenses."
            action={
              <Button onClick={() => setNewOpen(true)}>
                <Plus className="h-4 w-4" /> New Report
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Employee</Th>
                <Th>Title</Th>
                <Th>Status</Th>
                <Th numeric>Total</Th>
                <Th>Created</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {reports.map((r) => {
                const busy = actionId === r.id || detailLoading;
                return (
                  <Tr
                    key={r.id}
                    data-source-ref={`expense_report:${r.id}`}
                    data-journal-entry={r.postedEntryId ?? undefined}
                    data-row-open=""
                    className="cursor-pointer"
                    onDoubleClick={() => {
                      if (UNPOSTED.has(r.status)) void openEdit(r);
                      else void openDetail(r);
                    }}
                  >
                    <Td className="font-semibold text-navy">{employeeName(r.employeeId)}</Td>
                    <Td className="text-navy/70">{r.title ?? '-'}</Td>
                    <Td>
                      <Badge tone={STATUS_TONE[r.status] ?? 'neutral'}>
                        {statusLabel(r.status)}
                      </Badge>
                    </Td>
                    <Td numeric className="font-semibold text-navy">
                      {formatCurrency(r.total)}
                    </Td>
                    <Td className="text-navy/60 text-sm">
                      {formatDate(r.createdAt, 'MMM d, yyyy')}
                    </Td>
                    <Td className="text-right">
                      <div className="flex items-center justify-end gap-1">
                        {/* View */}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openDetail(r)}
                          disabled={busy}
                        >
                          View
                        </Button>

                        {/* Submit action (draft only) */}
                        {r.status === 'draft' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleSubmit(r)}
                            disabled={busy}
                            title="Submit for approval"
                          >
                            <Send className="h-3.5 w-3.5" />
                            Submit
                          </Button>
                        )}

                        {/* Reimburse action (submitted only) */}
                        {r.status === 'submitted' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setPendingReimburse(r)}
                            disabled={busy}
                            className="text-emerald hover:bg-emerald/10"
                            title="Approve and reimburse"
                          >
                            <CheckCircle className="h-3.5 w-3.5" />
                            Reimburse
                          </Button>
                        )}

                        {/* Reject action (submitted only): sent back unpaid */}
                        {r.status === 'submitted' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleReject(r)}
                            disabled={busy}
                            title="Send back unpaid, to be fixed or deleted"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Reject
                          </Button>
                        )}

                        {/* Edit and Delete (nothing posted yet) */}
                        {UNPOSTED.has(r.status) && (
                          <>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openEdit(r)}
                              disabled={busy}
                              title="Change the report"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              Edit
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => setPendingRemove(r)}
                              disabled={busy}
                              className="text-red-500 hover:bg-red-50"
                              title="Delete the report"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Delete
                            </Button>
                          </>
                        )}

                        {/* Void (reimbursed): reverses the reimbursement entry */}
                        {r.status === 'reimbursed' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setPendingRemove(r)}
                            disabled={busy}
                            className="text-red-500 hover:bg-red-50"
                            title="Void the reimbursement"
                          >
                            <Ban className="h-3.5 w-3.5" />
                            Void
                          </Button>
                        )}
                      </div>
                    </Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* New report modal */}
      <NewReportModal
        key={`new-${formKey}`}
        open={newOpen}
        nav={
          <TransactionNav
            sourceRef={null}
            onPrevious={nav.prev ? () => void goToReport(nav.prev!) : null}
            onNext={null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`new:${formKey}`}
          />
        }
        onClose={() => setNewOpen(false)}
        employees={employees}
        accounts={accounts}
        onCreated={() => {
          setNewOpen(false);
          fetchReports();
        }}
      />

      {/* Detail modal */}
      <ReportDetailModal
        report={detailReport}
        accounts={accounts}
        onClose={() => setDetailReport(null)}
      />

      {/* Reimburse: the bank account and date, then post */}
      <ReimburseModal
        report={pendingReimburse}
        employeeName={pendingReimburse ? employeeName(pendingReimburse.employeeId) : ''}
        accounts={accounts}
        loading={!!pendingReimburse && actionId === pendingReimburse.id}
        onConfirm={(choice) => pendingReimburse && handleReimburse(pendingReimburse, choice)}
        onClose={() => setPendingReimburse(null)}
      />

      {/* Edit: the same window as a new report, filled in */}
      <NewReportModal
        key={formKey}
        open={!!editing}
        editing={editing}
        nav={
          <TransactionNav
            sourceRef={editing ? `expense_report:${editing.id}` : null}
            journalEntryId={editing?.postedEntryId ?? null}
            onPrevious={nav.prev ? () => void goToReport(nav.prev!) : null}
            onNext={nav.next ? () => void goToReport(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editing?.id ?? 'new'}`}
          />
        }
        onClose={() => setEditing(null)}
        employees={employees}
        accounts={accounts}
        onCreated={() => {
          setEditing(null);
          fetchReports();
        }}
      />

      {/* Delete (never reimbursed) or Void (reimbursed) */}
      <ConfirmDialog
        open={!!pendingRemove}
        title={pendingRemove?.status === 'reimbursed' ? 'Void report?' : 'Delete report?'}
        message={
          pendingRemove?.status === 'reimbursed'
            ? `Void the reimbursement of ${formatCurrency(pendingRemove.total)} to ${employeeName(pendingRemove.employeeId)}? Its journal entry is reversed and the report stays on file marked void.`
            : pendingRemove
              ? `Delete this report of ${formatCurrency(pendingRemove.total)} for ${employeeName(pendingRemove.employeeId)}? Nothing was posted for it. The audit trail keeps a record of it.`
              : ''
        }
        confirmLabel={pendingRemove?.status === 'reimbursed' ? 'Void' : 'Delete'}
        tone="danger"
        loading={!!pendingRemove && actionId === pendingRemove.id}
        onConfirm={() => pendingRemove && handleRemove(pendingRemove)}
        onClose={() => setPendingRemove(null)}
      />
    </main>
  );
}
