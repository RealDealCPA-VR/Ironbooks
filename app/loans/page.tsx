'use client';

/**
 * Loan Manager (QB Banking > Loan Manager).
 *
 * Track loans against a liability account: see the payment, remaining balance and the
 * amortization schedule, and "Set up payment" to write the next payment as a check or a bill
 * split between principal (reduces the loan), interest (expense) and escrow.
 *
 * F1 (QB parity): the balance owed is read from the loan's liability account; a loan that was
 * already being paid is added at its next payment number and due date; the lender's payment
 * amount, a balloon at the end and interest on the exact days between payments (365- or 360-day
 * year) are supported; What If Scenarios compare another rate, payment, term, a lump sum or
 * extra principal (and "Estimate" works out a new loan before it is saved).
 *
 * "Remove loan" takes a paid-off or mistaken loan off the list (DELETE /api/loans/:id; its checks
 * and bills stay on the books); "Show removed loans" lists those again with a Restore button.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Landmark, Plus } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Label,
  Modal,
  PageHeader,
  Select,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
  toastError,
  DocNumberInput,
} from '@/components/ui';
import { api } from '@/lib/client';
import { todayISO } from '@/lib/dates';
import { Money, formatCurrency } from '@/lib/money';
import { parseTypedAmount } from '@/lib/fieldValidation';
import { formatDate } from '@/lib/utils';
import { saveWithDuplicateCheck } from '@/lib/purchasesClient';

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
}
interface Vendor {
  id: string;
  displayName: string;
  /** p1 fx: the vendor's currency (null = home). */
  currency?: string | null;
}
interface ScheduleRow {
  number: number;
  date: string;
  payment: string;
  principal: string;
  interest: string;
  escrow: string;
  total: string;
  balance: string;
}
interface LoanRow {
  id: string;
  name: string;
  lenderName: string | null;
  liabilityAccountName: string | null;
  originalAmount: string;
  annualRate: string;
  termMonths: number;
  paymentsPerYear: number;
  payment: string;
  balance: string;
  paymentsMade: number;
  numberOfPayments: number;
  next: ScheduleRow | null;
  /** p1 fx: loan currency (null = home) and the rate it was booked at. */
  currency?: string | null;
  exchangeRate?: string | null;
  /** False once removed from the Loan Manager (listed only with "Show removed loans"). */
  isActive?: boolean;
  /** F1: 'account' = read from the liability account; 'schedule' = the Loan Manager's own figures. */
  balanceSource?: 'account' | 'schedule';
  balanceReason?: 'shared' | 'currency' | 'not_recorded' | null;
}
interface ScheduleTotals {
  payments: number;
  principal: string;
  interest: string;
  total: string;
  payoffDate: string | null;
}
interface WhatIfSide {
  payment: string;
  balance: string;
  totals: ScheduleTotals;
}
interface WhatIfResult {
  current: WhatIfSide;
  scenario: WhatIfSide;
  interestDifference: string;
  paymentsDifference: number;
}
interface LoanDetail extends LoanRow {
  lenderVendorId: string | null;
  liabilityAccountId: string;
  interestAccountId: string;
  escrowAccountId: string | null;
  paymentAccountId: string | null;
  originDate: string;
  firstPaymentDate: string;
  escrowAmount: string;
  notes: string | null;
  principalPaid: string;
  interestPaid: string;
  schedule: ScheduleRow[];
  payments: Array<{
    id: string;
    paymentNumber: number;
    date: string;
    total: string;
    principal: string;
    interest: string;
    kind: string;
    active: boolean;
    reference: string | null;
    expenseId?: string | null;
    billId?: string | null;
  }>;
  balloonAmount: string | null;
  compounding: string;
  dayCount: number;
  paymentAmount: string | null;
  scheduleStartNumber: number;
  scheduleStartDate: string | null;
  scheduleBalance: string;
  nextNumber: number;
  remaining: ScheduleTotals;
}

/** Why the balance is not the liability account's (F1). */
const BALANCE_REASON: Record<string, string> = {
  shared: 'Another loan uses the same liability account, so this balance is the Loan Manager’s own figure (give each loan its own account to read it from the account).',
  currency: 'A foreign-currency loan’s balance is kept by the Loan Manager in the loan’s currency.',
  not_recorded:
    'Nothing has been recorded in the loan account yet, so this is the Loan Manager’s own figure. Record the loan proceeds (a deposit or journal entry into the loan account) or its opening balance, and the balance will come from the account.',
};

/** Sum of typed amounts (blank or not money = 0), Decimal-safe. */
function sumTyped(...values: string[]): string {
  return values
    .reduce((s, v) => {
      const d = parseTypedAmount(v);
      return d && d !== 'invalid' ? s.plus(d) : s;
    }, Money.zero())
    .toFixed(2);
}

const FREQUENCIES: Array<[number, string]> = [
  [12, 'Monthly'],
  [26, 'Every two weeks'],
  [52, 'Weekly'],
  [24, 'Twice a month'],
  [4, 'Quarterly'],
  [2, 'Twice a year'],
  [1, 'Yearly'],
];

