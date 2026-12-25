'use client';

/**
 * Pay Bills — QB-style batch bill-payment screen.
 *
 * Select a vendor, check off open bills, optionally short-pay (partial amount),
 * apply available vendor credits per bill, and take early-payment discounts.
 * Cash goes out of the chosen payment account; discounts post to the chosen
 * discount account; credits draw down the vendor's open credits.
 *
 * wave2 purchases: due dates and discount suggestions come from the bill's terms
 * (/api/bills/to-pay), with "due on or before" and "discount available" filters; check
 * payments can be queued "To be printed"; foreign-currency bills take an exchange rate;
 * duplicate check numbers are warned about; recent payments can be edited or voided.
 *
 * "All vendors" in the vendor picker lists every vendor's open bills; Pay then writes one bill
 * payment per vendor (lib/payBillsVendors.ts). Credits, General Journal amounts and bills in
 * another currency need one vendor picked.
 */
import { isCreditCardAccount, isPaymentSourceAccount } from '@/lib/accountTypes';
import { methodForPaymentAccount } from '@/lib/billPaymentMethod';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { HandCoins, Pencil, Trash2 } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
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
  toast, toastError,
  DocNumberInput,
  AmountInput,
} from '@/components/ui';
import { Help } from '@/components/Help';
import { api } from '@/lib/client';
import { useOpenParam } from '@/lib/useOpenParam';
import { useFocusId } from '@/lib/useFocusParam';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import {
  ReconciledAllocationBadge,
  ReconciledLockBanner,
  reconciledAllocationDelta,
} from '@/components/ReconciledLockBanner';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import { localDateISO, todayISO } from '@/lib/dates';
import { useErrorFixes, type FixContext } from '@/components/ErrorFixPanel';
import { getPath, parseLinePath, type ErrorFix } from '@/lib/errorFixes';
import { formatCurrency } from '@/lib/money';
import { carryAmounts, carryRows, payBillsHasWork } from '@/lib/paymentApply';
import { ALL_VENDORS, groupByVendor, referenceForVendorPayment } from '@/lib/payBillsVendors';
import { formatDate } from '@/lib/utils';
// wave2 prefs: Checking > default account for Pay Bills
import { usePreferences } from '@/lib/usePreferences';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Vendor {
  id: string;
  displayName: string;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string | null;
}

/**
 * The payment method that goes with the pay-from account (QB): a credit card account pays by
 * Credit Card; a bank account can't take "Credit Card" (it becomes Check).
 */
function methodForAccount(account: Account | undefined, current: string): string {
  if (!account) return current;
  if (isCreditCardAccount(account)) return 'credit_card';
  return current === 'credit_card' ? 'check' : current;
}

const METHOD_CHOICES: Array<[string, string]> = [
  ['check', 'Check'],
  ['cash', 'Cash'],
  ['credit_card', 'Credit Card'],
  ['ach', 'ACH'],
  ['bank_transfer', 'Bank Transfer'],
  ['other', 'Other'],
];

interface Bill {
  id: string;
  vendorId: string;
  /** Shown in the Vendor column when "All vendors" is picked. */
  vendorName?: string | null;
  billNumber: string | null;
  date: string;
  dueDate: string | null;
  total: string;
  balanceDue: string;
  status: 'open' | 'partial' | 'paid' | 'void';
  terms?: string | null;
  currency?: string | null;
  discountDate?: string | null;
  discountPercent?: number;
  suggestedDiscount?: string;
  discountAvailable?: boolean;
  overdue?: boolean;
}

interface BillPayment {
  id: string;
  date: string;
  method: string;
  reference: string | null;
  amount: string;
  paymentAccountId: string | null;
  toPrint: boolean;
  voidedAt: string | null;
  currency?: string | null;
  exchangeRate?: string | null;
}

interface PaymentDetail extends BillPayment {
  /** The payment's vendor (a payment opened from a report arrives with no vendor picked). */
  vendorId: string;
  applications: Array<{ billId: string; amountApplied: string }>;
  /** I11: General Journal amounts this payment paid / journal credits applied with it. */
  journalApplications?: Array<{ kind: string; journalLineId: string; billId: string | null; amount: string; entryNumber: number }>;
  discountTotal: string;
  reconciled?: { isReconciled: true; statementDate: string; glAccountName: string; reconciledAmount: string } | null;
}

/** I11: an open General Journal A/P line (an amount owed, or a vendor credit). */
interface JournalOpenRow {
  journalLineId: string;
  ref: string;
  date: string;
  memo: string | null;
  open: string;
}

interface VendorCredit {
  id: string;
  vendorId: string;
  status: string;
  total: string;
  unapplied: string;
}

interface RowState {
  checked: boolean;
  /** Cash to pay from the payment account. */
  payAmount: string;
  /** Early-payment discount taken. */
  discount: string;
  /** Vendor credit to apply against this bill. */
  credit: string;
}

/** Body sent to /api/bill-payments (fix patches address its paths, e.g. "applications.0.amountApplied"). */
type BillPaymentBody = Record<string, unknown> & {
  applications: Array<{ billId: string; amountApplied: string; discountTaken?: string }>;
};