const today = () => todayISO();

function emptyForm() {
  return {
    name: '',
    lenderVendorId: '',
    liabilityAccountId: '',
    interestAccountId: '',
    escrowAccountId: '',
    paymentAccountId: '',
    originalAmount: '',
    annualRate: '',
    termMonths: '60',
    paymentsPerYear: '12',
    originDate: today(),
    firstPaymentDate: today(),
    escrowAmount: '',
    notes: '',
    exchangeRate: '',
    // F1
    paymentAmount: '',
    balloonAmount: '',
    compounding: 'monthly',
    dayCount: '365',
    inProgress: false,
    nextPaymentNumber: '',
    nextPaymentDate: '',
  };
}

type LoanForm = ReturnType<typeof emptyForm>;

/** The body POST / PATCH /api/loans takes for the form (blank optional fields cleared). */
function loanBody(form: LoanForm, lenderCurrency: string | null) {
  const { inProgress, ...f } = form;
  return {
    ...f,
    lenderVendorId: f.lenderVendorId || null,
    escrowAccountId: f.escrowAccountId || null,
    paymentAccountId: f.paymentAccountId || null,
    escrowAmount: f.escrowAmount || null,
    termMonths: Number(f.termMonths),
    paymentsPerYear: Number(f.paymentsPerYear),
    notes: f.notes || null,
    exchangeRate: lenderCurrency && f.exchangeRate.trim() ? f.exchangeRate.trim() : null,
    paymentAmount: f.paymentAmount.trim() || null,
    balloonAmount: f.balloonAmount.trim() || null,
    compounding: f.compounding,
    dayCount: Number(f.dayCount),
    nextPaymentNumber: inProgress && f.nextPaymentNumber.trim() ? Number(f.nextPaymentNumber) : 1,
    nextPaymentDate: inProgress && f.nextPaymentDate ? f.nextPaymentDate : null,
  };
}