/** A patched value as the form's string state. */
function fixValue(patched: unknown, path: string): string {
  const v = getPath(patched, path);
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

function emptyRow(): RowState {
  return { checked: false, payAmount: '', discount: '', credit: '' };
}

const num = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Typed text that is not an amount. The amount fields take QuickMath and text (AmountInput), so
 *  `num` alone would read "12,50" as 0 and leave that bill out of the payment without a word. */
const notAmount = (v: string | undefined) => !!v && v.trim() !== '' && !Number.isFinite(Number(v));

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function PayBillsPage() {
  return (
    <Suspense fallback={null}>
      <PayBillsPageContent />
    </Suspense>
  );
}

function PayBillsPageContent() {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [vendorId, setVendorId] = useState('');
  const [bills, setBills] = useState<Bill[]>([]);
  const [credits, setCredits] = useState<VendorCredit[]>([]);
  // I11: General Journal amounts owed to the vendor (payable here) and journal vendor credits.
  const [journalPayables, setJournalPayables] = useState<JournalOpenRow[]>([]);
  const [journalCredits, setJournalCredits] = useState<JournalOpenRow[]>([]);
  const [journalPay, setJournalPay] = useState<Record<string, string>>({});
  // P1: General Journal vendor credits applied to General Journal amounts owed (line id -> amount).
  const [journalCreditUse, setJournalCreditUse] = useState<Record<string, string>>({});
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [loadingBills, setLoadingBills] = useState(false);

  // Payment header
  const [paymentAccountId, setPaymentAccountId] = useState('');
  const prefs = usePreferences();
  const [discountAccountId, setDiscountAccountId] = useState('');
  const [method, setMethod] = useState('check');
  const [date, setDate] = useState(() => todayISO());
  const [reference, setReference] = useState('');
  const [toPrint, setToPrint] = useState(false);
  const [exchangeRate, setExchangeRate] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Filters (QB "Show bills due on or before" / discount available)
  const [dueFilterOn, setDueFilterOn] = useState(false);
  const [dueOnOrBefore, setDueOnOrBefore] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() + 10);
    return localDateISO(d);
  });
  const [discountOnly, setDiscountOnly] = useState(false);

  // Recent payments (edit / void)
  const [payments, setPayments] = useState<BillPayment[]>([]);
  const [editPay, setEditPay] = useState<PaymentDetail | null>(null);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);
  const [editLoadCount, setEditLoadCount] = useState(0);
  const [editAmounts, setEditAmounts] = useState<Record<string, string>>({});
  const [editDate, setEditDate] = useState('');
  const [editRef, setEditRef] = useState('');
  const [editAccount, setEditAccount] = useState('');
  // The Edit Payment dialog's method (it used to resend the saved one whatever the account).
  const [editMethod, setEditMethod] = useState('check');
  const [editBills, setEditBills] = useState<Record<string, { billNumber: string | null; balanceDue: string }>>({});
  const [savingEdit, setSavingEdit] = useState(false);
  // A payment that took an early-payment discount can't be edited here: it opens read-only.
  const [editReadOnly, setEditReadOnly] = useState(false);
  const [pendingVoid, setPendingVoid] = useState<BillPayment | null>(null);
  // Fix errors where they happen: server fixes (pay exactly what the bill owes, closed period, ...).
  const payFixer = useErrorFixes<BillPaymentBody>();
  const editFixer = useErrorFixes<BillPaymentBody>();

  // ── data loading ──────────────────────────────────────────────────────────

  useEffect(() => {
    async function init() {
      try {
        const [vendorData, accountData] = await Promise.all([
          api.get<Vendor[]>('/api/vendors'),
          api.get<Account[]>('/api/accounts'),
        ]);
        setVendors(vendorData);
        setAccounts(accountData);
      } catch (err) {
        toastError(err, 'Failed to load data');
      }
    }
    init();
  }, []);

  /** The vendor whose bills are on screen (a reload for the same vendor keeps the selections). */
  const loadedVendor = useRef('');
  /** Latest load: an earlier, slower answer (another vendor picked meanwhile) is ignored. */
  const loadSeq = useRef(0);
  /**
   * Read the vendor's open bills, credits and General Journal items. `keep`: the same vendor's
   * list is being refreshed for a new payment date / filter, so ticked bills and typed amounts
   * stay (lib/paymentApply.ts carryRows); after a save, or for another vendor, rows start fresh.
   */
  const loadVendorData = useCallback(async (vid: string, keep = false) => {
    const mine = ++loadSeq.current;
    if (!vid) {
      loadedVendor.current = '';
      setBills([]);
      setCredits([]);
      setRows({});
      setJournalPayables([]);
      setJournalCredits([]);
      setJournalPay({});
      setJournalCreditUse({});
      return;
    }
    setLoadingBills(true);
    try {
      // "All vendors": every vendor's open bills. Credits, General Journal amounts and recent
      // payments belong to one vendor, so they are read only when one vendor is picked.
      const all = vid === ALL_VENDORS;
      const qs = new URLSearchParams(all ? { asOf: date } : { vendorId: vid, asOf: date });
      if (dueFilterOn && dueOnOrBefore) qs.set('dueOnOrBefore', dueOnOrBefore);
      if (discountOnly) qs.set('discountOnly', 'true');
      const [billData, creditData, payData, journalData] = await Promise.all([
        api.get<{ bills: Bill[] }>(`/api/bills/to-pay?${qs.toString()}`),
        all ? Promise.resolve<VendorCredit[]>([]) : api.get<VendorCredit[]>(`/api/vendor-credits?vendorId=${vid}`),
        all
          ? Promise.resolve<{ payments: BillPayment[] }>({ payments: [] })
          : api.get<{ payments: BillPayment[] }>(`/api/bill-payments?vendorId=${vid}&limit=10`).catch(() => ({ payments: [] })),
        all
          ? Promise.resolve<{ charges: JournalOpenRow[]; credits: JournalOpenRow[] }>({ charges: [], credits: [] })
          : api
              .get<{ charges: JournalOpenRow[]; credits: JournalOpenRow[] }>(`/api/bill-payments/journal-items?vendorId=${vid}`)
              .catch(() => ({ charges: [], credits: [] })),
      ]);
      // Another vendor (or date) was picked while this was loading: its own load shows instead,
      // so this vendor's bills never appear under the other vendor's name.
      if (mine !== loadSeq.current) return;
      setJournalPayables(journalData.charges ?? []);
      setJournalCredits(journalData.credits ?? []);
      const chargeIds = (journalData.charges ?? []).map((j) => j.journalLineId);
      setJournalPay((prev) => carryAmounts(prev, chargeIds, keep));
      setJournalCreditUse((prev) => carryAmounts(prev, chargeIds, keep));
      setPayments(payData.payments.filter((p) => !p.voidedAt));
      const open = billData.bills.filter(
        (b) => (b.status === 'open' || b.status === 'partial') && Number(b.balanceDue) > 0,
      );
      setBills(open);
      setCredits(creditData.filter((c) => c.status !== 'void' && Number(c.unapplied) > 0));
      setRows((prev) => carryRows(prev, open.map((b) => b.id), emptyRow, keep));
      loadedVendor.current = vid;
    } catch (err) {
      if (mine === loadSeq.current) toastError(err, 'Failed to load vendor bills');
    } finally {
      if (mine === loadSeq.current) setLoadingBills(false);
    }
  }, [date, dueFilterOn, dueOnOrBefore, discountOnly]);

  useEffect(() => {
    // A new date or filter for the vendor already on screen keeps what was ticked and typed.
    loadVendorData(vendorId, loadedVendor.current === vendorId);
  }, [vendorId, loadVendorData]);

  // Deep link (Needs attention > Pay): ?vendor=<id>&bill=<id> opens that vendor with the bill
  // already ticked for payment.
  const [pendingBillId, setPendingBillId] = useState<string | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const v = q.get('vendor');
    if (v) setVendorId(v);
    setPendingBillId(q.get('bill'));
  }, []);
  useEffect(() => {
    if (!pendingBillId || loadingBills) return;
    const bill = bills.find((b) => b.id === pendingBillId);
    if (!bill) return;
    setPendingBillId(null);
    if (!rows[bill.id]?.checked) toggleBill(bill);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingBillId, bills, loadingBills]);

  const allVendors = vendorId === ALL_VENDORS;
  // With "All vendors" there is no one exchange rate to ask for: a bill in another currency is
  // paid with its vendor picked (lockedHere).
  const billCurrency = allVendors ? null : (bills.find((b) => b.currency)?.currency ?? null);
  const lockedHere = (bill: Bill) => allVendors && Boolean(bill.currency);

  // ── derived ───────────────────────────────────────────────────────────────

  // Bills are paid from a Bank or Credit Card account (lib/accountTypes.ts).
  const paymentAccounts = accounts.filter((a) => isPaymentSourceAccount(a));
  useEffect(() => {
    const def = prefs.company.defaultBillPaymentAccountId;
    if (def && !paymentAccountId && paymentAccounts.some((a) => a.id === def)) setPaymentAccountId(def);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, prefs.loaded]);
  // QB: picking a credit card account sets the method to Credit Card (a check is written on a
  // bank account only, and the save refuses "Check" from a card); a bank account turns it back.
  useEffect(() => {
    const acct = accounts.find((a) => a.id === paymentAccountId);
    if (acct) setMethod((m) => methodForPaymentAccount(acct, m));
  }, [paymentAccountId, accounts]);

  const discountAccounts = accounts.filter((a) => a.type === 'revenue' || a.type === 'expense');

  const availableCredit =
    credits.reduce((s, c) => s + Number(c.unapplied), 0) + journalCredits.reduce((s, c) => s + Number(c.open), 0);

  const selected = bills.filter((b) => rows[b.id]?.checked);
  // "All vendors": the number of payments a Pay writes.
  const selectedVendorCount = new Set(selected.map((b) => b.vendorId)).size;
  // I11: General Journal amounts owed that are being paid.
  const journalItems = journalPayables
    .filter((j) => num(journalPay[j.journalLineId] ?? '') > 0)
    .map((j) => ({ journalLineId: j.journalLineId, amount: num(journalPay[j.journalLineId]).toFixed(2) }));
  const journalOverpaid = journalPayables.some(
    (j) => num(journalPay[j.journalLineId] ?? '') + num(journalCreditUse[j.journalLineId] ?? '') > Number(j.open) + 0.005,
  );
  const journalCashTotal = journalItems.reduce((s, j) => s + Number(j.amount), 0);
  const cashTotal = selected.reduce((s, b) => s + num(rows[b.id].payAmount), 0) + journalCashTotal;
  const discountTotal = selected.reduce((s, b) => s + num(rows[b.id].discount), 0);
  // P1: General Journal vendor credits used on General Journal amounts owed (journal credits only).
  const journalCreditOnJournal = journalPayables.reduce((s, j) => s + num(journalCreditUse[j.journalLineId] ?? ''), 0);
  const journalCreditAvailable = journalCredits.reduce((s, c) => s + Number(c.open), 0);
  const creditTotal = selected.reduce((s, b) => s + num(rows[b.id].credit), 0) + journalCreditOnJournal;

  const creditOverdrawn =
    creditTotal > availableCredit + 0.005 || journalCreditOnJournal > journalCreditAvailable + 0.005;

  // ── row helpers ───────────────────────────────────────────────────────────

  function patchRow(billId: string, patch: Partial<RowState>) {
    setRows((prev) => ({ ...prev, [billId]: { ...(prev[billId] ?? emptyRow()), ...patch } }));
  }

  function toggleBill(bill: Bill) {
    const row = rows[bill.id] ?? emptyRow();
    if (!row.checked && lockedHere(bill)) return;
    if (row.checked) {
      patchRow(bill.id, emptyRow());
    } else {
      // Bills preference 'Automatically use available vendor credits': apply what credit is left
      // (after other checked bills) first, and pay the rest. Otherwise pay the full balance.
      const balance = Number(bill.balanceDue);
      const credit = prefs.company.autoUseVendorCredits
        ? Math.max(0, Math.min(balance, availableCredit - creditTotal))
        : 0;
      patchRow(bill.id, {
        checked: true,
        credit: credit > 0 ? credit.toFixed(2) : '',
        payAmount: (balance - credit).toFixed(2),
      });
    }
  }

  /** Re-default the cash amount after credit/discount edits: balance - credit - discount. */
  function rebalanceCash(bill: Bill, patch: Partial<RowState>) {
    const row = { ...(rows[bill.id] ?? emptyRow()), ...patch };
    const remainder = Number(bill.balanceDue) - num(row.credit) - num(row.discount);
    patchRow(bill.id, { ...patch, payAmount: Math.max(0, remainder).toFixed(2) });
  }

  function rowError(bill: Bill): string | null {
    const row = rows[bill.id];
    if (!row?.checked) return null;
    if ([row.payAmount, row.discount, row.credit].some(notAmount)) return 'An amount is not a number';
    const pay = num(row.payAmount);
    const disc = num(row.discount);
    const cred = num(row.credit);
    if (pay < 0 || disc < 0 || cred < 0) return 'Amounts cannot be negative';
    if (pay + disc + cred > Number(bill.balanceDue) + 0.005) return 'Exceeds balance due';
    if (pay === 0 && disc === 0 && cred === 0) return 'Enter an amount';
    if (disc > 0 && pay === 0) return 'A discount needs a payment on this bill';
    return null;
  }

  const rowErrors = selected.map((b) => rowError(b)).filter((e): e is string => e !== null);

  // ── submit ────────────────────────────────────────────────────────────────

  async function handlePay() {
    if (!vendorId) {
      toast('Select a vendor first.', 'danger');
      return;
    }
    if (!payBillsHasWork({ billsSelected: selected.length, journalPaid: journalItems.length, journalCreditOnJournal })) {
      toast('Check at least one bill to pay.', 'danger');
      return;
    }
    if (journalOverpaid) {
      toast('A General Journal amount is more than what is still owed on it.', 'danger');
      return;
    }
    if (journalPayables.some((j) => notAmount(journalPay[j.journalLineId]) || notAmount(journalCreditUse[j.journalLineId]))) {
      toast('A General Journal amount is not a number.', 'danger');
      return;
    }
    if (rowErrors.length > 0) {
      toast(`Fix line errors first: ${rowErrors[0]}`, 'danger');
      return;
    }
    if (creditOverdrawn) {
      toast('Credits applied exceed the vendor’s available credit.', 'danger');
      return;
    }
    if (cashTotal > 0 && !paymentAccountId) {
      toast('Select a payment account.', 'danger');
      return;
    }
    if (discountTotal > 0 && !discountAccountId) {
      toast('Select a discount account (Discounts Taken).', 'danger');
      return;
    }
    if (cashTotal === 0 && creditTotal === 0) {
      toast('Nothing to pay — enter cash amounts or credits.', 'danger');
      return;
    }
    if (allVendors) {
      await payEachVendor();
      return;
    }

    setSubmitting(true);
    try {
      // 1. Work out which open credit covers what (greedy, in cents). General Journal amounts owed
      //    can only take General Journal vendor credits; bills take vendor credit documents first,
      //    then what is left of the General Journal credits (I11). Nothing is saved yet — the
      //    credits and the payment are saved together in ONE request below (all or nothing).
      const cents = (v: number) => Math.round(v * 100);
      const docPool = credits.map((c) => ({ id: c.id, remaining: cents(Number(c.unapplied)) }));
      const journalPool = journalCredits.map((c) => ({ id: c.journalLineId, remaining: cents(Number(c.open)) }));
      const vendorCreditApps: Array<{ vendorCreditId: string; billId: string; amount: string }> = [];
      const journalCreditApps: Array<{ journalLineId: string; billId: string; amount: string }> = [];
      const journalOffsets: Array<{ journalLineId: string; chargeLineId: string; amount: string }> = [];
      const take = (pool: typeof docPool, want: number, use: (id: string, amount: string) => void) => {
        let left = want;
        for (const c of pool) {
          if (left <= 0) break;
          if (c.remaining <= 0) continue;
          const amt = Math.min(left, c.remaining);
          use(c.id, (amt / 100).toFixed(2));
          c.remaining -= amt;
          left -= amt;
        }
        return left;
      };
      for (const j of journalPayables) {
        const want = cents(num(journalCreditUse[j.journalLineId] ?? ''));
        if (want > 0) {
          take(journalPool, want, (id, amount) => journalOffsets.push({ journalLineId: id, chargeLineId: j.journalLineId, amount }));
        }
      }
      for (const bill of selected) {
        let left = cents(num(rows[bill.id].credit));
        left = take(docPool, left, (id, amount) => vendorCreditApps.push({ vendorCreditId: id, billId: bill.id, amount }));
        take(journalPool, left, (id, amount) => journalCreditApps.push({ journalLineId: id, billId: bill.id, amount }));
      }

      // 2. Batch cash payment (with discounts taken) for bills with cash > 0.
      const applications = selected
        .filter((b) => num(rows[b.id].payAmount) > 0)
        .map((b) => ({
          billId: b.id,
          amountApplied: num(rows[b.id].payAmount).toFixed(2),
          discountTaken:
            num(rows[b.id].discount) > 0 ? num(rows[b.id].discount).toFixed(2) : undefined,
        }));

      // 2. One save: vendor credits, General Journal credits and the cash payment (with discounts)
      //    are applied in a single transaction — if anything is refused, nothing is saved.
      const queued = method === 'check' && toPrint;
      const body: BillPaymentBody = {
        vendorId,
        date,
        method,
        reference: queued ? undefined : reference.trim() || undefined,
        toPrint: queued,
        paymentAccountId: paymentAccountId || undefined,
        discountAccountId: discountTotal > 0 ? discountAccountId : undefined,
        exchangeRate: billCurrency && exchangeRate.trim() ? exchangeRate.trim() : undefined,
        applications,
        journalItems,
        vendorCredits: vendorCreditApps,
        journalCredits: journalCreditApps,
        journalOffsets,
      };
      const ctx: FixContext<BillPaymentBody> = {
        payload: body,
        resubmit: sendPay,
        applyToForm: applyPayFix,
        fallback: 'Failed to pay bills.',
      };
      try {
        await sendPay(body);
      } catch (err) {
        // Nothing was saved (credits and payment go in one transaction), so the screen keeps the
        // user's entries; errors with fixes (pay exactly what the bill owes, ...) show Fix buttons.
        payFixer.report(err, ctx);
      }
    } finally {
      setSubmitting(false);
    }
  }

  /** Save a Pay Bills batch. Throws on failure (the fix presenter shows it). */
  async function sendPay(body: BillPaymentBody) {
    // A duplicate check number comes back with Fix buttons ("Use the next check number" /
    // "Keep it anyway" → allowDuplicateNumber), like every other error on this screen.
    await api.post('/api/bill-payments', body);
    payFixer.clear();
    const paidCount = body.applications.length + ((body.journalItems as unknown[] | undefined)?.length ?? 0);
    const cash = body.applications.reduce((sum, a) => sum + num(a.amountApplied), 0);
    toast(
      paidCount > 0
        ? `Paid ${paidCount} item${paidCount !== 1 ? 's' : ''} — ${formatCurrency(cash.toFixed(2))}.`
        : 'Vendor credits applied.',
      'success',
    );
    setReference('');
    await loadVendorData(vendorId);
  }

  const vendorNameOf = (id: string) =>
    vendors.find((v) => v.id === id)?.displayName ?? bills.find((b) => b.vendorId === id)?.vendorName ?? 'this vendor';

  /** Untick the bills a saved payment paid (the others stay as they are). */
  function clearPaidRows(body: BillPaymentBody) {
    const paid = new Set(body.applications.map((a) => a.billId));
    setRows((prev) => Object.fromEntries(Object.entries(prev).map(([id, r]) => [id, paid.has(id) ? emptyRow() : r])));
  }

  /**
   * "All vendors": one bill payment per vendor, saved one after another (each is a payment of its
   * own, as in QuickBooks). A refused one stops the run: the vendors paid before it stay paid and
   * leave the list, it and the vendors after it stay ticked, and its Fix buttons save that
   * vendor's payment (Pay again for the rest).
   */
  async function payEachVendor() {
    const queued = method === 'check' && toPrint;
    const bodies: BillPaymentBody[] = groupByVendor(selected).map((group, i) => {
      const applications = group.items
        .filter((b) => num(rows[b.id].payAmount) > 0)
        .map((b) => ({
          billId: b.id,
          amountApplied: num(rows[b.id].payAmount).toFixed(2),
          discountTaken: num(rows[b.id].discount) > 0 ? num(rows[b.id].discount).toFixed(2) : undefined,
        }));
      return {
        vendorId: group.vendorId,
        date,
        method,
        reference: queued ? undefined : referenceForVendorPayment(i, { method, toPrint, reference }),
        toPrint: queued,
        paymentAccountId: paymentAccountId || undefined,
        discountAccountId: applications.some((a) => a.discountTaken) ? discountAccountId : undefined,
        applications,
        journalItems: [],
        vendorCredits: [],
        journalCredits: [],
        journalOffsets: [],
      };
    });
    setSubmitting(true);
    let paidVendors = 0;
    let paidBills = 0;
    let cash = 0;
    try {
      for (const body of bodies) {
        try {
          await api.post('/api/bill-payments', body);
        } catch (err) {
          payFixer.report(err, {
            payload: body,
            resubmit: sendVendorPayment,
            applyToForm: applyPayFix,
            fallback: `Failed to pay ${vendorNameOf(String(body.vendorId))}.`,
          });
          break;
        }
        paidVendors += 1;
        paidBills += body.applications.length;
        cash += body.applications.reduce((sum, a) => sum + num(a.amountApplied), 0);
        clearPaidRows(body);
      }
      if (paidVendors === bodies.length) payFixer.clear();
      if (paidVendors > 0) {
        // The number typed went on the first check: the next Pay starts from the account's next number.
        setReference('');
        toast(
          `Paid ${paidBills} bill${paidBills !== 1 ? 's' : ''} to ${paidVendors} vendor${paidVendors !== 1 ? 's' : ''} — ${formatCurrency(cash.toFixed(2))}` +
            (paidVendors < bodies.length ? `. ${vendorNameOf(String(bodies[paidVendors].vendorId))} and any vendors after it were not paid.` : '.'),
          paidVendors < bodies.length ? 'info' : 'success',
        );
        await loadVendorData(ALL_VENDORS, true);
      }
    } finally {
      setSubmitting(false);
    }
  }

  /** Save one vendor's payment from "All vendors" (the Fix buttons of a refused one). Throws on failure. */
  async function sendVendorPayment(body: BillPaymentBody) {
    await api.post('/api/bill-payments', body);
    payFixer.clear();
    clearPaidRows(body);
    setReference('');
    const cash = body.applications.reduce((sum, a) => sum + num(a.amountApplied), 0);
    toast(`Paid ${vendorNameOf(String(body.vendorId))} — ${formatCurrency(cash.toFixed(2))}.`, 'success');
    await loadVendorData(ALL_VENDORS, true);
  }

  /** Copy a fix's changes (request-body paths) back onto the Pay Bills rows and fields. */
  function applyPayFix(patched: BillPaymentBody, fix: ErrorFix) {
    for (const op of fix.patch ?? []) {
      const str = fixValue(patched, op.path);
      if (op.path === 'date') setDate(str);
      else if (op.path === 'reference') setReference(str);
      else if (op.path === 'paymentAccountId') setPaymentAccountId(str);
      else {
        const lp = parseLinePath(op.path);
        const billId = lp?.collection === 'applications' ? patched.applications[lp.index]?.billId : undefined;
        if (billId && lp?.field === 'amountApplied') {
          setRows((prev) => ({ ...prev, [billId]: { ...(prev[billId] ?? emptyRow()), payAmount: str } }));
        }
      }
    }
  }

  // ── edit / void a recent payment ─────────────────────────────────────────

  // QuickZoom / deep-links (?open=<id> or ?focus=<id>): open that bill payment.
  useOpenParam((id) => void openEditPayment({ id } as BillPayment));
  useFocusId(true, (id) => void openEditPayment({ id } as BillPayment));

  const editNav = useAdjacentTransactions(payments, editPay?.id ?? null, (p) => p.date, (p) => p.reference ?? '');

  async function openEditPayment(p: BillPayment) {
    setLoadingEditId(p.id);
    try {
      const detail = await api.get<PaymentDetail>(`/api/bill-payments/${p.id}`);
      const billPairs = await Promise.all(
        detail.applications.map(async (a) => {
          const b = await api.get<{ billNumber: string | null; balanceDue: string }>(`/api/bills/${a.billId}`);
          return [a.billId, { billNumber: b.billNumber, balanceDue: b.balanceDue }] as const;
        }),
      );
      setEditBills(Object.fromEntries(billPairs));
      setEditAmounts(Object.fromEntries(detail.applications.map((a) => [a.billId, Number(a.amountApplied).toFixed(2)])));
      setEditDate(detail.date.slice(0, 10));
      setEditRef(detail.reference ?? '');
      setEditAccount(detail.paymentAccountId ?? '');
      setEditMethod(detail.method);
      editFixer.clear();
      setEditReadOnly(Number(detail.discountTotal) > 0);
      // QuickZoom from a report (?open=) arrives with no vendor picked: show the payment's vendor,
      // so the page lists its bills and a save goes to the right vendor.
      if (detail.vendorId) setVendorId(detail.vendorId);
      setEditPay(detail);
      setEditLoadCount((c) => c + 1);
    } catch (err) {
      toastError(err, 'Failed to load the payment.');
    } finally {
      setLoadingEditId(null);
    }
  }

  async function saveEditPayment() {
    if (!editPay || editReadOnly) return;
    if (Object.values(editAmounts).some(notAmount)) {
      toast('An amount is not a number.', 'danger');
      return;
    }
    const applications = Object.entries(editAmounts)
      .filter(([, v]) => num(v) > 0)
      .map(([billId, v]) => ({ billId, amountApplied: num(v).toFixed(2) }));
    // I11: General Journal amounts this payment paid (and journal credits applied with it) are kept.
    const editJournal = editPay.journalApplications ?? [];
    const keptJournalItems = editJournal
      .filter((j) => j.kind === 'bill_payment')
      .map((j) => ({ journalLineId: j.journalLineId, amount: Number(j.amount).toFixed(2) }));
    const keptJournalCredits = editJournal
      .filter((j) => j.kind === 'bill_credit' && j.billId)
      .map((j) => ({ journalLineId: j.journalLineId, billId: j.billId!, amount: Number(j.amount).toFixed(2) }));
    if (applications.length === 0 && keptJournalItems.length === 0) {
      toast('Enter an amount for at least one bill (or void the payment).', 'danger');
      return;
    }
    const body: BillPaymentBody = {
      // The payment's own vendor (a payment can't move to another vendor).
      vendorId: editPay.vendorId,
      date: editDate,
      method: editMethod,
      reference: editPay.toPrint && editMethod === 'check' ? undefined : editRef.trim() || undefined,
      toPrint: editPay.toPrint && editMethod === 'check',
      paymentAccountId: editAccount,
      exchangeRate: editPay.currency && editPay.exchangeRate ? editPay.exchangeRate : undefined,
      applications,
      journalItems: keptJournalItems,
      journalCredits: keptJournalCredits,
    };
    const paymentId = editPay.id;
    const ctx: FixContext<BillPaymentBody> = {
      payload: body,
      resubmit: (b) => sendEdit(paymentId, b),
      applyToForm: applyEditFix,
      fallback: 'Failed to update the payment.',
    };
    try {
      await sendEdit(paymentId, body);
    } catch (err) {
      editFixer.report(err, ctx);
    }
  }

  /** Save an edited bill payment. Throws on failure (the fix presenter shows it). */
  async function sendEdit(id: string, body: BillPaymentBody) {
    setSavingEdit(true);
    try {
      // Duplicate check number → the server's docnum-next / docnum-keep fixes in the Fix panel.
      await api.patch(`/api/bill-payments/${id}`, body);
      editFixer.clear();
      toast('Payment updated.', 'success');
      setEditPay(null);
      await loadVendorData(String(body.vendorId || vendorId));
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } finally {
      setSavingEdit(false);
    }
  }

  /** Copy a fix's changes back onto the Edit Bill Payment fields. */
  function applyEditFix(patched: BillPaymentBody, fix: ErrorFix) {
    for (const op of fix.patch ?? []) {
      const str = fixValue(patched, op.path);
      if (op.path === 'date') setEditDate(str);
      else if (op.path === 'reference') setEditRef(str);
      else if (op.path === 'paymentAccountId') setEditAccount(str);
      else if (op.path === 'method') setEditMethod(str);
      else {
        const lp = parseLinePath(op.path);
        const billId = lp?.collection === 'applications' ? patched.applications[lp.index]?.billId : undefined;
        if (billId && lp?.field === 'amountApplied') setEditAmounts((prev) => ({ ...prev, [billId]: str }));
      }
    }
  }

  async function voidPayment(p: BillPayment) {
    try {
      await api.del(`/api/bill-payments/${p.id}`);
      toast('Payment voided — the bills are open again.', 'success');
      setPendingVoid(null);
      await loadVendorData(vendorId);
    } catch (err) {
      toastError(err, 'Failed to void the payment.');
    }
  }

  // ── render ────────────────────────────────────────────────────────────────

  const dueTone = useMemo(
    () => (dueDate: string | null) => {
      if (!dueDate) return 'text-navy/40';
      // Calendar days (the due date is UTC midnight): past due only after the due day.
      return dueDate.slice(0, 10) < todayISO() ? 'text-red-600 font-semibold' : 'text-navy/70';
    },
    [],
  );

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Pay Bills" icon={HandCoins} />

      {/* Vendor + payment header */}
      <Card className="mb-6 p-6">
        <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-4">
          <div className="lg:col-span-2">
            <Label htmlFor="pb-vendor" required>Vendor <Help term="ap" side="bottom" /></Label>
            <Select id="pb-vendor" value={vendorId} onChange={(e) => setVendorId(e.target.value)}>
              <option value="">Select vendor…</option>
              <option value={ALL_VENDORS}>All vendors (one payment each)</option>
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.displayName}
                </option>
              ))}
            </Select>
          </div>
          <div className="lg:col-span-2">
            <Label htmlFor="pb-account" required>Payment Account</Label>
            <Select
              id="pb-account"
              value={paymentAccountId}
              onChange={(e) => {
                setPaymentAccountId(e.target.value);
                setMethod((m) => methodForAccount(accounts.find((a) => a.id === e.target.value), m));
              }}
            >
              <option value="">Select account…</option>
              {paymentAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="pb-method">Method</Label>
            <Select id="pb-method" value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="check">Check</option>
              <option value="cash">Cash</option>
              <option value="credit_card">Credit Card</option>
              <option value="ach">ACH</option>
              <option value="bank_transfer">Bank Transfer</option>
              <option value="other">Other</option>
            </Select>
          </div>
          <div>
            <Label htmlFor="pb-date" required>Date</Label>
            <Input id="pb-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="lg:col-span-2">
            <Label htmlFor="pb-ref">Reference / Check #</Label>
            <DocNumberInput
              id="pb-ref"
              placeholder={method === 'check' && toPrint ? 'assigned when printed' : 'e.g. 1042'}
              value={method === 'check' && toPrint ? '' : reference}
              disabled={method === 'check' && toPrint}
              onChange={(e) => setReference(e.target.value)}
            />
            {method === 'check' && (
              <label className="mt-2 flex items-center gap-2 text-sm text-navy/70 select-none">
                <input
                  type="checkbox"
                  checked={toPrint}
                  onChange={(e) => setToPrint(e.target.checked)}
                  className="h-4 w-4 accent-electric"
                />
                To be printed (number assigned in Print Checks)
              </label>
            )}
            {allVendors && method === 'check' && !toPrint && (
              <p className="mt-1 text-xs text-navy/50" data-all-vendors-numbering>
                Each vendor gets its own check: the first takes the number typed here, the others the account&apos;s next numbers.
              </p>
            )}
          </div>
          {billCurrency && (
            <div className="lg:col-span-2">
              <Label htmlFor="pb-fx">Exchange rate today (home per 1 {billCurrency})</Label>
              <Input
                id="pb-fx"
                inputMode="decimal"
                placeholder="Use the rate from Currencies"
                value={exchangeRate}
                onChange={(e) => setExchangeRate(e.target.value)}
              />
              <p className="mt-1 text-xs text-navy/40">
                Amounts below are in {billCurrency}. Any difference from the bill&apos;s rate is recorded as exchange gain or loss.
              </p>
            </div>
          )}
          <div className="lg:col-span-2">
            <Label htmlFor="pb-disc-acct">
              Discount Account {discountTotal > 0 ? '*' : '(for discounts taken)'}
            </Label>
            <Select
              id="pb-disc-acct"
              value={discountAccountId}
              onChange={(e) => setDiscountAccountId(e.target.value)}
            >
              <option value="">Select account…</option>
              {discountAccounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="lg:col-span-2 flex items-end">
            {allVendors ? (
              <p className="rounded-lg bg-navy/5 px-4 py-2 w-full text-xs text-navy/60" data-all-vendors-note>
                One payment is written for each vendor. To use a vendor&apos;s credits or pay its General Journal
                amounts, pick that vendor.
              </p>
            ) : (
              <div className="rounded-lg bg-navy/5 px-4 py-2 w-full">
                <p className="text-xs text-navy/50">Vendor credits available</p>
                <p
                  className={`text-sm font-bold tabular-nums ${creditOverdrawn ? 'text-red-600' : 'text-navy'}`}
                >
                  {formatCurrency(availableCredit.toFixed(2))}
                </p>
              </div>
            )}
          </div>
        </div>
      </Card>

      {/* Filters */}
      {vendorId && (
        <div className="mb-3 flex flex-wrap items-center gap-4 text-sm text-navy/70">
          <label className="flex items-center gap-2 select-none">
            <input type="checkbox" className="h-4 w-4 accent-electric" checked={dueFilterOn} onChange={(e) => setDueFilterOn(e.target.checked)} />
            Show bills due on or before
          </label>
          <Input type="date" className="w-40" value={dueOnOrBefore} disabled={!dueFilterOn} onChange={(e) => setDueOnOrBefore(e.target.value)} aria-label="Due on or before" />
          <label className="flex items-center gap-2 select-none">
            <input type="checkbox" className="h-4 w-4 accent-electric" checked={discountOnly} onChange={(e) => setDiscountOnly(e.target.checked)} />
            Only bills with an early-payment discount available
          </label>
        </div>
      )}

      {/* Open bills */}
      <Card className="p-0 overflow-hidden">
        {!vendorId ? (
          <EmptyState
            icon={HandCoins}
            title="Select a vendor"
            message="Choose a vendor above to see the bills you owe them, or All vendors to see every vendor's open bills. Only bills entered with Enter Bills appear here."
          />
        ) : loadingBills ? (
          <div className="p-12 flex items-center justify-center gap-2 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading open bills…
          </div>
        ) : bills.length === 0 && journalPayables.length === 0 ? (
          <EmptyState
            icon={HandCoins}
            title="No open bills"
            message={
              allVendors
                ? 'No vendor has an open bill. To pay for something without a bill, use Write Checks.'
                : 'Nothing is owed to this vendor. To pay for something without a bill, use Write Checks.'
            }
          />
        ) : bills.length === 0 ? (
          <p className="px-4 py-3 text-sm text-navy/50">No open bills — only General Journal amounts below.</p>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th className="w-10" />
                {allVendors && <Th>Vendor</Th>}
                <Th>Bill #</Th>
                <Th>Due Date</Th>
                <Th numeric>Balance Due</Th>
                <Th numeric>Credit Applied</Th>
                <Th numeric>Discount Taken</Th>
                <Th numeric>Amount to Pay</Th>
                <Th>Issues</Th>
              </tr>
            </thead>
            <tbody>
              {bills.map((bill) => {
                const row = rows[bill.id] ?? emptyRow();
                const locked = lockedHere(bill);
                const err = locked
                  ? `In ${bill.currency}: pick this vendor to pay it`
                  : rowError(bill);
                return (
                  <Tr key={bill.id} className={row.checked ? 'bg-electric/5' : undefined}>
                    <Td>
                      <input
                        type="checkbox"
                        checked={row.checked}
                        disabled={locked && !row.checked}
                        onChange={() => toggleBill(bill)}
                        className="accent-electric"
                        aria-label={`Select bill ${bill.billNumber ?? bill.id}`}
                      />
                    </Td>
                    {allVendors && <Td className="text-sm">{bill.vendorName ?? vendorNameOf(bill.vendorId)}</Td>}
                    <Td className="font-mono text-sm">
                      {bill.billNumber ?? <span className="text-navy/30 italic">—</span>}
                      {bill.status === 'partial' && (
                        <span className="ml-2">
                          <Badge tone="warning">Partial</Badge>
                        </span>
                      )}
                    </Td>
                    <Td className={dueTone(bill.dueDate)}>
                      {bill.dueDate ? formatDate(bill.dueDate, 'MMM d, yyyy') : '—'}
                      {bill.discountAvailable && !locked && (
                        <div className="text-xs font-normal text-emerald-700">
                          {bill.discountPercent}% off until{' '}
                          {bill.discountDate ? formatDate(bill.discountDate, 'MMM d') : ''}{' '}
                          <button
                            type="button"
                            className="underline"
                            onClick={() => {
                              if (!row.checked) patchRow(bill.id, { checked: true });
                              rebalanceCash(bill, { checked: true, discount: bill.suggestedDiscount ?? '' });
                            }}
                          >
                            take {formatCurrency(bill.suggestedDiscount ?? '0')}
                          </button>
                        </div>
                      )}
                    </Td>
                    <Td numeric className="font-semibold">
                      {formatCurrency(bill.balanceDue)}
                      {bill.currency && <span className="ml-1 text-xs font-normal text-navy/50">{bill.currency}</span>}
                    </Td>
                    <Td numeric>
                      <AmountInput
                        placeholder="0.00"
                        aria-label={`Credit applied to bill ${bill.billNumber ?? bill.id}`}
                        className="w-28 text-right ml-auto"
                        disabled={!row.checked || availableCredit <= 0}
                        value={row.credit}
                        onChange={(e) => rebalanceCash(bill, { credit: e.target.value })}
                      />
                    </Td>
                    <Td numeric>
                      <AmountInput
                        placeholder="0.00"
                        aria-label={`Discount on bill ${bill.billNumber ?? bill.id}`}
                        className="w-28 text-right ml-auto"
                        disabled={!row.checked}
                        value={row.discount}
                        onChange={(e) => rebalanceCash(bill, { discount: e.target.value })}
                      />
                    </Td>
                    <Td numeric>
                      <AmountInput
                        placeholder="0.00"
                        aria-label={`Amount to pay on bill ${bill.billNumber ?? bill.id}`}
                        className="w-28 text-right ml-auto"
                        disabled={!row.checked}
                        value={row.payAmount}
                        onChange={(e) => patchRow(bill.id, { payAmount: e.target.value })}
                      />
                    </Td>
                    <Td className={`text-xs ${locked ? 'text-navy/50' : 'text-red-500'}`}>{err}</Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* I11: General Journal amounts owed to this vendor (journal entries to Accounts Payable). */}
      {vendorId && journalPayables.length > 0 && (
        <Card className="mt-6 p-0 overflow-hidden">
          <div className="px-4 pt-4 pb-2">
            <h2 className="text-sm font-bold text-navy">General Journal amounts owed to this vendor</h2>
            <p className="text-xs text-navy/50">
              Journal entries that put an amount for this vendor in Accounts Payable. Pay them here like a bill.
            </p>
          </div>
          <Table>
            <thead>
              <tr>
                <Th>Entry</Th>
                <Th>Date</Th>
                <Th>Memo</Th>
                <Th numeric>Still owed</Th>
                {journalCredits.length > 0 && <Th numeric>Credit Applied</Th>}
                <Th numeric>Amount to Pay</Th>
              </tr>
            </thead>
            <tbody>
              {journalPayables.map((j) => (
                <Tr key={j.journalLineId}>
                  <Td className="font-mono text-sm">{j.ref}</Td>
                  <Td>{formatDate(j.date, 'MMM d, yyyy')}</Td>
                  <Td className="text-sm text-navy/70">{j.memo ?? ''}</Td>
                  <Td numeric className="font-semibold">{formatCurrency(j.open)}</Td>
                  {journalCredits.length > 0 && (
                    <Td numeric>
                      {/* P1: a General Journal vendor credit can be applied to a General Journal amount owed. */}
                      <AmountInput
                        placeholder="0.00"
                        aria-label={`Credit applied to ${j.ref}`}
                        className="w-28 text-right ml-auto"
                        value={journalCreditUse[j.journalLineId] ?? ''}
                        onChange={(e) => setJournalCreditUse((prev) => ({ ...prev, [j.journalLineId]: e.target.value }))}
                      />
                    </Td>
                  )}
                  <Td numeric>
                    <AmountInput
                      placeholder="0.00"
                      aria-label={`Amount to pay on ${j.ref}`}
                      className="w-28 text-right ml-auto"
                      value={journalPay[j.journalLineId] ?? ''}
                      onChange={(e) => setJournalPay((prev) => ({ ...prev, [j.journalLineId]: e.target.value }))}
                    />
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {/* Recent payments to this vendor — edit or void (QB: edit a saved bill payment) */}
      {vendorId && payments.length > 0 && (
        <Card className="mt-6 p-0 overflow-hidden">
          <div className="px-4 pt-4 pb-2">
            <h2 className="text-sm font-bold text-navy">Recent payments to this vendor</h2>
          </div>
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>Method</Th>
                <Th>Check / Ref</Th>
                <Th numeric>Amount</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {payments.map((p) => (
                <Tr
                  key={p.id}
                  data-source-ref={`bill_payment:${p.id}`}
                  data-row-open=""
                  className="cursor-pointer"
                  onDoubleClick={() => void openEditPayment(p)}
                >
                  <Td>{formatDate(p.date, 'MMM d, yyyy')}</Td>
                  <Td className="capitalize">{p.method.replace('_', ' ')}</Td>
                  <Td className="font-mono text-sm">
                    {p.reference ?? (p.toPrint ? <Badge tone="warning">To print</Badge> : '—')}
                  </Td>
                  <Td numeric>
                    {formatCurrency(p.amount)}
                    {p.currency && <span className="ml-1 text-xs text-navy/50">{p.currency}</span>}
                  </Td>
                  <Td className="text-right">
                    <Button variant="ghost" size="sm" loading={loadingEditId === p.id} onClick={() => openEditPayment(p)}>
                      <Pencil className="h-4 w-4" /> Edit
                    </Button>
                    <Button variant="ghost" size="sm" className="text-red-500 hover:text-red-700 hover:bg-red-50" onClick={() => setPendingVoid(p)}>
                      <Trash2 className="h-4 w-4" /> Void
                    </Button>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {(() => {
        const editBillTotal = Object.values(editAmounts).reduce((sum, v) => sum + num(v), 0);
        const editJournalTotal = (editPay?.journalApplications ?? [])
          .filter((j) => j.kind === 'bill_payment')
          .reduce((sum, j) => sum + Number(j.amount), 0);
        const editTotal = editBillTotal + editJournalTotal;
        const editReconciledDelta = editPay?.reconciled?.isReconciled
          ? reconciledAllocationDelta(editPay.reconciled.reconciledAmount, editTotal)
          : null;
        const editReconciledMismatch = Boolean(editReconciledDelta?.mismatch);
        return (
      <Modal
        open={!!editPay}
        onClose={() => {
          if (savingEdit) return;
          editFixer.clear();
          setEditPay(null);
        }}
        title={editReadOnly ? 'Bill Payment' : 'Edit Bill Payment'}
        confirmChanges={!editReadOnly}
        footer={
          editReadOnly ? (
            <Button variant="secondary" onClick={() => setEditPay(null)}>
              Close
            </Button>
          ) : (
            <>
              <Button variant="secondary" onClick={() => setEditPay(null)} disabled={savingEdit}>
                Cancel
              </Button>
              <Button
                data-shortcut="save-close"
                onClick={() => {
                  returnAfterSaveRef.current = false;
                  void saveEditPayment();
                }}
                loading={savingEdit}
                disabled={editReconciledMismatch}
                title={
                  editReconciledMismatch && editPay?.reconciled
                    ? `Total must match the reconciled amount (${formatCurrency(editPay.reconciled.reconciledAmount, editPay.currency ?? undefined)}).`
                    : undefined
                }
              >
                Save Changes
              </Button>
              <SaveAndReturnButton
                target={returnTarget}
                onClick={() => {
                  returnAfterSaveRef.current = true;
                  void saveEditPayment();
                }}
                loading={savingEdit}
                disabled={editReconciledMismatch}
                title={
                  editReconciledMismatch && editPay?.reconciled
                    ? `Total must match the reconciled amount (${formatCurrency(editPay.reconciled.reconciledAmount, editPay.currency ?? undefined)}).`
                    : undefined
                }
              />
            </>
          )
        }
      >
        {editPay && (
          <div className="space-y-4">
            <TransactionNav
              sourceRef={`bill_payment:${editPay.id}`}
              onPrevious={editNav.prev ? () => void openEditPayment(editNav.prev!) : null}
              onNext={editNav.next ? () => void openEditPayment(editNav.next!) : null}
              onRevert={() => void openEditPayment(editPay)}
              loadKey={`${editLoadCount}:${editPay.id}`}
            />
            {editFixer.panel}
            {editReadOnly ? (
              <p role="note" className="text-xs text-navy/70 rounded-lg bg-sky-50 border border-sky-200 px-3 py-2">
                This payment took an early-payment discount ({formatCurrency(editPay.discountTotal)}), so it can't be
                changed here. Void it and pay the bills again to change it.
              </p>
            ) : editPay.reconciled?.isReconciled ? (
              <ReconciledLockBanner
                kindLabel="Reconciled bill payment"
                info={editPay.reconciled}
                currency={editPay.currency}
                lockedFields="Date, payment account, and total amount"
                allowedGuidance={
                  <>
                    You can still update the check number or re-apply the same total (
                    <strong>{formatCurrency(editPay.reconciled.reconciledAmount, editPay.currency ?? undefined)}</strong>)
                    across bills.
                  </>
                }
              />
            ) : (
              <p className="text-xs text-navy/50 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2">
                Changing only the check number keeps the original entry. Changing amounts, the account, the
                method or the date updates the posted entry.
              </p>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="ep-date">Date</Label>
                <Input id="ep-date" type="date" value={editDate} disabled={editReadOnly || Boolean(editPay.reconciled?.isReconciled)} onChange={(e) => setEditDate(e.target.value)} />
              </div>
              <div>
                <Label htmlFor="ep-ref">Check # / Ref</Label>
                <DocNumberInput id="ep-ref" value={editPay.toPrint ? '' : editRef} disabled={editPay.toPrint || editReadOnly} placeholder={editPay.toPrint ? 'assigned when printed' : ''} onChange={(e) => setEditRef(e.target.value)} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="ep-acct">Payment Account</Label>
                <Select
                  id="ep-acct"
                  value={editAccount}
                  disabled={editReadOnly || Boolean(editPay.reconciled?.isReconciled)}
                  onChange={(e) => {
                    setEditAccount(e.target.value);
                    setEditMethod((m) => methodForAccount(accounts.find((a) => a.id === e.target.value), m));
                  }}
                >
                  {paymentAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="ep-method">Method</Label>
                <Select id="ep-method" value={editMethod} disabled={editReadOnly} onChange={(e) => setEditMethod(e.target.value)}>
                  {METHOD_CHOICES.map(([v, label]) => (
                    <option key={v} value={v}>
                      {label}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            {(editPay.journalApplications ?? []).filter((j) => j.kind === 'bill_payment').length > 0 && (
              <p className="text-xs text-navy/60">
                This payment also pays{' '}
                {(editPay.journalApplications ?? [])
                  .filter((j) => j.kind === 'bill_payment')
                  .map((j) => `General Journal #${j.entryNumber} (${formatCurrency(j.amount)})`)
                  .join(', ')}
                . Those amounts stay as they are; void the payment to change them.
              </p>
            )}
            <div className="space-y-2">
              {Object.entries(editAmounts).map(([billId, amt]) => (
                <div key={billId} className="flex items-center justify-between gap-3">
                  <span className="text-sm text-navy">
                    Bill {editBills[billId]?.billNumber ?? ''}{' '}
                    <span className="text-xs text-navy/40">
                      (open now {formatCurrency(editBills[billId]?.balanceDue ?? '0')})
                    </span>
                  </span>
                  <AmountInput
                    aria-label={`Amount paid on bill ${editBills[billId]?.billNumber ?? billId}`}
                    className="w-32 text-right"
                    value={amt}
                    disabled={editReadOnly}
                    onChange={(e) => setEditAmounts((prev) => ({ ...prev, [billId]: e.target.value }))}
                  />
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2 text-sm">
              <div>
                {editPay.reconciled?.isReconciled && (
                  <ReconciledAllocationBadge
                    reconciledAmount={editPay.reconciled.reconciledAmount}
                    currentTotal={editTotal}
                    currency={editPay.currency}
                  />
                )}
              </div>
              <div className="font-semibold text-navy tabular-nums">
                Total: {formatCurrency(editTotal.toFixed(2), editPay.currency ?? undefined)}
              </div>
            </div>
          </div>
        )}
      </Modal>
        );
      })()}

      <ConfirmDialog
        open={!!pendingVoid}
        title="Void payment?"
        message={`Void this ${formatCurrency(pendingVoid?.amount ?? '0')} payment? The bills it paid become open again.`}
        confirmLabel="Void"
        tone="danger"
        onConfirm={() => pendingVoid && voidPayment(pendingVoid)}
        onClose={() => setPendingVoid(null)}
      />

      {/* Totals + action bar — sticky so the primary action stays on screen */}
      {vendorId && (bills.length > 0 || journalPayables.length > 0) && (
        <div className="sticky bottom-0 z-10 -mx-8 mt-4 border-t border-slate-200 bg-white/90 px-8 py-3 backdrop-blur">
          {payFixer.panel}
          <div className="flex flex-wrap items-center justify-end gap-6">
            <div className="text-sm text-navy/60">
              Credits: <span className="font-semibold tabular-nums">{formatCurrency(creditTotal.toFixed(2))}</span>
            </div>
            <div className="text-sm text-navy/60">
              Discounts: <span className="font-semibold tabular-nums">{formatCurrency(discountTotal.toFixed(2))}</span>
            </div>
            <div className="text-base text-navy">
              Cash to pay:{' '}
              <span className="font-bold tabular-nums">{formatCurrency(cashTotal.toFixed(2))}</span>
            </div>
            <Button
              onClick={handlePay}
              loading={submitting}
              disabled={
                !payBillsHasWork({ billsSelected: selected.length, journalPaid: journalItems.length, journalCreditOnJournal }) ||
                rowErrors.length > 0 ||
                journalOverpaid
              }
            >
              {journalItems.length > 0
                ? `Pay ${selected.length + journalItems.length} Item${selected.length + journalItems.length !== 1 ? 's' : ''}`
                : `Pay ${selected.length} Bill${selected.length !== 1 ? 's' : ''}`}
              {allVendors && selectedVendorCount > 1 && ` (${selectedVendorCount} vendors)`}
            </Button>
          </div>
        </div>
      )}
    </main>
  );
}