export default function LoansPage() {
  const [loans, setLoans] = useState<LoanRow[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<LoanDetail | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm());
  const [saving, setSaving] = useState(false);

  // F1: new-loan estimate (Add a Loan) and What If Scenarios (open loan).
  const [estimate, setEstimate] = useState<WhatIfSide | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [whatIf, setWhatIf] = useState({ annualRate: '', paymentAmount: '', termMonths: '', lumpSum: '', extraPrincipal: '', balloonAmount: '' });
  const [whatIfResult, setWhatIfResult] = useState<WhatIfResult | null>(null);
  const [whatIfBusy, setWhatIfBusy] = useState(false);

  const [payOpen, setPayOpen] = useState(false);
  const [payKind, setPayKind] = useState<'check' | 'bill'>('check');
  const [pay, setPay] = useState({ date: today(), paymentAccountId: '', principal: '', interest: '', escrow: '', reference: '', toPrint: false, exchangeRate: '' });

  // A paid-off or mistaken loan can be removed from the list (its checks and bills stay on the
  // books); "Show removed loans" lists those again so one can be restored.
  const [showRemoved, setShowRemoved] = useState(false);
  const showRemovedRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const data = await api.get<{ loans: LoanRow[] }>(`/api/loans${showRemovedRef.current ? '?includeInactive=true' : ''}`);
      setLoans(data.loans);
    } catch (err) {
      toastError(err, 'Failed to load loans.');
    }
  }, []);

  async function toggleShowRemoved(on: boolean) {
    setShowRemoved(on);
    showRemovedRef.current = on;
    await refresh();
  }

  async function removeLoan(d: LoanDetail) {
    if (!confirm(`Remove "${d.name}" from the Loan Manager? Its checks and bills stay on the books, and you can restore it with "Show removed loans".`)) return;
    try {
      await api.del(`/api/loans/${d.id}`);
      toast('Loan removed from the Loan Manager.', 'success');
      setDetail(null);
      await refresh();
    } catch (err) {
      toastError(err, 'Failed to remove the loan.');
    }
  }

  async function restoreLoan(id: string) {
    try {
      await api.post(`/api/loans/${id}/restore`, {});
      toast('Loan restored to the Loan Manager.', 'success');
      await refresh();
      if (detail?.id === id) await openDetail(id);
    } catch (err) {
      toastError(err, 'Failed to restore the loan.');
    }
  }

  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        const [a, v] = await Promise.all([api.get<Account[]>('/api/accounts'), api.get<Vendor[]>('/api/vendors')]);
        setAccounts(a);
        setVendors(v);
        await refresh();
      } catch (err) {
        toastError(err, 'Failed to load data.');
      } finally {
        setLoading(false);
      }
    })();
  }, [refresh]);

  async function openDetail(id: string) {
    try {
      setDetail(await api.get<LoanDetail>(`/api/loans/${id}`));
      setWhatIfResult(null);
    } catch (err) {
      toastError(err, 'Failed to load the loan.');
    }
  }

  function openNew() {
    setEditingId(null);
    setForm(emptyForm());
    setEstimate(null);
    setFormOpen(true);
  }

  function openEdit(d: LoanDetail) {
    setEditingId(d.id);
    setForm({
      name: d.name,
      lenderVendorId: d.lenderVendorId ?? '',
      liabilityAccountId: d.liabilityAccountId,
      interestAccountId: d.interestAccountId,
      escrowAccountId: d.escrowAccountId ?? '',
      paymentAccountId: d.paymentAccountId ?? '',
      originalAmount: d.originalAmount,
      annualRate: String(Number(d.annualRate)),
      termMonths: String(d.termMonths),
      paymentsPerYear: String(d.paymentsPerYear),
      originDate: d.originDate.slice(0, 10),
      firstPaymentDate: d.firstPaymentDate.slice(0, 10),
      escrowAmount: Number(d.escrowAmount) > 0 ? d.escrowAmount : '',
      notes: d.notes ?? '',
      exchangeRate: d.exchangeRate ? String(Number(d.exchangeRate)) : '',
      paymentAmount: d.paymentAmount ?? '',
      balloonAmount: d.balloonAmount ?? '',
      compounding: d.compounding === 'exact_days' ? 'exact_days' : 'monthly',
      dayCount: String(d.dayCount ?? 365),
      inProgress: (d.scheduleStartNumber ?? 1) > 1,
      nextPaymentNumber: (d.scheduleStartNumber ?? 1) > 1 ? String(d.scheduleStartNumber) : '',
      nextPaymentDate: d.scheduleStartDate ? d.scheduleStartDate.slice(0, 10) : '',
    });
    setEstimate(null);
    setFormOpen(true);
  }

  /** Add a Loan > Estimate: the payment, total interest and payoff date of the terms typed. */
  async function estimateLoan() {
    setEstimating(true);
    try {
      const b = loanBody(form, lenderCurrency);
      const r = await api.post<WhatIfSide>('/api/loans/what-if', {
        originalAmount: b.originalAmount,
        annualRate: b.annualRate,
        termMonths: b.termMonths,
        paymentsPerYear: b.paymentsPerYear,
        originDate: b.originDate,
        firstPaymentDate: b.firstPaymentDate,
        balloonAmount: b.balloonAmount,
        compounding: b.compounding,
        dayCount: b.dayCount,
        paymentAmount: b.paymentAmount,
        escrowAmount: b.escrowAmount,
      });
      setEstimate(r);
    } catch (err) {
      toastError(err, 'Could not work out the loan.');
    } finally {
      setEstimating(false);
    }
  }

  /** What If Scenarios on the open loan (nothing is saved). */
  async function runWhatIf() {
    if (!detail) return;
    setWhatIfBusy(true);
    try {
      const body = {
        annualRate: whatIf.annualRate.trim() || null,
        paymentAmount: whatIf.paymentAmount.trim() || null,
        termMonths: whatIf.termMonths.trim() ? Number(whatIf.termMonths) : null,
        lumpSum: whatIf.lumpSum.trim() || null,
        extraPrincipal: whatIf.extraPrincipal.trim() || null,
        balloonAmount: whatIf.balloonAmount.trim() || null,
      };
      setWhatIfResult(await api.post<WhatIfResult>(`/api/loans/${detail.id}/what-if`, body));
    } catch (err) {
      toastError(err, 'Could not work out the scenario.');
    } finally {
      setWhatIfBusy(false);
    }
  }

  async function saveLoan() {
    setSaving(true);
    try {
      const body = loanBody(form, lenderCurrency);
      if (editingId) await api.patch(`/api/loans/${editingId}`, body);
      else await api.post('/api/loans', body);
      toast(editingId ? 'Loan updated.' : 'Loan added.', 'success');
      setFormOpen(false);
      await refresh();
      if (editingId) await openDetail(editingId);
    } catch (err) {
      toastError(err, 'Failed to save the loan.');
    } finally {
      setSaving(false);
    }
  }

  // p1 fx: currency of the open loan / of the lender picked on the form.
  const cur = detail?.currency ?? undefined;
  const lenderCurrency = vendors.find((v) => v.id === form.lenderVendorId)?.currency || null;

  async function voidPayment(paymentId: string) {
    if (!detail) return;
    if (!confirm('Void this loan payment? Its check or bill is voided and the principal goes back on the loan.')) return;
    try {
      await api.del(`/api/loans/${detail.id}/payments?paymentId=${paymentId}`);
      toast('Loan payment voided.', 'success');
      await refresh();
      await openDetail(detail.id);
    } catch (err) {
      toastError(err, 'Failed to void the payment.');
    }
  }

  function openPay(kind: 'check' | 'bill') {
    if (!detail?.next) return;
    setPayKind(kind);
    setPay({
      date: detail.next.date.slice(0, 10),
      paymentAccountId: detail.paymentAccountId ?? '',
      principal: detail.next.principal,
      interest: detail.next.interest,
      escrow: detail.next.escrow,
      reference: '',
      toPrint: false,
      exchangeRate: '',
    });
    setPayOpen(true);
  }

  async function savePayment() {
    if (!detail) return;
    setSaving(true);
    try {
      const saved = await saveWithDuplicateCheck(() =>
        api.post(`/api/loans/${detail.id}/payments`, {
          kind: payKind,
          date: pay.date,
          paymentAccountId: payKind === 'check' ? pay.paymentAccountId || null : null,
          principal: pay.principal,
          interest: pay.interest,
          escrow: pay.escrow || '0',
          reference: pay.toPrint ? null : pay.reference || null,
          toPrint: payKind === 'check' ? pay.toPrint : false,
          ...(detail.currency && pay.exchangeRate.trim() ? { exchangeRate: pay.exchangeRate.trim() } : {}),
        }),
      );
      if (saved === null) return;
      toast(payKind === 'check' ? 'Loan payment check written.' : 'Loan payment bill entered.', 'success');
      setPayOpen(false);
      await refresh();
      await openDetail(detail.id);
    } catch (err) {
      toastError(err, 'Failed to set up the payment.');
    } finally {
      setSaving(false);
    }
  }

  const liabilityAccounts = accounts.filter((a) => a.type === 'liability' && a.subtype !== 'accounts_payable' && a.subtype !== 'credit_card');
  const expenseAccounts = accounts.filter((a) => a.type === 'expense');
  const bankAccounts = accounts.filter((a) => a.type === 'asset' && ['checking', 'savings'].includes(a.subtype));
  const set = (k: keyof ReturnType<typeof emptyForm>) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const acctOptions = (list: Account[]) =>
    list.map((a) => (
      <option key={a.id} value={a.id}>
        {a.code} – {a.name}
      </option>
    ));

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Loan Manager"
        icon={Landmark}
        action={
          <Button onClick={openNew}>
            <Plus className="h-4 w-4" /> Add a Loan
          </Button>
        }
      />
      <p className="-mt-4 mb-4 text-sm text-navy/60">
        Track what you still owe on each loan. &quot;Set up payment&quot; writes the next payment as a check or a
        bill, split between the part that pays down the loan (principal) and the interest. Record the money you
        received from the loan the usual way (a deposit or journal entry into the loan account).
      </p>
      <label className="mb-2 inline-flex items-center gap-2 text-sm text-navy/70">
        <input
          type="checkbox"
          className="h-4 w-4 rounded border-slate-300"
          checked={showRemoved}
          onChange={(e) => void toggleShowRemoved(e.target.checked)}
        />
        Show removed loans
      </label>

      <Card className="p-0 overflow-hidden mb-6">
        {loading ? (
          <div className="p-12 flex items-center justify-center gap-2 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading loans…
          </div>
        ) : loans.length === 0 ? (
          <EmptyState
            icon={Landmark}
            title={showRemoved ? 'No loans' : 'No loans yet'}
            message="Add a loan to see its payment schedule and set up payments."
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Loan</Th>
                <Th>Lender</Th>
                <Th numeric>Payment</Th>
                <Th numeric>Balance owed</Th>
                <Th>Next payment</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {loans.map((l) => (
                <Tr key={l.id} data-loan-row={l.id}>
                  <Td className="font-medium">
                    {l.name}
                    {l.isActive === false && (
                      <Badge tone="neutral" className="ml-2">
                        Removed
                      </Badge>
                    )}
                  </Td>
                  <Td>{l.lenderName ?? '—'}</Td>
                  <Td numeric>{formatCurrency(l.payment, l.currency ?? undefined)}</Td>
                  <Td numeric className="font-semibold">{formatCurrency(l.balance, l.currency ?? undefined)}</Td>
                  <Td>{l.next ? `#${l.next.number} on ${formatDate(l.next.date, 'MMM d, yyyy')}` : <Badge tone="success">Paid off</Badge>}</Td>
                  <Td className="text-right">
                    <div className="inline-flex gap-2">
                      <Button size="sm" variant="secondary" onClick={() => openDetail(l.id)}>
                        Open
                      </Button>
                      {l.isActive === false && (
                        <Button size="sm" variant="ghost" onClick={() => void restoreLoan(l.id)}>
                          Restore
                        </Button>
                      )}
                    </div>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {detail && (
        <Card className="p-6 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold text-navy">{detail.name}</h2>
              <p className="text-sm text-navy/60">
                {formatCurrency(detail.originalAmount, cur)} at {Number(detail.annualRate)}% for {detail.termMonths} months —{' '}
                {detail.paymentsMade} of {detail.numberOfPayments} payments made. Principal paid {formatCurrency(detail.principalPaid, cur)},
                interest paid {formatCurrency(detail.interestPaid, cur)}.
              </p>
              <p className="text-sm text-navy/80 mt-1">
                Balance owed: <strong>{formatCurrency(detail.balance, cur)}</strong>
                {detail.balanceSource === 'account' ? ' (from the loan account)' : ''}. Next payment #{detail.nextNumber}
                {detail.remaining?.payoffDate ? `; paid off ${formatDate(detail.remaining.payoffDate, 'MMM d, yyyy')}` : ''}
                {detail.remaining ? ` after ${detail.remaining.payments} more payments, ${formatCurrency(detail.remaining.interest, cur)} interest still to pay` : ''}.
              </p>
              {detail.balanceSource === 'schedule' && detail.balanceReason && (
                <p className="text-xs text-navy/50 mt-1">{BALANCE_REASON[detail.balanceReason]}</p>
              )}
              {detail.balanceSource === 'account' && !Money.eq(detail.balance, detail.scheduleBalance) && (
                <p className="text-xs text-navy/50 mt-1">
                  The Loan Manager&apos;s own payments alone would leave {formatCurrency(detail.scheduleBalance, cur)}; the loan account also has
                  amounts entered outside the Loan Manager.
                </p>
              )}
              {(detail.balloonAmount || detail.paymentAmount || detail.compounding === 'exact_days') && (
                <p className="text-xs text-navy/50 mt-1">
                  {detail.paymentAmount ? `Payment set by the lender: ${formatCurrency(detail.paymentAmount, cur)}. ` : ''}
                  {detail.balloonAmount ? `Balloon of ${formatCurrency(detail.balloonAmount, cur)} with the last payment. ` : ''}
                  {detail.compounding === 'exact_days' ? `Interest on the exact days between payments (${detail.dayCount}-day year).` : ''}
                </p>
              )}
              {detail.currency && (
                <p className="text-xs text-navy/50 mt-1">
                  This loan is in {detail.currency}, booked at {Number(detail.exchangeRate ?? 0)} home per {detail.currency}. Payments are
                  converted at their own rate; the difference on the principal is recorded as an exchange gain or loss.
                </p>
              )}
            </div>
            {detail.isActive === false ? (
              <div className="flex flex-col items-end gap-2">
                <p className="text-xs text-navy/60 max-w-xs text-right">
                  This loan was removed from the Loan Manager. Its checks and bills are still on the books.
                </p>
                <Button onClick={() => void restoreLoan(detail.id)}>Restore loan</Button>
              </div>
            ) : (
              <div className="flex gap-2">
                <Button variant="secondary" onClick={() => openEdit(detail)}>
                  Edit loan
                </Button>
                <Button disabled={!detail.next} onClick={() => openPay('check')}>
                  Set up payment (check)
                </Button>
                <Button variant="secondary" disabled={!detail.next || !detail.lenderVendorId} onClick={() => openPay('bill')} title={detail.lenderVendorId ? '' : 'Set the lender on the loan to enter bills'}>
                  Set up payment (bill)
                </Button>
                <Button variant="ghost" onClick={() => void removeLoan(detail)}>
                  Remove loan
                </Button>
              </div>
            )}
          </div>

          {detail.payments.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-navy mb-2">Payments made</h3>
              <Table>
                <thead>
                  <tr>
                    <Th>#</Th>
                    <Th>Date</Th>
                    <Th>Paid by</Th>
                    <Th numeric>Principal</Th>
                    <Th numeric>Interest</Th>
                    <Th numeric>Total</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {detail.payments.map((p) => (
                    <Tr key={p.id} className={p.active ? undefined : 'opacity-50 line-through'}>
                      <Td>{p.paymentNumber}</Td>
                      <Td>{formatDate(p.date, 'MMM d, yyyy')}</Td>
                      <Td>
                        {p.kind === 'check' && p.expenseId ? (
                          <Link href={`/expenses?focus=${p.expenseId}`} className="text-electric hover:underline">
                            Check {p.reference ?? ''}
                          </Link>
                        ) : p.kind === 'bill' && p.billId ? (
                          <Link href={`/bills?open=${p.billId}`} className="text-electric hover:underline">
                            Bill {p.reference ?? ''}
                          </Link>
                        ) : (
                          <>
                            {p.kind === 'check' ? 'Check' : 'Bill'} {p.reference ?? ''}
                          </>
                        )}{' '}
                        {!p.active && <Badge tone="danger">Void</Badge>}
                      </Td>
                      <Td numeric>{formatCurrency(p.principal, cur)}</Td>
                      <Td numeric>{formatCurrency(p.interest, cur)}</Td>
                      <Td numeric>{formatCurrency(p.total, cur)}</Td>
                      <Td className="text-right">
                        {p.active && (
                          <Button size="sm" variant="ghost" onClick={() => voidPayment(p.id)}>
                            Void
                          </Button>
                        )}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}

          <div>
            <h3 className="text-sm font-semibold text-navy mb-2">Payment schedule (remaining)</h3>
            <div className="max-h-96 overflow-auto">
              <Table>
                <thead>
                  <tr>
                    <Th>#</Th>
                    <Th>Date</Th>
                    <Th numeric>Principal</Th>
                    <Th numeric>Interest</Th>
                    <Th numeric>Escrow</Th>
                    <Th numeric>Total</Th>
                    <Th numeric>Balance after</Th>
                  </tr>
                </thead>
                <tbody>
                  {detail.schedule.map((r) => (
                    <Tr key={r.number}>
                      <Td>{r.number}</Td>
                      <Td>{formatDate(r.date, 'MMM d, yyyy')}</Td>
                      <Td numeric>{formatCurrency(r.principal, cur)}</Td>
                      <Td numeric>{formatCurrency(r.interest, cur)}</Td>
                      <Td numeric>{formatCurrency(r.escrow, cur)}</Td>
                      <Td numeric className="font-semibold">{formatCurrency(r.total, cur)}</Td>
                      <Td numeric>{formatCurrency(r.balance, cur)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </div>

          {/* QB Loan Manager: What If Scenarios */}
          <div className="border-t border-navy/10 pt-4">
            <h3 className="text-sm font-semibold text-navy mb-1">What if…</h3>
            <p className="text-xs text-navy/50 mb-3">
              See what another rate, payment or term, a lump sum paid now or extra principal with every payment would do. Nothing is
              saved.
            </p>
            <form
              className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3 items-end"
              onSubmit={(e) => {
                e.preventDefault();
                void runWhatIf();
              }}
            >
              <div>
                <Label htmlFor="wi-rate">Interest rate (%)</Label>
                <Input id="wi-rate" inputMode="decimal" placeholder={String(Number(detail.annualRate))} value={whatIf.annualRate} onChange={(e) => setWhatIf((w) => ({ ...w, annualRate: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="wi-pay">Payment</Label>
                <Input id="wi-pay" inputMode="decimal" placeholder={detail.payment} value={whatIf.paymentAmount} onChange={(e) => setWhatIf((w) => ({ ...w, paymentAmount: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="wi-term">Term (months)</Label>
                <Input id="wi-term" inputMode="numeric" placeholder={String(detail.termMonths)} value={whatIf.termMonths} onChange={(e) => setWhatIf((w) => ({ ...w, termMonths: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="wi-lump">Lump sum now</Label>
                <Input id="wi-lump" inputMode="decimal" placeholder="0.00" value={whatIf.lumpSum} onChange={(e) => setWhatIf((w) => ({ ...w, lumpSum: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="wi-extra">Extra principal each payment</Label>
                <Input id="wi-extra" inputMode="decimal" placeholder="0.00" value={whatIf.extraPrincipal} onChange={(e) => setWhatIf((w) => ({ ...w, extraPrincipal: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="wi-balloon">Balloon at the end</Label>
                <Input id="wi-balloon" inputMode="decimal" placeholder={detail.balloonAmount ?? '0.00'} value={whatIf.balloonAmount} onChange={(e) => setWhatIf((w) => ({ ...w, balloonAmount: e.target.value }))} />
              </div>
              <div>
                <Button type="submit" variant="secondary" loading={whatIfBusy}>
                  Compare
                </Button>
              </div>
            </form>
            {whatIfResult && (
              <div className="mt-3">
                <Table>
                  <thead>
                    <tr>
                      <Th />
                      <Th numeric>Payment</Th>
                      <Th numeric>Payments left</Th>
                      <Th numeric>Interest to pay</Th>
                      <Th>Paid off</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {(
                      [
                        ['As it is now', whatIfResult.current],
                        ['With the changes', whatIfResult.scenario],
                      ] as const
                    ).map(([label, side]) => (
                      <Tr key={label}>
                        <Td className="font-medium">{label}</Td>
                        <Td numeric>{formatCurrency(side.payment, cur)}</Td>
                        <Td numeric>{side.totals.payments}</Td>
                        <Td numeric>{formatCurrency(side.totals.interest, cur)}</Td>
                        <Td>{side.totals.payoffDate ? formatDate(side.totals.payoffDate, 'MMM d, yyyy') : '—'}</Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
                <p className="text-sm text-navy/70 mt-2" role="status">
                  {Money.isNegative(whatIfResult.interestDifference)
                    ? `You would save ${formatCurrency(Money.abs(whatIfResult.interestDifference).toFixed(2), cur)} in interest`
                    : Money.isZero(whatIfResult.interestDifference)
                      ? 'The interest stays the same'
                      : `You would pay ${formatCurrency(whatIfResult.interestDifference, cur)} more interest`}
                  {whatIfResult.paymentsDifference !== 0
                    ? ` and make ${Math.abs(whatIfResult.paymentsDifference)} ${whatIfResult.paymentsDifference < 0 ? 'fewer' : 'more'} payments.`
                    : '.'}
                </p>
              </div>
            )}
          </div>
        </Card>
      )}

      <Modal
        open={formOpen}
        onClose={() => !saving && setFormOpen(false)}
        title={editingId ? 'Edit Loan' : 'Add a Loan'}
        size="lg"
        footer={
          <>
            <Button variant="secondary" onClick={() => setFormOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={saveLoan} loading={saving}>
              Save Loan
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div className="md:col-span-2">
            <Label htmlFor="ln-name" required>Loan name</Label>
            <Input id="ln-name" placeholder="e.g. Truck loan" value={form.name} onChange={set('name')} />
          </div>
          <div>
            <Label htmlFor="ln-lender">Lender (vendor)</Label>
            <Select id="ln-lender" value={form.lenderVendorId} onChange={set('lenderVendorId')}>
              <option value="">None</option>
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.displayName}{v.currency ? ` (${v.currency})` : ''}
                </option>
              ))}
            </Select>
            {lenderCurrency && (
              <div className="mt-2">
                {/* Its own id: sharing "ln-rate" with the interest rate gave both labels to this field
                    and none to the interest rate, so clicking "Interest rate" came here and, with the
                    automatic decimal point on, a typed rate of 6 was read as money and became 0.06. */}
                <Label htmlFor="ln-fx-rate">Booked rate (1 {lenderCurrency} = ? home)</Label>
                <Input id="ln-fx-rate" inputMode="decimal" placeholder="Blank = Currencies list rate" value={form.exchangeRate} onChange={set('exchangeRate')} />
                <p className="text-xs text-navy/40 mt-1">The loan is in {lenderCurrency}; pay it from a {lenderCurrency} bank account.</p>
              </div>
            )}
          </div>
          <div>
            <Label htmlFor="ln-liab" required>Loan account (what you owe)</Label>
            <Select id="ln-liab" value={form.liabilityAccountId} onChange={set('liabilityAccountId')}>
              <option value="">Select…</option>
              {acctOptions(liabilityAccounts)}
            </Select>
          </div>
          <div>
            <Label htmlFor="ln-amt" required>Original amount</Label>
            <Input id="ln-amt" inputMode="decimal" value={form.originalAmount} onChange={set('originalAmount')} />
          </div>
          <div>
            <Label htmlFor="ln-rate" required>Interest rate (% per year)</Label>
            <Input id="ln-rate" inputMode="decimal" value={form.annualRate} onChange={set('annualRate')} />
          </div>
          <div>
            <Label htmlFor="ln-term" required>Term (months)</Label>
            <Input id="ln-term" inputMode="numeric" value={form.termMonths} onChange={set('termMonths')} />
          </div>
          <div>
            <Label htmlFor="ln-freq">Payments</Label>
            <Select id="ln-freq" value={form.paymentsPerYear} onChange={set('paymentsPerYear')}>
              {FREQUENCIES.map(([n, label]) => (
                <option key={n} value={String(n)}>
                  {label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="ln-origin" required>Loan date</Label>
            <Input id="ln-origin" type="date" value={form.originDate} onChange={set('originDate')} />
          </div>
          <div>
            <Label htmlFor="ln-first" required>First payment date</Label>
            <Input id="ln-first" type="date" value={form.firstPaymentDate} onChange={set('firstPaymentDate')} />
          </div>
          <div>
            <Label htmlFor="ln-int" required>Interest expense account</Label>
            <Select id="ln-int" value={form.interestAccountId} onChange={set('interestAccountId')}>
              <option value="">Select…</option>
              {acctOptions(expenseAccounts)}
            </Select>
          </div>
          <div>
            <Label htmlFor="ln-bank">Pay from (bank account)</Label>
            <Select id="ln-bank" value={form.paymentAccountId} onChange={set('paymentAccountId')}>
              <option value="">Choose when paying</option>
              {acctOptions(bankAccounts)}
            </Select>
          </div>
          <div>
            <Label htmlFor="ln-escrow">Escrow per payment (optional)</Label>
            <Input id="ln-escrow" inputMode="decimal" placeholder="0.00" value={form.escrowAmount} onChange={set('escrowAmount')} />
          </div>
          <div>
            <Label htmlFor="ln-escrow-acct">Escrow account</Label>
            <Select id="ln-escrow-acct" value={form.escrowAccountId} onChange={set('escrowAccountId')}>
              <option value="">None</option>
              {acctOptions(accounts)}
            </Select>
          </div>
          <div>
            <Label htmlFor="ln-payment">Payment amount from the lender (optional)</Label>
            <Input id="ln-payment" inputMode="decimal" placeholder="Worked out from the terms" value={form.paymentAmount} onChange={set('paymentAmount')} />
          </div>
          <div>
            <Label htmlFor="ln-balloon">Balloon payment at the end (optional)</Label>
            <Input id="ln-balloon" inputMode="decimal" placeholder="0.00" value={form.balloonAmount} onChange={set('balloonAmount')} />
          </div>
          <div>
            <Label htmlFor="ln-comp">Interest is worked out</Label>
            <Select id="ln-comp" value={form.compounding} onChange={set('compounding')}>
              <option value="monthly">Per payment period</option>
              <option value="exact_days">On the exact days between payments</option>
            </Select>
          </div>
          {form.compounding === 'exact_days' ? (
            <div>
              <Label htmlFor="ln-days">Days in the interest year</Label>
              <Select id="ln-days" value={form.dayCount} onChange={set('dayCount')}>
                <option value="365">365 days</option>
                <option value="360">360 days (bank year)</option>
              </Select>
            </div>
          ) : (
            <div />
          )}
          <div className="md:col-span-2">
            <label className="flex items-center gap-2 text-sm text-navy/80 select-none">
              <input
                type="checkbox"
                className="h-4 w-4 accent-electric"
                checked={form.inProgress}
                onChange={(e) => setForm((f) => ({ ...f, inProgress: e.target.checked }))}
              />
              This loan is already being paid (some payments were made before it was added here)
            </label>
          </div>
          {form.inProgress && (
            <>
              <div>
                <Label htmlFor="ln-next-no" required>Next payment number</Label>
                <Input id="ln-next-no" inputMode="numeric" placeholder="e.g. 13" value={form.nextPaymentNumber} onChange={set('nextPaymentNumber')} />
              </div>
              <div>
                <Label htmlFor="ln-next-date" required>Due date of the next payment</Label>
                <Input id="ln-next-date" type="date" value={form.nextPaymentDate} onChange={set('nextPaymentDate')} />
              </div>
              <p className="md:col-span-2 text-xs text-navy/50">
                The balance still owed is read from the loan account: make sure its balance (an opening balance or the proceeds less what
                was already paid) is in the books.
              </p>
            </>
          )}
          <div className="md:col-span-2">
            <Label htmlFor="ln-notes">Notes</Label>
            <Input id="ln-notes" value={form.notes} onChange={set('notes')} />
          </div>
          <div className="md:col-span-2 flex flex-wrap items-center gap-3">
            <Button type="button" variant="secondary" onClick={() => void estimateLoan()} loading={estimating}>
              Estimate
            </Button>
            {estimate && (
              <p className="text-sm text-navy/70" role="status">
                Payment {formatCurrency(estimate.payment, lenderCurrency ?? undefined)} × {estimate.totals.payments}; total interest{' '}
                {formatCurrency(estimate.totals.interest, lenderCurrency ?? undefined)}
                {estimate.totals.payoffDate ? `; paid off ${formatDate(estimate.totals.payoffDate, 'MMM d, yyyy')}` : ''}.
              </p>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={payOpen}
        onClose={() => !saving && setPayOpen(false)}
        title={payKind === 'check' ? 'Write the loan payment check' : 'Enter the loan payment bill'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setPayOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={savePayment} loading={saving}>
              {payKind === 'check' ? 'Write Check' : 'Enter Bill'}
            </Button>
          </>
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="lp-date">Date</Label>
            <Input id="lp-date" type="date" value={pay.date} onChange={(e) => setPay((p) => ({ ...p, date: e.target.value }))} />
          </div>
          {payKind === 'check' ? (
            <div>
              <Label htmlFor="lp-bank">Bank account</Label>
              <Select id="lp-bank" value={pay.paymentAccountId} onChange={(e) => setPay((p) => ({ ...p, paymentAccountId: e.target.value }))}>
                <option value="">Select…</option>
                {acctOptions(bankAccounts)}
              </Select>
            </div>
          ) : (
            <div />
          )}
          <div>
            <Label htmlFor="lp-prin">Principal (pays down the loan)</Label>
            <Input id="lp-prin" inputMode="decimal" value={pay.principal} onChange={(e) => setPay((p) => ({ ...p, principal: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="lp-int">Interest</Label>
            <Input id="lp-int" inputMode="decimal" value={pay.interest} onChange={(e) => setPay((p) => ({ ...p, interest: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="lp-esc">Escrow</Label>
            <Input id="lp-esc" inputMode="decimal" value={pay.escrow} onChange={(e) => setPay((p) => ({ ...p, escrow: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="lp-ref">{payKind === 'check' ? 'Check #' : 'Bill #'}</Label>
            <DocNumberInput id="lp-ref" value={pay.toPrint ? '' : pay.reference} disabled={pay.toPrint} placeholder={payKind === 'check' ? 'auto' : 'optional'} onChange={(e) => setPay((p) => ({ ...p, reference: e.target.value }))} />
            {payKind === 'check' && (
              <label className="mt-2 flex items-center gap-2 text-sm text-navy/70 select-none">
                <input type="checkbox" className="h-4 w-4 accent-electric" checked={pay.toPrint} onChange={(e) => setPay((p) => ({ ...p, toPrint: e.target.checked }))} />
                Print later
              </label>
            )}
          </div>
          {detail?.currency && (
            <div className="col-span-2">
              <Label htmlFor="lp-rate">Exchange rate today (1 {detail.currency} = ? home)</Label>
              <Input id="lp-rate" inputMode="decimal" placeholder="Blank = Currencies list rate" value={pay.exchangeRate} onChange={(e) => setPay((p) => ({ ...p, exchangeRate: e.target.value }))} />
            </div>
          )}
          <p className="col-span-2 text-sm text-navy/70">
            Total:{' '}
            <strong>
              {formatCurrency(sumTyped(pay.principal, pay.interest, pay.escrow), detail?.currency ?? undefined)}
            </strong>
          </p>
        </div>
      </Modal>
    </main>
  );
}
